# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Step checkpoints and confirmed rollback for web sessions (agent-core Recoverable Harness).

Off unless ``JIUWENSWARM_RECOVERABLE=1``. Each session gets its own
``RecoverableHarness`` that snapshots the directory the agent works in: the
session's project, or its projectless task directory. It is attached before a
round runs, once that directory is known; the agent's own data workspace is
never snapshotted.

Rollback is only offered between rounds. A rollback also cuts the session's
chat history at the target checkpoint's time, so the page shows what the model
will see in the next round.

Limits of this adaptation:
    * One session per directory: a second session on the same directory runs
      without rollback.
    * A session whose directory changes keeps its checkpoints but cannot roll
      back any more.
    * Checkpoints are found through the live session; after a restart, send a
      message first.
"""

from __future__ import annotations

import logging
import os
import time
import uuid
import weakref
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

ENV_FLAG = "JIUWENSWARM_RECOVERABLE"


def recoverable_enabled() -> bool:
    return os.getenv(ENV_FLAG, "").strip().lower() in ("1", "true", "yes", "on")


@dataclass
class SessionRollback:
    """Rollback state of one swarm session in this process."""

    session_id: str
    root: Path
    harness: Any = None
    """``RecoverableHarness``, or ``None`` when rollback is off for this session."""
    unavailable: str = ""
    """Why this session cannot roll back; empty when it can."""
    agent_ref: Any = field(default=None, repr=False)
    """Weak reference to the DeepAgent the harness rail is registered on."""

    def agent_session_id(self) -> str:
        """The id the checkpoints are stored under: the DeepAgent loop session's."""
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


_SESSIONS: dict[str, SessionRollback] = {}
_KV_STORE: Any = None


def storage_dir() -> Path:
    from jiuwenswarm.common.utils import get_user_workspace_dir

    return get_user_workspace_dir() / "recoverable"


def _kv_store() -> Any:
    """One SQLite store per process, shared by every session's harness."""
    global _KV_STORE
    if _KV_STORE is None:
        from openjiuwen.core.foundation.store.kv.db_based_kv_store import DbBasedKVStore
        from sqlalchemy.ext.asyncio import create_async_engine

        directory = storage_dir()
        directory.mkdir(parents=True, exist_ok=True)
        _KV_STORE = DbBasedKVStore(create_async_engine(f"sqlite+aiosqlite:///{directory / 'recoverable.db'}"))
    return _KV_STORE


def get_session(session_id: str) -> SessionRollback | None:
    return _SESSIONS.get(str(session_id or "").strip())


def _log_event(event: Any) -> None:
    logger.info(
        "[recoverable] %s session=%s %s",
        getattr(getattr(event, "kind", None), "value", event),
        getattr(event, "session_id", ""),
        getattr(event, "detail", "") or "",
    )


async def attach(deep_agent: Any, session_id: str | None, root: str | Path | None) -> None:
    """Make sure the session's harness rail is on ``deep_agent`` before a round runs.

    ``root`` is the round's working directory. Errors only turn rollback off for
    the session; they never stop the round.
    """
    sid = str(session_id or "").strip()
    if not recoverable_enabled() or deep_agent is None or not sid or not root:
        return
    try:
        await _attach(deep_agent, sid, Path(root).expanduser().resolve())
    except Exception as exc:  # noqa: BLE001 - rollback is optional
        logger.warning("[recoverable] cannot attach session %s: %s", sid, exc, exc_info=True)
        entry = _SESSIONS.get(sid)
        if entry is not None and not entry.unavailable:
            entry.unavailable = f"rollback failed to start: {exc}"


async def _attach(deep_agent: Any, sid: str, root: Path) -> None:
    entry = _SESSIONS.get(sid)
    if entry is None:
        holder = next(
            (s for s in _SESSIONS.values() if s.root == root and s.harness is not None and not s.unavailable),
            None,
        )
        if holder is not None:
            _SESSIONS[sid] = SessionRollback(
                sid, root, unavailable=f"session {holder.session_id} already has rollback on {root}",
            )
            return
        from openjiuwen.harness.recoverable import RecoverableHarness

        harness = RecoverableHarness(
            kv_store=_kv_store(), storage_dir=storage_dir(), workspace_root=root, on_event=_log_event,
        )
        try:
            harness.check_workspace(root)
        except Exception as exc:  # noqa: BLE001 - storage inside the directory
            _SESSIONS[sid] = SessionRollback(sid, root, unavailable=str(exc))
            return
        entry = _SESSIONS[sid] = SessionRollback(sid, root, harness=harness)
        logger.info("[recoverable] session %s snapshots %s", sid, root)
    elif entry.harness is None:
        return
    elif entry.root != root:
        if not entry.unavailable:
            entry.unavailable = f"the working directory changed from {entry.root} to {root}"
            logger.warning("[recoverable] session %s: %s; rollback is off", sid, entry.unavailable)
        return

    rail = entry.harness.rail()
    current = entry.agent_ref() if entry.agent_ref is not None else None
    registered = getattr(deep_agent, "_registered_rails", None)
    # A rebuilt agent, or a hot reload that cleared the chain, needs the rail again.
    if current is not deep_agent or (isinstance(registered, list) and rail not in registered):
        await deep_agent.register_rail(rail)
        entry.agent_ref = weakref.ref(deep_agent)


# ----------------------------------------------------------------------------- views


def checkpoint_view(checkpoint: Any, head_id: str) -> dict[str, Any]:
    return {
        "checkpoint_id": checkpoint.checkpoint_id,
        "seq": checkpoint.seq,
        "kind": checkpoint.kind.value,
        "label": checkpoint.label,
        "created_at": checkpoint.created_at,
        "is_head": checkpoint.checkpoint_id == head_id,
    }


def model_view(model: Any) -> dict[str, Any]:
    return model.model_dump(mode="json")


# ----------------------------------------------------------------------------- history


def _seconds(value: Any) -> float | None:
    if not isinstance(value, (int, float)):
        return None
    return float(value) / 1000.0 if value > 1e12 else float(value)


def cut_history_after(session_id: str, moment: float) -> dict[str, Any]:
    """Drop the chat history records written after ``moment`` (epoch seconds)."""
    from jiuwenswarm.server.runtime.session.session_history import (
        flush_history_writes,
        load_history_records,
        truncate_history_records,
    )
    from jiuwenswarm.server.runtime.session.session_metadata import update_session_metadata

    flush_history_writes()
    records = load_history_records(session_id)
    if not isinstance(records, list):
        return {"remaining_records": 0, "removed_records": 0}
    cut = len(records)
    for index, record in enumerate(records):
        stamp = _seconds(record.get("timestamp")) if isinstance(record, dict) else None
        if stamp is not None and stamp > moment:
            cut = index
            break
    result = truncate_history_records(session_id=session_id, cut_index=cut)
    update_session_metadata(session_id=session_id, set_message_count=result["remaining_records"])
    return result


def _history_end(session_id: str) -> Any:
    """A replay cursor at the current end of the session's history, after pending writes land."""
    from jiuwenswarm.server.runtime.session.history_replay import read_history_replay
    from jiuwenswarm.server.runtime.session.session_history import flush_history_writes

    flush_history_writes()
    return read_history_replay(session_id, is_restorable=lambda _record: False).cursor


async def rebind_history_boundary(entry: SessionRollback) -> bool:
    """Point swarm's history cursors on the live context at the end of the cut history.

    Swarm remembers how far into ``history.jsonl`` the context reaches (the
    snapshot boundary and the realtime-voice cursor). After the history is cut
    those offsets lie past the end of the file, and the next message fails with
    ``HISTORY_RESTORE_CHANGED``. Everything left in the history is in the
    target's context, so the boundary goes to the end. The harness writes the
    target's messages into this same context object at the next round, so the
    cursors set here stay.
    """
    import asyncio

    agent = entry.agent_ref() if entry.agent_ref is not None else None
    react = getattr(agent, "react_agent", None)
    engine = getattr(react, "context_engine", None)
    if engine is None:
        return False
    context = engine.get_context(session_id=entry.agent_session_id()) or engine.get_context(session_id=entry.session_id)
    if context is None:
        return False
    from jiuwenswarm.server.runtime.session.context_snapshot import bind_recovery_boundary, context_snapshot_lock

    async with context_snapshot_lock(context):
        cursor = await asyncio.to_thread(_history_end, entry.session_id)
        bind_recovery_boundary(context, cursor, set())
        context.duplex_history_cursor = cursor if cursor.path.suffix.lower() == ".jsonl" else None
    return True


def append_rollback_note(session_id: str, note: str) -> None:
    """Show the rollback in the chat; the model gets its own note from the harness."""
    from jiuwenswarm.server.runtime.session.session_history import append_history_record

    append_history_record(
        session_id=session_id,
        request_id=f"rollback-{uuid.uuid4().hex[:12]}",
        channel_id="web",
        role="assistant",
        event_type="harness.message",
        content=note,
        timestamp=time.time(),
        extra={"stage": "rollback"},
    )
