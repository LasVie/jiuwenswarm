# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Gateway side of tool revert: forward ``revert.*`` from the web page to the AgentServer.

The Gateway forwards only the methods it lists. This plugin registers the revert
methods on the web channel and passes each request to the AgentServer, where
``ToolRevertAdapter`` handles it. Off unless ``JIUWENSWARM_TOOL_REVERT=1``; while
off, the methods answer ``APPLICATION_PLUGIN_DISABLED`` and the page hides its
entry.
"""

from __future__ import annotations

import os
from typing import Any

from agent_gateway.common.protocol_compat import ensure_protocol_member
from agent_gateway.common.request_identity import apply_routing_metadata
from agent_gateway.common.request_method import parse_request_method
from agent_gateway.routing.e2a_proxy import fetch_agent_unary
from e2a.message import ReqMethod as ProtocolReqMethod

from jiuwenswarm.common.schema.message import ReqMethod
from jiuwenswarm.extensions.sdk import ApplicationPluginExtension, ApplicationPluginServices

_METHODS = (ReqMethod.REVERT_ROUNDS, ReqMethod.REVERT_PLAN, ReqMethod.REVERT_APPLY, ReqMethod.REVERT_DECLINE)
# Applying runs revert commands and reinstalls packages; give it time.
_TIMEOUT_SECONDS = 600


class ToolRevertApplicationPlugin(ApplicationPluginExtension):
    """Expose the revert RPCs through the Web channel."""

    plugin_id = "tool-revert"

    def is_enabled(self) -> bool:
        return os.getenv("JIUWENSWARM_TOOL_REVERT", "").strip().lower() in ("1", "true", "yes", "on")

    async def initialize(self, config: Any) -> None:
        del config

    async def shutdown(self) -> None:
        return None

    def bind_web_channel(self, channel: Any, services: ApplicationPluginServices) -> None:
        agent_client = services.require_agent_client()

        def forward(method: ReqMethod):
            # The pinned protocol does not list the revert methods; the Gateway proxy takes only its members.
            ensure_protocol_member(ProtocolReqMethod, method.name, method.value)
            gateway_method = parse_request_method(method.value)

            async def handler(ws, req_id, params, session_id):  # noqa: ANN001
                params = params if isinstance(params, dict) else {}
                routing = getattr(ws, "_web_routing", None)
                ok, payload = await fetch_agent_unary(
                    agent_client=agent_client,
                    req_method=gateway_method,
                    params=params,
                    session_id=str(params.get("session_id") or session_id or "") or None,
                    user_id=channel.connection_user_id(ws),
                    channel_id=channel.channel_id,
                    timeout_seconds=_TIMEOUT_SECONDS,
                    metadata=apply_routing_metadata(None, routing) if isinstance(routing, dict) else None,
                )
                if ok:
                    await channel.send_response(ws, req_id, ok=True, payload=payload)
                else:
                    await channel.send_response(
                        ws, req_id, ok=False,
                        error=str(payload.get("error") or "revert request failed"),
                        code=str(payload.get("code") or "INTERNAL_ERROR"),
                    )

            return handler

        for method in _METHODS:
            channel.register_method(method.value, forward(method))


async def register_extensions(registry: Any) -> list[ToolRevertApplicationPlugin]:
    extension = ToolRevertApplicationPlugin()
    registry.register_application_plugin(extension)
    return [extension]
