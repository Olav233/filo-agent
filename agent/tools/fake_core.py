"""Exercise the agent's stdio connection using a small fake core."""

import argparse
import asyncio
import json
import os
from pathlib import Path
import subprocess
import tempfile


def expect(condition, description):
    if not condition:
        raise ValueError(description)


async def send(process, method, request_id, **params):
    record = {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
    await send_record(process, record)


async def send_record(process, record):
    process.stdin.write((json.dumps(record) + "\n").encode())
    await process.stdin.drain()


async def receive(process):
    line = await asyncio.wait_for(process.stdout.readline(), timeout=5)
    expect(line, "Agent closed stdout before responding")
    record = json.loads(line)
    expect(isinstance(record, dict) and record.get("jsonrpc") == "2.0", "Invalid agent record")
    return record


async def cancel_scenario(process):
    await send(process, "thread/compact", "work", threadId="demo")
    permission = await receive(process)
    expect(permission.get("method") == "tool/permission", "Expected a permission request")
    permission_id = permission["id"]
    print("Agent → core   tool/permission. Core leaves it unanswered.")
    await send(process, "turn/abort", "abort", threadId="demo")

    results = [await receive(process) for _ in range(3)]
    responses = {record["id"]: record for record in results if "id" in record}
    notices = [record for record in results if "method" in record]
    expect(len(notices) == 1 and notices[0].get("method") == "$/cancelRequest",
           "Expected exactly one cancellation notification")
    expect(notices[0]["params"]["id"] == permission_id, "Cancellation ID did not match")
    expect(responses.get("abort", {}).get("result", False) is None, "Abort did not finish")
    expect(responses.get("work", {}).get("result") == {"cancelled": True}, "Waiter stayed active")
    print("Agent → core   $/cancelRequest. The pending permission was released.")

    await send_record(process, {"jsonrpc": "2.0", "id": permission_id, "result": {"decision": "allow"}})
    await send(process, "model/list", "after-cancel")
    expect(await receive(process) == {"jsonrpc": "2.0", "id": "after-cancel", "result": []},
           "Late response interfered with the next request")
    print("Late allow ignored. The next request completed.")


async def open_thread(process, thread, cwd):
    key = f"open-{thread}"
    await send(process, "thread/start", key, threadId=thread, cwd=str(cwd), persist=False)
    reply = await receive(process)
    expect(reply.get("id") == key and reply.get("result", {}).get("threadId") == thread,
           "Thread did not open")


async def close_thread(process, thread):
    key = f"close-{thread}"
    await send(process, "thread/close", key, threadId=thread)
    reply = await receive(process)
    expect(reply.get("id") == key and "result" in reply, "Thread did not close")


async def start_turn(process, thread, text, name):
    await send(process, "turn/start", name, threadId=thread,
               input=[{"type": "text", "text": text}], context={"sections": {}})


def rss_mib(pid):
    sample = subprocess.check_output(["ps", "-o", "rss=", "-p", str(pid)], text=True, timeout=5)
    return int(sample.strip()) / 1024


async def threads_scenario(process, folder, measure_rss):
    if measure_rss:
        before = rss_mib(process.pid)
        idle_ids = [f"idle-{index}" for index in range(100)]
        for thread in idle_ids:
            await open_thread(process, thread, folder)
        after = rss_mib(process.pid)
        print(f"Resident memory for PID {process.pid}: {before:.2f} MiB before, "
              f"{after:.2f} MiB with 100 idle threads ({after - before:+.2f} MiB).")
        for thread in idle_ids:
            await close_thread(process, thread)

    for thread in ("a", "b", "fault"):
        await open_thread(process, thread, folder)
    inputs = {"a": "A is running. " * 8, "b": "B is running. " * 8}
    for thread, text in inputs.items():
        await start_turn(process, thread, text, f"run-{thread}")
    started = set()
    done = set()
    echoed = {thread: "" for thread in inputs}
    async with asyncio.timeout(5):
        while len(done) < len(inputs):
            message = await receive(process)
            expect("error" not in message, "Echo request failed")
            method = message.get("method")
            params = message.get("params", {})
            thread = params.get("threadId")
            if method == "turn/started":
                started.add(thread)
                print(f"Agent → core   turn/started ({thread})")
            elif method == "item/delta":
                echoed[thread] += params["text"]
            elif method == "turn/settled":
                expect(started == inputs.keys() and params.get("status") == "done",
                       "Both turns must run before either settles")
                done.add(thread)
                print(f"Agent → core   turn/settled ({thread}, done)")
    expect(echoed == inputs, "Echo output crossed thread boundaries or lost text")

    await start_turn(process, "b", "B survives the injected fault. " * 6, "survivor")
    await start_turn(process, "fault", "Fault test", "panic")
    exited = False
    survived = False
    async with asyncio.timeout(5):
        while not (exited and survived):
            message = await receive(process)
            expect("error" not in message, "Fault scenario could not start")
            params = message.get("params", {})
            if message.get("method") == "thread/exited":
                expect(params.get("threadId") == "fault", "The wrong thread exited")
                exited = True
                print("Agent → core   thread/exited (fault)")
            if message.get("method") == "turn/settled":
                expect(params.get("threadId") == "b" and params.get("status") == "done",
                       "The surviving thread did not finish")
                survived = True
                print("Agent → core   turn/settled (b, done after fault)")
    for thread in ("a", "b"):
        await close_thread(process, thread)


async def run(agent, scenario, trace, measure_rss):
    if trace is not None and trace.exists():
        raise FileExistsError("Use an unused path for the trace file")
    with tempfile.TemporaryDirectory(prefix="filo-fake-core-") as root:
        folder = Path(root)
        env = os.environ.copy()
        env.pop("FILO_RPC_TRACE", None)
        env.pop("FILO_DEBUG_PANIC_THREAD", None)
        if scenario == "threads":
            env["FILO_DEBUG_PANIC_THREAD"] = "fault"
        if trace is not None:
            env["FILO_RPC_TRACE"] = str(trace.resolve())
        process = await asyncio.create_subprocess_exec(
            str(agent.resolve()), stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, cwd=folder, env=env,
        )
        try:
            await send(process, "initialize", "handshake", protocolVersion="fixture-version",
                       client={"name": "fake-core"}, dataDir=str(folder / "data"),
                       sessionsDir=str(folder / "sessions"))
            reply = await receive(process)
            expect(reply.get("id") == "handshake" and reply.get("result", {}).get("agent") == "filo-agent",
                   "Handshake did not return a matching success response")
            print("Core ↔ agent   initialize completed.")
            if scenario == "cancel":
                await cancel_scenario(process)
            elif scenario == "threads":
                await threads_scenario(process, folder, measure_rss)
            process.stdin.close()
            expect(await asyncio.wait_for(process.wait(), timeout=5) == 0, "Agent exited with an error")
            if trace is not None:
                expect(trace.is_file(), "Trace file was not created. Use a debug build and an unused path.")
        finally:
            if not process.stdin.is_closing():
                process.stdin.close()
            if process.returncode is None:
                process.kill()
                await process.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--agent", type=Path, help="Path to the executable")
    parser.add_argument("--scenario", choices=("handshake", "cancel", "threads"), default="handshake")
    parser.add_argument("--trace", type=Path, help="Unused path for the agent's diagnostic trace")
    parser.add_argument("--rss", action="store_true", help="Measure resident memory for 100 idle threads using ps")
    args = parser.parse_args()
    if args.rss and args.scenario != "threads":
        parser.error("--rss requires --scenario threads")
    debug = Path(__file__).resolve().parents[1] / "target" / "debug"
    suffix = ".exe" if os.name == "nt" else ""
    executable = "examples/transport_fixture" if args.scenario == "cancel" else "filo-agent"
    try:
        asyncio.run(run(args.agent or debug / (executable + suffix), args.scenario, args.trace, args.rss))
    except (OSError, ValueError, TimeoutError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Fake core failed: {error}\n")


if __name__ == "__main__":
    main()
