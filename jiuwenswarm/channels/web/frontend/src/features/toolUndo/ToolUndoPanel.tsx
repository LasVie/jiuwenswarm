/**
 * 聊天页顶部的「撤销」入口：抽屉按轮列出本会话每次工具调用改了什么、怎么撤销。
 * 勾选操作或整轮撤销后先看撤销单（连带项、之后被改过的文件、可取消的命令、撤不了的部分），确认才执行。
 * 智能体运行中不能撤销；对话不回退，撤了什么会在下一轮告诉模型。
 * 后端未开启工具撤销（JIUWENSWARM_TOOL_UNDO）时不渲染。
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { RefreshCw, Undo2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button, Dialog, Tag } from '../../components/ui';
import {
  applyUndo,
  declineUndo,
  listRounds,
  planUndo,
  type OperationView,
  type RoundView,
  type RoundsResponse,
  type UndoPlan,
  type UndoResult,
} from './toolUndoApi';
import './ToolUndoPanel.css';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function OperationRow({
  op,
  checked,
  disabled,
  onToggle,
}: {
  op: OperationView;
  checked: boolean;
  disabled: boolean;
  onToggle: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  const what = op.undo_of.length > 0 ? t('toolUndo.undoOf', { ids: op.undo_of.map((n) => `#${n}`).join(', ') }) : op.args_summary;
  const shownFiles = op.files.slice(0, 8).join(', ') + (op.files.length > 8 ? ` …(${op.files.length})` : '');
  return (
    <li className={`tool-undo-op ${op.undoable ? '' : 'tool-undo-op--greyed'}`} data-testid="tool-undo-op" data-variant={op.op_id}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled || !op.undoable}
        data-testid="tool-undo-op-checkbox"
        data-variant={op.op_id}
        aria-label={`#${op.op_id}`}
        onChange={(event) => onToggle(event.target.checked)}
      />
      <div className="tool-undo-op__body">
        <div className="tool-undo-op__title">
          <span>
            #{op.op_id} {op.tool_name}: {what}
          </span>
          {op.undone_by ? <Tag variant="success">{t('toolUndo.undoneBy', { id: op.undone_by })}</Tag> : null}
          {!op.undone_by && !op.undoable ? <Tag variant="neutral">{t('toolUndo.cannotUndo')}</Tag> : null}
          {op.undo_of.length > 0 ? (
            <Tag variant="info">{op.initiator === 'model' ? t('toolUndo.byModel') : t('toolUndo.byHuman')}</Tag>
          ) : null}
        </div>
        {op.files.length > 0 ? <div className="tool-undo-op__line">{t('toolUndo.files', { files: shownFiles })}</div> : null}
        {op.undoable && op.undo.length > 0 ? (
          <div className="tool-undo-op__line">{t('toolUndo.how', { how: op.undo.join('; ') })}</div>
        ) : null}
        {!op.undoable && !op.undone_by && op.reason ? (
          <div className="tool-undo-op__line">{t('toolUndo.reason', { reason: op.reason })}</div>
        ) : null}
      </div>
    </li>
  );
}

function PlanBody({
  plan,
  included,
  cancelled,
  onInclude,
  onCancel,
  disabled,
}: {
  plan: UndoPlan;
  included: Set<string>;
  cancelled: Set<string>;
  onInclude: (path: string, checked: boolean) => void;
  onCancel: (actionId: string, run: boolean) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="tool-undo-plan" data-testid="tool-undo-plan-body">
      <p className="tool-undo-plan__muted">{t('toolUndo.plan.hint')}</p>
      {plan.operations.map((op) => (
        <section key={op.op_id} className="tool-undo-plan__section" data-testid="tool-undo-plan-op" data-variant={op.op_id}>
          <h3>
            #{op.op_id} {op.tool_name}: {op.args_summary}
          </h3>
          {op.pulled_in ? <p className="tool-undo-plan__warning">{t('toolUndo.plan.pulledIn')}</p> : null}
          <ul className="tool-undo-plan__effects">
            {op.actions.map((action) => {
              const label = `${t(`toolUndo.action.${action.kind}`)} `;
              if (action.kind === 'command') {
                return (
                  <li key={action.action_id}>
                    <label>
                      <input
                        type="checkbox"
                        checked={!cancelled.has(action.action_id)}
                        disabled={disabled}
                        data-testid="tool-undo-plan-command"
                        data-variant={action.action_id}
                        onChange={(event) => onCancel(action.action_id, event.target.checked)}
                      />
                      <span className="tool-undo-plan__effect">
                        <span>{label}</span>
                        <code>{action.target}</code>
                        {action.detail ? <span className="tool-undo-plan__muted">{action.detail}</span> : null}
                      </span>
                    </label>
                  </li>
                );
              }
              if (plan.changed_after.includes(action.target)) {
                return (
                  <li key={action.action_id}>
                    <label className="tool-undo-plan__warning">
                      <input
                        type="checkbox"
                        checked={included.has(action.target)}
                        disabled={disabled}
                        data-testid="tool-undo-plan-include"
                        data-variant={action.target}
                        onChange={(event) => onInclude(action.target, event.target.checked)}
                      />
                      <span className="tool-undo-plan__effect">
                        <span>
                          {label}
                          <code>{action.target}</code>
                        </span>
                        <span>{t('toolUndo.plan.changedAfter')}</span>
                      </span>
                    </label>
                  </li>
                );
              }
              return (
                <li key={action.action_id}>
                  · {label}
                  <code>{action.target}</code>
                </li>
              );
            })}
          </ul>
          {op.blockers.map((blocker) => (
            <p key={blocker} className="tool-undo-plan__error">
              {t('toolUndo.plan.blocker', { reason: blocker })}
            </p>
          ))}
        </section>
      ))}
    </div>
  );
}

function ResultBody({ result }: { result: UndoResult }) {
  const { t } = useTranslation();
  return (
    <div className="tool-undo-plan" data-testid="tool-undo-result-body">
      <p className="tool-undo-plan__summary">
        <Tag variant={result.status === 'completed' ? 'success' : 'warning'} data-testid="tool-undo-result-status">
          {t(`toolUndo.result.${result.status === 'completed' ? 'completed' : 'partial'}`)}
        </Tag>
      </p>
      {result.operations.map((op) => (
        <section key={op.op_id} className="tool-undo-plan__section">
          <h3>
            #{op.op_id} {op.tool_name}: {op.undone ? t('toolUndo.result.undone') : t('toolUndo.result.notUndone')}
          </h3>
          <ul className="tool-undo-plan__paths">
            {op.actions.map((action) => (
              <li key={action.action_id} className={action.outcome === 'failed' ? 'tool-undo-plan__error' : undefined}>
                {t(`toolUndo.action.${action.kind}`)} <code>{action.target}</code>:{' '}
                {action.outcome ? t(`toolUndo.outcome.${action.outcome}`) : ''}
                {action.message ? ` (${action.message})` : ''}
              </li>
            ))}
          </ul>
        </section>
      ))}
      <p className="tool-undo-plan__muted">{t('toolUndo.result.noteTitle')}</p>
      <pre className="tool-undo-plan__note" data-testid="tool-undo-result-note">
        {result.note}
      </pre>
    </div>
  );
}

type DialogState =
  | { phase: 'planning' }
  | { phase: 'plan'; plan: UndoPlan }
  | { phase: 'applying'; plan: UndoPlan }
  | { phase: 'done'; result: UndoResult }
  | { phase: 'error'; message: string };

export function ToolUndoHeaderButton({ sessionId, busy }: { sessionId: string | null; busy: boolean }) {
  const { t } = useTranslation();
  const titleId = useId();
  const [info, setInfo] = useState<RoundsResponse | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [included, setIncluded] = useState<Set<string>>(new Set());
  const [cancelled, setCancelled] = useState<Set<string>>(new Set());

  const refresh = useCallback(async () => {
    if (!sessionId) return;
    setLoading(true);
    setListError('');
    try {
      const response = await listRounds(sessionId);
      setInfo(response);
      const undoable = new Set((response.rounds ?? []).flatMap((r) => r.operations).filter((o) => o.undoable).map((o) => o.op_id));
      setSelected((current) => new Set([...current].filter((id) => undoable.has(id))));
    } catch (error) {
      setListError(errorText(error));
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    setInfo(null);
    setOpen(false);
    setSelected(new Set());
    if (!sessionId) return;
    let alive = true;
    listRounds(sessionId)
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

  const startPlan = async (opIds: number[]) => {
    if (opIds.length === 0) return;
    setIncluded(new Set());
    setCancelled(new Set());
    setDialog({ phase: 'planning' });
    try {
      const { plan } = await planUndo(sessionId, opIds);
      setDialog({ phase: 'plan', plan });
    } catch (error) {
      setDialog({ phase: 'error', message: errorText(error) });
    }
  };

  const toggleIn = <T,>(set: Set<T>, value: T, add: boolean) => {
    const next = new Set(set);
    if (add) next.add(value);
    else next.delete(value);
    return next;
  };

  const apply = async () => {
    if (dialog?.phase !== 'plan') return;
    const { plan } = dialog;
    setDialog({ phase: 'applying', plan });
    try {
      const { result } = await applyUndo({
        sessionId,
        planId: plan.plan_id,
        includeChanged: [...included],
        cancelledActions: [...cancelled],
      });
      setSelected(new Set());
      setDialog({ phase: 'done', result });
    } catch (error) {
      setDialog({ phase: 'error', message: errorText(error) });
    }
  };

  const closeDialog = () => {
    const current = dialog;
    setDialog(null);
    if (current?.phase === 'plan') void declineUndo(sessionId, current.plan.plan_id).catch(() => undefined);
    void refresh();
  };

  const rounds: RoundView[] = info.rounds ?? [];
  const locked = busy || info.available === false;
  const drawer = open
    ? createPortal(
        <aside className="tool-undo-drawer" data-testid="tool-undo-drawer" aria-label={t('toolUndo.title')}>
          <header className="tool-undo-drawer__header">
            <div className="tool-undo-drawer__heading">
              <h2 data-testid="tool-undo-drawer-title">{t('toolUndo.title')}</h2>
              {info.root ? (
                <div className="tool-undo-drawer__root" title={info.root} data-testid="tool-undo-drawer-root">
                  {info.root}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              className="chat-header-icon-btn"
              data-testid="tool-undo-drawer-refresh"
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
              data-testid="tool-undo-drawer-close"
              aria-label={t('common.close')}
              title={t('common.close')}
              onClick={() => setOpen(false)}
            >
              <X size={16} aria-hidden />
            </button>
          </header>
          {busy ? (
            <p className="tool-undo-drawer__notice" data-testid="tool-undo-drawer-busy">
              {t('toolUndo.busy')}
            </p>
          ) : null}
          {info.available === false && info.reason ? (
            <p className="tool-undo-drawer__notice" data-testid="tool-undo-drawer-unavailable">
              {t('toolUndo.unavailable', { reason: info.reason })}
            </p>
          ) : null}
          {listError ? (
            <p className="tool-undo-drawer__error" role="alert" data-testid="tool-undo-drawer-error">
              {listError}
            </p>
          ) : null}
          <div className="tool-undo-drawer__actions">
            <Button
              size="sm"
              variant="danger"
              data-testid="tool-undo-selected"
              disabled={locked || selected.size === 0}
              onClick={() => void startPlan([...selected])}
            >
              {t('toolUndo.undoSelected', { count: selected.size })}
            </Button>
          </div>
          {rounds.length === 0 && info.available !== false ? (
            <p className="tool-undo-drawer__notice" data-testid="tool-undo-drawer-empty">
              {t('toolUndo.empty')}
            </p>
          ) : null}
          <ol className="tool-undo-drawer__list" data-testid="tool-undo-round-list">
            {rounds.map((round) => {
              const undoable = round.operations.filter((o) => o.undoable).map((o) => o.op_id);
              return (
                <li key={round.round} className="tool-undo-round" data-testid="tool-undo-round" data-variant={round.round}>
                  <div className="tool-undo-round__head">
                    <strong>{t('toolUndo.round', { round: round.round })}</strong>
                    <span className="tool-undo-round__query" title={round.query}>
                      {round.query || t('toolUndo.resumed')}
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      data-testid="tool-undo-round-undo"
                      data-variant={round.round}
                      disabled={locked || undoable.length === 0}
                      onClick={() => void startPlan(undoable)}
                    >
                      {t('toolUndo.undoRound')}
                    </Button>
                  </div>
                  {round.operations.length === 0 ? (
                    <p className="tool-undo-op tool-undo-op--greyed">{t('toolUndo.noChanges')}</p>
                  ) : (
                    <ul className="tool-undo-round__ops">
                      {round.operations.map((op) => (
                        <OperationRow
                          key={op.op_id}
                          op={op}
                          checked={selected.has(op.op_id)}
                          disabled={locked}
                          onToggle={(checked) => setSelected((set) => toggleIn(set, op.op_id, checked))}
                        />
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ol>
        </aside>,
        document.body,
      )
    : null;

  const applying = dialog?.phase === 'applying';
  let dialogTitle = t('toolUndo.plan.loading');
  if (dialog?.phase === 'plan' || dialog?.phase === 'applying') {
    dialogTitle = t('toolUndo.plan.title', { count: dialog.plan.operations.length });
  } else if (dialog?.phase === 'done') {
    dialogTitle = t('toolUndo.result.title');
  } else if (dialog?.phase === 'error') {
    dialogTitle = t('toolUndo.plan.refused');
  }
  return (
    <>
      <button
        type="button"
        className={`chat-header-icon-btn ${open ? 'chat-header-icon-btn--active' : ''}`}
        data-testid="tool-undo-header-toggle"
        aria-pressed={open}
        title={t('toolUndo.title')}
        aria-label={t('toolUndo.title')}
        onClick={() => setOpen((value) => !value)}
      >
        <Undo2 size={16} strokeWidth={2} aria-hidden />
      </button>
      {drawer}
      <Dialog open={dialog !== null} titleId={titleId} closeDisabled={applying} onCancel={closeDialog}>
        {dialog ? (
          <div className="tool-undo-dialog" data-testid="tool-undo-plan-dialog" data-variant={dialog.phase}>
            <header className="tool-undo-dialog__header">
              <h2 id={titleId}>{dialogTitle}</h2>
            </header>
            <div className="tool-undo-dialog__body">
              {dialog.phase === 'planning' ? <p className="tool-undo-plan__muted">{t('toolUndo.plan.loading')}</p> : null}
              {dialog.phase === 'plan' || dialog.phase === 'applying' ? (
                <PlanBody
                  plan={dialog.plan}
                  included={included}
                  cancelled={cancelled}
                  onInclude={(path, checked) => setIncluded((set) => toggleIn(set, path, checked))}
                  onCancel={(actionId, run) => setCancelled((set) => toggleIn(set, actionId, !run))}
                  disabled={applying}
                />
              ) : null}
              {dialog.phase === 'done' ? <ResultBody result={dialog.result} /> : null}
              {dialog.phase === 'error' ? (
                <p className="tool-undo-plan__error" role="alert" data-testid="tool-undo-plan-error">
                  {dialog.message}
                </p>
              ) : null}
            </div>
            <footer className="tool-undo-dialog__footer">
              {dialog.phase === 'done' || dialog.phase === 'error' ? (
                <Button size="sm" variant="primary" data-testid="tool-undo-plan-close" onClick={closeDialog}>
                  {t('common.close')}
                </Button>
              ) : (
                <>
                  <Button size="sm" data-testid="tool-undo-plan-cancel" disabled={applying} onClick={closeDialog}>
                    {t('common.cancel')}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    data-testid="tool-undo-plan-confirm"
                    loading={applying}
                    disabled={dialog.phase !== 'plan' || busy}
                    onClick={() => void apply()}
                  >
                    {t('toolUndo.plan.confirm')}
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
