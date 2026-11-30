import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { Tag } from '../../components/ui/Tag/Tag';
import type { OperationView } from './toolUndoApi';

// Existing rounds only carry changed paths and the short action descriptions from core's planning.summary.
// Use the recorded effects for the title, including when a shell command changed several things.
function operationTitle(op: OperationView, t: TFunction): string {
  if (op.undo_of.length) {
    return t('toolUndo.undoOf', { ids: op.undo_of.map((id) => `#${id}`).join(', ') });
  }
  for (const [prefix, label] of [
    ['delete the environment ', 'createdEnvironment'],
    ['restore the packages of ', 'changedPackages'],
    ['put back ', 'changedPath'],
    ['stop background process ', 'startedProcess'],
  ] as const) {
    const effect = op.undo.find((line) => line.startsWith(prefix));
    if (effect) return t(`toolUndo.summary.${label}`, { path: effect.slice(prefix.length) });
  }
  if (op.files.length === 1) {
    const path = op.files[0];
    return t(op.undo.includes(`delete ${path}`) ? 'toolUndo.summary.createdPath' : 'toolUndo.summary.changedPath', { path });
  }
  if (op.files.length > 1) {
    return t('toolUndo.summary.changedPaths', { path: op.files[0], count: op.files.length });
  }
  if (op.tool_name === 'bash') {
    const program = /^\s*(?:[\w./-]+\/)?([\w][\w.+-]*)(?:\s|$)/.exec(op.args_summary)?.[1];
    return program ? t('toolUndo.summary.program', { program }) : t('toolUndo.summary.shell');
  }
  if (op.tool_name === 'code') return t('toolUndo.summary.code');
  return t('toolUndo.summary.tool', { tool: op.tool_name });
}

export function OperationRow({ op, checked, disabled, onToggle }: {
  op: OperationView;
  checked: boolean;
  disabled: boolean;
  onToggle: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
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
        <details>
          <summary className="tool-undo-op__title" data-testid="tool-undo-op-summary">
            #{op.op_id} {operationTitle(op, t)}
            {op.undone_by && <Tag variant="success">{t('toolUndo.undoneBy', { id: op.undone_by })}</Tag>}
            {!op.undone_by && !op.undoable && <Tag>{t('toolUndo.cannotUndo')}</Tag>}
            {op.undo_of.length > 0 && (
              <Tag variant="info">{op.initiator === 'model' ? t('toolUndo.byModel') : t('toolUndo.byHuman')}</Tag>
            )}
          </summary>
          {!op.undo_of.length && (
            <pre className="tool-undo-op__arguments"><code>{op.tool_name}: {op.args_summary}</code></pre>
          )}
          {op.files.length > 0 && <div className="tool-undo-op__line">{t('toolUndo.files', { files: op.files.join(', ') })}</div>}
          {op.undoable && op.undo.length > 0 && <div className="tool-undo-op__line">{t('toolUndo.how', { how: op.undo.join('; ') })}</div>}
        </details>
        {!op.undoable && !op.undone_by && op.reason && <div className="tool-undo-op__line">{t('toolUndo.reason', { reason: op.reason })}</div>}
      </div>
    </li>
  );
}
