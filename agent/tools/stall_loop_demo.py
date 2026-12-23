"""Replay rereads after a failed check with real tools and a local scripted model.

From agent/tools: python3 stall_loop_demo.py ../target/debug/filo-agent
"""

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

FILES = 15
BATCH = 5
ROUNDS = 24
MARKERS = ("No file has changed", "Still no change")


class StallReplay(ModelReplay):
    def finished(self, step):
        return True

    def plan(self, step):
        # One failing check, then batches of reads with no edit, like the
        # second-batch contract step of the long-session stress test.
        if step == 0:
            return [tool("bash", command="echo 'check failed: v07 total' && exit 1")]
        if step > ROUNDS:
            return []
        start = (step - 1) * BATCH
        return [tool("read", path=f"f{(start + i) % FILES:02}.sql") for i in range(BATCH)]


def tool_texts(request):
    messages = request["messages"]
    last = max(i for i, m in enumerate(messages) if m["role"] == "assistant")
    return [m["content"] if isinstance(m["content"], str) else
            "".join(p.get("text", "") for p in m["content"])
            for m in messages[last + 1:] if m["role"] == "tool"]


async def run(agent, root, server, enabled):
    for i in range(FILES):
        (root / f"f{i:02}.sql").write_text(f"select {i} as id, amount * 0.{i + 1} as fee from orders;\n" * 20)
    server.requests = []
    env = dict(HOME=str(root), TMPDIR=str(root), PATH=os.environ["PATH"], NO_PROXY="127.0.0.1")
    async with child([str(agent)], root, env) as process:
        await exchange(process, "initialize", protocolVersion="stall-loop-demo", client={},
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
        events = await turn(process, "Fix the failing check.")
    results = [e["params"] for e in events if e.get("method") == "tool/completed"]
    expect([r["tool"] for r in results] == ["bash"] + ["read"] * BATCH * ROUNDS,
           "A tool request was dropped or reordered")
    # Request n carries the results of step n - 1.
    hinted = [step for step, request in enumerate(server.requests[1:])
              if any(marker in text for text in tool_texts(request) for marker in MARKERS)]
    first = next((t for r in server.requests[1:] for t in tool_texts(r) if MARKERS[0] in t), "")
    print(f"Enabled={enabled}, read rounds={ROUNDS}, stall hints after steps {hinted}.")
    if first:
        print("  first hint:", first[first.index("[No file"):][:160])
    expect(hinted == ([8, 16, 24] if enabled else []), "Missing, early or duplicate stall hint")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("agent", type=Path)
    options = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", 0), StallReplay) as replay:
        threading.Thread(target=replay.serve_forever, daemon=True).start()
        try:
            for enabled in [True, False]:
                with TemporaryDirectory() as directory:
                    asyncio.run(run(options.agent.resolve(), Path(directory).resolve(), replay, enabled))
        finally:
            replay.shutdown()
