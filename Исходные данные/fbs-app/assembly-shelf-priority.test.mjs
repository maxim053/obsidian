import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('./static/index.html', import.meta.url), 'utf8');
const fn = name => html.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n\\}`))[0];

function createFeedState() {
  const sku = '2045664059337';
  const gtin = '04660367826879';
  const orders = [
    { id: 1001, slot: 'A-800', skus: [sku], gtin, marked: true, title: 'Свитер хамелеон (L, Зеленый)' },
    { id: 1002, slot: 'D-730', skus: ['2000000000001'], gtin: '04600000000001', marked: false, title: 'Карабин' },
    { id: 1003, slot: 'D-732', skus: [sku], gtin, marked: true, title: 'Свитер хамелеон (L, Зеленый)' },
    { id: 1004, slot: 'D-734', skus: [sku], gtin, marked: true, title: 'Свитер хамелеон (L, Зеленый)' },
  ];
  const state = {
    orders,
    groups: [],
    groupBy: new Map(),
    groupNodes: new Map(),
    locks: new Map(),
    done: new Map(),
    pending: new Set(),
    bySku: new Map([[sku.padStart(14, '0'), [orders[0], orders[2], orders[3]]]]),
    login: 'sasha',
    who: 'Саша',
    chosen: 'WB-GI-1',
    tab: 'pick',
    myPlatform: 'wb',
    active: null,
    camGroup: null,
    innerHeight: 800,
    stickerSequence: 0,
    doneSequence: 0,
    assemblyScanQueue: Promise.resolve(),
    lastImages: [],
    clean: s => String(s ?? '').trim(),
    isChz: s => /^01\d{14}21/.test(s),
    gtinOf: s => /^01(\d{14})21/.exec(s)?.[1] ?? null,
    pad14: c => String(c ?? '').padStart(14, '0'),
    short: s => s,
    markKey: o => `wb:${o.id}`,
    groupOf: o => state.groupBy.get(o.id),
    lockOf: g => state.locks.get(g.key),
    mine: g => state.locks.get(g.key)?.by === state.login,
    setActive: k => { state.active = k; },
    highlight: id => { state.highlighted.push(id); },
    camHead: () => {},
    repaint: () => {},
    paintGroup: () => {},
    refreshLocks: () => {},
    toMap: obj => new Map(Object.entries(obj ?? {})),
    hidePrint: () => { state.stickerSequence++; },
    armedAll: () => null,
    disarmAll: () => {},
    busyMsg: () => 'все задания собраны',
    $: sel => ({ open: sel === '#camDlg' ? !!state.camOpen : false, close() {} }),
    toast: (msg, kind) => { state.lastToast = { msg, kind }; },
    accept: item => { state.accepted.push(item.id); },
    takeGroup: async g => {
      state.locks.set(g.key, { by: state.login, who: state.who, at: Date.now() });
      state.active = g.key;
    },
    apiCalls: [],
    accepted: [],
    highlighted: [],
    lastToast: null,
    apiHandler: null,
    api: async (path, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : null;
      state.apiCalls.push({ path, body });
      if (state.apiHandler) return state.apiHandler(path, body);
      if (path === '/assembly/unlock') {
        state.locks.delete(body?.group);
        return { locks: Object.fromEntries(state.locks) };
      }
      return { orderId: body?.orderId, done: { who: state.who, at: 1 } };
    },
  };
  runInNewContext(
    [fn('buildGroups'), fn('freeOrder'), fn('claim'), fn('onScan'), fn('scanCode'), fn('onChz')].join('\n'),
    state,
  );
  state.buildGroups();
  return state;
}

test('Bluetooth-скан ЧЗ при открытой полке D-732 (active) берёт D-732, а не первую по списку A-800', async () => {
  const s = createFeedState();
  const d732 = s.groups.find(g => g.slot === 'D-732');
  s.locks.set(d732.key, { by: 'sasha', who: 'Саша', at: 1 });
  s.active = d732.key;

  await s.onScan('0104660367826879215Xe5vvQxK62\x1d91EE06\x1d92test');

  assert.equal(s.apiCalls.length, 1);
  assert.equal(s.apiCalls[0].path, '/assembly/ki');
  assert.equal(s.apiCalls[0].body.orderId, 1003, 'должно выбраться задание из D-732, а не 1001 из A-800');
  assert.equal(s.apiCalls[0].body.group, d732.key);
  assert.equal(s.done.has('wb:1003'), true);
  assert.equal(s.done.has('wb:1001'), false, 'ячейка A-800 должна остаться несобранной для другого сборщика');
  assert.deepEqual(s.accepted, [1003]);
});

test('Приоритет своих замков (mine), камеры (camGroup), видимой карточки (viewport) и маршрута от active', () => {
  const s = createFeedState();
  const list = [s.orders[0], s.orders[2], s.orders[3]]; // A-800 (1001), D-732 (1003), D-734 (1004)
  const a800 = s.groups.find(g => g.slot === 'A-800');
  const d730 = s.groups.find(g => g.slot === 'D-730');
  const d732 = s.groups.find(g => g.slot === 'D-732');
  const d734 = s.groups.find(g => g.slot === 'D-734');

  // 1. Камера, открытая с карточки D-734 (даже если объект группы пересоздан buildGroups)
  s.camGroup = { key: d734.key };
  assert.equal(s.freeOrder(list)?.id, 1004);
  s.camGroup = null;

  // 2. Свой замок на D-732 при пустом active выбирает свою полку D-732, а не свободную A-800
  s.locks.set(d732.key, { by: 'sasha', who: 'Саша', at: 1 });
  assert.equal(s.freeOrder(list)?.id, 1003);
  s.locks.clear();

  // 3. Скан без предварительного тапа: карточка D-732 видна на экране, A-800 уехала далеко наверх
  s.groupNodes.set(a800.key, { hidden: false, getBoundingClientRect: () => ({ top: -4200, bottom: -4050, height: 150 }) });
  s.groupNodes.set(d732.key, { hidden: false, getBoundingClientRect: () => ({ top: 220, bottom: 380, height: 160 }) });
  s.groupNodes.set(d734.key, { hidden: false, getBoundingClientRect: () => ({ top: 900, bottom: 1060, height: 160 }) });
  assert.equal(s.freeOrder(list)?.id, 1003);

  // 4. Скан по маршруту в секторе D после полки D-730 (когда карточки вне экрана): берёт соседнюю D-732, а не A-800
  s.groupNodes.clear();
  s.active = d730.key;
  assert.equal(s.freeOrder(list)?.id, 1003);

  // 5. Чужой замок на D-732 не трогаем — переходим к следующей доступной в секторе D (D-734), а не в A-800
  s.locks.set(d732.key, { by: 'roma', who: 'Рома', at: 1 });
  assert.equal(s.freeOrder(list)?.id, 1004);
});

test('Отказ 409 при повторном скане ЧЗ откатывает свежевзятый замок другой полки, active и не уводит экран', async () => {
  const s = createFeedState();
  const a800 = s.groups.find(g => g.slot === 'A-800');
  const d732 = s.groups.find(g => g.slot === 'D-732');
  const d734 = s.groups.find(g => g.slot === 'D-734');

  // D-732 уже собрана Сашей, D-734 занята Ромой, свободна только A-800
  s.locks.set(d732.key, { by: 'sasha', who: 'Саша', at: 1 });
  s.locks.set(d734.key, { by: 'roma', who: 'Рома', at: 1 });
  s.done.set('wb:1003', { who: 'Саша', at: 1 });
  s.active = d732.key;

  s.apiHandler = async (path, body) => {
    if (path === '/assembly/ki') {
      const err = new Error('Эта вещь уже собрана — бери следующую');
      err.status = 409;
      throw err;
    }
    if (path === '/assembly/unlock') {
      s.locks.delete(body.group);
      return { locks: Object.fromEntries(s.locks) };
    }
    return {};
  };

  await s.onScan('0104660367826879215Xe5vvQxK62\x1d91EE06\x1d92test');

  assert.equal(s.done.has('wb:1001'), false, 'временная отметка A-800 должна быть снята');
  assert.equal(s.locks.has(a800.key), false, 'свежевзятый замок A-800 должен быть отпущен');
  assert.equal(s.active, d732.key, 'активная полка должна вернуться на D-732');
  assert.deepEqual(s.highlighted, [], 'экран не должен скроллиться к A-800 при отказе 409');
  assert.equal(s.lastToast?.msg, 'Эта вещь уже собрана — бери следующую');
  assert.equal(s.lastToast?.kind, 'err');
});
