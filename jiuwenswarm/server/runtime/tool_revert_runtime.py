# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tool revert for web sessions (agent-core ``openjiuwen.harness.revert``).

Off unless ``JIUWENSWARM_TOOL_REVERT=1``. Each session gets its own
``RevertManager``, which records what every tool call changes in the directory
the session works in: its project, or its projectless task directory. Its rails
are attached before a round runs, once that directory is known; the agent's own
data workspace is not recorded.

The chat is never rolled back. Between rounds a person picks operations from
the session's revert list and confirms the plan (``revert.*`` requests). The model
can ask with its ``revert_operations`` tool, which pauses on the chat's confirm
card. What was reverted reaches the model as a note at the next round.

Limits of this adaptation:
    * One session per directory: a second session on the same directory runs
      without revert.
    * A session whose directory changes keeps its list but cannot revert any more.
    * The list is found through the live session; after a restart, send a
      message first.
"""

from __future__ import annotations

import logging
import os
import weakref
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

ENV_FLAG = "JIUWENSWARM_TOOL_REVERT"


def tool_revert_enabled() -> bool:
    return os.getenv(ENV_FLAG, "").strip().lower() in ("1", "true", "yes", "on")


@dataclass
class SessionRevert:
    """Tool revert state of one swarm session in this process."""

    session_id: str
    root: Path
    manager: Any = None
    """``RevertManager``, or ``None`` when revert is off for this session."""
    unavailable: str = ""
    """Why this session cannot revert; empty when it can."""
    record_session_id: str = ""
    """The id the records are stored under (the DeepAgent session's), taken from the manager's events."""
    agent_ref: Any = field(default=None, repr=False)
    """Weak reference to the DeepAgent the manager's rails are registered on."""

    def records_id(self) -> str:
        """The id to list and plan with: the recorded one, else the agent's loop session, else the swarm id."""
        if self.record_session_id:
            return self.record_session_id
        agent = self.agent_ref() if self.agent_ref is not None else None
        loop_session = getattr(agent, "loop_session", None) if agent is not None else None
        if loop_session is not None:
            try:
                sid = str(loop_session.get_session_id() or "")
            except Exception:  # noqa: BLE001 - fall back to the swarm id
                sid = ""
            if sid:
                return sid
        return self.session_id


_SESSIONS: dict[str, SessionRevert] = {}
_KV_STORE: Any = None


def storage_dir() -> Path:
    from jiuwenswarm.common.utils import get_user_workspace_dir

    return get_user_workspace_dir() / "tool-revert"


def _kv_store() -> Any:
    """One SQLite store per process, shared by every session's manager."""
    global _KV_STORE
    if _KV_STORE is None:
        from openjiuwen.core.foundation.store.kv.db_based_kv_store import DbBasedKVStore
        from sqlalchemy.ext.asyncio import create_async_engine

        directory = storage_dir()
        directory.mkdir(parents=True, exist_ok=True)
        _KV_STORE = DbBasedKVStore(create_async_engine(f"sqlite+aiosqlite:///{directory / 'revert.db'}"))
    return _KV_STORE


def get_session(session_id: str) -> SessionRevert | None:
    return _SESSIONS.get(str(session_id or "").strip())


def _listener(entry: SessionRevert):
    def on_event(event: Any) -> None:
        if getattr(event, "session_id", ""):
            entry.record_session_id = event.session_id
        kind = getattr(getattr(event, "kind", None), "value", "")
        if kind == "unavailable" and not entry.unavailable:
            entry.unavailable = str(getattr(event, "detail", "") or "revert is off for this session")
        logger.info("[tool_revert] %s session=%s round=%s %s", kind, entry.session_id,
                    getattr(event, "round", None), getattr(event, "detail", "") or "")

    return on_event


def _interface_language() -> str | None:
    """The language set for the web page, as the revert confirmation reads it: ``cn`` or ``en``."""
    from jiuwenswarm.common.i18n import to_runtime_language
    from jiuwenswarm.enterprise.config.preferred_language import resolve_preferred_language

    return to_runtime_language(resolve_preferred_language())


def _new_manager(entry: SessionRevert) -> Any:
    from openjiuwen.harness.revert import RevertManager

    return RevertManager(
        kv_store=_kv_store(), storage_dir=storage_dir(), workspace_root=entry.root, on_event=_listener(entry),
        display_language=_interface_language,  # A model's revert is confirmed on the page, in its language.
    )


async def attach(deep_agent: Any, session_id: str | None, root: str | Path | None) -> None:
    """Make sure the session's revert rails are on ``deep_agent`` before a round runs.

    ``root`` is the round's working directory. Errors only turn revert off for the
    session; they never stop the round.
    """
    sid = str(session_id or "").strip()
    if not tool_revert_enabled() or deep_agent is None or not sid or not root:
        return
    try:
        await _attach(deep_agent, sid, Path(root).expanduser().resolve())
    except Exception as exc:  # noqa: BLE001 - revert is optional
        logger.warning("[tool_revert] cannot attach session %s: %s", sid, exc, exc_info=True)
        entry = _SESSIONS.get(sid)
        if entry is not None and not entry.unavailable:
            entry.unavailable = f"revert failed to start: {exc}"


async def _attach(deep_agent: Any, sid: str, root: Path) -> None:
    entry = _SESSIONS.get(sid)
    if entry is None:
        holder = next(
            (s for s in _SESSIONS.values() if s.root == root and s.manager is not None and not s.unavailable),
            None,
        )
        if holder is not None:
            _SESSIONS[sid] = SessionRevert(sid, root, unavailable=f"session {holder.session_id} already records {root}")
            return
        entry = SessionRevert(sid, root)
        manager = _new_manager(entry)
        try:
            manager.check_workspace(root)
        except Exception as exc:  # noqa: BLE001 - storage inside the directory
            entry.unavailable = str(exc)
            _SESSIONS[sid] = entry
            return
        entry.manager = manager
        _SESSIONS[sid] = entry
        logger.info("[tool_revert] session %s records %s", sid, root)
    elif entry.manager is None:
        return
    elif entry.root != root:
        if not entry.unavailable:
            entry.unavailable = f"the working directory changed from {entry.root} to {root}"
            logger.warning("[tool_revert] session %s: %s; revert is off", sid, entry.unavailable)
        return

    current = entry.agent_ref() if entry.agent_ref is not None else None
    if current is deep_agent:
        configured = getattr(deep_agent, "configured_rails", None)
        if not callable(configured) or entry.manager.rails()[0] in configured():
            return
        # A hot reload dropped the rails: register them again.
    elif current is not None or entry.agent_ref is not None:
        # A rebuilt agent: take the rails off the old one, and start a manager that knows only the new one.
        if current is not None:
            for rail in entry.manager.rails():
                await current.unregister_rail(rail)
        entry.manager.release_session(entry.records_id())
        entry.manager = _new_manager(entry)
    for rail in entry.manager.rails():
        await deep_agent.register_rail(rail)
    entry.agent_ref = weakref.ref(deep_agent)


def model_view(model: Any) -> dict[str, Any]:
    return model.model_dump(mode="json")
