"""Tool undo in swarm: rails attach once per session agent; the adapter routes undo.* to the session's manager."""
from __future__ import annotations

import pytest

from jiuwenswarm.common.schema.agent import AgentRequest
from jiuwenswarm.common.schema.message import ReqMethod
from jiuwenswarm.server.runtime import tool_undo_runtime as runtime
from jiuwenswarm.server.runtime.gateway_adapter.tool_undo_adapter import ToolUndoAdapter


class _Agent:
    """Stands in for the session's DeepAgent; the runtime holds it weakly."""

    loop_session = None

    def __init__(self):
        self.rails: list = []

    async def register_rail(self, rail):
        self.rails.append(rail)
        return self

    async def unregister_rail(self, rail):
        self.rails.remove(rail)
        return self

    def configured_rails(self):
        return list(self.rails)


@pytest.fixture
def undo_on(tmp_path, monkeypatch):
    monkeypatch.setenv(runtime.ENV_FLAG, "1")
    monkeypatch.setattr(runtime, "storage_dir", lambda: tmp_path / "data" / "tool-undo")
    monkeypatch.setattr(runtime, "_SESSIONS", {})
    monkeypatch.setattr(runtime, "_KV_STORE", None)
    return tmp_path


def _request(method: ReqMethod | str, **params) -> AgentRequest:
    return AgentRequest(request_id="r1", channel_id="web", session_id="s1", req_method=method, params=params)


@pytest.mark.asyncio
async def test_rails_attach_once_and_again_after_a_reload_drops_them(undo_on):
    agent = _Agent()
    work = undo_on / "work"
    await runtime.attach(agent, "s1", work)
    entry = runtime.get_session("s1")
    rails = entry.manager.rails()
    assert agent.rails == rails, "recording rail and the confirm rail for the model's undo"
    assert entry.root == work.resolve() and not entry.unavailable

    await runtime.attach(agent, "s1", work)
    assert agent.rails == rails, "a later round does not register them twice"

    agent.rails.clear()
    await runtime.attach(agent, "s1", work)
    assert agent.rails == rails


@pytest.mark.asyncio
async def test_a_rebuilt_agent_gets_a_new_manager(undo_on):
    old, new = _Agent(), _Agent()
    await runtime.attach(old, "s1", undo_on / "work")
    first = runtime.get_session("s1").manager

    await runtime.attach(new, "s1", undo_on / "work")
    second = runtime.get_session("s1").manager
    assert second is not first
    assert old.rails == [] and new.rails == second.rails()


@pytest.mark.asyncio
async def test_one_session_per_directory_and_no_undo_after_the_directory_changes(undo_on):
    await runtime.attach(_Agent(), "s1", undo_on / "work")
    other = _Agent()
    await runtime.attach(other, "s2", undo_on / "work")
    assert other.rails == []
    assert "session s1 already records" in runtime.get_session("s2").unavailable

    await runtime.attach(_Agent(), "s1", undo_on / "elsewhere")
    assert "working directory changed" in runtime.get_session("s1").unavailable


@pytest.mark.asyncio
async def test_storage_inside_the_directory_turns_undo_off(undo_on):
    agent = _Agent()
    await runtime.attach(agent, "s1", undo_on)
    assert agent.rails == []
    assert "inside the workspace" in runtime.get_session("s1").unavailable


@pytest.mark.asyncio
async def test_nothing_happens_with_the_flag_off(undo_on, monkeypatch):
    monkeypatch.delenv(runtime.ENV_FLAG)
    agent = _Agent()
    await runtime.attach(agent, "s1", undo_on / "work")
    assert agent.rails == [] and runtime.get_session("s1") is None
    response = await ToolUndoAdapter().handle(_request(ReqMethod.UNDO_ROUNDS, session_id="s1"))
    assert response.ok and response.payload == {"enabled": False}


@pytest.mark.asyncio
async def test_the_list_before_any_round_explains_why_it_is_empty(undo_on):
    response = await ToolUndoAdapter().handle(_request(ReqMethod.UNDO_ROUNDS, session_id="s1"))
    assert response.ok
    assert response.payload["enabled"] is True and response.payload["available"] is False
    assert "send a message first" in response.payload["reason"]

    refused = await ToolUndoAdapter().handle(_request(ReqMethod.UNDO_PLAN, session_id="s1", op_ids=[1]))
    assert not refused.ok and refused.payload["code"] == "UNDO_UNAVAILABLE"


class _Manager:
    """Records what the adapter asks; the real manager is covered in agent-core."""

    def __init__(self):
        self.calls: list = []

    async def list_rounds(self, session_id):
        self.calls.append(("list", session_id))
        return []

    async def plan_undo(self, session_id, op_ids):
        self.calls.append(("plan", session_id, op_ids))
        raise ValueError("operation 9 is not in this session")

    async def apply_undo(self, approval):
        self.calls.append(("apply", approval.plan_id, approval.include_changed, approval.cancelled_actions))
        from openjiuwen.harness.undo.models import UndoResult, UndoStatus

        return UndoResult(plan_id=approval.plan_id, session_id="agent-s1", status=UndoStatus.COMPLETED, note="done")


@pytest.mark.asyncio
async def test_requests_reach_the_manager_under_the_recorded_session_id(undo_on):
    manager = _Manager()
    entry = runtime.SessionUndo("s1", undo_on / "work", manager=manager, record_session_id="agent-s1")
    runtime._SESSIONS["s1"] = entry
    adapter = ToolUndoAdapter()

    listed = await adapter.handle(_request("undo.rounds", session_id="s1"))
    assert listed.ok and listed.payload["available"] is True and listed.payload["rounds"] == []

    refused = await adapter.handle(_request(ReqMethod.UNDO_PLAN, session_id="s1", op_ids=[9, "x"]))
    assert not refused.ok and refused.payload["code"] == "UNDO_REFUSED"
    assert "operation 9" in refused.payload["error"]

    applied = await adapter.handle(_request(
        ReqMethod.UNDO_APPLY, session_id="s1", plan_id="p1", include_changed=["a.txt"], cancelled_actions=["3:0"],
    ))
    assert applied.ok and applied.payload["result"]["note"] == "done"
    assert manager.calls == [
        ("list", "agent-s1"), ("plan", "agent-s1", [9]), ("apply", "p1", ["a.txt"], ["3:0"]),
    ]


def test_the_list_shows_what_the_person_typed_not_the_envelope():
    from jiuwenswarm.server.runtime.gateway_adapter.tool_undo_adapter import _shown_query

    wrapped = '你收到一条消息：\n{"source": "web", "timestamp": "t", "content": "把 \\"a\\" 改成 b", "type": "user input"}'
    assert _shown_query(wrapped) == '把 "a" 改成 b'
    assert _shown_query('{"source": "web", "content": "cut by the length lim') == "cut by the length lim"
    assert _shown_query("plain text") == "plain text"
