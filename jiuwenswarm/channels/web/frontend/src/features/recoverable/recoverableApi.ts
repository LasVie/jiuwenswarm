/**
 * 会话回退（agent-core Recoverable Harness）的请求。后端开关：JIUWENSWARM_RECOVERABLE=1。
 * 字段名与 openjiuwen.harness.recoverable.models 的 RollbackPlan / RollbackResult 一致。
 */
import { webRequest } from '../../services/webClient';

export interface CheckpointView {
  checkpoint_id: string;
  seq: number;
  kind: 'step' | 'rollback';
  label: string;
  created_at: number;
  is_head: boolean;
}

export interface CheckpointsResponse {
  enabled: boolean;
  available?: boolean;
  reason?: string;
  root?: string;
  checkpoints?: CheckpointView[];
}

export type EffectAction = 'undo' | 'irreversible' | 'cannot_undo' | 'unknown' | 'review' | 'retained';

export interface PlannedEffect {
  record_id: string;
  tool_name: string;
  args_summary: string;
  action: EffectAction;
  undo_tool?: string | null;
  undo_args?: Record<string, unknown> | null;
  path?: string | null;
  outcome?: 'undone' | 'cancelled' | 'failed' | 'pending' | 'kept' | null;
  detail?: string;
}

export interface PackageChange {
  env: string;
  remove: string[];
  install: Record<string, string>;
  error?: string | null;
}

export interface PausedCall {
  tool_call_id: string;
  tool_name: string;
  args_summary: string;
}

export interface RollbackPlan {
  plan_id: string;
  target_id: string;
  abandoned_ids: string[];
  workspace_restored: boolean;
  files_to_write: string[];
  files_to_delete: string[];
  unrecoverable_files: string[];
  build_outputs_to_delete: string[];
  lost_commits?: number | null;
  effects: PlannedEffect[];
  processes_to_stop: number[];
  package_changes: PackageChange[];
  cancelled_calls: PausedCall[];
}

export interface RollbackResult {
  status: 'completed' | 'partial' | string;
  effects: PlannedEffect[];
  processes_stopped: number[];
  package_changes: PackageChange[];
  workspace_restored: boolean;
  files_written: string[];
  files_deleted: string[];
  build_outputs_deleted: string[];
  unrestored_files: string[];
}

export function listCheckpoints(sessionId: string): Promise<CheckpointsResponse> {
  return webRequest<CheckpointsResponse>('recoverable.checkpoints', { session_id: sessionId });
}

export function planRollback(sessionId: string, checkpointId: string): Promise<{ plan: RollbackPlan }> {
  return webRequest('recoverable.plan', { session_id: sessionId, checkpoint_id: checkpointId }, { timeoutMs: 120000 });
}

export function applyRollback(params: {
  sessionId: string;
  plan: RollbackPlan;
  cancelledEffectIds: string[];
  confirmedEffectIds: string[];
  note: string;
}): Promise<{ result: RollbackResult }> {
  return webRequest(
    'recoverable.apply',
    {
      session_id: params.sessionId,
      plan_id: params.plan.plan_id,
      checkpoint_id: params.plan.target_id,
      cancelled_effect_ids: params.cancelledEffectIds,
      confirmed_effect_ids: params.confirmedEffectIds,
      note: params.note,
    },
    { timeoutMs: 600000 },
  );
}

export function declineRollback(sessionId: string, planId: string): Promise<unknown> {
  return webRequest('recoverable.decline', { session_id: sessionId, plan_id: planId });
}

/** App 监听此事件，重新拉取该会话的聊天历史。 */
export const HISTORY_REFRESH_EVENT = 'jiuwen:history-refresh';

export function requestHistoryRefresh(sessionId: string): void {
  window.dispatchEvent(new CustomEvent(HISTORY_REFRESH_EVENT, { detail: { sessionId } }));
}
