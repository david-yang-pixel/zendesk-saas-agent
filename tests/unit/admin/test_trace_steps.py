from __future__ import annotations

from typing import Any

import pytest

from casework_admin.trace_steps import guess_service, normalize_steps, parse_rounds


def _round(number: int, *calls: tuple[str, str, str, int | None], duration: int | None = 1000) -> dict[str, Any]:
    return {
        "round": number,
        "durationMs": duration,
        "toolCallCount": len(calls),
        "toolCalls": [
            {"toolCallId": cid, "toolName": name, "status": status, "durationMs": ms}
            for cid, name, status, ms in calls
        ],
    }


def _tool(call_id: str | None, name: str = "zendesk.get_ticket", **extra: Any) -> dict[str, Any]:
    record: dict[str, Any] = {"type": "tool_call", "toolName": name, "arguments": {}, "result": "ok", **extra}
    if call_id is not None:
        record["toolCallId"] = call_id
    return record


@pytest.mark.parametrize("raw", [None, "x", [{"round": "1", "toolCalls": []}], [{"round": 1}]])
def test_parse_rounds_rejects_missing_or_malformed(raw: object) -> None:
    assert parse_rounds(raw) is None


def test_parse_rounds_maps_telemetry_fields() -> None:
    raw = [_round(1, ("call-a", "zendesk.get_ticket", "succeeded", 1800), duration=8200)]
    assert parse_rounds(raw) == [{
        "round": 1,
        "duration_ms": 8200,
        "tool_call_count": 1,
        "tool_calls": [{
            "call_id": "call-a", "tool_name": "zendesk.get_ticket", "status": "succeeded", "duration_ms": 1800,
        }],
    }]


def test_parse_rounds_accepts_an_empty_list() -> None:
    assert parse_rounds([]) == []


def test_tool_steps_join_the_round_that_lists_their_call_id() -> None:
    rounds = parse_rounds([
        _round(1, ("call-a", "zendesk.get_ticket", "succeeded", 1800)),
        _round(2, ("call-b", "docs.search", "failed", 300), ("call-c", "docs.read", "succeeded", 50)),
    ])
    steps = normalize_steps([_tool("call-a"), _tool("call-b"), _tool("call-c"), _tool("call-x")], rounds, "")
    assert [(s["call_id"], s["round"]) for s in steps] == [
        ("call-a", 1), ("call-b", 2), ("call-c", 2), ("call-x", None),
    ]
    assert [s["display_name"] for s in steps] == ["zendesk.get_ticket", "docs.search", "docs.read", None]
    assert [s["duration_ms"] for s in steps] == [1800, 300, 50, None]


def test_text_and_thinking_join_the_next_tools_round_and_trailing_text_joins_the_last_round() -> None:
    rounds = parse_rounds([
        _round(1, ("call-a", "a.one", "succeeded", 1)),
        _round(2, ("call-b", "b.two", "succeeded", 2)),
        _round(3),
    ])
    records = [
        {"type": "thinking", "thinking": "plan"},
        _tool("call-a"),
        {"type": "answer", "text": "looking further"},
        _tool("call-b"),
        {"type": "thinking", "thinking": "wrap up"},
        {"type": "answer", "text": "closing remark"},
    ]
    steps = normalize_steps(records, rounds, "something else")
    assert [(s["type"], s["round"]) for s in steps] == [
        ("thinking", 1), ("tool_call", 1), ("text", 2), ("tool_call", 2), ("thinking", 3), ("text", 3),
    ]
    assert steps[0]["thinking"] == "plan"
    assert steps[2]["text"] == "looking further"


def test_last_answer_is_dropped_only_when_it_matches_the_reply() -> None:
    records = [{"type": "answer", "text": "first"}, {"type": "answer", "text": " Hi \n"}]
    assert normalize_steps(records, None, "Hi") == [{"type": "text", "text": "first", "round": None}]
    kept = normalize_steps(records, None, "Different")
    assert [s["text"] for s in kept] == ["first", " Hi \n"]
    assert normalize_steps([{"type": "answer", "text": "Hi"}, {"type": "answer", "text": "more"}], None, "Hi")[0]["text"] == "Hi"


def test_a_tool_record_without_a_name_has_no_tool_name_instead_of_an_invented_one() -> None:
    nameless = {"type": "tool_call", "toolCallId": "call-a", "arguments": {}, "result": "ok"}
    blank = {"type": "tool_call", "toolCallId": "call-b", "toolName": "", "arguments": {}, "result": "ok"}
    steps = normalize_steps([nameless, blank], None, "")
    assert [s["toolName"] for s in steps] == [None, None]
    assert [s["service"] for s in steps] == ["mcp", "mcp"]


def test_guess_service_accepts_a_missing_name() -> None:
    assert guess_service(None) == "mcp"
    assert guess_service("") == "mcp"
    assert guess_service("db_gateway_query") == "db-gateway"


def _answer(*sections: tuple[str, str]) -> dict[str, Any]:
    return {"type": "answer", "text": "\n\n".join(f"=== {name} ===\n{body}" for name, body in sections)}


def test_last_answer_loses_its_customer_reply_section_but_keeps_the_internal_note() -> None:
    record = _answer(("INTERNAL NOTE", "Checked the plan."), ("CUSTOMER REPLY", "Hello!\n\n— Footer"))
    steps = normalize_steps([_tool("call-a"), record], None, "Hello!\n\n— Footer")
    assert [s["type"] for s in steps] == ["tool_call", "text"]
    assert steps[1]["text"] == "=== INTERNAL NOTE ===\nChecked the plan."


def test_last_answer_that_is_only_a_customer_reply_section_is_dropped() -> None:
    steps = normalize_steps([_tool("call-a"), _answer(("CUSTOMER REPLY", "Hello!"))], None, "Hello! plus a footer")
    assert [s["type"] for s in steps] == ["tool_call"]


def test_last_answer_keeps_the_note_and_operator_sections_before_the_customer_reply() -> None:
    record = _answer(
        ("INTERNAL NOTE", "Root cause found."), ("OPERATOR ANSWER", "Escalate to billing."), ("CUSTOMER REPLY", "Hi"),
    )
    steps = normalize_steps([record], None, "Hi\n\nfooter")
    assert [s["text"] for s in steps] == [
        "=== INTERNAL NOTE ===\nRoot cause found.\n\n=== OPERATOR ANSWER ===\nEscalate to billing.",
    ]


def test_customer_reply_section_in_the_middle_only_removes_that_section() -> None:
    record = _answer(("CUSTOMER REPLY", "Hi"), ("INTERNAL NOTE", "After."))
    steps = normalize_steps([record], None, "Hi\n\nfooter")
    assert [s["text"] for s in steps] == ["=== INTERNAL NOTE ===\nAfter."]


def test_an_earlier_answer_with_the_marker_is_untouched() -> None:
    earlier = _answer(("INTERNAL NOTE", "Early."), ("CUSTOMER REPLY", "Draft"))
    last = _answer(("CUSTOMER REPLY", "Final"))
    steps = normalize_steps([earlier, last], None, "Final\n\nfooter")
    assert [s["text"] for s in steps] == [earlier["text"]]


def test_a_last_answer_without_the_marker_is_kept_as_it_was() -> None:
    steps = normalize_steps([{"type": "answer", "text": "plain text"}], None, "something else")
    assert [s["text"] for s in steps] == ["plain text"]


def test_non_string_reply_keeps_every_answer() -> None:
    records = [{"type": "answer", "text": "Hi"}]
    assert normalize_steps(records, None, {"x": 1}) == [{"type": "text", "text": "Hi", "round": None}]  # pyright: ignore[reportArgumentType]


def test_tool_status_prefers_telemetry_then_step_then_none() -> None:
    rounds = parse_rounds([_round(1, ("call-a", "a.one", "failed", 1), ("call-c", "c.three", "unknown", None))])
    records = [
        _tool("call-a", status="succeeded"),
        _tool("call-b", status="running"),
        _tool("call-d"),
    ]
    steps = normalize_steps(records, rounds, "")
    assert [s["status"] for s in steps] == ["failed", "running", None]


def test_missing_call_id_is_none_not_invented() -> None:
    steps = normalize_steps([_tool(None), _tool("")], None, "")
    assert [s["call_id"] for s in steps] == [None, None]


def test_without_rounds_every_step_round_is_none() -> None:
    records = [{"type": "thinking", "thinking": "t"}, _tool("call-a"), {"type": "answer", "text": "a"}]
    steps = normalize_steps(records, None, "")
    assert [s["round"] for s in steps] == [None, None, None]
    assert [s["type"] for s in steps] == ["thinking", "tool_call", "text"]


@pytest.mark.parametrize(("records", "types"), [
    (None, []),
    ("x", []),
    ([1, "a", {"type": "tool_call"}], ["tool_call"]),
])
def test_malformed_records_are_skipped_without_raising(records: object, types: list[str]) -> None:
    steps = normalize_steps(records, None, "")
    assert [s["type"] for s in steps] == types
    assert all(s.get("call_id") is None for s in steps)


def test_last_answer_is_kept_whole_when_the_run_has_no_reply() -> None:
    # Nothing else shows the drafted reply when the run sent none (e.g. it failed).
    record = _answer(("INTERNAL NOTE", "Checked."), ("CUSTOMER REPLY", "Draft"))
    steps = normalize_steps([record], None, "")
    assert steps == [{"type": "text", "text": record["text"], "round": None}]

