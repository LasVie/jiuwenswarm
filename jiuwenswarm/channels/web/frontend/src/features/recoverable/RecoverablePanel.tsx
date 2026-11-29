/**
 * 聊天页顶部的「检查点」入口：抽屉列出本会话的检查点，选一个生成回退计划，
 * 确认框列出要恢复的文件、要执行的反向命令（可逐条取消）和撤销不了的项，确认后执行。
 * 后端未开启回退（JIUWENSWARM_RECOVERABLE）时不渲染。
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { History, RefreshCw, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button, Dialog, Tag } from '../../components/ui';
import {
  applyRollback,
  declineRollback,
  listCheckpoints,
  planRollback,
  requestHistoryRefresh,
  type CheckpointView,
  type CheckpointsResponse,
  type PlannedEffect,
  type RollbackPlan,
  type RollbackResult,
} from './recoverableApi';
import './RecoverablePanel.css';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function undoText(effect: PlannedEffect): string {
  if (effect.path) return effect.path;
  const command = effect.undo_args?.command;
  if (typeof command === 'string') return command;
  return effect.undo_args ? `${effect.undo_tool ?? ''} ${JSON.stringify(effect.undo_args)}`.trim() : '';
}

function PathList({ testId, title, paths }: { testId: string; title: string; paths: string[] }) {
  if (paths.length === 0) return null;
  return (
    <section className="recoverable-plan__section" data-testid={testId}>
      <h3>
        {title}
        <span className="recoverable-plan__count">{paths.length}</span>
      </h3>
      <ul className="recoverable-plan__paths">
        {paths.map((path) => (
          <li key={path}>{path}</li>
        ))}
      </ul>
    </section>
  );
}

function PlanBody({
  plan,
  cancelled,
  confirmed,
  onToggle,
  disabled,
}: {
  plan: RollbackPlan;
  cancelled: Set<string>;
  confirmed: Set<string>;
  onToggle: (effect: PlannedEffect, checked: boolean) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const runnable = plan.effects.filter((e) => e.action === 'undo' || e.action === 'review');
  const notUndone = plan.effects.filter((e) => ['irreversible', 'cannot_undo', 'unknown'].includes(e.action));
  const retained = plan.effects.filter((e) => e.action === 'retained');
  const nothing =
    runnable.length + notUndone.length === 0 &&
    plan.files_to_write.length + plan.files_to_delete.length + plan.package_changes.length === 0;
  return (
    <div className="recoverable-plan" data-testid="recoverable-plan-body">
      <p className="recoverable-plan__summary" data-testid="recoverable-plan-summary">
        {t('recoverable.plan.discards', { count: plan.abandoned_ids.length })}
      </p>
      {plan.lost_commits ? (
        <p className="recoverable-plan__warning" data-testid="recoverable-plan-lost-commits">
          {t('recoverable.plan.lostCommits', { count: plan.lost_commits })}
        </p>
      ) : null}
      {nothing ? (
        <p className="recoverable-plan__muted" data-testid="recoverable-plan-nothing">
          {t('recoverable.plan.contextOnly')}
        </p>
      ) : null}
      {runnable.length > 0 && (
        <section className="recoverable-plan__section" data-testid="recoverable-plan-undos">
          <h3>
            {t('recoverable.plan.undos')}
            <span className="recoverable-plan__count">{runnable.length}</span>
          </h3>
          <p className="recoverable-plan__muted">{t('recoverable.plan.undosHint')}</p>
          <ul className="recoverable-plan__effects">
            {runnable.map((effect) => {
              const review = effect.action === 'review';
              const checked = review ? confirmed.has(effect.record_id) : !cancelled.has(effect.record_id);
              return (
                <li key={effect.record_id} data-testid="recoverable-plan-undo-item" data-variant={effect.record_id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled}
                      data-testid="recoverable-plan-undo-checkbox"
                      data-variant={effect.record_id}
                      onChange={(event) => onToggle(effect, event.target.checked)}
                    />
                    <span className="recoverable-plan__effect">
                      <span className="recoverable-plan__effect-call">
                        {effect.tool_name}: {effect.args_summary}
                      </span>
                      <code>{undoText(effect)}</code>
                      {review ? <Tag variant="warning">{t('recoverable.plan.review')}</Tag> : null}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      <PathList testId="recoverable-plan-files-write" title={t('recoverable.plan.filesWrite')} paths={plan.files_to_write} />
      <PathList testId="recoverable-plan-files-delete" title={t('recoverable.plan.filesDelete')} paths={plan.files_to_delete} />
      <PathList
        testId="recoverable-plan-build-outputs"
        title={t('recoverable.plan.buildOutputs')}
        paths={plan.build_outputs_to_delete}
      />
      <PathList
        testId="recoverable-plan-files-unrecoverable"
        title={t('recoverable.plan.filesUnrecoverable')}
        paths={plan.unrecoverable_files}
      />
      {plan.package_changes.length > 0 && (
        <section className="recoverable-plan__section" data-testid="recoverable-plan-packages">
          <h3>{t('recoverable.plan.packages')}</h3>
          <ul className="recoverable-plan__paths">
            {plan.package_changes.map((change) => (
              <li key={change.env} data-testid="recoverable-plan-package-item" data-variant={change.env}>
                <strong>{change.env}</strong>
                {change.remove.length > 0 ? ` − ${change.remove.join(', ')}` : ''}
                {Object.keys(change.install).length > 0
                  ? ` + ${Object.entries(change.install).map(([n, v]) => `${n}@${v}`).join(', ')}`
                  : ''}
                {change.error ? <div className="recoverable-plan__error">{change.error}</div> : null}
              </li>
            ))}
          </ul>
        </section>
      )}
      {plan.processes_to_stop.length > 0 && (
        <p className="recoverable-plan__muted" data-testid="recoverable-plan-processes">
          {t('recoverable.plan.processes', { pids: plan.processes_to_stop.join(', ') })}
        </p>
      )}
      {plan.cancelled_calls.length > 0 && (
        <PathList
          testId="recoverable-plan-cancelled-calls"
          title={t('recoverable.plan.cancelledCalls')}
          paths={plan.cancelled_calls.map((c) => `${c.tool_name}: ${c.args_summary}`)}
        />
      )}
      {notUndone.length > 0 && (
        <PathList
          testId="recoverable-plan-not-undone"
          title={t('recoverable.plan.notUndone')}
          paths={notUndone.map((e) => `${e.tool_name}: ${e.args_summary}${e.detail ? ` (${e.detail})` : ''}`)}
        />
      )}
      {retained.length > 0 && (
        <PathList
          testId="recoverable-plan-retained"
          title={t('recoverable.plan.retained')}
          paths={retained.map((e) => `${e.tool_name}: ${e.args_summary}`)}
        />
      )}
      {!plan.workspace_restored ? (
        <p className="recoverable-plan__warning" data-testid="recoverable-plan-no-files">
          {t('recoverable.plan.noFiles')}
        </p>
      ) : null}
    </div>
  );
}

function ResultBody({ result }: { result: RollbackResult }) {
  const { t } = useTranslation();
  const failed = result.effects.filter((e) => e.outcome === 'failed' || e.outcome === 'pending');
  const undone = result.effects.filter((e) => e.outcome === 'undone');
  const packageErrors = result.package_changes.filter((c) => c.error);
  return (
    <div className="recoverable-plan" data-testid="recoverable-result-body">
      <p className="recoverable-plan__summary">
        <Tag variant={result.status === 'completed' ? 'success' : 'warning'} data-testid="recoverable-result-status">
          {t(`recoverable.result.status.${result.status === 'completed' ? 'completed' : 'partial'}`)}
        </Tag>
      </p>
      <p className="recoverable-plan__muted" data-testid="recoverable-result-counts">
        {t('recoverable.result.counts', {
          written: result.files_written.length,
          deleted: result.files_deleted.length,
          undone: undone.length,
        })}
      </p>
      <PathList
        testId="recoverable-result-failed"
        title={t('recoverable.result.failed')}
        paths={failed.map((e) => `${e.tool_name}: ${undoText(e)}${e.detail ? ` — ${e.detail}` : ''}`)}
      />
      <PathList
        testId="recoverable-result-unrestored"
        title={t('recoverable.result.unrestored')}
        paths={result.unrestored_files}
      />
      <PathList
        testId="recoverable-result-package-errors"
        title={t('recoverable.result.packageErrors')}
        paths={packageErrors.map((c) => `${c.env}: ${c.error}`)}
      />
      <p className="recoverable-plan__muted">{t('recoverable.result.nextRound')}</p>
    </div>
  );
}

type DialogState =
  | { phase: 'planning'; target: CheckpointView }
  | { phase: 'plan'; target: CheckpointView; plan: RollbackPlan }
  | { phase: 'applying'; target: CheckpointView; plan: RollbackPlan }
  | { phase: 'done'; target: CheckpointView; result: RollbackResult }
  | { phase: 'error'; target: CheckpointView; plan?: RollbackPlan; message: string };

export function RecoverableHeaderButton({ sessionId, busy }: { sessionId: string | null; busy: boolean }) {
  const { t } = useTranslation();
  const titleId = useId();
  const [info, setInfo] = useState<CheckpointsResponse | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [cancelled, setCancelled] = useState<Set<string>>(new Set());
  const [confirmed, setConfirmed] = useState<Set<string>>(new Set());

  const refresh = useCallback(async () => {
    if (!sessionId) return;
    setLoading(true);
    setListError('');
    try {
      setInfo(await listCheckpoints(sessionId));
    } catch (error) {
      setListError(errorText(error));
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    setInfo(null);
    setOpen(false);
    if (!sessionId) return;
    let alive = true;
    listCheckpoints(sessionId)
      .then((response) => {
        if (alive) setInfo(response);
      })
      .catch(() => {
        // 后端没有这组请求（未合入或未开启）时不显示入口。
        if (alive) setInfo({ enabled: false });
      });
    return () => {
      alive = false;
    };
  }, [sessionId]);

  useEffect(() => {
    if (open && !busy) void refresh();
  }, [open, busy, refresh]);

  if (!sessionId || !info?.enabled) return null;

  const startPlan = async (target: CheckpointView) => {
    setCancelled(new Set());
    setConfirmed(new Set());
    setDialog({ phase: 'planning', target });
    try {
      const { plan } = await planRollback(sessionId, target.checkpoint_id);
      setDialog({ phase: 'plan', target, plan });
    } catch (error) {
      setDialog({ phase: 'error', target, message: errorText(error) });
    }
  };

  const toggle = (effect: PlannedEffect, checked: boolean) => {
    const update = (set: Set<string>, add: boolean) => {
      const next = new Set(set);
      if (add) next.add(effect.record_id);
      else next.delete(effect.record_id);
      return next;
    };
    if (effect.action === 'review') setConfirmed((set) => update(set, checked));
    else setCancelled((set) => update(set, !checked));
  };

  const apply = async () => {
    if (dialog?.phase !== 'plan') return;
    const { target, plan } = dialog;
    setDialog({ phase: 'applying', target, plan });
    try {
      const { result } = await applyRollback({
        sessionId,
        plan,
        cancelledEffectIds: [...cancelled],
        confirmedEffectIds: [...confirmed],
        note: t('recoverable.note', { seq: target.seq, label: target.label }),
      });
      setDialog({ phase: 'done', target, result });
    } catch (error) {
      setDialog({ phase: 'error', target, plan, message: errorText(error) });
    }
  };

  const closeDialog = () => {
    const current = dialog;
    setDialog(null);
    if (current?.phase === 'plan') void declineRollback(sessionId, current.plan.plan_id).catch(() => undefined);
    if (current?.phase === 'done') {
      requestHistoryRefresh(sessionId);
      void refresh();
    }
  };

  const checkpoints = info.checkpoints ?? [];
  const drawer = open
    ? createPortal(
        <aside className="recoverable-drawer" data-testid="recoverable-drawer" aria-label={t('recoverable.title')}>
          <header className="recoverable-drawer__header">
            <div className="recoverable-drawer__heading">
              <h2 data-testid="recoverable-drawer-title">{t('recoverable.title')}</h2>
              {info.root ? (
                <div className="recoverable-drawer__root" title={info.root} data-testid="recoverable-drawer-root">
                  {info.root}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              className="chat-header-icon-btn"
              data-testid="recoverable-drawer-refresh"
              aria-label={t('common.refresh')}
              title={t('common.refresh')}
              disabled={loading}
              onClick={() => void refresh()}
            >
              <RefreshCw size={16} aria-hidden />
            </button>
            <button
              type="button"
              className="chat-header-icon-btn"
              data-testid="recoverable-drawer-close"
              aria-label={t('common.close')}
              title={t('common.close')}
              onClick={() => setOpen(false)}
            >
              <X size={16} aria-hidden />
            </button>
          </header>
          {busy ? (
            <p className="recoverable-drawer__notice" data-testid="recoverable-drawer-busy">
              {t('recoverable.busy')}
            </p>
          ) : null}
          {info.available === false ? (
            <p className="recoverable-drawer__notice" data-testid="recoverable-drawer-unavailable">
              {t('recoverable.unavailable', { reason: info.reason || '' })}
            </p>
          ) : null}
          {listError ? (
            <p className="recoverable-drawer__error" role="alert" data-testid="recoverable-drawer-error">
              {listError}
            </p>
          ) : null}
          {checkpoints.length === 0 && info.available !== false ? (
            <p className="recoverable-drawer__notice" data-testid="recoverable-drawer-empty">
              {t('recoverable.empty')}
            </p>
          ) : null}
          <ol className="recoverable-drawer__list" data-testid="recoverable-checkpoint-list">
            {checkpoints.map((checkpoint) => (
              <li
                key={checkpoint.checkpoint_id}
                className="recoverable-drawer__item"
                data-testid="recoverable-checkpoint-item"
                data-variant={checkpoint.checkpoint_id}
              >
                <div className="recoverable-drawer__item-head">
                  <span className="recoverable-drawer__seq">#{checkpoint.seq}</span>
                  <span className="recoverable-drawer__time">
                    {new Date(checkpoint.created_at * 1000).toLocaleTimeString()}
                  </span>
                  {checkpoint.is_head ? (
                    <Tag variant="info" data-testid="recoverable-checkpoint-head">
                      {t('recoverable.head')}
                    </Tag>
                  ) : null}
                  {checkpoint.kind === 'rollback' ? (
                    <Tag variant="neutral" data-testid="recoverable-checkpoint-kind-rollback">
                      {t('recoverable.kindRollback')}
                    </Tag>
                  ) : null}
                </div>
                <div className="recoverable-drawer__label" title={checkpoint.label}>
                  {checkpoint.label || t('recoverable.noLabel')}
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="recoverable-checkpoint-rollback"
                  data-variant={checkpoint.checkpoint_id}
                  disabled={busy || info.available === false}
                  onClick={() => void startPlan(checkpoint)}
                >
                  {t('recoverable.rollbackHere')}
                </Button>
              </li>
            ))}
          </ol>
        </aside>,
        document.body,
      )
    : null;

  const applying = dialog?.phase === 'applying';
  return (
    <>
      <button
        type="button"
        className={`chat-header-icon-btn ${open ? 'chat-header-icon-btn--active' : ''}`}
        data-testid="recoverable-header-toggle"
        aria-pressed={open}
        title={t('recoverable.title')}
        aria-label={t('recoverable.title')}
        onClick={() => setOpen((value) => !value)}
      >
        <History size={16} strokeWidth={2} aria-hidden />
      </button>
      {drawer}
      <Dialog open={dialog !== null} titleId={titleId} closeDisabled={applying} onCancel={closeDialog}>
        {dialog ? (
          <div className="recoverable-dialog" data-testid="recoverable-plan-dialog" data-variant={dialog.phase}>
            <header className="recoverable-dialog__header">
              <h2 id={titleId}>{t('recoverable.plan.title', { seq: dialog.target.seq })}</h2>
              <div className="recoverable-dialog__target" data-testid="recoverable-plan-target">
                {dialog.target.label}
              </div>
            </header>
            <div className="recoverable-dialog__body">
              {dialog.phase === 'planning' ? <p className="recoverable-plan__muted">{t('recoverable.plan.loading')}</p> : null}
              {dialog.phase === 'plan' || dialog.phase === 'applying' ? (
                <PlanBody
                  plan={dialog.plan}
                  cancelled={cancelled}
                  confirmed={confirmed}
                  onToggle={toggle}
                  disabled={applying}
                />
              ) : null}
              {dialog.phase === 'done' ? <ResultBody result={dialog.result} /> : null}
              {dialog.phase === 'error' ? (
                <p className="recoverable-plan__error" role="alert" data-testid="recoverable-plan-error">
                  {dialog.message}
                </p>
              ) : null}
            </div>
            <footer className="recoverable-dialog__footer">
              {dialog.phase === 'done' || dialog.phase === 'error' ? (
                <Button size="sm" variant="primary" data-testid="recoverable-plan-close" onClick={closeDialog}>
                  {t('common.close')}
                </Button>
              ) : (
                <>
                  <Button size="sm" data-testid="recoverable-plan-cancel" disabled={applying} onClick={closeDialog}>
                    {t('common.cancel')}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    data-testid="recoverable-plan-confirm"
                    loading={applying}
                    disabled={dialog.phase !== 'plan' || busy}
                    onClick={() => void apply()}
                  >
                    {t('recoverable.plan.confirm')}
                  </Button>
                </>
              )}
            </footer>
          </div>
        ) : null}
      </Dialog>
    </>
  );
}
