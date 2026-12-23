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
BATCH_FILES = ("left.txt", "right.txt")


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
            self.server.summarizing.set()
            if self.server.overflows:
                self.server.overflows -= 1
                return self.problem(400, "context_length_exceeded")
            if not self.server.release.wait(3):
                return self.problem(500, "fixture_timeout")
            if self.server.abort_summary:
                return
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
        # A summary segment also starts with the earlier user input, but has no tools.
        if request.get("tools") and last["role"] == "user" and text.startswith("Read batch "):
            delta = {"tool_calls": [
                {"index": i, "id": f"read-{i}", "type": "function",
                 "function": {"name": "read", "arguments": json.dumps({"path": name})}}
                for i, name in enumerate(BATCH_FILES)
            ]}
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


async def check_retention(process, root, server, selected):
    # The fixed model reply omits every user constraint. Check the next real request too.
    name = "evidence"
    started, _ = await exchange(process, "thread/start", threadId=name, cwd=str(root),
                                model=selected, tools=[], compaction={"mode": "blocking"})
    journal = root / "sessions" / started["sessionRef"]
    required = ["只分析，不要修改 Rust 源码。", "决定用 Markdown 保存项目事实。", "验收标准是 HAZEL-73 和 417。"]
    for value in [*required, "继续。", "再解释一下。", "## 示例要求\n举个例子。"]:
        await exchange(process, "thread/append", threadId=name, input=[{"type": "text", "text": value}])
    await turn(process, "Review the requirements.", thread=name)
    await turn(process, "Check the inputs.", thread=name)
    for count in (1, 2):
        events = await turn(process, f"Log {count}. " + "log " * 7550, thread=name)
        messages = server.log[-1]["messages"]
        rows = records(journal)
        checkpoints = [row for row in rows if row["type"] == "compaction"]
        expect(len(checkpoints) == count, f"Expected one new checkpoint per log: {checkpoint_events(events)}")
        saved = checkpoints[-1]
        visible = json.dumps(messages, ensure_ascii=False)
        expect(all(text in saved["summary"] and text in visible for text in required),
               "An original constraint was lost")
        sources = {row["id"] for row in rows if row.get("message", {}).get("role") == "user"
                   and any(text in json.dumps(row, ensure_ascii=False) for text in required)}
        expect(len(sources) == 3 and sources <= set(saved["details"]["filoSourceIds"]),
               "A source reference no longer points to the original user message")
        print(f"Checkpoint {count}: all three original requirements reached the next request.")
    await exchange(process, "thread/close", threadId=name)


async def check_summary_overflow(process, root, server, selected):
    for failures in (0, 2, 3):
        name = f"overflow-{failures}"
        started, _ = await exchange(process, "thread/start", threadId=name, cwd=str(root),
                                    model=selected, tools=[])
        await exchange(process, "thread/configure", threadId=name, autoCompaction=False)
        journal = root / "sessions" / started["sessionRef"]
        inputs = [f"Must keep marker {i}.\n" + "log " * 1950 for i in range(4)]
        for value in inputs:
            await turn(process, value, thread=name)
        original = records(journal)
        assistants = [r["id"] for r in original if r.get("message", {}).get("role") == "assistant"]
        expect(len(assistants) == 4 and not any(r["type"] == "compaction" for r in original),
               "Expected four uncompressed replies before enabling the threshold")
        await exchange(process, "thread/configure", threadId=name, autoCompaction=True)
        server.overflows = failures
        start = len(server.log)
        events = checkpoint_events(await turn(process, "Continue here.", thread=name))
        requests = [r["messages"] for r in server.log[start:]]
        summaries, main = requests[:-1], requests[-1]
        expect([m for m, _ in events] == ["compaction/started", "compaction/completed"]
               and len(summaries) == min(failures + 1, 3) and not server.overflows,
               "Expected a single operation with progressively shorter retries")
        for index, messages in enumerate(summaries):
            expect(messages[-1]["content"].startswith("Create a handoff checkpoint")
                   and [m["content"] for m in messages[:-1] if m["role"] == "user"] == inputs[:4-index]
                   and sum(m["role"] == "assistant" for m in messages) == 3-index,
                   "Summary did not shrink by exactly one complete group")
        rows = records(journal)
        saved = [r for r in rows if r["type"] == "compaction"]
        expect(rows[:len(original)] == original and not any(r["type"] == "context_edit" for r in rows),
               "Retry changed source records or wrote an edit")
        if failures == 3:
            expect(not saved and events[-1][1]["error"]["code"] == "context_overflow"
                   and [m["content"] for m in main if m["role"] == "user"] == inputs + ["Continue here."],
                   "Exhausting valid cuts must leave the original history intact")
        else:
            checkpoint, = saved
            metrics = checkpoint["details"]["filoMetrics"]
            expect(checkpoint["firstKeptEntryId"] == assistants[-1-failures]
                   and metrics["summaryRequests"] == failures + 1 and metrics["usageReports"] == 1
                   and len(checkpoint["details"]["filoSourceIds"]) == 4-failures
                   and [m["content"] for m in main if m["role"] == "user"][1:]
                   == inputs[4-failures:] + ["Continue here."]
                   and sum(m["role"] == "assistant" for m in main) == failures + 1,
                   "Committed scope, evidence, usage or retained group did not match the final request")
        await exchange(process, "thread/close", threadId=name)
    print("Automatic checkpoint: one request, two shrinking retries, and no commit after exhausted cuts.")


async def check_abort(process, root, server, selected):
    name = "abort-summary"
    opened, _ = await exchange(process, "thread/start", threadId=name, cwd=str(root), model=selected, tools=[])
    journal = root / "sessions" / opened["sessionRef"]
    await turn(process, "Keep all records.", thread=name)
    await turn(process, "Review the previous answer.", thread=name)
    server.summarizing.clear()
    server.release.clear()
    server.abort_summary = True
    try:
        await exchange(process, "turn/start", threadId=name,
                       input=[{"type": "text", "text": "Long input. " + "word " * 6350}], context={"sections": {}})
        expect(await asyncio.to_thread(server.summarizing.wait, 2), "No summary to cancel")
        _, events = await asyncio.wait_for(exchange(process, "turn/abort", threadId=name), 2)
        finished = checkpoint_events(events)
        expect(finished[-1][0] == "compaction/completed" and finished[-1][1]["error"]["code"] == "aborted"
               and any(e.get("method") == "turn/settled" and e["params"]["status"] == "aborted" for e in events),
               "Cancellation did not complete before the abort response")
        expect(not any(r["type"] in ("context_edit", "compaction") for r in records(journal)),
               "Cancelled job changed history")
    finally:
        server.release.set()
    await exchange(process, "thread/configure", threadId=name, autoCompaction=False)
    expect(not checkpoint_events(await turn(process, "Continue.", thread=name)), "Automatic opt-out ignored")
    server.abort_summary = False
    result, _ = await exchange(process, "thread/compact", threadId=name)
    expect(result["compacted"], "Manual compaction was disabled by autoCompaction=false")
    await exchange(process, "thread/close", threadId=name)
    print("Abort preserved the journal. Automatic opt-out and manual compaction verified.")


async def check_large_batch(process, root, server, selected):
    """Exercise paired source labels across a real checkpoint with a scripted summary."""
    server.release.set()
    options = dict(tools=["read"], permissionKinds=[], compaction={"mode": "blocking"})
    opened, _ = await exchange(process, "thread/start", threadId="demo", cwd=str(root),
                               model=selected, **options)
    raw = []
    for number in range(10):
        for name in BATCH_FILES:
            body = f"revision {number} {name}\n" + ("x" * 32768)
            (root / name).write_text(body)
            raw.append(body)
        events = await turn(process, f"Read batch {number}.")
        latest = [m["content"] for m in server.log[-1]["messages"] if m["role"] == "tool"]
        expect(latest[-2:] == [f"[{name}]\n{body}" for name, body in zip(BATCH_FILES, raw[-2:])],
               "File source, order or text changed across a checkpoint")
        checkpoints = checkpoint_events(events)
        if checkpoints:
            expect(checkpoints[0][1]["reason"] == "threshold" and
                   checkpoints[-1][0] == "compaction/completed" and "error" not in checkpoints[-1][1],
                   "Batch did not reach a successful automatic checkpoint")
            break
    else:
        raise ValueError("Long-context batch never triggered compression")
    before = server.log[-1]["messages"]
    expect(any("Summary of earlier conversation:" in (m.get("content") or "") for m in before),
           "Missing checkpoint in retained history")
    await exchange(process, "thread/close", threadId="demo")
    ref = opened["sessionRef"]
    saved = [r["message"]["content"][0]["text"] for r in records(root / "sessions" / ref)
             if r.get("message", {}).get("role") == "toolResult"]
    expect(saved == raw, "Source labels leaked into the original journal")
    await exchange(process, "thread/resume", threadId="demo", sessionRef=ref, **options)
    await turn(process, "Verify the retained batch.")
    equal_prefix(before, server.log[-1]["messages"])
    print(f"131072-token window: {len(saved)} raw reads, one automatic checkpoint. "
          f"Peak request estimate {max(input_estimate(r['messages']) for r in server.log)}, "
          f"retained {input_estimate(before)}. Labels and prefix verified on resume.")


async def run(agent, root, server, trace, pi, large_batch=False):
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
            "models": [{"id": "scripted", "name": "Replay", "contextWindow": 131_072 if large_batch else 10_000,
                        "maxTokens": 1_000, "input": ["text"], "cost": {}, "thinkingLevelMap": {}}],
        }])
        selected = {"provider": "fixture", "id": "scripted"}
        if large_batch:
            return await check_large_batch(process, root, server, selected)
        opened, _ = await exchange(process, "thread/start", threadId="demo", cwd=str(root),
                                   model=selected, tools=["session_history"])
        ref = opened["sessionRef"]
        journal = root / "sessions" / ref
        for number in range(12):
            pending = asyncio.create_task(turn(process, f"older-{number} " + "abcdef " * 850,
                                               "alpha" if number == 0 else "beta"))
            while not pending.done() and not server.summarizing.is_set():
                await asyncio.sleep(0.01)
            if server.summarizing.is_set():
                held = len(server.log)
                await asyncio.sleep(0.1)
                expect(not pending.done() and len(server.log) == held, "Main request raced the held summary")
                expect(not any(r["type"] == "compaction" for r in records(journal)), "Premature commit")
                server.release.set()
            events = await pending
            if number == 1:
                equal_prefix(server.log[0]["messages"], server.log[1]["messages"])
                expect("beta" in server.log[1]["messages"][-1]["content"], "Changed context was not appended")
                await exchange(process, "thread/configure", threadId="demo", tools=["session_history", "read"])
            events = checkpoint_events(events)
            if events:
                expect([m for m, _ in events] == ["compaction/started", "compaction/completed"]
                       and all(e["mode"] == "blocking" and "error" not in e for _, e in events),
                       "Expected a synchronous checkpoint")
                break
        else:
            raise ValueError("No threshold-triggered summary")
        full = server.log[-1]
        expect(len(full["tools"]) == 1, "Tool declarations were changed in the middle of a turn")
        expect("Summary of earlier conversation:" in json.dumps(full["messages"])
               and f"older-{number} " in json.dumps(full["messages"]), "Missing summary or recent input")
        await turn(process, "After releasing the summary.", "beta")
        compacted = server.log[-1]
        messages = compacted["messages"]
        body = json.dumps(messages)
        expect("After releasing the summary." in body and "Summary of earlier conversation:" in body,
               "A message after summarization disappeared")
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
        print(f"Synchronous replay: {input_estimate(full['messages'])} estimated input tokens after the checkpoint.")
        print(f"Foreground turn waited for checkpoint. Raw lookup returned entry {found.split()[0]}.")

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
                       model=selected, tools=["session_history"], compaction={"mode": "background"})
        await turn(process, "Start of automatic threshold test.", thread="automatic")
        early = await turn(process, "Long input. " + "word " * 4700, thread="automatic")
        expect(not checkpoint_events(early), "The trim threshold started a summary")
        log_start = len(server.log)
        events = checkpoint_events(await turn(process, "Continue. " + "word " * 1700, thread="automatic"))
        expect([method for method, _ in events] == ["compaction/started", "compaction/completed"]
               and events[0][1]["mode"] == "blocking"
               and events[0][1]["reason"] == "threshold", "Blocking threshold mode did not wait")
        expect(server.log[log_start]["messages"][-1]["content"].startswith("Create a handoff checkpoint"),
               "A blocking turn requested its answer before the summary")
        print("Automatic blocking mode sent the summary request before the foreground answer.")
        await check_summary_overflow(process, root, server, selected)

        await exchange(process, "thread/start", threadId="hard-fallback", cwd=str(root),
                       model=selected, tools=["session_history"])
        await turn(process, "Do not publish. " + "test " * 1800, thread="hard-fallback")
        await turn(process, "Check the record.", thread="hard-fallback")
        server.malformed = True
        events = checkpoint_events(await turn(process, "Cross the hard limit. " + "test " * 5600, thread="hard-fallback"))
        server.malformed = False
        expect(any(method == "compaction/completed" and params.get("error")
                   for method, params in events), "Fallback did not report the failed summary")
        expect(any("Earlier records are available" in message.get("content", "")
                   and "Do not publish." in message.get("content", "")
                   for message in server.log[-1]["messages"]), "Hard limit did not use the temporary projection")
        print("The hard-limit fallback answered with the recent raw context after a failed summary.")

        await check_retention(process, root, server, selected)
        await check_abort(process, root, server, selected)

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
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--pi", type=Path)
    modes.add_argument("--large-batch", action="store_true")
    options = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", 0), ContextReplay) as server, TemporaryDirectory() as directory:
        server.log = []
        server.release = threading.Event()
        server.summarizing = threading.Event()
        server.abort_summary = False
        server.malformed = False
        server.overflows = 0
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            asyncio.run(run(options.agent.resolve(), Path(directory), server, options.trace, options.pi,
                            options.large_batch))
        finally:
            server.release.set()
            server.shutdown()
