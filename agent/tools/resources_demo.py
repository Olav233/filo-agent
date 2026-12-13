"""Replay queues, worker handoff, skills, MCP sharing, and 50 concurrent model turns."""

import argparse
import asyncio
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import statistics
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
import time

from context_demo import SUMMARY
from fake_core import expect, send, send_record
from model_layer_demo import ProviderReplay
from permission_demo import Core
from session_demo import child, initialize


class LocalServer(ThreadingHTTPServer):
    request_queue_size = 128


class ResourceReplay(ProviderReplay):
    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = data["messages"]
        last = messages[-1]
        text = last.get("content", "")
        self.server.requests.append(data)
        if last["role"] == "user" and text.startswith("bench"):
            with self.server.lock:
                self.server.active += 1
                self.server.peak = max(self.server.peak, self.server.active)
            try:
                time.sleep(.30)
                return self.respond({"content": "Bench complete."})
            finally:
                with self.server.lock:
                    self.server.active -= 1
        if last["role"] == "user" and "Create a handoff checkpoint" in text:
            return self.respond({"content": SUMMARY})
        actions = {
            "lead": ("run_worker", {"task": "fixture"}),
            "shared": ("mcp__shared__identity", {}),
            "isolated": ("mcp__fixture_browser__identity", {}),
            "ask": ("mcp__shared__ask", {}),
            "isolated ask": ("mcp__fixture_browser__ask", {}),
            "load skill": ("read", {"path": ".agents/skills/fixture/SKILL.md"}),
            "search": ("tool_search", {"query": "count 65"}),
            "invoke": ("mcp_invoke", {"name": "mcp__large__count_65", "arguments": {"count": "42"}}),
            "search new": ("tool_search", {"query": "new word"}),
        }
        visible = text.split("\n\n", 1)[0] if isinstance(text, str) else ""
        if last["role"] == "user" and visible in actions:
            name, args = actions[visible]
            return self.respond({"tool_calls": [{"index": 0, "id": "call-" + name,
                "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}, "tool_calls")
        self.respond({"content": "Fixture complete."})

    def respond(self, delta, stop="stop"):
        if self.server.single_slot is None:
            self.send_frames(delta, stop)
        else:
            with self.server.single_slot:
                self.send_frames(delta, stop)

    def send_frames(self, delta, stop):
        self.sse([
            {"choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"choices": [{"index": 0, "delta": {}, "finish_reason": stop}]},
        ], done=True)


async def turn(core, thread, text, behavior=None):
    params = {"threadId": thread, "input": [{"type": "text", "text": text}], "context": {"sections": {}}}
    if behavior:
        params["behavior"] = behavior
    await send(core.process, "turn/start", "turn-" + thread, **params)
    reply = await core.until(ident="turn-" + thread)
    expect("result" in reply, f"Could not submit input: {reply}")
    return reply["result"]["turnId"]


def result_text(message):
    return message["params"]["result"]["content"][0]["text"]


async def demo(core, root, server):
    model = {"provider": "fixture", "id": "scripted"}
    common = {"cwd": str(root), "model": model, "persist": False}
    await core.rpc("thread/start", threadId="lead", **common, hostTools=[{
        "name": "run_worker", "label": "Run an execution thread", "description": "Delegate a fixture task",
        "parameters": {"type": "object", "properties": {"task": {"type": "string"}}, "required": ["task"]},
        "promptSnippet": "Delegate fixture work", "promptGuidelines": ["Use the fixture input verbatim."],
        "readOnly": True, "sequential": False,
    }])
    turn_id = await turn(core, "lead", "lead")
    request = await core.until("hostTool/call", thread="lead")
    expect(request["params"]["args"] == {"task": "fixture"}, "Host call did not preserve arguments")
    user = next(entry["params"]["item"]["id"] for entry in core.timeline
                if entry.get("method") == "item/completed" and entry["params"]["item"]["kind"] == "user")
    expect(await turn(core, "lead", "discard me", "followUp") == turn_id, "Queued input had a new turn ID")
    removed = await core.rpc("queue/clear", threadId="lead")
    expect(removed["followUp"][0]["input"][0]["text"] == "discard me", "queue/clear lost the input")
    await turn(core, "lead", "follow up after the existing work", "followUp")
    await turn(core, "lead", "steer after the tool returns", "steer")
    await core.rpc("thread/start", threadId="worker", **common,
                   seed={"fromThread": "lead", "upToItem": user, "mode": "summary"})
    await turn(core, "worker", "worker job")
    await core.settle("worker")
    context = server.requests[-1]["messages"]
    expect(any("## Goal" in message.get("content", "") for message in context),
           "Worker did not inherit the handoff summary")
    await send_record(core.process, {"jsonrpc": "2.0", "id": request["id"], "result": {
        "content": [{"type": "text", "text": "Worker reported."}], "isError": False}})
    await core.settle("lead")
    sequence = [entry["params"]["item"]["input"][0]["text"] for entry in core.timeline
                if entry.get("method") == "item/completed" and entry["params"]["threadId"] == "lead"
                and entry["params"]["item"]["kind"] == "user"]
    expect(sequence == ["lead", "steer after the tool returns", "follow up after the existing work"],
           f"Unexpected input order: {sequence}")
    expect(sum(entry.get("method") == "turn/settled" and entry["params"]["threadId"] == "lead"
               for entry in core.timeline) == 1, "Lead settled before processing the queued inputs")
    print("Worker inherited a summary while the lead was waiting. Steer ran before followUp, then the lead settled once.")

    skill = root / ".agents/skills/fixture/SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("---\nname: fixture\ndescription: Test fixture skill usage.\n---\nDemo body.\n")
    items = await core.rpc("skill/list", cwd=str(root))
    expect(items[0]["name"] == "fixture", "Project skill was not listed")
    state = root / "mcp.log"
    here = Path(__file__).with_name("mcp_fixture.py").resolve()
    config = lambda mode: {"command": sys.executable, "args": [str(here), mode, str(state)]}
    for thread in ["one", "two"]:
        await core.rpc("thread/start", threadId=thread, **common, skills=[str(skill.parent)],
                       mcpServers={"shared": config("shared"), "fixture_browser": config("browser")})
    outcomes = {}
    for thread in ["one", "two"]:
        for prompt in ["shared", "isolated"]:
            await turn(core, thread, prompt)
            outcomes[thread, prompt] = result_text(await core.until("tool/completed", thread=thread))
            await core.settle(thread)
    expect(outcomes["one", "shared"] == outcomes["two", "shared"], "Identical shared config started another process")
    expect(outcomes["one", "isolated"].startswith("one:") and outcomes["two", "isolated"].startswith("two:")
           and outcomes["one", "isolated"].split(":")[1] != outcomes["two", "isolated"].split(":")[1],
           "Browser MCP processes did not isolate ownership")
    await turn(core, "one", "ask")
    request = await core.until("user/input", thread="one")
    expect(request["params"]["kind"] == "input", "MCP elicitation used the wrong input kind")
    await send_record(core.process, {"jsonrpc": "2.0", "id": request["id"], "result": {"value": "fixture label"}})
    expect(result_text(await core.until("tool/completed", thread="one")) == "fixture label", "MCP did not receive the value")
    await core.settle("one")
    await turn(core, "one", "load skill")
    expect("Demo body." in result_text(await core.until("tool/completed", thread="one")), "Skill body was not read")
    await core.settle("one")
    with sqlite3.connect(root / "data/index.sqlite") as db:
        expect(db.execute("select count from skill_reads").fetchone() == (1,), "Skill read was not counted")
    await turn(core, "two", "isolated ask")
    pending = await core.until("user/input", thread="two")
    await send(core.process, "turn/abort", "abort-mcp", threadId="two")
    withdrawn = await core.until("$/cancelRequest")
    expect(withdrawn["params"]["id"] == pending["id"], "Cancelled MCP input was not withdrawn")
    await core.settle("two", "aborted")
    expect("result" in await core.until(ident="abort-mcp"), "MCP turn did not abort")
    await core.rpc("thread/close", threadId="one")
    await turn(core, "two", "shared")
    expect(result_text(await core.until("tool/completed", thread="two")) == outcomes["two", "shared"],
           "Closing one thread closed a shared server with another user")
    await core.settle("two")
    await core.rpc("thread/close", threadId="two")

    await core.rpc("thread/start", threadId="large", **common,mcpServers={"large":config("large")},
                   permissionKinds=["other"])
    await turn(core, "large", "search")
    result = result_text(await core.until("tool/completed", thread="large"))
    expect("mcp__large__count_65" in result, "Search did not find an on-demand tool")
    await core.settle("large")
    before = [tool["function"]["name"] for tool in server.requests[-1]["tools"]]
    expect("mcp__large__count_65" not in before and "mcp_invoke" in before, "Large catalog was declared directly")
    await turn(core, "large", "invoke")
    request = await core.until("tool/permission", thread="large")
    params = request["params"]
    expect(params["tool"] == "mcp__large__count_65" and params["kind"] == "other"
           and params["input"] == {"count": 42}, "MCP invocation skipped validation or permission")
    await core.decide(request, decision="allow")
    expect(result_text(await core.until("tool/completed", thread="large")) == "Count 42",
           "On-demand invocation did not validate and repair the integer")
    await core.settle("large")
    state.with_suffix(".changed").touch()
    await turn(core, "large", "search new")
    expect("mcp__large__new_word" in result_text(await core.until("tool/completed", thread="large")),
           "New MCP tool was not found via search")
    await core.settle("large")
    after = [tool["function"]["name"] for tool in server.requests[-1]["tools"]]
    expect(before == after, "Model tool declarations changed inside the window")
    await core.rpc("thread/close", threadId="large")
    pids = [int(line.split()[-1]) for line in state.read_text().splitlines()]
    for _ in range(100):
        survivors = []
        for pid in pids:
            try:
                os.kill(pid, 0)
                survivors.append(pid)
            except ProcessLookupError:
                pass
        if not survivors:
            break
        await asyncio.sleep(.02)
    else:
        raise ValueError(f"MCP worker processes survived the last thread: {survivors}")
    print("MCP shared one process, isolated browser owners, got user input, and kept declarations stable across inventory changes.")
    print("Skills used an indexed read count. Cancelling MCP input withdrew the request. All MCP fixtures exited.")


def rss_kib(pid):
    return int(subprocess.check_output(["ps", "-o", "rss=", "-p", str(pid)]).strip())


async def benchmark(core, root, server, count):
    baseline = rss_kib(core.process.pid)
    latency = []
    threads = [f"bench-{i:02}" for i in range(count)]
    for thread in threads:
        start = time.perf_counter()
        await core.rpc("thread/start", threadId=thread, cwd=str(root), persist=False, tools=[],
                       model={"provider": "fixture", "id": "scripted"})
        latency.append((time.perf_counter() - start) * 1000)
    idle = rss_kib(core.process.pid)
    start = time.perf_counter()
    for thread in threads:
        await send(core.process, "turn/start", "run-" + thread, threadId=thread,
                   context={"sections": {}}, input=[{"type": "text", "text": thread}])
    seen = set()
    while len(seen) < count:
        result = (await core.until("turn/settled"))["params"]
        expect(result["status"] == "done", f"Concurrent thread failed: {result}")
        seen.add(result["threadId"])
    elapsed = time.perf_counter() - start
    p95 = sorted(latency)[max(0, int(.95 * count + .9999) - 1)]
    print(json.dumps({"threads": count, "baselineKiB": baseline, "idleKiB": idle,
                      "deltaKiBPerThread": round((idle-baseline)/count, 1),
                      "openMedianMs": round(statistics.median(latency), 3), "openP95Ms": round(p95, 3),
                      "openMaxMs": round(max(latency), 3), "peakRequests": server.peak,
                      "allDoneSeconds": round(elapsed, 3)}))
    for thread in threads:
        await core.rpc("thread/close", threadId=thread)


async def run(options, root, server):
    env = os.environ.copy()
    env.pop("FILO_RPC_TRACE", None)
    if options.trace:
        env["FILO_RPC_TRACE"] = str(options.trace.resolve())
    async with child([str(options.agent.resolve())], root, env) as process:
        await initialize(process, root, f"http://127.0.0.1:{server.server_port}/v1")
        core = Core(process)
        if options.benchmark:
            await benchmark(core, root, server, options.benchmark)
        else:
            await demo(core, root, server)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("agent", type=Path)
    parser.add_argument("--trace", type=Path)
    parser.add_argument("--benchmark", type=int)
    options = parser.parse_args()
    with LocalServer(("127.0.0.1", 0), ResourceReplay) as server, TemporaryDirectory() as directory:
        server.requests, server.active, server.peak = [], 0, 0
        server.lock = threading.Lock()
        server.single_slot = None if options.benchmark else threading.Semaphore(1)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            asyncio.run(run(options, Path(directory), server))
        finally:
            server.shutdown()
