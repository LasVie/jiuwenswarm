/**
 * 工具撤销（agent-core openjiuwen.harness.revert）的请求。后端开关：JIUWENSWARM_TOOL_REVERT=1。
 * 字段名与 openjiuwen.harness.revert.models 的 RoundView / RevertPlan / RevertResult 一致。
 */
import { webRequest } from '../../services/webClient';

export interface OperationView {
  op_id: number;
  round: number;
  tool_name: string;
  args_summary: string;
  status: string;
  revertible: boolean;
  reason: string;
  /** 调用在记录结果前中断（进程退出或本轮被取消）：改动未知，不可撤销。仍在运行的调用 status 也是 intended，但这里为 false。 */
  interrupted?: boolean;
  reverted_by: number | null;
  revert_of: number[];
  initiator: 'human' | 'model' | null;
  files: string[];
  revert: string[];
}

export interface RoundView {
  round: number;
  query: string;
  started_at: number;
  ended_at: number | null;
  operations: OperationView[];
}

export interface RoundsResponse {
  enabled: boolean;
  available?: boolean;
  reason?: string;
  root?: string;
  rounds?: RoundView[];
}

export type ActionKind = 'stop' | 'command' | 'remove_env' | 'restore_env' | 'write' | 'delete' | 'external';
export type ActionOutcome = 'reverted' | 'failed' | 'kept' | 'cancelled' | 'skipped';

export interface RevertAction {
  action_id: string;
  op_id: number;
  kind: ActionKind;
  target: string;
  detail: string;
  outcome: ActionOutcome | null;
  message: string;
}

export interface PlannedOperation {
  op_id: number;
  round: number;
  tool_name: string;
  args_summary: string;
  pulled_in: boolean;
  actions: RevertAction[];
  blockers: string[];
  reverted: boolean;
}

export interface RevertPlan {
  plan_id: string;
  initiator: 'human' | 'model';
  reason: string;
  selected: number[];
  operations: PlannedOperation[];
  changed_after: string[];
}

export interface RevertResult {
  plan_id: string;
  status: 'completed' | 'partial' | string;
  revert_op_id: number | null;
  operations: PlannedOperation[];
  note: string;
}

export function listRounds(sessionId: string): Promise<RoundsResponse> {
  return webRequest<RoundsResponse>('revert.rounds', { session_id: sessionId });
}

export function planRevert(sessionId: string, opIds: number[]): Promise<{ plan: RevertPlan }> {
  return webRequest('revert.plan', { session_id: sessionId, op_ids: opIds }, { timeoutMs: 120000 });
}

export function applyRevert(params: {
  sessionId: string;
  planId: string;
  includeChanged: string[];
  cancelledActions: string[];
}): Promise<{ result: RevertResult }> {
  return webRequest(
    'revert.apply',
    {
      session_id: params.sessionId,
      plan_id: params.planId,
      include_changed: params.includeChanged,
      cancelled_actions: params.cancelledActions,
    },
    { timeoutMs: 600000 },
  );
}

export function declineRevert(sessionId: string, planId: string): Promise<unknown> {
  return webRequest('revert.decline', { session_id: sessionId, plan_id: planId });
}
