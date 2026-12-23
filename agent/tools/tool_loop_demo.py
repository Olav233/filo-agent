"""Replay model turns over local HTTP, using the real Filo agent process."""

import argparse
import asyncio
import json
import os
from pathlib import Path
import threading
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from fake_core import expect, receive, send, send_record, start_turn


def tool(name, **arguments):
    return name, arguments


class ModelReplay(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        replay = self.server
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        step = len(replay.requests)
        replay.requests.append(request)
        plan = self.plan(step)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        calls = [
            {"index": index, "id": f"call-{step}-{index}", "type": "function",
             "function": {"name": name, "arguments": json.dumps(args)}}
            for index, (name, args) in enumerate(plan)
        ]
        delta = {"tool_calls": calls} if calls else {"content": "Verified."}
        usage = {"prompt_tokens": 100 + step * 30, "completion_tokens": 12,
                 "total_tokens": 112 + step * 30}
        for frame in [
            {"choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if calls else "stop"}]},
            {"choices": [], "usage": usage},
        ]:
            self.wfile.write(f"data: {json.dumps(frame)}\n\n".encode())
        if self.finished(step):
            self.wfile.write(b"data: [DONE]\n\n")

    def finished(self, step):
        return step not in range(5, 9)

    def plan(self, step):
        return [
            [tool("read", path="answer.txt"), tool("ls")],
            [tool("edit", path="answer.txt", edits=[{"oldText": "before", "newText": "after"}])],
            [tool("bash", command='test "$(cat answer.txt)" = after && printf verified')],
            [],
            [tool("bash", command="sleep 60 & child=$!; printf 'child=%s\\n' \"$child\"; wait")],
            *[[tool("write", path="must-not-exist", content="incomplete stream")]] * 4,
            [tool("write", path="must-not-exist", content="approval required")],
            [],
            [tool("write", path="created.txt", content="created\n")],
            [tool("bash", command="awk 'BEGIN { print \"head\"; for (i=0;i<2001;i++) print i; print \"tail\" }'")],
            [],
        ][step]

async def rpc(process, method, **params):
    await send(process, method, method, **params)
    reply = await receive(process)
    expect(reply.get("id") == method and "result" in reply, f"{method} failed: {reply}")
    return reply["result"]


async def run(agent, replay, folder, trace):
    env = os.environ.copy()
    env.pop("FILO_RPC_TRACE", None)
    env.pop("FILO_DEBUG_PANIC_THREAD", None)
    if trace:
        env["FILO_RPC_TRACE"] = str(trace.resolve())
    process = await asyncio.create_subprocess_exec(
        str(agent), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, cwd=folder, env=env,
    )
    try:
        await rpc(process, "initialize", protocolVersion="stage5-replay",
                  client={"name": "tool-loop-demo", "version": "0.1"}, dataDir=str(folder), sessionsDir=str(folder))
        await rpc(process, "providers/set", providers=[{
            "id": "fixture", "api": "openai-completions", "token": "fixture-token",
            "baseUrl": f"http://127.0.0.1:{replay.server_port}/v1", "headers": {},
            "models": [{"id": "scripted", "name": "Scripted model", "contextWindow": 8192,
                        "maxTokens": 1024, "input": ["text"], "cost": {}, "thinkingLevelMap": {}}],
        }])
        catalog = await rpc(process, "model/list")
        expect(any(item["id"] == "scripted" for item in catalog), "Model missing from catalog")
        await rpc(process, "thread/start", threadId="tools", cwd=str(folder), persist=False,
                  model={"provider": "fixture", "id": "scripted"}, permissionKinds=[])
        await send(process, "turn/start", "work", threadId="tools",
                   input=[{"type": "text", "text": "Read and edit answer.txt, then verify."}],
                   context={"sections": {"role": "Fixture instruction."}, "hidden": "Fixture note."})
        reply = await receive(process)
        expect(reply.get("id") == "work" and "result" in reply, "Turn reply must precede events")
        completed, reported_tokens = [], []
        while True:
            message = await receive(process)
            params = message.get("params", {})
            method = message.get("method")
            if method == "item/completed" and params["item"]["kind"] == "user":
                expect("Fixture note." not in json.dumps(params), "Hidden note leaked into a user item")
            if method == "item/completed" and params["item"]["kind"] == "assistant":
                reported_tokens.append(params["item"]["usage"]["input"])
            elif method == "tool/completed":
                expect(not params["isError"], f"Tool failed: {params}")
                if params["tool"] == "edit":
                    expect(params["fileChange"]["add"] == 1 and params["fileChange"]["del"] == 1,
                           "Incorrect edit line counts")
                completed.append(params["tool"])
            elif method == "turn/settled":
                expect(params["status"] == "done", f"Work did not settle: {params}")
                break
        expect(len(replay.requests) == 4 and reported_tokens == [100, 130, 160, 190],
               "Expected four model requests and usage events")
        expect(sorted(completed[:2]) == ["ls", "read"] and completed[2:] == ["edit", "bash"],
               "Tool event order unexpected")
        expect(folder.joinpath("answer.txt").read_text() == "after\n", "Edit did not happen")
        for step, expected in [(1, ["call-0-0", "call-0-1"]),
                               (2, ["call-1-0"]), (3, ["call-2-0"])]:
            actual = [msg["tool_call_id"] for msg in replay.requests[step]["messages"]
                      if msg["role"] == "tool"]
            expect(actual[-len(expected):] == expected, "Tool results were out of order")
        expect(replay.requests[3]["messages"][-1]["content"] == "verified", "Missing bash output")
        first_request = replay.requests[0]["messages"]
        expect(first_request[1] == {"role": "system", "content": "Fixture instruction."}
               and first_request[2] == {"role": "system", "content": f"Working directory: {folder.resolve()}"}
               and first_request[3]["content"].endswith("Fixture note."), "Supplied context was not sent")
        print(f"Read + ls → edit → bash → done. Model requests: 4; replay input tokens: {reported_tokens}.")

        await start_turn(process, "tools", "Run a long command.", "long")
        await receive(process)
        while True:
            entry = await receive(process)
            chunk = entry.get("params", {}).get("partial", {}).get("text", "")
            if entry.get("method") == "tool/progress" and "child=" in chunk:
                child = int(chunk.split("child=")[1].splitlines()[0])
                break
        expect(any(msg.get("content") == "Verified." for msg in replay.requests[4]["messages"]),
               "Completed turn missing from next turn")
        await send(process, "turn/abort", "abort", threadId="tools")
        settled = False
        while True:
            entry = await receive(process)
            if entry.get("method") == "turn/settled":
                settled = entry["params"]["status"] == "aborted"
            if entry.get("id") == "abort":
                expect(settled and "result" in entry, "Abort reply preceded the aborted event")
                break
        for _ in range(100):
            try:
                os.kill(child, 0)
            except ProcessLookupError:
                break
            await asyncio.sleep(.02)
        else:
            raise ValueError("Background child survived abort")
        print("Command → abort → aborted → abort reply. Background child gone.")

        await start_turn(process, "tools", "Test a broken model stream.", "broken")
        await receive(process)
        while True:
            entry = await receive(process)
            expect(entry.get("method") != "tool/started", "Ran a tool from an incomplete stream")
            if entry.get("method") == "turn/settled":
                expect(entry["params"]["status"] == "failed", "Expected a failed turn")
                break
        await rpc(process, "thread/close", threadId="tools")
        await rpc(process, "thread/start", threadId="locked", cwd=str(folder), persist=False,
                  model={"provider": "fixture", "id": "scripted"}, permissionKinds=["write"])
        await start_turn(process, "locked", "Test a gated tool.", "locked")
        await receive(process)
        denied = False
        while True:
            entry = await receive(process)
            if entry.get("method") == "tool/permission":
                expect(entry["params"]["kind"] == "write", "The core received the wrong tool kind")
                await send_record(process, {"jsonrpc": "2.0", "id": entry["id"],
                                            "result": {"decision": "deny", "reason": "Fixture write denied."}})
            if entry.get("method") == "tool/started":
                raise ValueError("A tool reported execution before approval")
            if entry.get("method") == "tool/completed":
                denied = entry["params"]["isError"] and entry["params"]["result"]["content"][0]["text"] == "Fixture write denied."
            if entry.get("method") == "turn/settled":
                expect(denied and entry["params"]["status"] == "done", "Gated write was not rejected")
                break
        expect(not folder.joinpath("must-not-exist").exists(), "Unexpected file created")
        print("Incomplete stream and approval-required write left the workspace untouched.")
        await rpc(process, "thread/close", threadId="locked")
        await rpc(process, "thread/start", threadId="output", cwd=str(folder), persist=False,
                  model={"provider": "fixture", "id": "scripted"}, permissionKinds=[])
        await start_turn(process, "output", "Write a file and produce large output.", "output")
        await receive(process)
        full_path = None
        while True:
            entry = await receive(process)
            params = entry.get("params", {})
            if entry.get("method") == "tool/completed":
                expect(not params["isError"], f"Output scenario failed: {params}")
                if params["tool"] == "bash":
                    result = params["result"]
                    full_path = Path(result["details"]["fullOutputPath"])
                    text = result["content"][0]["text"]
                    expect(text.startswith("head\n") and text.endswith("tail\n")
                           and len(text.splitlines()) <= 2000, "Invalid output excerpt")
            if entry.get("method") == "turn/settled":
                expect(params["status"] == "done", "Output turn did not finish")
                break
        expect(folder.joinpath("created.txt").read_text() == "created\n", "Write did not create the file")
        expect(full_path is not None and full_path.read_text().splitlines() ==
               ["head", *(str(index) for index in range(2001)), "tail"], "Full output changed")
        await rpc(process, "thread/close", threadId="output")
        expect(not full_path.exists(), "Thread output directory was not removed after close")
        print("Large command output kept its head and tail; all 2003 lines were readable until thread close.")
    finally:
        process.stdin.close()
        try:
            await asyncio.wait_for(process.wait(), timeout=5)
        except TimeoutError:
            process.kill()
            await process.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("agent", type=Path)
    parser.add_argument("--trace", type=Path)
    options = parser.parse_args()
    if os.name != "posix":
        parser.error("The process cleanup replay requires POSIX PIDs.")
    with ThreadingHTTPServer(("127.0.0.1", 0), ModelReplay) as server, tempfile.TemporaryDirectory() as temp:
        server.requests = []
        threading.Thread(target=server.serve_forever, daemon=True).start()
        root = Path(temp)
        root.joinpath("answer.txt").write_text("before\n")
        try:
            asyncio.run(run(options.agent.resolve(), server, root, options.trace))
        finally:
            server.shutdown()
