"""Tool revert in swarm: rails attach once per session agent; the adapter routes revert.* to the session's manager."""
from __future__ import annotations

import pytest

from jiuwenswarm.common.schema.agent import AgentRequest
from jiuwenswarm.common.schema.message import ReqMethod
from jiuwenswarm.server.runtime import tool_revert_runtime as runtime
from jiuwenswarm.server.runtime.gateway_adapter.tool_revert_adapter import ToolRevertAdapter


class _Abilities:
    def __init__(self):
        self.cards: dict = {}

    def add_ability(self, card, tool):
        self.cards[card.name] = card

    def get(self, name):
        return self.cards.get(name)

    def remove_ability(self, name):
        self.cards.pop(name, None)


class _Agent:
    """Stands in for the session's DeepAgent: it initializes the rails it takes, as DeepAgent does."""

    loop_session = None
    deep_config = None
    react_agent = None

    def __init__(self, *rails):
        self.rails: list = list(rails)
        self.ability_manager = _Abilities()

    async def register_rail(self, rail):
        rail.init(self)
        self.rails.append(rail)
        return self

    async def unregister_rail(self, rail):
        self.rails.remove(rail)
        rail.uninit(self)
        return self

    def configured_rails(self):
        return list(self.rails)


@pytest.fixture
def revert_on(tmp_path, monkeypatch):
    monkeypatch.setenv(runtime.ENV_FLAG, "1")
    monkeypatch.setattr(runtime, "storage_dir", lambda: tmp_path / "data" / "tool-revert")
    monkeypatch.setattr(runtime, "_SESSIONS", {})
    monkeypatch.setattr(runtime, "_KV_STORE", None)
    return tmp_path


def _request(method: ReqMethod | str, **params) -> AgentRequest:
    return AgentRequest(request_id="r1", channel_id="web", session_id="s1", req_method=method, params=params)


@pytest.mark.asyncio
async def test_rails_attach_once_and_again_after_a_reload_drops_them(revert_on):
    agent = _Agent()
    work = revert_on / "work"
    await runtime.attach(agent, "s1", work)
    entry = runtime.get_session("s1")
    rails = entry.manager.rails()
    assert agent.rails == rails, "recording rail and the confirm rail for the model's revert"
    assert entry.root == work.resolve() and not entry.unavailable

    await runtime.attach(agent, "s1", work)
    assert agent.rails == rails, "a later round does not register them twice"

    agent.rails.clear()
    await runtime.attach(agent, "s1", work)
    assert agent.rails == rails


@pytest.mark.asyncio
async def test_a_models_revert_is_confirmed_in_the_language_the_page_is_set_to(revert_on, monkeypatch):
    from jiuwenswarm.enterprise.config import preferred_language

    page = {"language": "zh"}
    monkeypatch.setattr(preferred_language, "resolve_preferred_language", lambda: page["language"])
    await runtime.attach(_Agent(), "s1", revert_on / "work")
    manager = runtime.get_session("s1").manager
    assert manager.display_language() == "cn"
    page["language"] = "en"
    assert manager.display_language() == "en", "a switch on the page applies to the next confirmation"


@pytest.mark.asyncio
async def test_a_rebuilt_agent_takes_the_sessions_rails(revert_on):
    old, new = _Agent(), _Agent()
    await runtime.attach(old, "s1", revert_on / "work")
    manager = runtime.get_session("s1").manager

    await runtime.attach(new, "s1", revert_on / "work")
    assert runtime.get_session("s1").manager is manager, "one manager per session: its records continue"
    assert old.rails == [] and new.rails == manager.rails()


class _Session:
    def __init__(self, session_id: str):
        self.session_id = session_id

    def get_session_id(self) -> str:
        return self.session_id


@pytest.mark.asyncio
async def test_a_second_session_on_the_directory_says_why_it_records_nothing(revert_on):
    work = revert_on / "work"
    work.mkdir()
    for sid in ("s1", "s2"):
        agent = _Agent()
        await runtime.attach(agent, sid, work)
        manager = runtime.get_session(sid).manager
        manager.bind_workspace(work, sandboxed=False)  # As DeepAgent does when it takes the rails.
        await manager.begin_round(_Session(sid), agent)
        await manager.end_round(_Session(sid))
    assert not runtime.get_session("s1").unavailable
    assert runtime.get_session("s2").unavailable == "session s1 already has revert on in this workspace"


@pytest.mark.asyncio
async def test_no_revert_after_the_directory_changes(revert_on):
    await runtime.attach(_Agent(), "s1", revert_on / "work")
    await runtime.attach(_Agent(), "s1", revert_on / "elsewhere")
    assert "working directory changed" in runtime.get_session("s1").unavailable


@pytest.mark.asyncio
async def test_a_revert_command_meets_the_deny_rules_auto_permission_mode_wraps(revert_on):
    from openjiuwen.harness.rails.security.tool_security_rail import PermissionInterruptRail

    from jiuwenswarm.agents.harness.common.rails.permissions.auto_permission_rail import (
        AutoPermissionInterruptRail,
    )

    rules = {"enabled": True, "defaults": {"*": "allow"}, "tools": {},
             "rules": [{"id": "no_rm", "tools": ["bash"], "pattern": "rm -r *", "action": "deny"}]}
    auto = AutoPermissionInterruptRail(base_rail=PermissionInterruptRail(config=rules),
                                       permission_config={"mode": "auto"}, workspace_root=revert_on)
    await runtime.attach(_Agent(auto), "s1", revert_on / "work")
    manager = runtime.get_session("s1").manager
    # The check a revert's reverse command passes before it runs unattended.
    assert manager._blocked_command("rm -r cache") == (
        "the command is denied by the permission policy (tiered_policy:rules:deny:rules[no_rm])")
    assert manager._blocked_command("ls cache") is None


@pytest.mark.asyncio
async def test_storage_inside_the_directory_turns_revert_off(revert_on):
    agent = _Agent()
    await runtime.attach(agent, "s1", revert_on)
    assert agent.rails == []
    assert "inside the workspace" in runtime.get_session("s1").unavailable


@pytest.mark.asyncio
async def test_nothing_happens_with_the_flag_off(revert_on, monkeypatch):
    monkeypatch.delenv(runtime.ENV_FLAG)
    agent = _Agent()
    await runtime.attach(agent, "s1", revert_on / "work")
    assert agent.rails == [] and runtime.get_session("s1") is None
    response = await ToolRevertAdapter().handle(_request(ReqMethod.REVERT_ROUNDS, session_id="s1"))
    assert response.ok and response.payload == {"enabled": False}


@pytest.mark.asyncio
async def test_the_list_before_any_round_explains_why_it_is_empty(revert_on):
    response = await ToolRevertAdapter().handle(_request(ReqMethod.REVERT_ROUNDS, session_id="s1"))
    assert response.ok
    assert response.payload["enabled"] is True and response.payload["available"] is False
    assert "send a message first" in response.payload["reason"]

    refused = await ToolRevertAdapter().handle(_request(ReqMethod.REVERT_PLAN, session_id="s1", op_ids=[1]))
    assert not refused.ok and refused.payload["code"] == "REVERT_UNAVAILABLE"


class _Manager:
    """Records what the adapter asks; the real manager is covered in agent-core."""

    def __init__(self):
        self.calls: list = []

    async def list_rounds(self, session_id):
        self.calls.append(("list", session_id))
        return []

    async def plan_revert(self, session_id, op_ids):
        self.calls.append(("plan", session_id, op_ids))
        raise ValueError("operation 9 is not in this session")

    async def apply_revert(self, approval):
        self.calls.append(("apply", approval.plan_id, approval.cancelled_actions))
        from openjiuwen.harness.revert.models import RevertResult, RevertStatus

        return RevertResult(plan_id=approval.plan_id, session_id="agent-s1", status=RevertStatus.COMPLETED, note="done")


@pytest.mark.asyncio
async def test_requests_reach_the_manager_under_the_recorded_session_id(revert_on):
    manager = _Manager()
    entry = runtime.SessionRevert("s1", revert_on / "work", manager=manager, record_session_id="agent-s1")
    runtime._SESSIONS["s1"] = entry
    adapter = ToolRevertAdapter()

    listed = await adapter.handle(_request("revert.rounds", session_id="s1"))
    assert listed.ok and listed.payload["available"] is True and listed.payload["rounds"] == []

    refused = await adapter.handle(_request(ReqMethod.REVERT_PLAN, session_id="s1", op_ids=[9, "x"]))
    assert not refused.ok and refused.payload["code"] == "REVERT_REFUSED"
    assert "operation 9" in refused.payload["error"]

    applied = await adapter.handle(_request(  # A page from before the change may still send include_changed.
        ReqMethod.REVERT_APPLY, session_id="s1", plan_id="p1", include_changed=["a.txt"], cancelled_actions=["3:0"],
    ))
    assert applied.ok and applied.payload["result"]["note"] == "done"
    assert manager.calls == [("list", "agent-s1"), ("plan", "agent-s1", [9]), ("apply", "p1", ["3:0"])]


def test_the_list_shows_what_the_person_typed_not_the_envelope():
    from jiuwenswarm.server.runtime.gateway_adapter.tool_revert_adapter import _shown_query

    wrapped = '你收到一条消息：\n{"source": "web", "timestamp": "t", "content": "把 \\"a\\" 改成 b", "type": "user input"}'
    assert _shown_query(wrapped) == '把 "a" 改成 b'
    assert _shown_query('{"source": "web", "content": "cut by the length lim') == "cut by the length lim"
    assert _shown_query("plain text") == "plain text"
