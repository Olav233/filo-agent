"""Compare the two agents' real read and compaction paths against a loopback replay."""

import argparse
import asyncio
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import threading

from context_demo import SUMMARY, exchange, turn
from fake_core import expect
from model_layer_demo import ProviderReplay
from session_demo import child


CODES = ["QX-319"] * 3 + ["VX-072"] * 2
PROMPTS = [f"第{i}轮。现在用 read 完整读取 batch.txt 一次，不传范围参数。返回 row 073 的 sample 值。"
           for i in range(1, 6)]
ROLE = "trial-offline. 根据刚返回的工具结果回答。如果引用了之前的读取，用引用的已读结果。当前轮已经完成读取，无需再调。只输出代号。"
PADDING = "模拟保留消息。" + " " * 42000 + "结束。"


def body(code):
    rows = [f"row {n:03d} sample {n * n % 10007:05d} group {n % 23:02d}" for n in range(1500)]
    rows[73] = "row 073 sample " + code
    # Match the paid fixture exactly, including the literal two-byte separator.
    return "\\n".join(rows) + "\\n"


def content(message):
    value = message.get("content")
    if isinstance(value, list):
        return "".join(part["text"] for part in value if part["type"] == "text")
    return value or ""


class Replay(ProviderReplay):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = request["messages"]
        last = messages[-1]
        tools = [content(m) for m in messages if m["role"] == "tool"]
        i = len(self.server.history)
        finish = "stop"
        if last["role"] == "tool" and i < len(CODES) and self.server.calls == i + 1:
            self.server.history.append(tools)
            delta = {"content": CODES[i]}
        elif i == 4 and self.server.summary_chars is None and last["role"] == "user" and (
                "Create a handoff checkpoint" in content(last) or "<conversation>" in content(last)):
            self.server.summary_chars = sum(len(content(m)) for m in messages)
            delta = {"content": SUMMARY}
        elif i < len(PROMPTS) and PROMPTS[i] in content(last) and self.server.calls == i:
            self.server.calls += 1
            delta = {"tool_calls": [{
                "index": 0, "id": f"controlled-{1 + len(tools)}", "type": "function",
                "function": {"name": "read", "arguments": json.dumps({"path": "batch.txt"})},
            }]}
            finish = "tool_calls"
        else:
            return self.send_error(422, "Unexpected replay step")
        self.sse([
            {"id": "replay", "object": "chat.completion.chunk", "model": "deepseek-flash",
             "choices": [{"index": 0, "delta": value, "finish_reason": reason}]}
            for value, reason in [(delta, None), ({}, finish)]
        ], done=True)


async def run_filo(agent, root, port, env):
    work = root / "project"
    provider = "controlled-replay"
    model = "deepseek-flash"
    async with child([str(agent)], root, env) as process:
        await exchange(process, "initialize", protocolVersion="pi-filo-demo", client={},
                       dataDir=str(root / "data"), sessionsDir=str(root / "sessions"))
        await exchange(process, "providers/set", providers=[{
            "id": provider, "api": "openai-completions", "token": "fixture", "headers": {},
            "baseUrl": f"http://127.0.0.1:{port}/v1",
            "models": [{"id": model, "name": "DeepSeek V4.1 Flash", "contextWindow": 262144,
                        "maxTokens": 8192, "input": ["text"], "cost": {}, "thinkingLevelMap": {}}],
        }])
        await exchange(process, "thread/start", threadId="demo", cwd=str(work),
                       model={"provider": provider, "id": model}, tools=["read"],
                       projectContext=False, basePrompt="none")
        for i, prompt in enumerate(PROMPTS):
            data = body(CODES[i])
            if i in (0, 3):
                (work / "batch.txt").write_text(data)
            if i == 4:
                for _ in range(2):
                    await exchange(process, "thread/append", threadId="demo",
                                   input=[{"type": "text", "text": PADDING}])
                result, _ = await exchange(process, "thread/compact", threadId="demo")
                expect(result["compacted"], "Filo compaction failed")
            events = await turn(process, prompt, ROLE)
            raw, = [e["params"] for e in events if e.get("method") == "tool/completed"]
            expect(raw["tool"] == "read" and not raw["isError"] and
                   raw["result"]["content"][0]["text"] == data, "Filo read failed")
        await exchange(process, "thread/close", threadId="demo")


def compare(engine, args):
    with TemporaryDirectory() as temp, ThreadingHTTPServer(("127.0.0.1", 0), Replay) as server:
        root = Path(temp).resolve()
        for name in ("project", "agent", "sessions"):
            (root / name).mkdir()
        env = dict(HOME=str(root), TMPDIR=str(root), NO_PROXY="127.0.0.1,localhost",
                   PATH=f"{args.node.parent}:/usr/bin:/bin", PI_OFFLINE="1",
                   PI_CODING_AGENT_DIR=str(root / "agent"),
                   PI_CODING_AGENT_SESSION_DIR=str(root / "sessions"))
        server.history = []
        server.calls = 0
        server.summary_chars = None
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            if engine == "Pi":
                payload = dict(port=server.server_port, role=ROLE, prompts=PROMPTS, padding=PADDING,
                               files=[body(CODES[0]), body(CODES[-1])])
                runner = Path(__file__).with_name("pi_filo_session.mjs").resolve()
                subprocess.run([args.node, runner, args.pi_root.resolve()], input=json.dumps(payload),
                               cwd=root / "project", env=env, text=True, check=True, timeout=60)
            else:
                asyncio.run(run_filo(args.agent.resolve(), root, server.server_port, env))
        finally:
            server.shutdown()

        expect(len(server.history) == server.calls == 5 and server.summary_chars,
               f"Unexpected {engine} request counts")
        previous = []
        for i, tools in enumerate(server.history):
            expect(tools[:-1] == ([] if i == 4 else previous), "Changed prior tool history")
            expected = body(CODES[i])
            if engine == "Filo" and i in (1, 2):
                expect("identical" in tools[-1] and len(tools[-1]) < 300 and expected in tools[:-1],
                       "Missing reference or original")
            else:
                expect(tools[-1] == expected, "Missing full result")
            previous = tools
        print(engine, "tool bytes visible per request:",
              [[len(s.encode()) for s in tools] for tools in server.history])
        print(engine, "summary request text characters:", server.summary_chars)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("agent", type=Path)
    parser.add_argument("--pi-root", required=True, type=Path)
    parser.add_argument("--node", type=Path, default=shutil.which("node"))
    args = parser.parse_args()
    if args.node is None:
        parser.error("Provide the Node executable via --node")
    args.node = args.node.resolve()
    for engine in ("Pi", "Filo"):
        compare(engine, args)
