/**
 * 工具撤销（agent-core openjiuwen.harness.undo）的请求。后端开关：JIUWENSWARM_TOOL_UNDO=1。
 * 字段名与 openjiuwen.harness.undo.models 的 RoundView / UndoPlan / UndoResult 一致。
 */
import { webRequest } from '../../services/webClient';

export interface OperationView {
  op_id: number;
  round: number;
  tool_name: string;
  args_summary: string;
  status: string;
  undoable: boolean;
  reason: string;
  undone_by: number | null;
  undo_of: number[];
  initiator: 'human' | 'model' | null;
  files: string[];
  undo: string[];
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
export type ActionOutcome = 'undone' | 'failed' | 'kept' | 'cancelled' | 'skipped';

export interface UndoAction {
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
  actions: UndoAction[];
  blockers: string[];
  undone: boolean;
}

export interface UndoPlan {
  plan_id: string;
  initiator: 'human' | 'model';
  reason: string;
  selected: number[];
  operations: PlannedOperation[];
  changed_after: string[];
}

export interface UndoResult {
  plan_id: string;
  status: 'completed' | 'partial' | string;
  undo_op_id: number | null;
  operations: PlannedOperation[];
  note: string;
}

export function listRounds(sessionId: string): Promise<RoundsResponse> {
  return webRequest<RoundsResponse>('undo.rounds', { session_id: sessionId });
}

export function planUndo(sessionId: string, opIds: number[]): Promise<{ plan: UndoPlan }> {
  return webRequest('undo.plan', { session_id: sessionId, op_ids: opIds }, { timeoutMs: 120000 });
}

export function applyUndo(params: {
  sessionId: string;
  planId: string;
  includeChanged: string[];
  cancelledActions: string[];
}): Promise<{ result: UndoResult }> {
  return webRequest(
    'undo.apply',
    {
      session_id: params.sessionId,
      plan_id: params.planId,
      include_changed: params.includeChanged,
      cancelled_actions: params.cancelledActions,
    },
    { timeoutMs: 600000 },
  );
}

export function declineUndo(sessionId: string, planId: string): Promise<unknown> {
  return webRequest('undo.decline', { session_id: sessionId, plan_id: planId });
}
