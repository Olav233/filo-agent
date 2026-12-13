"""Exercise session context compression through the agent and a local model replay."""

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
from session_demo import child, next_pi, records


HEADINGS = (
    "Goal", "Constraints & Preferences", "Completed Work", "Current State",
    "Blockers", "Key Decisions", "Pending User Asks", "Critical Context & Relevant Files",
)
SUMMARY = "\n\n".join(f"## {section}\nFixture checkpoint." for section in HEADINGS)


def input_estimate(messages):
    return sum((len(json.dumps(message, ensure_ascii=False).encode()) + 3) // 4 for message in messages)


class ContextReplay(ProviderReplay):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.log.append(request)
        messages = request["messages"]
        last = messages[-1]
        text = last.get("content", "")
        if "Create a handoff checkpoint" in text:
            if not self.server.release.wait(3):
                return self.problem(500, "fixture_timeout")
            output = "Malformed checkpoint." if self.server.malformed else SUMMARY
        else:
            output = "Fixture response."
        delta = {"content": output}
        finish = "stop"
        if last["role"] == "user" and text == "Find the first raw message.":
            delta = {"tool_calls": [{
                "index": 0, "id": "find-raw", "type": "function",
                "function": {"name": "session_history", "arguments": json.dumps({"query": "older-0"})},
            }]}
            finish = "tool_calls"
        tokens = input_estimate(messages)
        self.sse([
            {"choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
            {"choices": [], "usage": {"prompt_tokens": tokens, "completion_tokens": 12,
                "total_tokens": tokens + 12, "prompt_tokens_details": {"cached_tokens": tokens // 2}}},
        ], done=True)


async def exchange(process, method, **params):
    await send(process, method, method, **params)
    events = []
    while (message := await receive(process)).get("id") != method:
        events.append(message)
    expect("result" in message, f"{method}: {message}")
    return message["result"], events


async def turn(process, text, role="alpha", thread="demo"):
    await exchange(process, "turn/start", threadId=thread,
                   input=[{"type": "text", "text": text}], context={"sections": {"role": role}})
    events = []
    while (message := await receive(process)).get("method") != "turn/settled":
        events.append(message)
    expect(message["params"]["status"] == "done", f"Unexpected turn outcome: {message}")
    return events


def checkpoint_events(events):
    return [(entry["method"], entry["params"]) for entry in events
            if entry.get("method", "").startswith("compaction/")]


def equal_prefix(before, after):
    left = json.dumps(before, ensure_ascii=False, separators=(",", ":")).encode()
    right = json.dumps(after[:len(before)], ensure_ascii=False, separators=(",", ":")).encode()
    differing = next((index for index, (a, b) in enumerate(zip(left, right)) if a != b), min(len(left), len(right)))
    expect(left == right, f"Cached message prefix differs at byte {differing}")


async def run(agent, root, server, trace, pi):
    env = os.environ.copy()
    env.pop("FILO_RPC_TRACE", None)
    if trace:
        env["FILO_RPC_TRACE"] = str(trace.resolve())
    async with child([str(agent)], root, env) as process:
        await exchange(process, "initialize", protocolVersion="context-demo", client={},
                       dataDir=str(root / "data"), sessionsDir=str(root / "sessions"))
        await exchange(process, "providers/set", providers=[{
            "id": "fixture", "api": "openai-completions", "token": "fixture-token", "headers": {},
            "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
            "models": [{"id": "scripted", "name": "Replay", "contextWindow": 10_000,
                        "maxTokens": 1_000, "input": ["text"], "cost": {}, "thinkingLevelMap": {}}],
        }])
        selected = {"provider": "fixture", "id": "scripted"}
        opened, _ = await exchange(process, "thread/start", threadId="demo", cwd=str(root),
                                   model=selected, tools=["session_history"])
        ref = opened["sessionRef"]
        journal = root / "sessions" / ref
        for number in range(12):
            events = await turn(process, f"older-{number} " + "abcdef " * 850, "alpha" if number == 0 else "beta")
            if number == 1:
                equal_prefix(server.log[0]["messages"], server.log[1]["messages"])
                expect("beta" in server.log[1]["messages"][-1]["content"], "Changed context was not appended")
                await exchange(process, "thread/configure", threadId="demo", tools=["session_history", "read"])
            events = checkpoint_events(events)
            if events:
                expect(events[0][0] == "compaction/started" and events[0][1]["mode"] == "background", "Missing background start")
                break
        else:
            raise ValueError("No threshold-triggered summary")
        full = next(request for request in reversed(server.log)
                    if request["messages"][-1]["content"].startswith(f"older-{number} "))
        expect(len(full["tools"]) == 1, "Tool declarations were changed in the middle of a window")
        events = await turn(process, "Written while the summary is running.", "beta")
        expect(not checkpoint_events(events), "A foreground turn waited for the held background summary")
        expect(not any(entry["type"] == "compaction" for entry in records(journal)), "Summary applied before it finished")
        server.release.set()
        for _ in range(10):
            await asyncio.sleep(0.06)
            events = await turn(process, "After releasing the summary.", "beta")
            if any(method == "compaction/completed" and "error" not in params
                   for method, params in checkpoint_events(events)):
                break
        else:
            raise ValueError("Background checkpoint was never applied")
        compacted = server.log[-1]
        messages = compacted["messages"]
        body = json.dumps(messages)
        expect("Written while the summary is running." in body and "Summary of earlier conversation:" in body,
               "A message added during summarization disappeared")
        expect(len(compacted["tools"]) == 2, "Queued tools were not applied after compaction")
        expect("older-0 abcdef abcdef" not in body, "Old raw text was still visible to the model")

        events = await turn(process, "Find the first raw message.", "beta")
        found = next(event["params"]["result"]["content"][0]["text"] for event in events
                     if event.get("method") == "tool/completed" and event["params"]["tool"] == "session_history")
        expect("older-0" in found, "The raw lookup did not find the compressed message")
        raw, _ = await exchange(process, "thread/read", sessionRef=ref, includeItems=True)
        expect("older-0 abcdef" in json.dumps(raw), "Raw JSONL content is missing after compaction")
        stats, _ = await exchange(process, "thread/stats", threadId="demo")
        expect(stats["cache"]["hitRate"] > 0, "Cache usage was not accumulated")
        print(f"Background replay: before {input_estimate(full['messages'])}, after {input_estimate(messages)} estimated input tokens.")
        print(f"Foreground turn continued during summary. Raw lookup returned entry {found.split()[0]}.")

        await exchange(process, "thread/configure", threadId="demo", compaction={"mode": "blocking"})
        result, events = await exchange(process, "thread/compact", threadId="demo", instructions="Keep exact fixture facts.")
        expect(result["compacted"] and [method for method, _ in checkpoint_events(events)]
               == ["compaction/started", "compaction/completed"], "Missing manual blocking checkpoint")
        original_count = sum(entry["type"] == "compaction" for entry in records(journal))
        server.malformed = True
        result, events = await exchange(process, "thread/compact", threadId="demo")
        expect(not result["compacted"] and checkpoint_events(events)[-1][1].get("error")
               and sum(entry["type"] == "compaction" for entry in records(journal)) == original_count,
               "An invalid summary replaced the context")
        server.malformed = False
        print("Blocking compaction succeeded. A malformed summary retried and did not replace the checkpoint.")

        item = raw["items"][0]["id"]
        seeded, _ = await exchange(process, "thread/start", threadId="handoff", cwd=str(root),
                                   model=selected, seed={"fromThread": "demo", "upToItem": item, "mode": "summary"})
        handoff = records(root / "sessions" / seeded["sessionRef"])[1]
        expect(handoff["type"] == "branch_summary" and "## Goal" in handoff["summary"], "Missing hidden handoff summary")
        print("Summary seed generated a hidden branch checkpoint.")

        await exchange(process, "thread/start", threadId="automatic", cwd=str(root),
                       model=selected, tools=["session_history"], compaction={"mode": "blocking"})
        await turn(process, "Start of automatic threshold test.", thread="automatic")
        log_start = len(server.log)
        events = checkpoint_events(await turn(process, "Long input. " + "word " * 4700, thread="automatic"))
        expect([method for method, _ in events] == ["compaction/started", "compaction/completed"]
               and events[0][1]["mode"] == "blocking"
               and events[0][1]["reason"] == "threshold", "Blocking threshold mode did not wait")
        expect(server.log[log_start]["messages"][-1]["content"].startswith("Create a handoff checkpoint"),
               "A blocking turn requested its answer before the summary")
        print("Automatic blocking mode sent the summary request before the foreground answer.")

        await exchange(process, "thread/start", threadId="hard-fallback", cwd=str(root),
                       model=selected, tools=["session_history"])
        await turn(process, "Recent preserved facts. " + "test " * 1800, thread="hard-fallback")
        server.malformed = True
        events = checkpoint_events(await turn(process, "Cross the hard limit. " + "test " * 5600, thread="hard-fallback"))
        server.malformed = False
        expect(any(method == "compaction/completed" and params.get("error")
                   for method, params in events), "Fallback did not report the failed summary")
        expect(any("Earlier records are available" in message.get("content", "")
                   for message in server.log[-1]["messages"]), "Hard limit did not use the temporary projection")
        print("The hard-limit fallback answered with the recent raw context after a failed summary.")

        if pi:
            await turn(process, "Compare the projected contexts.", "beta")
            request = server.log[-1]
            await exchange(process, "thread/close", threadId="demo")
            await compare_pi(pi, root, journal, request, server.server_port)


async def compare_pi(pi, root, journal, request, port):
    profile = root / "pi-profile"
    profile.mkdir()
    (profile / "models.json").write_text(json.dumps({"providers": {"fixture": {
        "api": "openai-completions", "apiKey": "fixture-token",
        "baseUrl": f"http://127.0.0.1:{port}/v1",
        "models": [{"id": "scripted", "name": "Replay", "contextWindow": 10_000,
                    "maxTokens": 1_000, "input": ["text"]}],
    }}}))
    env = dict(os.environ, PI_CODING_AGENT_DIR=str(profile), PI_OFFLINE="1",
               PI_CODING_AGENT_SESSION_DIR=str(root / "sessions"))
    env.pop("PI_CODING_AGENT_SESSION_PATH", None)
    args = [str(pi), "--mode", "rpc", "--session", str(journal), "--model", "fixture/scripted",
            "--no-extensions", "--no-context-files", "--no-skills", "--no-prompt-templates",
            "--no-themes", "--offline"]
    async with child(args, root, env) as process:
        await send_record(process, {"type": "get_messages", "id": "context"})
        while (reply := await next_pi(process)).get("id") != "context":
            pass
    expect(reply.get("success"), f"Pi failed to project the saved journal: {reply}")
    def plain(message):
        content = message.get("content", "")
        return content if isinstance(content, str) else "\n\n".join(
            block["text"] for block in content if block.get("type") == "text")
    pi_flow = []
    for message in reply["data"]["messages"]:
        if message["role"] == "compactionSummary":
            pi_flow.append(("summary", message["summary"]))
        elif message["role"] == "user":
            pi_flow.append(("user", plain(message)))
    filo_flow = []
    for message in request["messages"]:
        if message["role"] == "user":
            text = plain(message).split("\n\n<filo-context-update>")[0]
            if text.startswith("Summary of earlier conversation:\n"):
                filo_flow.append(("summary", text.removeprefix("Summary of earlier conversation:\n")))
            else:
                filo_flow.append(("user", text))
    expect(pi_flow == filo_flow, f"Pi and Filo disagree on checkpoint or retained inputs: roles {[(role, len(text)) for role, text in pi_flow]} vs {[(role, len(text)) for role, text in filo_flow]}")
    print(f"Installed Pi get_messages matches Filo's checkpoint and {len(pi_flow) - 1} retained user messages.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("agent", type=Path)
    parser.add_argument("--trace", type=Path)
    parser.add_argument("--pi", type=Path)
    options = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", 0), ContextReplay) as server, TemporaryDirectory() as directory:
        server.log = []
        server.release = threading.Event()
        server.malformed = False
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            asyncio.run(run(options.agent.resolve(), Path(directory), server, options.trace, options.pi))
        finally:
            server.release.set()
            server.shutdown()
