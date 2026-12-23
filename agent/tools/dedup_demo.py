"""Check deduplication on actual Filo requests with a local scripted provider."""

import argparse
import asyncio
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import threading

from context_demo import SUMMARY, checkpoint_events, equal_prefix, exchange, turn
from fake_core import expect
from model_layer_demo import ProviderReplay
from session_demo import child, records


class Requests(ProviderReplay):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.log.append(request)
        last = request["messages"][-1]
        delta, finish = {"content": "Answer."}, "stop"
        if last["role"] == "user":
            if last["content"].startswith("Create a handoff checkpoint"):
                if self.server.conflict:
                    delta = {"tool_calls": [{
                        "index": 0, "id": "unwanted", "type": "function",
                        "function": {"name": "read", "arguments": '{"path":"batch.txt"}'},
                    }]}
                    finish = "tool_calls"
                else:
                    delta = {"content": "Bad checkpoint." if self.server.invalid else SUMMARY}
            elif last["content"].startswith("Return a "):
                isolated = not request.get("tools") and all(
                    m["content"] != "alpha" for m in request["messages"] if m["role"] == "system")
                delta = {"content": SUMMARY if isolated and self.server.conflict else "Bad checkpoint."}
            elif self.server.next_call:
                name, args = self.server.next_call
                self.server.next_call = None
                delta = {"tool_calls": [{
                    "index": 0, "id": f"call-{len(self.server.log)}", "type": "function",
                    "function": {"name": name, "arguments": json.dumps(args)},
                }]}
                finish = "tool_calls"
        self.sse([
            {"choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
        ], done=True)


async def run(agent, root, server):
    options = dict(tools=["read", "session_history", "grep", "bash"], projectContext=False,
                   basePrompt="none", compaction={"mode": "blocking"})
    data = root / "batch.txt"
    body = "".join(f"sample {i:03d} original {'x' * 31}\n" for i in range(120))
    data.write_text(body)
    env = dict(HOME=str(root), TMPDIR=str(root), PATH=os.environ["PATH"], NO_PROXY="127.0.0.1")
    async with child([str(agent)], root, env) as process:
        await exchange(process, "initialize", protocolVersion="dedup-demo", client={},
                       dataDir=str(root / "data"), sessionsDir=str(root / "sessions"))
        await exchange(process, "providers/set", providers=[{
            "id": "fixture", "api": "openai-completions", "token": "fixture-token", "headers": {},
            "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
            "models": [{"id": name, "name": name, "contextWindow": 131072, "maxTokens": 1000,
                        "input": ["text"], "cost": cost, "thinkingLevelMap": {}} for name, cost in [
                ("unknown", {}), ("priced", {"input": 1, "cacheRead": 0.5}),
                ("priced-final", {"input": 1, "cacheRead": 0.5}),
                ("cheap-cache", {"input": 1, "cacheRead": 0.01})]],
        }])

        async def start(name):
            result, _ = await exchange(process, "thread/start", threadId=name, cwd=str(root),
                                       model={"provider": "fixture", "id": name}, **options)
            return root / "sessions" / result["sessionRef"]

        async def call(name="read", thread="unknown", **kwargs):
            server.next_call = (name, kwargs or {"path": data.name})
            begin = len(server.log)
            events = await turn(process, "Repeat the check.", thread=thread)
            expect(len(server.log) == begin + 2, "Unexpected model request count")
            visible = server.log[-1]["messages"][-1]
            result, = [e["params"] for e in events if e.get("method") == "tool/completed"]
            raw = result["result"]["content"][0]["text"]
            expect(visible["role"] == "tool" and not result["isError"], "Tool execution failed")
            return raw, visible["content"]

        log = await start("unknown")
        expect(await call() == (body, body), "First read was hidden")
        first = server.log[-1]
        source = next(row["id"] for row in records(log)
                      if row.get("message", {}).get("role") == "toolResult")
        raw, note = await call()
        expect(raw == body and source in note and len(note) < 300, "Duplicate was not referenced")
        equal_prefix(first["messages"], server.log[-1]["messages"])
        expect(first["tools"] == server.log[-1]["tools"], "Tools changed during ordinary read")
        before = server.log[-1]["messages"]
        await exchange(process, "thread/close", threadId="unknown")
        ref = str(log.relative_to(root / "sessions"))
        await exchange(process, "thread/resume", threadId="unknown", sessionRef=ref, **options)
        expect((await call())[1] == note, "Resume failed to recover the source")
        equal_prefix(before, server.log[-1]["messages"])
        expect(await call() == (body, note), "A visible source was unnecessarily expanded")
        expect((await call("session_history", entryId=source))[1].endswith(body), "Raw lookup failed")
        expect(await call(path=data.name, forceFull=True) == (body, body), "Explicit refresh failed")
        full = [r for r in records(log) if r.get("message", {}).get("toolName") == "read"]
        expect(len(full) == 5 and all(r["message"]["content"][0]["text"] == body for r in full),
               "Journal does not contain the original tool outputs")
        print(f"Read {len(body)} -> {len(note)} bytes. Prefix, resume, history and forceFull verified.")

        data.write_text(body.replace("original", "modified"))
        expect((await call())[1] == data.read_text(), "External change was hidden")
        for offset in [1, 5]:
            args = dict(path=data.name, offset=offset, limit=60)
            full, shown = await call(**args)
            expect(full == shown and "Continue with offset" in full, "Lost range boundary")
            expect("identical" in (await call(**args))[1], "Entire requested range should match")
        for name, args in [("grep", dict(path=data.name, pattern="sample", limit=150)),
                           ("bash", dict(command="cat batch.txt"))]:
            raw, shown = await call(name, **args)
            expect(raw == shown and len(raw) > 2000, f"Missing first {name} body")
            second, short = await call(name, **args)
            expect(raw == second and "identical" in short, f"Missing {name} reference")
            if name == "bash":
                expect("exit 0" in short, "Command status missing")
        print("Changed file, explicit ranges, repeated search and successful command verified.")

        server.invalid = True
        old = records(log)
        failed, _ = await exchange(process, "thread/compact", threadId="unknown")
        expect(not failed["compacted"] and records(log) == old, "Failed summary changed the journal")
        server.invalid = False
        server.conflict = True
        before_retry = len(server.log)
        success, events = await exchange(process, "thread/compact", threadId="unknown")
        trace = server.log[before_retry:]
        expect(success["compacted"] and len(trace) == 4
               and all(r["messages"][0]["content"].startswith("Summarize this conversation segment")
                       for r in trace[:2])
               and trace[2].get("tools") and not trace[3].get("tools")
               and not any(e.get("method") == "tool/completed" for e in events),
               "Summary tool conflict was not isolated on retry")
        server.conflict = False
        expect(success["compacted"] and any(r["type"] == "context_edit" for r in records(log)[len(old):]),
               "Retained edits did not accompany the successful checkpoint")
        for _ in range(2):
            await exchange(process, "thread/append", threadId="unknown",
                           input=[{"type": "text", "text": "x" * 41000}])
        success, _ = await exchange(process, "thread/compact", threadId="unknown")
        expect(success["compacted"], "Could not remove the earlier source")
        expect((await call())[1] == data.read_text(), "A reference escaped its visible branch")
        expect((await call("session_history", entryId=source))[1].endswith(body), "Archived original is missing")
        await exchange(process, "thread/close", threadId="unknown")
        print("Invalid summary leaves no edits. Successful cut restores full text and retains raw access.")

        for name in ["priced", "cheap-cache", "unknown", "priced-final"]:
            # Two 3950-token copies cross 85% in one jump. Even with a
            # profitable edit, this must go straight to one checkpoint.
            data.write_text("z" * (15800 if name == "priced-final" else 11600))
            log = await start(name)
            await call(thread=name)
            await call(thread=name, path=data.name, forceFull=True)
            await exchange(process, "thread/configure", threadId=name, contextWindow=10000)
            start_count = len(server.log)
            events = checkpoint_events(await turn(process, "Apply the budget.", thread=name))
            edits = [r for r in records(log) if r["type"] == "context_edit"]
            if name == "priced-final":
                expect(not edits and len(server.log) == start_count + 2
                       and [m for m, _ in events] == ["compaction/started", "compaction/completed"]
                       and "error" not in events[-1][1]
                       and server.log[start_count]["messages"][-1]["content"].startswith("Create a handoff checkpoint")
                       and server.log[-1]["messages"][-1]["content"].startswith("Apply the budget."),
                       "A profitable edit displaced or split the 85% summary")
            elif name == "priced":
                expect(len(edits) == 1 and not events and len(server.log) == start_count + 1,
                       "Cost-effective trimming should avoid a summary request")
            else:
                expect(not events and not edits and len(server.log) == start_count + 1,
                       f"{name}: unprofitable trim triggered an early summary")
                events = checkpoint_events(await turn(process, "Cross the summary threshold. " + "x" * 7200, thread=name))
                expect([m for m, _ in events] == ["compaction/started", "compaction/completed"]
                       and "error" not in events[-1][1], f"{name}: summary threshold not reached")
            await exchange(process, "thread/close", threadId=name)
        print("Price replay: profitable trim below 85%, one direct checkpoint at 85% even with cheap edits.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("agent", type=Path)
    with ThreadingHTTPServer(("127.0.0.1", 0), Requests) as replay, TemporaryDirectory() as directory:
        replay.log, replay.next_call, replay.invalid, replay.conflict = [], None, False, False
        threading.Thread(target=replay.serve_forever, daemon=True).start()
        try:
            asyncio.run(run(parser.parse_args().agent.resolve(), Path(directory).resolve(), replay))
        finally:
            replay.shutdown()
