"""Drive the real Filo permission protocol with a local model and a fake core."""

import argparse
import asyncio
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import threading

from fake_core import expect, receive, send, send_record
from model_layer_demo import ProviderReplay
from session_demo import child, initialize


REASON = "这次修改没有执行。请先重新读取文件。"
NOTE = "这份内容可能还在修改中。"


class PermissionReplay(ProviderReplay):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(request)
        messages = request["messages"]
        action = messages[-1]
        call = None
        if action["role"] == "user":
            call = {
                "first write": ("write", {"path": "shared.txt", "content": "first\n"}),
                "second write": ("write", {"path": "shared-link.txt", "content": "second\n"}),
                "denied write": ("write", {"path": "missing/sub/denied.txt", "content": "denied\n"}),
                "annotated read": ("read", {"path": "shared-link.txt"}),
                "aborted write": ("write", {"path": "missing/sub/aborted.txt", "content": "aborted\n"}),
                "closed write": ("write", {"path": "missing/sub/closed.txt", "content": "closed\n"}),
                "invalid reply": ("write", {"path": "invalid.txt", "content": "invalid\n"}),
                "redirect": ("bash", {"command": "printf verified >'a log.txt'"}),
                "retargeted write": ("write", {"path": "shared-link.txt", "content": "wrong\n"}),
            }.get(action["content"])
        if call:
            name, args = call
            delta = {"tool_calls": [{"index": 0, "id": "call-" + action["content"].replace(" ", "-"),
                                     "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}
        else:
            delta = {"content": "Fixture complete."}
        self.sse([
            {"choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if call else "stop"}]},
        ], done=True)


class Core:
    def __init__(self, process):
        self.process = process
        self.timeline = []

    async def until(self, method=None, *, thread=None, ident=None):
        while True:
            msg = await receive(self.process)
            self.timeline.append(msg)
            if (method is None or msg.get("method") == method) and (
                thread is None or msg.get("params", {}).get("threadId") == thread
            ) and (ident is None or msg.get("id") == ident):
                return msg

    async def rpc(self, method, **params):
        await send(self.process, method, method, **params)
        reply = await self.until(ident=method)
        expect("result" in reply, f"{method} failed: {reply}")
        return reply["result"]

    async def start(self, thread, text):
        await send(self.process, "turn/start", "turn-" + thread, threadId=thread,
                   input=[{"type": "text", "text": text}], context={"sections": {}})
        reply = await self.until(ident="turn-" + thread)
        expect("result" in reply, f"Turn failed to start: {reply}")
        return await self.until("tool/permission", thread=thread)

    async def decide(self, request, **decision):
        await send_record(self.process, {"jsonrpc": "2.0", "id": request["id"], "result": decision})

    async def settle(self, thread, status="done"):
        outcome = await self.until("turn/settled", thread=thread)
        expect(outcome["params"]["status"] == status, f"Unexpected outcome: {outcome}")

    def ran(self, request):
        call = request["params"]["toolCallId"]
        thread = request["params"]["threadId"]
        return any(entry.get("method") == "tool/started"
                   and entry["params"]["toolCallId"] == call
                   and entry["params"]["threadId"] == thread for entry in self.timeline)


async def run(agent, root, server, trace):
    env = os.environ.copy()
    env.pop("FILO_RPC_TRACE", None)
    if trace:
        env["FILO_RPC_TRACE"] = str(trace.resolve())
    workspace = root / "work"
    workspace.mkdir()
    shared = workspace / "shared.txt"
    shared.write_text("initial\n")
    alias = workspace / "shared-link.txt"
    alias.symlink_to("shared.txt")
    other = workspace / "other.txt"
    other.write_text("untouched\n")
    async with child([str(agent)], workspace, env) as process:
        await initialize(process, root, f"http://127.0.0.1:{server.server_port}/v1")
        core = Core(process)
        for thread in ["A", "B"]:
            await core.rpc("thread/start", threadId=thread, cwd=str(workspace), persist=False,
                           model={"provider": "fixture", "id": "scripted"},
                           permissionKinds=["read", "write", "exec"])

        first = await core.start("A", "first write")
        second = await core.start("B", "second write")
        expect(first["id"] != second["id"], "Two outstanding approval requests shared an ID")
        for request in [first, second]:
            params = request["params"]
            expect(params["paths"] == [str(shared.resolve())] and params["kind"] == "write",
                   f"Core received an inconsistent lock path: {params}")
        expect(shared.read_text() == "initial\n", "Write ran before an allow")
        await core.decide(first, decision="allow")
        completed = await core.until("tool/completed", thread="A")
        expect(completed["params"]["fileChange"] == {"path": str(shared.resolve()), "add": 1, "del": 1},
               "Allowed write lost its file change")
        await core.settle("A")
        await asyncio.sleep(.15)
        expect(shared.read_text() == "first\n" and not core.ran(second), "Queued write proceeded without a reply")
        await core.decide(second, decision="allow")
        await core.settle("B")
        expect(core.ran(first) and core.ran(second) and shared.read_text() == "second\n",
               "Serial writes did not follow the core's approvals")
        print("Two threads requested the same canonical file. B remained queued until the fake core released it after A.")

        denied = await core.start("B", "denied write")
        expect(denied["params"]["paths"] == [str(workspace.resolve() / "missing/sub/denied.txt")],
               "A new nested path did not use its nearest existing ancestor")
        await core.decide(denied, decision="deny", reason=REASON)
        completed = await core.until("tool/completed", thread="B")
        fields = completed["params"]
        expect(fields["isError"] and fields["result"]["content"][0]["text"] == REASON, "Denial reason was rewritten")
        await core.settle("B")
        expect(server.requests[-1]["messages"][-1]["content"] == REASON, "Denial reason did not reach the model")
        expect(not core.ran(denied) and not (workspace / "missing").exists(), "Denied write performed work")

        annotated = await core.start("B", "annotated read")
        expect(annotated["params"]["kind"] == "read", "Read did not request read permission")
        await core.decide(annotated, decision="allow", annotate=NOTE)
        completed = await core.until("tool/completed", thread="B")
        expect([block["text"] for block in completed["params"]["result"]["content"]] == [NOTE, "second\n"],
               "Core annotation did not precede the tool output")
        await core.settle("B")
        expect(server.requests[-1]["messages"][-1]["content"] == NOTE + "\n\nsecond\n",
               "Annotation did not reach the model ahead of the file contents")
        print("B received the exact refusal reason. An allowed read delivered the core warning before the file contents.")

        invalid = await core.start("B", "invalid reply")
        await core.decide(invalid, decision="allow", unexpected=True)
        await core.settle("B")
        expect(not core.ran(invalid) and not (workspace / "invalid.txt").exists(), "Malformed permission failed open")

        redirected = await core.start("A", "redirect")
        params = redirected["params"]
        expect(params["kind"] == "exec" and params["input"]["command"] == "printf verified >'a log.txt'"
               and params["paths"] == [str(workspace.resolve() / "a log.txt")], "Core lost the raw command or path hint")
        expect(not (workspace / "a log.txt").exists(), "Command ran without approval")
        await core.decide(redirected, decision="allow")
        await core.settle("A")
        expect((workspace / "a log.txt").read_text() == "verified", "Approved command did not execute")

        changed = await core.start("A", "retargeted write")
        expect(changed["params"]["paths"] == [str(shared.resolve())], "Initial target was not resolved")
        alias.unlink()
        alias.symlink_to("other.txt")
        await core.decide(changed, decision="allow")
        result = (await core.until("tool/completed", thread="A"))["params"]
        expect(result["isError"] and "target path changed" in result["result"]["content"][0]["text"],
               "A retargeted symlink accepted a stale approval")
        await core.settle("A")
        expect(shared.read_text() == "second\n" and other.read_text() == "untouched\n",
               "A file changed after its permission target was invalidated")

        for thread, command, prompt in [("B", "turn/abort", "aborted write"), ("A", "thread/close", "closed write")]:
            pending = await core.start(thread, prompt)
            await send(process, command, command, threadId=thread)
            cancel = await core.until("$/cancelRequest")
            expect(cancel["params"]["id"] == pending["id"], "Withdrew a different permission request")
            await core.decide(pending, decision="allow")
            await core.settle(thread, "aborted")
            reply = await core.until(ident=command)
            expect("result" in reply and not core.ran(pending), "A cancelled permission still executed its tool")
        expect(not (workspace / "missing").exists(), "A cancelled tool made changes")
        await core.rpc("thread/stats", threadId="B")
        print("Abort and thread close withdrew pending permissions. Late allow replies made no changes.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("agent", type=Path)
    parser.add_argument("--trace", type=Path)
    options = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", 0), PermissionReplay) as server, TemporaryDirectory() as directory:
        server.requests = []
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            asyncio.run(run(options.agent.resolve(), Path(directory), server, options.trace))
        finally:
            server.shutdown()
