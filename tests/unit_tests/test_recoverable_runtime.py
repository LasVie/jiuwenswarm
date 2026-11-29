"""Session rollback cuts the chat history; swarm's history cursors must follow the shorter file."""
from __future__ import annotations

import json
import weakref
from types import SimpleNamespace

import pytest

from jiuwenswarm.server.runtime import recoverable_runtime as runtime
from jiuwenswarm.server.runtime.session import context_snapshot as snapshot
from jiuwenswarm.server.runtime.session import history_replay as replay
from jiuwenswarm.server.runtime.session import lifecycle as lc
from jiuwenswarm.server.runtime.session import session_history as history
from jiuwenswarm.server.runtime.session import session_metadata as metadata


@pytest.fixture
def stored(tmp_path, monkeypatch):
    sessions = tmp_path / "sessions"
    for module in (lc, history, metadata, snapshot):
        monkeypatch.setattr(module, "get_agent_sessions_dir", lambda: sessions, raising=False)
    monkeypatch.setattr(lc, "get_agent_root_dir", lambda: tmp_path)
    sid = "rollback-cut"
    lc.claim_runtime(sid)
    path = history.get_write_history_path(sid)
    path.parent.mkdir(parents=True, exist_ok=True)
    records = [
        {"role": "user", "request_id": "r1", "id": "r1", "channel_id": "web", "content": "make hello.txt",
         "timestamp": 100.0},
        {"role": "assistant", "request_id": "r1", "event_type": "chat.final", "content": "done", "timestamp": 101.0},
        {"role": "user", "request_id": "r2", "id": "r2", "channel_id": "web", "content": "change it",
         "timestamp": 200.0},
        {"role": "assistant", "request_id": "r2", "event_type": "chat.final", "content": "changed",
         "timestamp": 201.0},
    ]
    path.write_text("".join(json.dumps(row) + "\n" for row in records), encoding="utf-8")
    replay.invalidate_history_head(path)
    return sid, path


def _live_context(sid):
    """A context whose cursors reach the end of the history, as after a finished round."""
    context = SimpleNamespace()
    end = replay.read_history_replay(sid, is_restorable=lambda _record: False).cursor
    snapshot.bind_recovery_boundary(context, end, set())
    context.duplex_history_cursor = end
    return context


class _Agent:
    """Stands in for the session's DeepAgent; the runtime holds it weakly."""

    loop_session = None

    def __init__(self, react_agent):
        self.react_agent = react_agent


def _entry(sid, context):
    engine = SimpleNamespace(get_context=lambda session_id=None: context if session_id == sid else None)
    agent = _Agent(SimpleNamespace(context_engine=engine))
    entry = runtime.SessionRollback(sid, root=None, harness=object())
    entry.agent_ref = weakref.ref(agent)
    return entry, agent


def _next_message_reads(sid, context):
    """The two reads that run on the next message: the voice sync and the snapshot boundary."""
    replay.read_history_replay(sid, cursor=context.duplex_history_cursor, voice_only=True,
                               is_restorable=lambda _record: False)
    snapshot._advance_boundary(sid, context.history_recovery_cursor, set(), context.duplex_history_cursor, set())


@pytest.mark.asyncio
async def test_after_a_cut_the_next_message_reads_the_history(stored):
    sid, _ = stored
    context = _live_context(sid)
    entry, _agent = _entry(sid, context)

    runtime.cut_history_after(sid, 150.0)
    runtime.append_rollback_note(sid, "rolled back to #3")
    assert await runtime.rebind_history_boundary(entry) is True
    _next_message_reads(sid, context)

    history.flush_history_writes()
    remaining = history.load_history_records(sid)
    assert [r.get("request_id") for r in remaining[:2]] == ["r1", "r1"], "records up to the checkpoint stay"
    assert len(remaining) == 3 and remaining[-1]["event_type"] == "harness.message"
    assert context.duplex_history_cursor.offset == context.history_recovery_cursor.offset
    assert context.history_recovery_covered == set()


@pytest.mark.asyncio
async def test_without_rebinding_the_cut_history_stops_the_next_message(stored):
    sid, _ = stored
    context = _live_context(sid)

    runtime.cut_history_after(sid, 150.0)
    with pytest.raises(replay.HistoryReplayError, match="HISTORY_RESTORE_CHANGED"):
        _next_message_reads(sid, context)


def test_records_are_cut_at_the_checkpoint_time(stored):
    sid, _ = stored
    result = runtime.cut_history_after(sid, 200.0)
    assert result == {"remaining_records": 3, "removed_records": 1}, "a record at the checkpoint time stays"
    assert runtime.cut_history_after(sid, 10.0)["remaining_records"] == 0
