# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""RecoverableAdapter: list checkpoints, plan, apply or decline a rollback of a session.

The session's harness lives in this process (see ``recoverable_runtime``). A
person confirms every rollback: ``recoverable.plan`` shows what would change,
``recoverable.apply`` runs that plan with the undo commands the person kept.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

from jiuwenswarm.common.schema.agent import AgentRequest, AgentResponse
from jiuwenswarm.common.schema.message import ReqMethod
from jiuwenswarm.server.runtime import recoverable_runtime as runtime
from jiuwenswarm.server.runtime.gateway_adapter.base import GatewayAdapter, build_error_response

logger = logging.getLogger(__name__)


def _ids(value: Any) -> list[str]:
    return [str(item) for item in value if str(item).strip()] if isinstance(value, list) else []


class RecoverableAdapter(GatewayAdapter):
    """Rollback requests of the web chat page."""

    methods = frozenset({
        ReqMethod.RECOVERABLE_CHECKPOINTS.value,
        ReqMethod.RECOVERABLE_PLAN.value,
        ReqMethod.RECOVERABLE_APPLY.value,
        ReqMethod.RECOVERABLE_DECLINE.value,
    })

    async def handle(self, request: AgentRequest) -> AgentResponse:
        params = request.params if isinstance(request.params, dict) else {}
        session_id = str(params.get("session_id") or request.session_id or "").strip()
        if not session_id:
            return build_error_response(request, "session_id is required", code="BAD_REQUEST")
        if not runtime.recoverable_enabled():
            return self._ok(request, {"enabled": False})
        entry = runtime.get_session(session_id)
        method = request.req_method
        if method == ReqMethod.RECOVERABLE_CHECKPOINTS:
            return await self._checkpoints(request, entry)
        if entry is None or entry.harness is None or entry.unavailable:
            reason = entry.unavailable if entry is not None else "no round has run in this session yet"
            return build_error_response(request, reason, code="ROLLBACK_UNAVAILABLE")
        try:
            if method == ReqMethod.RECOVERABLE_PLAN:
                return await self._plan(request, entry, params)
            if method == ReqMethod.RECOVERABLE_APPLY:
                return await self._apply(request, entry, params)
            plan = await entry.harness.decline_rollback(str(params.get("plan_id") or ""), "declined on the web page")
            return self._ok(request, {"plan": runtime.model_view(plan)})
        except Exception as exc:  # noqa: BLE001 - harness refusals carry their reason
            logger.warning("[recoverable] %s failed for session %s: %s", method.value, session_id, exc)
            return build_error_response(request, str(exc), code="ROLLBACK_REFUSED")

    @staticmethod
    def _ok(request: AgentRequest, payload: dict[str, Any]) -> AgentResponse:
        return AgentResponse(
            request_id=request.request_id, channel_id=request.channel_id, ok=True,
            payload=payload, metadata=request.metadata,
        )

    async def _checkpoints(self, request: AgentRequest, entry: runtime.SessionRollback | None) -> AgentResponse:
        payload: dict[str, Any] = {"enabled": True, "available": False, "reason": "", "root": "", "checkpoints": []}
        if entry is None:
            payload["reason"] = "no round has run in this session yet"
            return self._ok(request, payload)
        payload.update(root=str(entry.root), reason=entry.unavailable, available=not entry.unavailable)
        if entry.harness is not None:
            chain = await entry.harness.history(entry.agent_session_id())
            head_id = chain[0].checkpoint_id if chain else ""
            payload["checkpoints"] = [runtime.checkpoint_view(c, head_id) for c in chain]
        return self._ok(request, payload)

    async def _plan(self, request: AgentRequest, entry: runtime.SessionRollback, params: dict) -> AgentResponse:
        target_id = str(params.get("checkpoint_id") or "")
        plan = await entry.harness.plan_rollback(entry.agent_session_id(), target_id, source="web")
        return self._ok(request, {"plan": runtime.model_view(plan)})

    async def _apply(self, request: AgentRequest, entry: runtime.SessionRollback, params: dict) -> AgentResponse:
        from openjiuwen.harness.recoverable import RollbackApproval

        target_id = str(params.get("checkpoint_id") or "")
        chain = await entry.harness.history(entry.agent_session_id())
        target = next((c for c in chain if c.checkpoint_id == target_id), None)
        if target is None:
            return build_error_response(request, f"checkpoint {target_id} is not on the history", code="BAD_REQUEST")
        result = await entry.harness.apply_rollback(RollbackApproval(
            plan_id=str(params.get("plan_id") or ""),
            target_id=target_id,
            cancelled_effect_ids=_ids(params.get("cancelled_effect_ids")),
            confirmed_effect_ids=_ids(params.get("confirmed_effect_ids")),
        ))
        # The context went back to the target even when some undo failed; the page follows it.
        history = await asyncio.to_thread(runtime.cut_history_after, entry.session_id, target.created_at)
        note = str(params.get("note") or "").strip()
        if note:
            await asyncio.to_thread(runtime.append_rollback_note, entry.session_id, note)
        history["boundary_rebound"] = await runtime.rebind_history_boundary(entry)
        return self._ok(request, {"result": runtime.model_view(result), "history": history})
