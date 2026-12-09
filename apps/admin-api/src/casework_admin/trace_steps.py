"""Turn a run record's raw trace data into the steps and rounds the admin API returns."""

from __future__ import annotations

import json
import math
import re
from typing import Any

def guess_service(tool_name: str | None) -> str:
    name = (tool_name or "").lower()
    if "db" in name or "sql" in name:
        return "db-gateway"
    if "signoz" in name or "log" in name or "trace" in name or name == "sz_run":
        return "signoz"
    if "source" in name or "repo" in name or "code" in name:
        return "source"
    if "feishu" in name:
        return "feishu"
    if "github" in name or "issue" in name or "pr" in name:
        return "github"
    if "doc" in name or "article" in name:
        return "docs"
    if "ticket" in name or "user" in name or "zd" in name:
        return "zendesk"
    if "relay" in name or "native" in name or "message" in name:
        return "zendesk-browser-relay"
    return "mcp"

def parse_tool_result(raw: Any) -> Any:
    if isinstance(raw, dict):
        csv_text = raw.get("csv")
        if isinstance(csv_text, str) and "," in csv_text:
            try:
                import csv
                import io
                clean_lines = [line for line in csv_text.splitlines() if not line.startswith("(")]
                reader = csv.DictReader(io.StringIO("\n".join(clean_lines)))
                rows = list(reader)
                if rows:
                    return rows
            except Exception:
                pass
        return raw
    if isinstance(raw, str):
        if not raw.strip():
            return ""
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parse_tool_result(parsed)
            return parsed
        except Exception:
            if '"csv": "' in raw or '"csv":"' in raw:
                try:
                    import csv
                    import io
                    start = raw.index('"csv": "') + len('"csv": "') if '"csv": "' in raw else raw.index('"csv":"') + len('"csv":"')
                    csv_part = raw[start:]
                    if csv_part.endswith('"}') or csv_part.endswith('"'):
                        csv_part = csv_part.rsplit('"', 1)[0]
                    csv_text = csv_part.replace('\\n', '\n').replace('\\"', '"').replace('\\\\', '\\')
                    clean_lines = [line for line in csv_text.splitlines() if not line.startswith("(") and "," in line]
                    reader = csv.DictReader(io.StringIO("\n".join(clean_lines)))
                    rows = list(reader)
                    if rows and len(rows[0]) > 1:
                        return rows
                except Exception:
                    pass
            if "\n" in raw and "," in raw:
                try:
                    import csv
                    import io
                    clean_lines = [line for line in raw.splitlines() if not line.startswith("(") and "," in line]
                    reader = csv.DictReader(io.StringIO("\n".join(clean_lines)))
                    rows = list(reader)
                    if rows and len(rows[0]) > 1:
                        return rows
                except Exception:
                    pass
            return raw
    return raw


def _millis(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return int(value)


def _text(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def parse_rounds(raw: object) -> list[dict[str, Any]] | None:
    """Read ``outcome.rounds`` (written by round-telemetry.ts); ``None`` when absent or malformed."""
    if not isinstance(raw, list):
        return None
    rounds: list[dict[str, Any]] = []
    for entry in raw:
        if not isinstance(entry, dict):
            return None
        number = entry.get("round")
        calls = entry.get("toolCalls")
        if isinstance(number, bool) or not isinstance(number, int) or not isinstance(calls, list):
            return None
        tool_calls = [
            {
                "call_id": call_id,
                "tool_name": _text(call.get("toolName")),
                "status": _text(call.get("status")),
                "duration_ms": _millis(call.get("durationMs")),
            }
            for call in calls
            if isinstance(call, dict) and (call_id := _text(call.get("toolCallId")))
        ]
        count = _millis(entry.get("toolCallCount"))
        rounds.append({
            "round": number,
            "duration_ms": _millis(entry.get("durationMs")),
            "tool_call_count": count if count is not None else len(tool_calls),
            "tool_calls": tool_calls,
        })
    return rounds


def _tool_step(record: dict[str, Any], calls: dict[str, tuple[int, dict[str, Any]]]) -> dict[str, Any]:
    # A record without a name stays nameless: the UI says so rather than showing an invented one.
    name = _text(record.get("tool_name")) or _text(record.get("toolName"))
    arguments = record.get("arguments") or record.get("args") or {}
    raw_result = record.get("summary") or record.get("result") or ""

    # When arguments were not recorded, a JSON result may still echo them.
    if not arguments and isinstance(raw_result, str):
        try:
            parsed = json.loads(raw_result)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict):
            if "query" in parsed:
                arguments = {"query": parsed["query"]}
            elif "arguments" in parsed:
                arguments = parsed["arguments"]

    call_id = _text(record.get("toolCallId")) or _text(record.get("call_id"))
    round_number, telemetry = calls.get(call_id, (None, {})) if call_id else (None, {})
    return {
        "type": "tool_call",
        "toolName": name,
        "display_name": telemetry.get("tool_name"),
        "service": record.get("service") or guess_service(name),
        "arguments": arguments,
        "result": parse_tool_result(raw_result),
        "status": telemetry.get("status") or _text(record.get("status")),
        "duration_ms": telemetry.get("duration_ms"),
        "evidence_ids": record.get("evidence_ids", []),
        "call_id": call_id,
        "round": round_number,
    }


_MARKER_LINE = re.compile(r"^=== [A-Z ]+ ===[ \t]*$")
_CUSTOMER_REPLY_MARKER = re.compile(r"^=== CUSTOMER REPLY ===[ \t]*$")


def _without_customer_reply(text: str) -> str | None:
    """``text`` minus its CUSTOMER REPLY section(s), stripped; ``None`` when it has none.

    A section runs from its marker line to the next marker line or the end.
    """
    kept: list[str] = []
    found = False
    skipping = False
    for line in text.splitlines():
        if _MARKER_LINE.match(line):
            skipping = bool(_CUSTOMER_REPLY_MARKER.match(line))
            found = found or skipping
        if not skipping:
            kept.append(line)
    return "\n".join(kept).strip() if found else None


def normalize_steps(
    records: object, rounds: list[dict[str, Any]] | None, final_reply: str,
) -> list[dict[str, Any]]:
    """Return ``tool_call_records`` as ordered steps, each tagged with its round.

    Tool steps join the round whose telemetry lists their call id. Thinking and
    text steps join the round of the next tool step, or the last round when no
    tool step follows. Without round data every step's round is ``None``.
    """
    if not isinstance(records, list):
        return []
    calls: dict[str, tuple[int, dict[str, Any]]] = {}
    for entry in rounds or []:
        for call in entry["tool_calls"]:
            calls.setdefault(call["call_id"], (entry["round"], call))

    steps: list[dict[str, Any]] = []
    answer_positions: list[int] = []
    for record in records:
        if not isinstance(record, dict):
            continue
        kind = record.get("type")
        if kind == "thinking":
            thinking = record.get("text") or record.get("thinking")
            if isinstance(thinking, str) and thinking:
                steps.append({"type": "thinking", "thinking": thinking, "round": None})
        elif kind == "answer":
            text = record.get("text")
            if isinstance(text, str) and text:
                answer_positions.append(len(steps))
                steps.append({"type": "text", "text": text, "round": None})
        elif kind == "tool_call" or record.get("tool_name") or record.get("toolName") or record.get("call_id"):
            steps.append(_tool_step(record, calls))

    # The last answer is the reply itself, which the response already carries. A real run's
    # last answer is the agent's raw output with the reply in its CUSTOMER REPLY section.
    if answer_positions:
        last = answer_positions[-1]
        text = steps[last]["text"]
        reply = final_reply.strip() if isinstance(final_reply, str) else ""
        if reply and text.strip() == reply:
            del steps[last]
        elif reply:
            # Only when the 答复 node shows the reply; otherwise this is the one place
            # the drafted reply is visible (e.g. a failed run that sent nothing).
            remainder = _without_customer_reply(text)
            if remainder == "":
                del steps[last]
            elif remainder is not None:
                steps[last]["text"] = remainder

    next_round = rounds[-1]["round"] if rounds else None
    for step in reversed(steps):
        if step["type"] == "tool_call":
            next_round = step["round"]
        else:
            step["round"] = next_round
    return steps
