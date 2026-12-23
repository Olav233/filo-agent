"""Replay the three model protocols through Filo's real stdio and HTTP paths."""

import argparse
import asyncio
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import struct
from tempfile import TemporaryDirectory
import threading
import zlib

from fake_core import expect, receive, send
from session_demo import child
from tool_loop_demo import rpc


def png_chunk(kind, body):
    encoded = kind + body
    return struct.pack(">I", len(body)) + encoded + struct.pack(">I", zlib.crc32(encoded))


PNG = b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 6, 0, 0, 0))
PNG += png_chunk(b"IDAT", zlib.compress(b"\x00\xff\xff\xff\xff")) + png_chunk(b"IEND", b"")
B64 = base64.b64encode(PNG).decode()
SIGNATURE = "fixture-signed-thinking"
ENCRYPTED = "fixture-encrypted-reasoning"
ROLE = "稳定片段甲"


class ProviderReplay(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        model = body["model"]
        log = self.server.requests.setdefault(model, [])
        index = len(log)
        log.append((self.path, body))
        if model == "respond":
            if index == 0:
                return self.problem(429, "rate_limit_exceeded", retry_after=1)
            return self.replay_responses(index)
        if model == "message":
            expect(self.headers.get("anthropic-version") == "2023-06-01", "Missing Anthropic API version")
            return self.messages(index)
        if model == "quota":
            return self.problem(429, "subscription_sharing_usage_limit_exceeded")
        if model == "backoff":
            return self.problem(429, "rate_limit_exceeded", retry_after=10)
        if model == "overflow" and index == 1:
            return self.problem(400, "context_length_exceeded")
        text = {0: "Earlier exchange received.", 2: "Summary of the earlier file task."}.get(index, "Retried successfully.")
        return self.completions(text)

    def problem(self, status, code, retry_after=None):
        body = json.dumps({"error": {"code":code, "message":"sensitive fixture body"}}).encode()
        self.send_response(status)
        self.send_header("Content-Type","application/json")
        self.send_header("Content-Length",str(len(body)))
        if retry_after is not None:
            self.send_header("Retry-After",str(retry_after))
        self.end_headers()
        self.wfile.write(body)

    def sse(self, frames, done=False):
        self.send_response(200)
        self.send_header("Content-Type","text/event-stream")
        self.end_headers()
        for frame in frames:
            if "type" in frame:
                self.wfile.write(f"event: {frame['type']}\n".encode())
            self.wfile.write(f"data: {json.dumps(frame)}\n\n".encode())
        if done:
            self.wfile.write(b"data: [DONE]\n\n")

    def replay_responses(self, index):
        usage = {"input_tokens":2048,"output_tokens":10,"total_tokens":2058,
                 "input_tokens_details":{"cached_tokens":1024 if index in (2, 3) else 0},
                 "output_tokens_details":{"reasoning_tokens":3}}
        frames = []
        if index == 1:
            reasoning = {"type":"reasoning","id":"rs-fixture","summary":[],"encrypted_content":ENCRYPTED}
            function = {"type":"function_call","id":"fc-fixture","call_id":"call-img",
                        "name":"read","arguments":'{"path":"image.png"}',"status":"completed"}
            output = [reasoning, function]
            frames += [
                {"type":"response.reasoning_summary_text.delta","delta":"Look at the image."},
                {"type":"response.output_item.added","output_index":1,"item":dict(function,arguments="")},
                {"type":"response.function_call_arguments.delta","output_index":1,"delta":'{"path":'},
                {"type":"response.function_call_arguments.delta","output_index":1,"delta":'"image.png"}'},
                {"type":"response.output_item.done","output_index":1,"item":function},
            ]
        else:
            text = "Responses saw the tool result."
            output = [{"id":f"msg-{index}","type":"message","role":"assistant","status":"completed",
                       "content":[{"type":"output_text","text":text,"annotations":[]}]}]
            frames.append({"type":"response.output_text.delta","delta":text})
        frames.append({"type":"response.completed","response":{"status":"completed","output":output,"usage":usage}})
        self.sse(frames)

    def messages(self, index):
        frames = [{"type":"message_start","message":{"content":[],"usage":{
            "input_tokens":32,"cache_creation_input_tokens":16,"cache_read_input_tokens":2048,"output_tokens":1,
        }}}]
        if index == 0:
            frames.extend([
                {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}},
                {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Look at both files."}},
                {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":SIGNATURE}},
                {"type":"content_block_stop","index":0},
            ])
            for block, (identifier, path) in enumerate((("toolu-image","image.png"),("toolu-file","notes.txt")),1):
                frames.extend([
                    {"type":"content_block_start","index":block,"content_block":{"type":"tool_use","id":identifier,"name":"read","input":{}}},
                    {"type":"content_block_delta","index":block,"delta":{"type":"input_json_delta","partial_json":json.dumps({"path":path})}},
                    {"type":"content_block_stop","index":block},
                ])
            reason = "tool_use"
        else:
            frames.extend([
                {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}},
                {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Messages saw both tools."}},
                {"type":"content_block_stop","index":0},
            ])
            reason = "end_turn"
        frames.extend([
            {"type":"message_delta","delta":{"stop_reason":reason},"usage":{"output_tokens":21}},
            {"type":"message_stop"},
        ])
        self.sse(frames)

    def completions(self, text):
        self.sse([
            {"choices":[{"index":0,"delta":{"content":text}}]},
            {"choices":[{"index":0,"finish_reason":"stop"}]},
            {"choices":[],"usage":{"prompt_tokens":200,"completion_tokens":16,"total_tokens":216}},
        ], done=True)


async def setup(process, root, endpoint):
    await rpc(process, "initialize", protocolVersion="stage7-demo", client={"name":"model-layer-demo"},
              dataDir=str(root / "data"), sessionsDir=str(root / "sessions"))
    def provider(provider_id, api, models, high):
        return {"id":provider_id,"api":api,"baseUrl":endpoint,"token":"fixture-token","headers":{},
                "models":[{"id":name,"name":name,"contextWindow":16384,"maxTokens":4096,"input":["text","image"],
                           "cost":{"input":2,"output":5,"cacheRead":.2,"cacheWrite":2.5},
                           "thinkingLevelMap":{"high":high,"xhigh":None}} for name in models]}
    await rpc(process, "providers/set", providers=[
        provider("openai","openai-responses",["respond"],"high"),
        provider("anthropic","anthropic-messages",["message"],1536),
        provider("compatible","openai-completions",["overflow","quota","backoff"],"high"),
    ])


async def open_thread(process, work, thread, provider, model, persist=False):
    return await rpc(process,"thread/start",threadId=thread,cwd=str(work),persist=persist,
                     model={"provider":provider,"id":model},thinking="high",tools=["read"])


async def start(process, thread, text, role=ROLE, image=False):
    content = [{"type":"text","text":text}]
    if image:
        content.append({"type":"image","data":B64,"mimeType":"image/png"})
    await send(process,"turn/start","turn",threadId=thread,input=content,context={"sections":{"role":role}})
    reply = await receive(process)
    expect(reply.get("id") == "turn" and "result" in reply, f"Turn failed to start: {reply}")


async def read_events(process, until="turn/settled"):
    events = []
    while True:
        entry = await receive(process)
        events.append(entry)
        if entry.get("method") == until:
            return events


def one(events, method):
    matches = [item["params"] for item in events if item.get("method") == method]
    expect(len(matches) == 1, f"Expected one {method}, found {len(matches)}")
    return matches[0]


def request(log, index, path):
    actual, body = log[index]
    expect(actual == path, f"Expected {path}, got {actual}")
    return body


async def run(options, root, server):
    endpoint = f"http://127.0.0.1:{server.server_port}/v1"
    work = root / "workspace"
    work.mkdir()
    work.joinpath("image.png").write_bytes(PNG)
    work.joinpath("notes.txt").write_text("Cached fixture notes.\n")
    env = os.environ.copy()
    env.pop("FILO_RPC_TRACE", None)
    if options.trace:
        env["FILO_RPC_TRACE"] = str(options.trace.resolve())

    async with child([str(options.agent)], work, env) as process:
        await setup(process, root, endpoint)
        listed = await rpc(process,"model/list")
        expect(len(listed) == 5 and all(item["thinkingLevels"] == ["off","high"] for item in listed),
               "Model list exposed an unmapped thinking level")
        await send(process, "thread/start", "invalid-thinking", threadId="bad", cwd=str(work),
                   persist=False, model={"provider":"anthropic","id":"message"},thinking="xhigh")
        expect("error" in await receive(process), "Agent accepted an unsupported thinking level")

        responses = await open_thread(process,work,"responses","openai","respond",persist=True)
        await start(process,"responses","Check the attached image using read.",image=True)
        events = await read_events(process)
        expect(one(events,"retry/started")["delayMs"] == 1000 and one(events,"retry/ended")["error"] is None,
               "Agent did not honor the 429 retry delay")
        expect(one(events,"turn/settled")["status"] == "done","Responses turn failed")
        log = server.requests["respond"]
        first, second, after = [request(log,i,"/v1/responses") for i in range(3)]
        expect(first == second and first["reasoning"]["effort"] == "high","Responses retries changed the request")
        expect(first["input"][-1]["content"][-1]["image_url"].endswith(B64),"Responses user image missing")
        expect(any(item.get("encrypted_content") == ENCRYPTED for item in after["input"]),
               "Responses did not pass through reasoning data")
        expect(after["input"][-1]["output"][-1]["image_url"].endswith(B64),"Responses tool image missing")
        expect(first["prompt_cache_key"] == after["prompt_cache_key"],"Responses changed its cache key")
        print("Responses: image input → 429 → retry after 1,000 ms → read → image result + reasoning state → done.")

        await rpc(process,"thread/close",threadId="responses")
        await rpc(process,"thread/resume",threadId="resumed",sessionRef=responses["sessionRef"],tools=["read"])
        for role in (ROLE,"稳定片段乙"):
            await start(process,"resumed","Continue after reopening.",role=role)
            cached = await read_events(process)
            assistant = [event["params"]["item"] for event in cached if event.get("method") == "item/completed"
                         and event["params"]["item"]["kind"] == "assistant"][-1]
            expect(assistant["usage"]["cacheRead"] == (1024 if role == ROLE else 0),"Missing simulated cache usage")
        third, fourth = [request(log,i,"/v1/responses") for i in (3,4)]
        expect(any(item.get("encrypted_content") == ENCRYPTED for item in third["input"]),
               "Resumed Responses session lost reasoning state")
        expect(third["prompt_cache_key"] == fourth["prompt_cache_key"] == first["prompt_cache_key"],
               "Cache key changed across resume or prompt changes")
        expect([item for item in first["input"] if item.get("role") == "system"] ==
               [item for item in third["input"] if item.get("role") == "system"],"Unchanged system prefix was modified")
        prefix = fourth["input"][:len(third["input"])]
        expect(json.dumps(prefix, ensure_ascii=False).encode() == json.dumps(third["input"], ensure_ascii=False).encode(),
               "Updating a context section rewrote the existing prefix")
        expect(fourth["input"][1]["content"] == ROLE and "稳定片段乙" in json.dumps(fourth["input"][-1], ensure_ascii=False),
               "Changed context section was not appended to the current input")
        await rpc(process,"thread/close",threadId="resumed")
        print("Resumed Responses kept the same cache key. A changed section was appended after the unchanged prefix. Replay supplied simulated cache usage.")

        await open_thread(process,work,"messages","anthropic","message")
        await start(process,"messages","Read the image and text.",image=True)
        events = await read_events(process)
        expect(one(events,"turn/settled")["status"] == "done","Messages turn failed")
        first, after = [request(server.requests["message"],i,"/v1/messages") for i in range(2)]
        expect(first["thinking"]["budget_tokens"] == 1536 and first["system"][-1]["cache_control"]["type"] == "ephemeral",
               "Messages reasoning budget or system cache control missing")
        expect(first["messages"][-1]["content"][-1]["source"]["data"] == B64,"Messages user image missing")
        expect(after["messages"][-2]["content"][0]["signature"] == SIGNATURE,"Messages lost signed thinking")
        results = after["messages"][-1]["content"]
        expect([item["tool_use_id"] for item in results] == ["toolu-image","toolu-file"],"Messages tool results were split or reordered")
        expect(results[0]["content"][-1]["source"]["data"] == B64 and results[-1]["cache_control"]["type"] == "ephemeral",
               "Messages tool image or history cache control missing")
        assistant_usage = [event["params"]["item"]["usage"] for event in events if event.get("method") == "item/completed"
                           and event["params"]["item"]["kind"] == "assistant"]
        expect(all(item["input"] == 2096 and item["cacheRead"] == 2048 and item["cacheWrite"] == 16
                   and abs(item["cost"]["total"] - 0.0006186) < 1e-9 for item in assistant_usage),
               "Messages usage or estimated cost double-counted cache tokens")
        await rpc(process,"thread/close",threadId="messages")
        print("Messages: signed thinking, two ordered tool results, image, cache breakpoints, and usage/cost verified.")

        await open_thread(process,work,"quota","compatible","quota")
        await start(process,"quota","Check quota.")
        events = await read_events(process)
        quota = one(events,"turn/settled")["modelError"]
        expect(quota["code"] == "subscription_sharing_usage_limit_exceeded" and "manageUsageUrl" in quota
               and len(server.requests["quota"]) == 1 and "sensitive fixture body" not in json.dumps(events),
               "Quota failure retried or leaked the raw provider response")
        await rpc(process,"thread/close",threadId="quota")

        await open_thread(process,work,"backoff","compatible","backoff")
        await start(process,"backoff","Wait for retry.")
        expect(one(await read_events(process,"retry/started"),"retry/started")["delayMs"] == 10000,"Missing backoff")
        await send(process,"turn/abort","abort",threadId="backoff")
        events = await read_events(process)
        expect(one(events,"turn/settled")["status"] == "aborted" and len(server.requests["backoff"]) == 1,
               "Agent retried after abort")
        expect((await receive(process)).get("id") == "abort","Missing abort reply")
        await rpc(process,"thread/close",threadId="backoff")
        print("Quota failed without retry. Aborting during a 10-second backoff stopped the next request.")

        restored = await open_thread(process,work,"overflow","compatible","overflow",persist=True)
        await start(process,"overflow","Remember this older exchange. Do not publish.")
        await read_events(process)
        await start(process,"overflow","Continue this turn after reducing context.")
        events = await read_events(process)
        expect(one(events,"compaction/started")["reason"] == "context_overflow"
               and one(events,"compaction/completed").get("error") is None
               and one(events,"turn/settled")["status"] == "done","Context overflow was not recovered")
        log = server.requests["overflow"]
        expect(len(log) == 4,"Expected initial turn, rejection, summary request, and one replay")
        body = request(log,3,"/v1/chat/completions")
        expect(body["reasoning_effort"] == "high"
               and any("Summary of earlier conversation" in message.get("content","") for message in body["messages"])
               and any("Do not publish." in message.get("content","") for message in body["messages"])
               and all(message.get("content") != "Earlier exchange received." for message in body["messages"]),
               "Overflow replay did not replace earlier context with a summary")
        await rpc(process,"thread/close",threadId="overflow")
        original = await rpc(process,"thread/read",sessionRef=restored["sessionRef"],includeItems=True)
        expect("Earlier exchange received." in json.dumps(original),"Compaction changed the raw conversation")
        await rpc(process,"thread/resume",threadId="overflow-restored",sessionRef=restored["sessionRef"],tools=["read"])
        await start(process,"overflow-restored","Use the saved summary.")
        expect(one(await read_events(process),"turn/settled")["status"] == "done","Compacted session could not resume")
        resumed = request(log,4,"/v1/chat/completions")
        expect(any("Summary of earlier conversation" in message.get("content","")
                   and "Do not publish." in message.get("content","") for message in resumed["messages"]),
               "Resumed conversation lost its compaction entry")
        await rpc(process,"thread/close",threadId="overflow-restored")
        print("Context overflow used a summary and one retry. Original records remained readable and the summary survived reopening.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("agent",type=Path)
    parser.add_argument("--trace",type=Path)
    options = parser.parse_args()
    options.agent = options.agent.resolve()
    with ThreadingHTTPServer(("127.0.0.1",0),ProviderReplay) as server, TemporaryDirectory() as temp:
        server.requests = {}
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            asyncio.run(run(options,Path(temp),server))
        finally:
            server.shutdown()
