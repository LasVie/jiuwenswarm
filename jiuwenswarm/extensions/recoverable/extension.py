# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Gateway side of session rollback: forward ``recoverable.*`` from the web page to the AgentServer.

The Gateway forwards only the methods it lists. This plugin registers the
rollback methods on the web channel and passes each request to the AgentServer,
where ``RecoverableAdapter`` handles it. Off unless ``JIUWENSWARM_RECOVERABLE=1``;
while off, the methods answer ``APPLICATION_PLUGIN_DISABLED`` and the page hides
its entry.
"""

from __future__ import annotations

import logging
import os
from typing import Any

from agent_gateway.common.request_identity import apply_routing_metadata
from agent_gateway.extensions.sdk import ApplicationPluginExtension, ApplicationPluginServices
from agent_gateway.routing.e2a_proxy import fetch_agent_unary

# Registers the recoverable.* members of ReqMethod in this process as well.
from jiuwenswarm.common.schema.message import ReqMethod

logger = logging.getLogger(__name__)

_METHODS = (
    ReqMethod.RECOVERABLE_CHECKPOINTS,
    ReqMethod.RECOVERABLE_PLAN,
    ReqMethod.RECOVERABLE_APPLY,
    ReqMethod.RECOVERABLE_DECLINE,
)
# Applying runs undo commands and reinstalls packages; give it time.
_TIMEOUT_SECONDS = 600


class RecoverableApplicationPlugin(ApplicationPluginExtension):
    plugin_id = "recoverable"

    def is_enabled(self) -> bool:
        return os.getenv("JIUWENSWARM_RECOVERABLE", "").strip().lower() in ("1", "true", "yes", "on")

    async def initialize(self, config: Any) -> None:
        del config

    async def shutdown(self) -> None:
        return None

    def bind_web_channel(self, channel: Any, services: ApplicationPluginServices) -> None:
        agent_client = services.require_agent_client()

        def forward(method: ReqMethod):
            async def handler(ws, req_id, params, session_id):  # noqa: ANN001
                params = params if isinstance(params, dict) else {}
                routing = getattr(ws, "_web_routing", None)
                ok, payload = await fetch_agent_unary(
                    agent_client=agent_client,
                    req_method=method,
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
                        error=str(payload.get("error") or "rollback request failed"),
                        code=str(payload.get("code") or "INTERNAL_ERROR"),
                    )

            return handler

        for method in _METHODS:
            channel.register_method(method.value, forward(method))


async def register_extensions(registry: Any) -> list[RecoverableApplicationPlugin]:
    extension = RecoverableApplicationPlugin()
    registry.register_application_plugin(extension)
    return [extension]
