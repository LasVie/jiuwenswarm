import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import { createInstance } from 'i18next';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { OperationRow } from '../node_modules/.cache/tool-undo/OperationRow.mjs';

const translation = JSON.parse(readFileSync(new URL('../src/i18n/locales/zh.json', import.meta.url), 'utf8'));
const i18n = createInstance();
await i18n.init({ lng: 'zh', resources: { zh: { translation } }, interpolation: { escapeValue: false } });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const list = document.body.appendChild(document.createElement('ul'));
let root;

async function render(op, onToggle) {
  root = createRoot(list);
  await act(async () => root.render(createElement(I18nextProvider, { i18n },
    createElement(OperationRow, { op, checked: false, disabled: false, onToggle }))));
}

afterEach(async () => { await act(async () => root.unmount()); });

const logPath = 'work/logs.log';
const createLog = {
  op_id: 3, round: 2, tool_name: 'bash', args_summary: 'python check_install.py',
  status: 'succeeded', undoable: true, reason: '', undone_by: null, undo_of: [], initiator: null,
  files: [logPath], undo: [`delete ${logPath}`],
};

test('the collapsed row describes the change; expanding shows the command without selecting it', async () => {
  const selections = [];
  await render(createLog, (value) => selections.push(value));
  const details = list.querySelector('details');
  const summary = details.querySelector('summary');
  assert.equal(details.open, false);
  assert.match(summary.textContent, /新建 work\/logs\.log/);
  assert.ok(!summary.textContent.includes(createLog.args_summary));
  summary.click();
  assert.equal(details.open, true);
  assert.ok(details.querySelector('code').textContent.includes(createLog.args_summary));
  assert.deepEqual(selections, []);
  await act(async () => list.querySelector('input').click());
  assert.deepEqual(selections, [true]);
});

test('a final undo stays disabled and discloses changed files without offering a reverse action', async () => {
  const reason = 'it is an undo; an undo cannot be undone';
  await render({
    ...createLog, op_id: 6, tool_name: 'undo', args_summary: '#3', undo_of: [3], initiator: 'human',
    undoable: false, reason, undo: [`write back ${logPath}`],
  });
  assert.equal(list.querySelector('input').disabled, true);
  assert.ok(list.textContent.includes(reason));
  const details = list.querySelector('details');
  details.querySelector('summary').click();
  assert.equal(details.open, true);
  assert.ok(details.textContent.includes(logPath));
  assert.ok(!list.textContent.includes('write back'));
  assert.ok(!list.textContent.includes('再次撤销'));
});
