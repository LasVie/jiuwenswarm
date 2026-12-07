/**
 * 聊天页顶部的「撤销」入口：抽屉按轮列出本会话每次工具调用改了什么、怎么撤销。
 * 勾选操作或整轮撤销后先看撤销单（连带项、之后被改过的文件、可取消的命令、撤不了的部分），确认才执行。
 * 智能体运行中不能撤销；对话不回退，撤了什么会在下一轮告诉模型。
 * 后端未开启工具撤销（JIUWENSWARM_TOOL_REVERT）时不渲染。
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { RefreshCw, Undo2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button, Dialog, Tag } from '../../components/ui';
import {
  applyRevert,
  declineRevert,
  listRounds,
  planRevert,
  type RoundView,
  type RoundsResponse,
  type RevertPlan,
  type RevertResult,
} from './toolRevertApi';
import { OperationRow } from './OperationRow';
import { ToolRevertDrawer } from './ToolRevertDrawer';
import './ToolRevertPanel.css';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function PlanBody({
  plan,
  included,
  cancelled,
  onInclude,
  onCancel,
  disabled,
}: {
  plan: RevertPlan;
  included: Set<string>;
  cancelled: Set<string>;
  onInclude: (path: string, checked: boolean) => void;
  onCancel: (actionId: string, run: boolean) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="tool-revert-plan" data-testid="tool-revert-plan-body">
      <p className="tool-revert-plan__muted">{t('toolRevert.plan.hint')}</p>
      {plan.operations.map((op) => (
        <section key={op.op_id} className="tool-revert-plan__section" data-testid="tool-revert-plan-op" data-variant={op.op_id}>
          <h3>
            #{op.op_id} {op.tool_name}: {op.args_summary}
          </h3>
          {op.pulled_in ? <p className="tool-revert-plan__warning">{t('toolRevert.plan.pulledIn')}</p> : null}
          <ul className="tool-revert-plan__effects">
            {op.actions.map((action) => {
              const label = `${t(`toolRevert.action.${action.kind}`)} `;
              if (action.kind === 'command') {
                return (
                  <li key={action.action_id}>
                    <label>
                      <input
                        type="checkbox"
                        checked={!cancelled.has(action.action_id)}
                        disabled={disabled}
                        data-testid="tool-revert-plan-command"
                        data-variant={action.action_id}
                        onChange={(event) => onCancel(action.action_id, event.target.checked)}
                      />
                      <span className="tool-revert-plan__effect">
                        <span>{label}</span>
                        <code>{action.target}</code>
                        {action.detail ? <span className="tool-revert-plan__muted">{action.detail}</span> : null}
                      </span>
                    </label>
                  </li>
                );
              }
              if (plan.changed_after.includes(action.target)) {
                return (
                  <li key={action.action_id}>
                    <label className="tool-revert-plan__warning">
                      <input
                        type="checkbox"
                        checked={included.has(action.target)}
                        disabled={disabled}
                        data-testid="tool-revert-plan-include"
                        data-variant={action.target}
                        onChange={(event) => onInclude(action.target, event.target.checked)}
                      />
                      <span className="tool-revert-plan__effect">
                        <span>
                          {label}
                          <code>{action.target}</code>
                        </span>
                        <span>{t('toolRevert.plan.changedAfter')}</span>
                      </span>
                    </label>
                  </li>
                );
              }
              return (
                <li key={action.action_id} data-testid="tool-revert-plan-action" data-variant={action.action_id}>
                  · {label}
                  <code>{action.target}</code>
                  {action.detail ? <span className="tool-revert-plan__muted"> {action.detail}</span> : null}
                </li>
              );
            })}
          </ul>
          {op.blockers.map((blocker) => (
            <p key={blocker} className="tool-revert-plan__error">
              {t('toolRevert.plan.blocker', { reason: blocker })}
            </p>
          ))}
        </section>
      ))}
    </div>
  );
}

function ResultBody({ result }: { result: RevertResult }) {
  const { t } = useTranslation();
  return (
    <div className="tool-revert-plan" data-testid="tool-revert-result-body">
      <p className="tool-revert-plan__summary">
        <Tag variant={result.status === 'completed' ? 'success' : 'warning'} data-testid="tool-revert-result-status">
          {t(`toolRevert.result.${result.status === 'completed' ? 'completed' : 'partial'}`)}
        </Tag>
      </p>
      {result.operations.map((op) => (
        <section key={op.op_id} className="tool-revert-plan__section">
          <h3>
            #{op.op_id} {op.tool_name}: {op.reverted ? t('toolRevert.result.reverted') : t('toolRevert.result.notReverted')}
          </h3>
          <ul className="tool-revert-plan__paths">
            {op.actions.map((action) => (
              <li key={action.action_id} className={action.outcome === 'failed' ? 'tool-revert-plan__error' : undefined}>
                {t(`toolRevert.action.${action.kind}`)} <code>{action.target}</code>:{' '}
                {action.outcome ? t(`toolRevert.outcome.${action.outcome}`) : ''}
                {action.message ? ` (${action.message})` : ''}
              </li>
            ))}
          </ul>
        </section>
      ))}
      <p className="tool-revert-plan__muted">{t('toolRevert.result.noteTitle')}</p>
      <pre className="tool-revert-plan__note" data-testid="tool-revert-result-note">
        {result.note}
      </pre>
    </div>
  );
}

type DialogState =
  | { phase: 'planning' }
  | { phase: 'plan'; plan: RevertPlan }
  | { phase: 'applying'; plan: RevertPlan }
  | { phase: 'done'; result: RevertResult }
  | { phase: 'error'; message: string };

export function ToolRevertHeaderButton({ sessionId, busy }: { sessionId: string | null; busy: boolean }) {
  const { t } = useTranslation();
  const titleId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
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
      const revertible = new Set((response.rounds ?? []).flatMap((r) => r.operations).filter((o) => o.revertible).map((o) => o.op_id));
      setSelected((current) => new Set([...current].filter((id) => revertible.has(id))));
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
      const { plan } = await planRevert(sessionId, opIds);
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
      const { result } = await applyRevert({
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
    if (current?.phase === 'plan') void declineRevert(sessionId, current.plan.plan_id).catch(() => undefined);
    void refresh();
  };

  const rounds: RoundView[] = info.rounds ?? [];
  const locked = busy || info.available === false;
  const drawer = open
    ? (
        <ToolRevertDrawer triggerRef={triggerRef} label={t('toolRevert.title')}>
          <header className="tool-revert-drawer__header">
            <div className="tool-revert-drawer__heading">
              <h2 data-testid="tool-revert-drawer-title">{t('toolRevert.title')}</h2>
              {info.root ? (
                <div className="tool-revert-drawer__root" title={info.root} data-testid="tool-revert-drawer-root">
                  {info.root}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              className="chat-header-icon-btn"
              data-testid="tool-revert-drawer-refresh"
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
              data-testid="tool-revert-drawer-close"
              aria-label={t('common.close')}
              title={t('common.close')}
              onClick={() => setOpen(false)}
            >
              <X size={16} aria-hidden />
            </button>
          </header>
          {busy ? (
            <p className="tool-revert-drawer__notice" data-testid="tool-revert-drawer-busy">
              {t('toolRevert.busy')}
            </p>
          ) : null}
          {info.available === false && info.reason ? (
            <p className="tool-revert-drawer__notice" data-testid="tool-revert-drawer-unavailable">
              {t('toolRevert.unavailable', { reason: info.reason })}
            </p>
          ) : null}
          {listError ? (
            <p className="tool-revert-drawer__error" role="alert" data-testid="tool-revert-drawer-error">
              {listError}
            </p>
          ) : null}
          <div className="tool-revert-drawer__actions">
            <Button
              size="sm"
              variant="danger"
              data-testid="tool-revert-selected"
              disabled={locked || selected.size === 0}
              onClick={() => void startPlan([...selected])}
            >
              {t('toolRevert.revertSelected', { count: selected.size })}
            </Button>
          </div>
          {rounds.length === 0 && info.available !== false ? (
            <p className="tool-revert-drawer__notice" data-testid="tool-revert-drawer-empty">
              {t('toolRevert.empty')}
            </p>
          ) : null}
          <ol className="tool-revert-drawer__list" data-testid="tool-revert-round-list">
            {rounds.map((round) => {
              const revertible = round.operations.filter((o) => o.revertible).map((o) => o.op_id);
              return (
                <li key={round.round} className="tool-revert-round" data-testid="tool-revert-round" data-variant={round.round}>
                  <div className="tool-revert-round__head">
                    <strong>{t('toolRevert.round', { round: round.round })}</strong>
                    <span className="tool-revert-round__query" title={round.query}>
                      {round.query || t('toolRevert.resumed')}
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      data-testid="tool-revert-round-revert"
                      data-variant={round.round}
                      disabled={locked || revertible.length === 0}
                      onClick={() => void startPlan(revertible)}
                    >
                      {t('toolRevert.revertRound')}
                    </Button>
                  </div>
                  {round.operations.length === 0 ? (
                    <p className="tool-revert-op tool-revert-op--greyed">{t('toolRevert.noChanges')}</p>
                  ) : (
                    <ul className="tool-revert-round__ops">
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
        </ToolRevertDrawer>
      )
    : null;

  const applying = dialog?.phase === 'applying';
  let dialogTitle = t('toolRevert.plan.loading');
  if (dialog?.phase === 'plan' || dialog?.phase === 'applying') {
    dialogTitle = t('toolRevert.plan.title', { count: dialog.plan.operations.length });
  } else if (dialog?.phase === 'done') {
    dialogTitle = t('toolRevert.result.title');
  } else if (dialog?.phase === 'error') {
    dialogTitle = t('toolRevert.plan.refused');
  }
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`chat-header-icon-btn ${open ? 'chat-header-icon-btn--active' : ''}`}
        data-testid="tool-revert-header-toggle"
        aria-expanded={open}
        title={t('toolRevert.title')}
        aria-label={t('toolRevert.title')}
        onClick={() => setOpen((value) => !value)}
      >
        <Undo2 size={16} strokeWidth={2} aria-hidden />
      </button>
      {drawer}
      <Dialog open={dialog !== null} titleId={titleId} closeDisabled={applying} onCancel={closeDialog}>
        {dialog ? (
          <div className="tool-revert-dialog" data-testid="tool-revert-plan-dialog" data-variant={dialog.phase}>
            <header className="tool-revert-dialog__header">
              <h2 id={titleId}>{dialogTitle}</h2>
            </header>
            <div className="tool-revert-dialog__body">
              {dialog.phase === 'planning' ? <p className="tool-revert-plan__muted">{t('toolRevert.plan.loading')}</p> : null}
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
                <p className="tool-revert-plan__error" role="alert" data-testid="tool-revert-plan-error">
                  {dialog.message}
                </p>
              ) : null}
            </div>
            <footer className="tool-revert-dialog__footer">
              {dialog.phase === 'done' || dialog.phase === 'error' ? (
                <Button size="sm" variant="primary" data-testid="tool-revert-plan-close" onClick={closeDialog}>
                  {t('common.close')}
                </Button>
              ) : (
                <>
                  <Button size="sm" data-testid="tool-revert-plan-cancel" disabled={applying} onClick={closeDialog}>
                    {t('common.cancel')}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    data-testid="tool-revert-plan-confirm"
                    loading={applying}
                    disabled={dialog.phase !== 'plan' || busy}
                    onClick={() => void apply()}
                  >
                    {t('toolRevert.plan.confirm')}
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
