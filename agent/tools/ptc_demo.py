"""Compare dependent reads and exercise nested permissions with a local model replay."""

import argparse
import asyncio
from http.server import ThreadingHTTPServer
import os
from pathlib import Path
import tempfile
import threading

from fake_core import expect, receive, send, send_record, start_turn
from tool_loop_demo import ModelReplay, rpc, tool


SUMMARY = r"""
let path = "first.txt";
let sum = 0;
while (path) {
  const result = await tools.read({path});
  if (!result.ok) throw new Error(result.error);
  const [amount, next] = result.text.split("\n");
  sum += Number(amount);
  path = next;
}
return "sum=" + sum;
"""

CHECK_PERMISSIONS = """
const reads = await Promise.all([tools.read({path:"first.txt"}), tools.read({path:"private.txt"})]);
const denied = await tools.write({path:"denied.txt", content:"fixture"});
return [reads[0].ok, reads[1].error, denied.error];
"""


class Replay(ModelReplay):
    def do_POST(self):
        self.server.request_bytes.append(int(self.headers["Content-Length"]))
        super().do_POST()

    def finished(self, step):
        return True

    def plan(self, step):
        plans = [
            [tool("read", path="first.txt")],
            [tool("read", path="second.txt")],
            [tool("read", path="third.txt")],
            [],
            [tool("run_code", code=SUMMARY)],
            [],
            [tool("run_code", code=CHECK_PERMISSIONS)],
            [],
            [tool("run_code", code='return await tools.write({path:"cancelled.txt",content:"fixture"});')],
        ]
        return plans[step]


async def run_case(process, name):
    await start_turn(process, name, "Follow the file references and add the three amounts.", name)
    approvals, started, completed = [], [], []
    while True:
        message = await receive(process)
        params = message.get("params", {})
        method = message.get("method")
        if method == "tool/permission":
            approvals.append(params)
            allowed = params["tool"] == "read" and params["input"].get("path") != "private.txt"
            await send_record(process, {"jsonrpc": "2.0", "id": message["id"],
                "result": {"decision": "allow"} if allowed else {"decision": "deny", "reason": "Denied by fixture"}})
        elif method == "tool/started":
            started.append(params)
        elif method == "tool/completed":
            completed.append(params)
        elif method == "turn/settled":
            expect(params["status"] == "done", f"{name} failed: {params}")
            return approvals, started, completed


async def run(agent, replay, root, trace):
    env = os.environ.copy()
    env.pop("FILO_RPC_TRACE", None)
    if trace:
        env["FILO_RPC_TRACE"] = str(trace.resolve())
    process = await asyncio.create_subprocess_exec(
        str(agent), cwd=root, env=env, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
    try:
        await rpc(process, "initialize", protocolVersion=1, client={"name": "ptc-demo"},
                  dataDir=str(root / "data"), sessionsDir=str(root / "sessions"))
        await rpc(process, "providers/set", providers=[{
            "id": "fixture", "api": "openai-completions", "token": "fixture-token",
            "baseUrl": f"http://127.0.0.1:{replay.server_port}/v1", "headers": {},
            "models": [{"id": "scripted", "name": "Scripted", "contextWindow": 16000,
                        "maxTokens": 1024, "input": ["text"], "cost": {}, "thinkingLevelMap": {}}],
        }])
        settings = {"cwd": str(root), "persist": False, "basePrompt": "none",
                    "model": {"provider": "fixture", "id": "scripted"},
                    "tools": ["read", "write"], "permissionKinds": ["read"]}
        await rpc(process, "thread/start", threadId="regular", **settings)
        _, _, plain_tools = await run_case(process, "regular")
        expect([row["tool"] for row in plain_tools] == ["read"] * 3, "Baseline should read three files")
        expect(sum(int(row["result"]["content"][0]["text"].splitlines()[0]) for row in plain_tools) == 21,
               "Baseline read a wrong amount")
        expect(not any(row["function"]["name"] == "run_code" for row in replay.requests[0]["tools"]),
               "PTC unexpectedly enabled by default")

        for name in ["program", "denied", "cancelled"]:
            await rpc(process, "thread/start", threadId=name, ptc=True, **settings)
        approvals, _, program_tools = await run_case(process, "program")
        final = program_tools[-1]
        expect(final["tool"] == "run_code" and not final["isError"], f"run_code failed: {final}")
        expect(final["result"]["content"][0]["text"] == "sum=21", "Program returned a different sum")
        expect(len(approvals) == 3 and all(row["parentToolCallId"] == final["toolCallId"] for row in approvals),
               "Every script read should use the same outer call ID for permission")
        model_results = [row["content"] for row in replay.requests[5]["messages"] if row.get("role") == "tool"]
        expect(model_results == ["sum=21"], "A child tool result entered the model history")
        expect(all(row["parentToolCallId"] == final["toolCallId"] for row in program_tools[:-1]),
               "Child results lost their parent")
        regular, program = replay.requests[:4], replay.requests[4:6]
        print(f"Dependent reads: {len(regular)} → {len(program)} model requests; "
              f"{sum(replay.request_bytes[:4])} → {sum(replay.request_bytes[4:6])} HTTP request body bytes.")

        _, started, outcomes = await run_case(process, "denied")
        expect([row["input"]["path"] for row in started if row["tool"] in {"read", "write"}] ==
               ["first.txt"], "A denied child executed")
        expect(outcomes[-1]["result"]["content"][0]["text"] ==
               '[true,"Denied by fixture","Denied by fixture"]', "A denial interrupted the script")
        expect(not (root / "denied.txt").exists(), "Denied write created a file")
        print("Child denials were returned to JavaScript and no denied file was created.")

        await start_turn(process, "cancelled", "Cancel during write approval.", "pending")
        while (pending := await receive(process)).get("method") != "tool/permission":
            pass
        expect(pending["params"]["kind"] == "write", "Expected a pending nested write")
        await send(process, "turn/abort", "abort", threadId="cancelled")
        withdrawn = settled = False
        while True:
            message = await receive(process)
            params = message.get("params", {})
            if message.get("method") == "$/cancelRequest" and params["id"] == pending["id"]:
                withdrawn = True
            if message.get("method") == "turn/settled":
                settled = params["status"] == "aborted"
            if message.get("id") == "abort":
                break
        await send_record(process, {"jsonrpc": "2.0", "id": pending["id"], "result": {"decision": "allow"}})
        await rpc(process, "model/list")
        expect(withdrawn and settled and not (root / "cancelled.txt").exists(), "Abort did not withdraw the write")
        print("Aborting a waiting child withdrew its approval; a late approval could not write the file.")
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
    args = parser.parse_args()
    if args.trace and args.trace.exists():
        parser.error("Use a new trace path.")
    with ThreadingHTTPServer(("127.0.0.1", 0), Replay) as server, tempfile.TemporaryDirectory() as temp:
        server.requests = []
        server.request_bytes = []
        root = Path(temp)
        for name, content in {
            "first.txt": "6\nsecond.txt\n", "second.txt": "7\nthird.txt\n",
            "third.txt": "8\n\n", "private.txt": "Unapproved content",
        }.items():
            root.joinpath(name).write_text(content, encoding="utf-8")
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            asyncio.run(run(args.agent.resolve(), server, root, args.trace))
        finally:
            server.shutdown()
