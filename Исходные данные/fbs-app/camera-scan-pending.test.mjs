import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('./static/index.html', import.meta.url), 'utf8');
const source = name => html.match(new RegExp(`async function ${name}\\([^]*?\\n\\}`))[0];

test('Повтор камеры во время сохранения кода не прерывает получение этикетки', async () => {
  const code = '0101234567890123211234567890123';
  const order = { id: 17, gtin: code.slice(2, 16), skus: ['123'] };
  let release, started;
  const requestStarted = new Promise(resolve => { started = resolve; });
  const response = new Promise(resolve => { release = resolve; });
  const accepted = [], messages = [];
  const state = {
    chosen: 'WB-supply', tab: 'pick', stickerSequence: 0, orders: [order], done: new Map(),
    pending: new Set(), doneSequence: 0, who: 'Сборщик', myPlatform: 'wb', assemblyScanQueue: Promise.resolve(),
    clean: value => value, isChz: () => true, gtinOf: value => value.slice(2, 16),
    markKey: item => 'wb:' + item.id, groupOf: () => null, repaint() {},
    freeOrder: list => list.find(item => !state.done.has('wb:' + item.id)),
    busyMsg: () => 'Все задания собраны', claim: async () => true,
    hidePrint: () => { state.stickerSequence++; }, cancelOzLabels() {},
    armedAll: () => null, lastImages: [],
    $: selector => ({ open: selector === '#camDlg', close() {} }),
    toast: message => messages.push(message), accept: item => accepted.push(item.id),
    api: async () => { started(); return response; },
  };
  runInNewContext(source('onScan') + '\n' + source('scanCode') + '\n' + source('onChz'), state);
  const first = state.onScan(code);
  await requestStarted;
  await state.onScan(code);
  release({ orderId: order.id, done: { who: 'Сборщик', at: 1 } });
  await first;
  assert.deepEqual(accepted, [order.id]);
  assert.ok(!messages.includes('Все задания собраны'));
  assert.equal(state.pending.size, 0);
});
