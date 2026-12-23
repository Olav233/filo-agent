"""Replay R4 reads and discarded model outputs. No API key or network service needed."""

import argparse
import asyncio
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
import threading

from context_demo import exchange, turn
from fake_core import expect
from session_demo import child, records
from stall_loop_demo import tool_texts
from tool_loop_demo import ModelReplay, tool


class Replay(ModelReplay):
    def do_POST(self):
        if not getattr(self.server, "text_loop", False):
            return super().do_POST()
        self.server.text_loop = False
        self.server.requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        # No finish frame. The agent must detect the loop before the stream ends.
        for _ in range(2):
            frame = {"choices": [{"index": 0, "delta": {"content": "loop" * 500}}]}
            self.wfile.write(f"data: {json.dumps(frame)}\n\n".encode())

    def finished(self, step):
        return True

    def plan(self, step):
        return self.server.batches[step] if step < len(self.server.batches) else []


def tail():
    path = Path(__file__).resolve().parents[2] / "docs/learning/r4-pair-1217.json"
    run = json.loads(path.read_text())["groups"][0]["runs"][1]
    calls = run["run"]["calls"][-232:]
    expect(all(c["turn"] == 13 and c["tool"] == "read" and not c["error"]
               and re.fullmatch(r"v[0-9]{2}\.sql", c["path"]) for c in calls), "unexpected fixture")
    names = iter(c["path"] for c in calls)
    batches = []
    for row in run["samples"][79:]:
        if row["kind"] == "main":
            expect(set(row["actions"]) == {"read"}, "unexpected tool")
            batches.append([tool("read", path=next(names)) for _ in row["actions"]])
    expect(len(batches) == 77 and next(names, None) is None, "wrong read trace")
    return batches


async def run(agent, root, server):
    env = dict(HOME=str(root), TMPDIR=str(root), PATH=os.environ["PATH"], NO_PROXY="127.0.0.1")
    async with child([str(agent)], root, env) as process:
        await exchange(process, "initialize", protocolVersion="repetition-demo", client={},
                       dataDir=str(root / "data"), sessionsDir=str(root / "sessions"))
        await exchange(process, "providers/set", providers=[{
            "id": "fixture", "api": "openai-completions", "token": "fixture", "headers": {},
            "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
            "models": [{"id": "scripted", "name": "Replay", "contextWindow": 131072,
                        "maxTokens": 8192, "input": ["text"], "cost": {}, "thinkingLevelMap": {}}],
        }])
        opened, _ = await exchange(process, "thread/start", threadId="demo", cwd=str(root),
                                  model={"provider": "fixture", "id": "scripted"},
                                  tools=["read", "write"],
                                  repeatFailureThreshold=2, permissionKinds=[])
        journal = root / "sessions" / opened["sessionRef"]
        (root / "ok").write_text("ok")
        write = tool("write", path="must-not-exist", content="discarded")
        read = tool("read", path="ok")
        server.requests = []
        server.batches = [[write] * 5, [write] * 5, [read] * 5]
        events = await turn(process, "Check tool batch safety.")
        starts = [e["params"] for e in events if e.get("method") == "retry/started"]
        ends = [e["params"] for e in events if e.get("method") == "retry/ended"]
        expect(len(starts) == len(ends) == 2 and all(
            e["error"]["code"] == "model_repetition_loop" and e["delayMs"] == 0 for e in starts
        ), "missing bounded resends")
        expect(len(server.requests) == 4 and server.requests[0] == server.requests[1] == server.requests[2],
               "a resend changed the request or ran too many times")
        expect(not (root / "must-not-exist").exists(), "discarded call ran")
        expect([e["params"]["tool"] for e in events if e.get("method") == "tool/started"] ==
               ["read"] * 5, "unexpected side effects")
        saved = records(journal)
        expect("must-not-exist" not in str(saved), "discarded response leaked into history")
        expect([r["usage"]["totalTokens"] for r in saved if r.get("kind") == "filo.repetition"]
               == [112, 142], "discarded call usage lost")
        print("Two identical resends, no write side effects, third reply allowed, usage retained.")

        server.requests = []
        server.batches = []
        server.text_loop = True
        events = await turn(process, "Recover from repetitive text.")
        codes = [e["params"]["error"]["code"] for e in events if e.get("method") == "retry/started"]
        expect(codes == ["model_repetition_loop"], "stream was not intercepted")
        expect(len(server.requests) == 2 and server.requests[0] == server.requests[1],
               "stream retry changed request")
        expect("loop" * 100 not in str(records(journal)), "partial text leaked into history")
        print("Unfinished text loop interrupted, identical resend, partial text discarded.")

        # The trace carries paths and batch boundaries only. File contents are synthetic.
        batches = tail()
        for batch in batches:
            for _, args in batch:
                (root / args["path"]).write_text("select 1;\n" * 12)
        server.batches = batches
        server.requests = []
        events = await turn(process, "Inspect the SQL files.")
        texts = [t for req in server.requests[1:] for t in tool_texts(req)]
        warnings = [i for i, text in enumerate(texts, 1) if "returned the same result again" in text]
        expect(len(texts) == 232 and warnings == [14, 17, 18], f"unexpected warnings: {warnings}")
        expect(not any(e.get("method") == "retry/started" for e in events), "cross-request resend")
        expect(len(server.requests) == 78, "unexpected requests")
        print(f"R4 tail: 232 reads in 77 batches, reminders on reads {warnings}, no stream interruption.")
        (root / "large").write_text("select 42;\n" * 300)
        large = tool("read", path="large")
        server.batches = [[large], [large]]
        server.requests = []
        await turn(process, "Recheck.")
        last = tool_texts(server.requests[-1])[0]
        expect("returned the same result again" in last, "budget did not reset")
        expect("Output identical to visible session entry" in last and "select 42;" not in last,
               "warning prevented exact deduplication")
        print("Next input reset verified, reminder preserved on the short reference.")
        await exchange(process, "thread/start", threadId="off", cwd=str(root), tools=["read"],
                       model={"provider": "fixture", "id": "scripted"},
                       repeatFailureThreshold=0, permissionKinds=[])
        server.requests = []
        await turn(process, "Recheck without hints.", thread="off")
        expect("returned the same result again" not in str(tool_texts(server.requests[-1])), "opt-out ignored")
        print("Per-thread opt-out verified.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("agent", type=Path)
    with ThreadingHTTPServer(("127.0.0.1", 0), Replay) as fixture, TemporaryDirectory() as directory:
        threading.Thread(target=fixture.serve_forever, daemon=True).start()
        try:
            asyncio.run(run(parser.parse_args().agent.resolve(), Path(directory).resolve(), fixture))
        finally:
            fixture.shutdown()
