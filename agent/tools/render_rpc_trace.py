"""Render the agent's diagnostic JSONL trace as a compact sequence."""

import argparse
import json
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("trace", type=Path)
    args = parser.parse_args()
    start = None
    with args.trace.open(encoding="utf-8") as source:
        for line in source:
            record = json.loads(line)
            if record["kind"] == "trace_overflow":
                print(f"{record['count']} records omitted during trace overload")
                continue
            timestamp = record["time_ms"]
            if start is None:
                start = timestamp
            arrow = "Agent → Core" if record["direction"] == "send" else "Core → Agent"
            label = record.get("method", record["kind"])
            request = f" #{record['request']}" if "request" in record else ""
            thread = f" thread={record['thread']}" if "thread" in record else ""
            turn = f" turn={record['turn']}" if "turn" in record else ""
            call = f" call={record['tool_call']}" if "tool_call" in record else ""
            parent = f" parent={record['parent_tool_call']}" if "parent_tool_call" in record else ""
            code = f" ({record['code']})" if "code" in record else ""
            print(f"{timestamp - start:6} ms  {arrow}  {label}{request}{thread}{turn}{call}{parent}{code}")


if __name__ == "__main__":
    main()
