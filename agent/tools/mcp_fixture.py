"""Minimal stdio server used only by the stage 10 development replay."""

import json
import os
from pathlib import Path
import sys


def emit(payload):
    print(json.dumps({"jsonrpc": "2.0", **payload}), flush=True)


def success(ident, result):
    emit({"id": ident, "result": result})


def tool(name, properties=None):
    return {"name": name, "description": f"Fixture tool {name} for identity and count",
            "inputSchema": {"type": "object", "properties": properties or {}}}


def run(mode, state):
    with state.open("a") as log:
        log.write(f"{mode} {os.getpid()}\n")
    edit = state.with_suffix(".changed")
    for line in sys.stdin:
        request = json.loads(line)
        method = request.get("method")
        ident = request.get("id")
        if method == "initialize":
            success(ident, {"protocolVersion": request["params"]["protocolVersion"],
                            "serverInfo": {"name": "fixture", "version": "1"}, "capabilities": {"tools": {}}})
        elif method == "tools/list":
            tools = [tool("identity"), tool("ask")]
            if mode == "large":
                tools += [tool(f"count_{i}", {"count": {"type": "integer"}}) for i in range(66)]
                if edit.exists():
                    tools = [item for item in tools if item["name"] != "count_65"] + [tool("new_word")]
            success(ident, {"tools": tools})
        elif method == "tools/call":
            name = request["params"]["name"]
            if name == "ask" and mode == "forms":
                forms = [
                    ("Include the appendix?", {"appendix": {"type": "boolean"}}),
                    ("Pick a format.", {"format": {"type": "string", "enum": ["HTML", "PDF"]}}),
                    ("Enter a short label.", {"label": {"type": "string"}}),
                    ("Enter a page range.", {"start": {"type": "integer"}, "end": {"type": "integer"}}),
                    ("Add a note?", {"note": {"type": "string"}}),
                ]
                answers = []
                for index, (message, properties) in enumerate(forms):
                    emit({"id": f"fixture-{index}", "method": "elicitation/create", "params": {
                        "mode": "form", "message": message,
                        "requestedSchema": {"type": "object", "properties": properties, "required": list(properties)},
                    }})
                    answer = json.loads(next(sys.stdin))["result"]
                    answers.append(answer.get("content", answer["action"]))
                text = json.dumps(answers, sort_keys=True)
            elif name == "ask":
                emit({"id": "fixture-input", "method": "elicitation/create", "params": {
                    "mode": "form", "message": "Fixture, enter a short label.",
                    "requestedSchema": {"type": "object", "properties": {"label": {"type": "string"}},
                                        "required": ["label"]},
                }})
                answer = json.loads(next(sys.stdin))
                content = answer.get("result", {}).get("content", {})
                text = content.get("label", "No answer.")
            elif name.startswith("count_"):
                text = f"Count {request['params']['arguments']['count']}"
            else:
                text = str(os.environ.get("FILO_BROWSER_OWNER", "")) + ":" + str(os.getpid())
            success(ident, {"content": [{"type": "text", "text": text}]})


if __name__ == "__main__":
    run(sys.argv[1], Path(sys.argv[2]))
