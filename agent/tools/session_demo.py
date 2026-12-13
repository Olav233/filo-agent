"""Replay a durable Filo session, continue it in Pi, then reopen it in Filo."""

import argparse
import asyncio
from contextlib import asynccontextmanager
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import tempfile
import threading

from fake_core import expect, receive, send, send_record
from tool_loop_demo import ModelReplay, rpc, tool


class SessionReplay(ModelReplay):
    def plan(self, step):
        return {
            0: [tool("read", path="answer.txt")],
            1: [tool("edit", path="answer.txt", edits=[{"oldText": "before", "newText": "after"}])],
            2: [tool("bash", command='test "$(cat answer.txt)" = after && printf verified')],
        }.get(step, [])

    def finished(self, _step):
        return True


def records(path):
    return [json.loads(line) for line in path.read_text().splitlines() if line]


@asynccontextmanager
async def child(arguments, cwd, env):
    process = await asyncio.create_subprocess_exec(
        *arguments, cwd=cwd, env=env, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
    )
    try:
        yield process
    finally:
        process.stdin.close()
        try:
            await asyncio.wait_for(process.wait(), timeout=10)
        except TimeoutError:
            process.kill()
            await process.wait()
        expect(process.returncode == 0, f"{arguments[0]} exited with {process.returncode}")


async def initialize(process, root, endpoint):
    await rpc(process, "initialize", protocolVersion="session-demo", client={"name":"session-demo"},
              dataDir=str(root / "data"), sessionsDir=str(root / "sessions"))
    await rpc(process, "providers/set", providers=[{
        "id": "fixture", "api": "openai-completions", "baseUrl": endpoint,
        "token": "fixture-token", "headers": {},
        "models": [{"id": "scripted", "name": "Scripted session test", "contextWindow": 8192,
                    "maxTokens": 1024, "input": ["text"], "cost": {}, "thinkingLevelMap": {}}],
    }])


async def turn(agent, thread, text, hidden=None):
    context = {"sections": {"role": "A temporary session test."}}
    if hidden:
        context["hidden"] = hidden
    await send(agent, "turn/start", "turn", threadId=thread, context=context,
               input=[{"type": "text", "text": text}])
    started = await receive(agent)
    expect(started.get("id") == "turn" and "result" in started, f"Turn failed: {started}")
    tools = []
    while True:
        entry = await receive(agent)
        if entry.get("method") == "tool/completed":
            params = entry["params"]
            expect(not params["isError"], f"Tool failed: {params}")
            tools.append(params["tool"])
        if entry.get("method") == "turn/settled":
            expect(entry["params"]["status"] == "done", f"Unexpected turn status: {entry}")
            return tools


async def next_pi(process):
    line = await asyncio.wait_for(process.stdout.readline(), 15)
    expect(line, "Pi closed its RPC stream")
    return json.loads(line)


async def use_pi(options, work, root, path, endpoint):
    profile = root / "pi-profile"
    profile.mkdir()
    profile.joinpath("models.json").write_text(json.dumps({"providers": {"fixture": {
        "baseUrl": endpoint, "api": "openai-completions", "apiKey": "fixture-token",
        "models": [{"id": "scripted", "name": "Scripted session test", "contextWindow": 8192,
                    "maxTokens": 1024, "input": ["text"]}],
    }}}))
    env = dict(os.environ, PI_CODING_AGENT_DIR=str(profile), PI_OFFLINE="1",
               PI_CODING_AGENT_SESSION_DIR=str(root / "sessions"))
    env.pop("PI_CODING_AGENT_SESSION_PATH", None)
    args = [str(options.pi), "--mode", "rpc", "--session", str(path), "--model", "fixture/scripted",
            "--no-extensions", "--no-context-files", "--no-skills", "--no-prompt-templates", "--no-themes",
            "--offline"]
    async with child(args, work, env) as pi:
        await send_record(pi, {"type":"get_messages", "id":"read"})
        while (answer := await next_pi(pi)).get("id") != "read":
            pass
        expect(answer.get("success"), f"Pi could not read the session: {answer}")
        messages = answer["data"]["messages"]
        expect(any(message["role"] == "toolResult" and
                   message["content"][0]["text"] == "verified" for message in messages),
               "Pi did not restore the Filo tool result")

        await send_record(pi, {"type":"prompt", "message":"Continue this conversation in Pi.", "id":"pi-turn"})
        accepted = False
        while True:
            event = await next_pi(pi)
            if event.get("id") == "pi-turn":
                expect(event.get("success"), f"Pi prompt failed: {event}")
                accepted = True
            if event.get("type") == "agent_settled":
                expect(accepted, "Pi settled before accepting the continuation")
                break


async def run(options, server, root):
    endpoint = f"http://127.0.0.1:{server.server_port}/v1"
    work = root / "workspace"
    work.mkdir()
    work.joinpath("answer.txt").write_text("before\n")
    env = os.environ.copy()
    env.pop("FILO_RPC_TRACE", None)
    env.pop("FILO_DEBUG_PANIC_THREAD", None)
    if options.trace_dir:
        env["FILO_RPC_TRACE"] = str(options.trace_dir / "create.jsonl")
    async with child([str(options.agent)], work, env) as agent:
        await initialize(agent, root, endpoint)
        result = await rpc(agent, "thread/start", threadId="first", cwd=str(work), persist=True,
                           model={"provider":"fixture","id":"scripted"}, name="Session replay")
        reference = result["sessionRef"]
        path = root / "sessions" / reference
        expect(not path.exists(), "An empty thread wrote a session file")
        tools = await turn(agent, "first", "Change the file from before to after, then verify it.", "Fixture hidden note.")
        expect(tools == ["read", "edit", "bash"] and work.joinpath("answer.txt").read_text() == "after\n",
               "Expected actual read, edit, and command execution")
        data = records(path)
        expect(data[0]["version"] == 3 and data[0]["type"] == "session", "Invalid v3 session header")
        expect(all(newer["parentId"] == older["id"] for older, newer in zip(data[1:], data[2:])),
               "Saved entries did not form a single branch")
        locked = "try-second-writer"
        await send(agent, "thread/resume", locked, threadId=locked, sessionRef=reference)
        rejected = await receive(agent)
        expect(rejected.get("id") == locked and "error" in rejected, "Second writer opened the same session")
        await rpc(agent, "thread/close", threadId="first")
    print(f"Filo wrote {len(data)} JSONL records, including three real tool results.")

    before_pi = path.read_bytes()
    await use_pi(options, work, root, path, endpoint)
    expect(path.read_bytes().startswith(before_pi), "Pi changed earlier records")
    after_pi = records(path)
    expect(len(after_pi) > len(data), "Pi did not record the continuation")
    print(f"Pi --session restored the conversation and appended {len(after_pi) - len(data)} records.")

    if options.trace_dir:
        env["FILO_RPC_TRACE"] = str(options.trace_dir / "resume.jsonl")
    before_filo = path.read_bytes()
    async with child([str(options.agent)], work, env) as agent:
        await initialize(agent, root, endpoint)
        restored = await rpc(agent, "thread/read", sessionRef=reference, includeItems=True)
        expect(restored["name"] == "Session replay"
               and "Continue this conversation in Pi." in json.dumps(restored)
               and "Fixture hidden note." not in json.dumps(restored),
               "History view lost visible input or leaked hidden context")
        reply = await rpc(agent, "thread/resume", sessionRef=reference, threadId="restored")
        expect(reply["sessionRef"] == reference and reply["model"]["id"] == "scripted",
               "Resume changed the session reference or lost the model")
        await turn(agent, "restored", "Continue again in Filo.")
        await rpc(agent, "thread/close", threadId="restored")
    messages = server.requests[-1]["messages"]
    expect(any(message["role"] == "tool" and message["content"] == "verified" for message in messages),
           "Resumed request omitted the historical tool result")
    expect(any(message["role"] == "user" and "Continue this conversation in Pi." in message["content"]
               for message in messages), "Resumed request omitted the Pi continuation")
    expect(path.read_bytes().startswith(before_filo), "Filo modified the saved history")
    print(f"Restarted Filo resumed the same file and sent {len(messages)} messages, including Pi's continuation.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("agent", type=Path)
    parser.add_argument("--pi", type=Path, required=True)
    parser.add_argument("--trace-dir", type=Path)
    options = parser.parse_args()
    options.agent = options.agent.resolve()
    options.pi = options.pi.resolve()
    if options.trace_dir:
        options.trace_dir = options.trace_dir.resolve()
    with ThreadingHTTPServer(("127.0.0.1", 0), SessionReplay) as server, tempfile.TemporaryDirectory() as temporary:
        server.requests = []
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            asyncio.run(run(options, server, Path(temporary)))
        finally:
            server.shutdown()
