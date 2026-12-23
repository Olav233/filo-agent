"""Replay alternating validation failures with real tools and a local scripted model."""

import argparse
import asyncio
from http.server import ThreadingHTTPServer
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import threading

from context_demo import exchange, turn
from fake_core import expect
from session_demo import child
from tool_loop_demo import ModelReplay, tool


class ValidationReplay(ModelReplay):
    def finished(self, step):
        return True

    def plan(self, step):
        index, action = divmod(step, 3)
        if index >= self.server.attempts:
            return []
        before, after = ("first", "second") if index % 2 == 0 else ("second", "first")
        return [[tool("read", path="answer.txt")],
                [tool("edit", path="answer.txt", edits=[{"oldText": before, "newText": after}])],
                [tool("bash", command="cat answer.txt && exit 1")]][action]


async def run(agent, root, server, enabled):
    (root / "answer.txt").write_text("first\n")
    server.requests = []
    server.attempts = 39 if enabled else 8
    env = dict(HOME=str(root), TMPDIR=str(root), PATH=os.environ["PATH"], NO_PROXY="127.0.0.1")
    async with child([str(agent)], root, env) as process:
        await exchange(process, "initialize", protocolVersion="validation-loop-demo", client={},
                       dataDir=str(root / "data"), sessionsDir=str(root / "sessions"))
        await exchange(process, "providers/set", providers=[{
            "id": "fixture", "api": "openai-completions", "token": "fixture", "headers": {},
            "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
            "models": [{"id": "scripted", "name": "Replay", "contextWindow": 131072,
                        "maxTokens": 1000, "input": ["text"], "cost": {}, "thinkingLevelMap": {}}],
        }])
        await exchange(process, "thread/start", threadId="demo", cwd=str(root), persist=False,
                       model={"provider": "fixture", "id": "scripted"}, tools=["read", "edit", "bash"],
                       permissionKinds=[], repeatFailureThreshold=2 if enabled else 0)
        events = await turn(process, "Try the validation fixture.")
    results = [e["params"] for e in events if e.get("method") == "tool/completed"]
    expect([r["tool"] for r in results] == ["read", "edit", "bash"] * server.attempts,
           "A tool request was dropped or reordered")
    expect(all(r["isError"] == (r["tool"] == "bash") for r in results), "Unexpected failure")
    checks = [q["messages"][-1]["content"] for q in server.requests[3::3]]
    expect(all(("second" if i % 2 == 0 else "first") in check for i, check in enumerate(checks)),
           "The checker output was lost")
    hints = [i + 1 for i, check in enumerate(checks) if "set of validation failures" in check]
    print(f"Enabled={enabled}, checks={len(checks)}, warnings at attempts {hints}.")
    expect(hints == ([6] if enabled else []), "Missing or duplicate warning")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("agent", type=Path)
    options = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", 0), ValidationReplay) as replay:
        threading.Thread(target=replay.serve_forever, daemon=True).start()
        try:
            for enabled in [True, False]:
                with TemporaryDirectory() as directory:
                    asyncio.run(run(options.agent.resolve(), Path(directory).resolve(), replay, enabled))
        finally:
            replay.shutdown()
