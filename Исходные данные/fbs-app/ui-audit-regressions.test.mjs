import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';

const html = readFileSync(new URL('./static/index.html', import.meta.url), 'utf8');
const fn = name => html.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n\\}`))[0];
const imageReply = posting => ({ posting, supply: 'oz:2026-10-24', documents: [{ pdf: 'isolated', child: posting, pages: [] }] });
function labels() {
  const shown = [], messages = [], timers = [];
  const state = { chosen: 'oz:2026-10-25', myAcc: 'oz', tab: 'pick', stickerSequence: 1,
    ozWaiting: new Map(), ozLabelRequests: new Map(), URLSearchParams,
    clearTimeout() {}, setTimeout: callback => { timers.push(callback); return timers.length; },
    pdfToPng: async () => [{ data: 'isolated-png', mime: 'image/png' }],
    ozShipped: [], renderOzShipped() {}, showImages: (images, auto) => shown.push({ images, auto }),
    toast: message => messages.push(message), confirm: () => true, load: async () => {} };
  runInNewContext(fn('ozLabel') + '\n' + fn('cancelOzLabels'), state);
  return { state, shown, messages, timers };
}

test('Ozon: ответ и преобразование PDF не печатают прежнее отправление после смены контекста', async t => {
  for (const mode of ['tab', 'day', 'account', 'scan', 'pdf', 'old-error', 'cancel']) await t.test(mode, async () => {
    const f = labels();
    let release, entered;
    const held = new Promise(resolve => { release = resolve; });
    const ready = new Promise(resolve => { entered = resolve; });
    f.state.api = async () => { if (mode !== 'pdf') { entered(); await held; } if (mode === 'old-error') throw Error('Старый отказ'); return imageReply('old'); };
    if (mode === 'pdf') f.state.pdfToPng = async () => { entered(); await held; return [{ data: 'old' }]; };
    const pending = f.state.ozLabel(['old'], true);
    await ready;
    if (mode === 'tab' || mode === 'pdf' || mode === 'old-error') f.state.tab = 'slot';
    if (mode === 'day') f.state.chosen = 'oz:2026-10-26';
    if (mode === 'account') f.state.myAcc = 'other';
    if (mode === 'scan') f.state.stickerSequence++;
    if (mode === 'cancel') f.state.cancelOzLabels();
    release(); await pending;
    assert.equal(f.shown.length, 0);
    assert.equal(f.messages.length, 0, 'устаревший отказ не затирает новое действие');
  });
});

test('Ozon: старый таймер отменяется навигацией, новая этикетка и перепечатка истории работают', async () => {
  const f = labels(); let reads = 0;
  f.state.api = async () => { reads++; throw Object.assign(Error('Готовится'), { body: { retry: true } }); };
  await f.state.ozLabel(['old'], true);
  assert.equal(f.timers.length, 1);
  f.state.tab = 'slot'; f.timers[0]();
  assert.equal(reads, 1);
  f.state.api = async () => imageReply('history');
  await f.state.ozLabel(['history'], false, 'oz:2026-10-24');
  assert.equal(f.shown.length, 1);
  assert.equal(f.shown[0].images[0].ozSupply, 'oz:2026-10-24');
  assert.equal(f.shown[0].auto, false);
});

test('Ozon: повтор кнопки не даёт старому параллельному ответу заменить новую этикетку', async () => {
  const f = labels(); let release, count = 0;
  const held = new Promise(resolve => { release = resolve; });
  f.state.api = async () => { if (++count === 1) await held; return imageReply('one'); };
  const old = f.state.ozLabel(['one'], true);
  await f.state.ozLabel(['one'], false);
  release(); await old;
  assert.equal(f.shown.length, 1);
  assert.equal(f.shown[0].auto, false);
});

test('Ozon: новая команда печати другого отправления отменяет прежнюю команду и её таймеры', async () => {
  const f = labels(); let release;
  const held = new Promise(resolve => { release = resolve; });
  f.state.api = async path => {
    if (path.includes('id=old')) { await held; return imageReply('old'); }
    return imageReply('new');
  };
  const old = f.state.ozLabel(['old'], true);
  await f.state.ozLabel(['new'], false);
  release(); await old;
  assert.equal(f.shown.length, 1);
  assert.equal(f.shown[0].images[0].ozPosting, 'new');
});

test('Ozon: сохранённая ошибка предлагает явное завершение, GET этикетки не становится записью', async () => {
  const f = labels(), calls = []; let labelsRead = 0;
  f.state.api = async path => {
    calls.push(path);
    if (path === '/assembly/oz/complete') return {};
    if (!labelsRead++) throw Object.assign(Error('Временная ошибка'), { body: { canComplete: true } });
    return imageReply('ready');
  };
  await f.state.ozLabel(['ready'], false);
  assert.equal(calls.filter(p => p === '/assembly/oz/complete').length, 1);
  assert.equal(f.shown.length, 1);
  const automatic = labels();
  automatic.state.api = async () => { throw Object.assign(Error('Нужна явная команда'), { body: { canComplete: true } }); };
  automatic.state.confirm = () => { throw Error('Автопечать не запрашивает разрешение на ship'); };
  await automatic.state.ozLabel(['ready'], true);
  assert.equal(automatic.shown.length, 0);
});

test('Профиль считает только фактически собранные задания текущей поставки', () => {
  const loop = html.match(/for \(const o of orders\.filter\(o => !o\.cancel && isDone\(o\)\)\) \{[^]*?\n      \}/)[0];
  const state = { orders: [{ id: 1 }, { id: 2 }, { id: 3, cancel: 'Отмена' }],
    done: new Map([['wb:1', { who: 'Анна' }], ['wb:2', { who: 'Анна', lost: true }], ['wb:3', { who: 'Пётр' }], ['wb:removed', { who: 'Пётр' }]]),
    markKey: o => 'wb:' + o.id };
  state.isDone = o => !!state.done.get(state.markKey(o)) && !state.done.get(state.markKey(o)).lost;
  const result = runInNewContext('const by = {};\n' + loop + '\nJSON.stringify(by)', state);
  assert.deepEqual(JSON.parse(result), { Анна: 1 });
});

test('Лента отличает ошибку первого получения от ошибки обновления сохранённых данных', async () => {
  for (const feedLoaded of [false, true]) {
    const status = {};
    const state = { feedLoaded, pending: new Set(), loadSequence: 0, doneSequence: 0, chosen: '', allMode: null,
      api: async () => { throw Error('Нет связи'); }, $: () => status, loadErr: { msg: null, at: 0 }, toast() {} };
    await runInNewContext(fn('load') + '\nload()', state);
    assert.match(status.textContent, feedLoaded ? /Показаны прежние данные/ : /Данные ещё не получены/);
    assert.equal(status.hidden, false);
  }
});

test('Клавиатура кнопки сохраняет Enter/Space, ввод HID перехватывает завершающий Enter', () => {
  let keydown; const scans = [], dialog = { open: false };
  const state = { document: { addEventListener: (event, handler) => { keydown = handler; } },
    tab: 'pick', $: () => dialog, armedAll: () => null, buf: '', bufAt: 0, lastKey: '', lastKeyAt: 0,
    scanMeta: null, onScan: value => scans.push(value) };
  const listener = html.slice(html.indexOf("document.addEventListener('keydown', (e) => {"), html.indexOf('// Роль решает сервер:', html.indexOf("document.addEventListener('keydown', (e) => {")));
  runInNewContext(listener, state);
  const target = { tagName: 'BUTTON', closest: () => ({}) };
  let prevented = 0;
  const press = key => keydown({ key, target, preventDefault() { prevented++; } });
  press(' '); press('Enter');
  assert.equal(prevented, 0); assert.equal(state.buf, '');
  press('1'); press('2'); press('Enter');
  assert.deepEqual(scans, ['12']); assert.equal(prevented, 1);
});

test('Клавиатура свёрнутых партий не превращает Space и Enter в скан, HID продолжает работать', () => {
  let keydown; const scans = [], dialog = { open: false };
  const state = { document: { addEventListener: (event, handler) => { keydown = handler; } },
    tab: 'pick', $: () => dialog, armedAll: () => null, buf: '', bufAt: 0, lastKey: '', lastKeyAt: 0,
    scanMeta: null, onScan: value => scans.push(value) };
  const start = html.indexOf("document.addEventListener('keydown', (e) => {");
  runInNewContext(html.slice(start, html.indexOf('// Роль решает сервер:', start)), state);
  const target = { tagName: 'SUMMARY', closest: selector => selector.split(',').map(s => s.trim()).includes('summary') ? target : null };
  let prevented = 0;
  const press = key => keydown({ key, target, preventDefault() { prevented++; } });
  press(' '); press('Enter');
  assert.equal(state.buf, ''); assert.equal(prevented, 0); assert.equal(scans.length, 0);
  press('1'); press('2'); press('Enter');
  assert.deepEqual(scans, ['12']); assert.equal(prevented, 1);
});

test('Ячейка: UUID и точное намерение переживают потерянный ответ и перезагрузку', () => {
  const storage = new Map();
  const localStorage = { setItem: (k, v) => storage.set(k, v), getItem: k => storage.get(k), removeItem: k => storage.delete(k) };
  const create = () => {
    const state = { localStorage, login: 'anna', myAcc: '1', slSlot: { name: 'A-111' },
      slItems: [{ id: 'shirt', acc: '1', stock: 3, take: 2 }], slSeenKi: new Set(['code']), slWork: null,
      structuredClone, crypto: { randomUUID }, $: () => ({ value: '' }), toast() {} };
    runInNewContext("const slWorkKey=()=>`fbs.slot.work.${login}.${myAcc}`;const slUnresolved=()=>slWork?.status==='pending';\n"
      + ['slStoreWork', 'slRestoreWork', 'slForgetWork', 'slWorkBody', 'slConfirmWork'].map(fn).join('\n'), state);
    return state;
  };
  const first = create(), payload = { slot: 'A-111', items: [{ id: 'shirt', acc: '1', stock: 3, counted: 2 }] };
  const body = first.slWorkBody('/slot/count', payload);
  const restored = create(); restored.slSlot = null; restored.slRestoreWork();
  assert.equal(restored.slItems[0].take, 2);
  assert.equal(restored.slWorkBody('/slot/count', payload).workId, body.workId);
  assert.throws(() => restored.slWorkBody('/slot/count', { ...payload, items: [] }), /не подтверждён/);
  restored.slConfirmWork();
  assert.equal(restored.slWorkBody('/slot/count', payload).workId, body.workId);
  const changed = restored.slWorkBody('/slot/count', { ...payload, items: [] });
  assert.notEqual(changed.workId, body.workId);
  restored.slConfirmWork(); restored.slForgetWork();
  assert.notEqual(restored.slWorkBody('/slot/count', payload).workId, body.workId, 'новая самостоятельная работа получает другой UUID');
});

test('Этикетка на коробку: c128Bits отклоняет не-ASCII, а lbFields снимает русскую раскладку сканера', async () => {
  const { fromRuLayout } = await import('./static/scan-code.mjs');
  const c128Src = html.slice(html.indexOf('const C128 ='), html.indexOf('function drawBars('));
  const lbSrc = html.slice(html.indexOf('let lbItem = null;'), html.indexOf('function lbPreview()'));
  const fields = { '#lbCode': { value: 'ШК-123' }, '#lbText': { value: 'Короб' } };
  const ctx = {
    $: sel => fields[sel],
    clean: s => String(s ?? '').trim(),
    fromRuLayout,
  };
  runInNewContext(`${c128Src}\n${lbSrc}\nglobalThis.c128Bits = c128Bits; globalThis.lbFields = lbFields;`, ctx);
  assert.throws(() => ctx.c128Bits('ШК-123'), /ASCII/);
  assert.ok(ctx.c128Bits('IR-123').length > 20);
  fields['#lbCode'].value = '4607001234567';
  assert.equal(ctx.lbFields().code, '4607001234567');
  // «BК-123» в русской раскладке клавиш I и R: «Ш» -> «I», «К» -> «R»
  fields['#lbCode'].value = 'ШК-123';
  assert.equal(ctx.lbFields().code, 'IR-123');
});

test('Ячейка: уменьшение количества slSetTake освобождает коды ЧЗ из slSeenKi для повторного скана', () => {
  const state = { slSeenKi: new Set(['ki-1', 'ki-2', 'ki-3']) };
  runInNewContext(fn('slSetTake'), state);
  const item = { id: 'shirt', take: 3, scannedKi: ['ki-1', 'ki-2', 'ki-3'] };
  state.slSetTake(item, 1);
  assert.equal(item.take, 1);
  assert.deepEqual(Array.from(item.scannedKi), ['ki-1']);
  assert.deepEqual(Array.from(state.slSeenKi), ['ki-1']);
  state.slSetTake(item, 0);
  assert.equal(item.take, 0);
  assert.equal(state.slSeenKi.size, 0);
});

test('Реестр кодов: ozLabel передаёт ошибки и retry в onStatus и показывает их поверх #marksDlg в #mkTotal', async () => {
  // 1. Прямая проверка ozLabel(..., onStatus): ошибка 409, warn, retry и сброс при успехе
  const f = labels();
  const statuses = [];
  f.state.api = async () => { throw Error('Отправление отменено в Ozon — этикетка недоступна'); };
  await f.state.ozLabel(['0240047307-0413-1'], false, null, null, (msg, kind) => statuses.push({ msg, kind }));
  assert.deepEqual(statuses, [{ msg: 'Отправление отменено в Ozon — этикетка недоступна', kind: 'err' }]);
  assert.equal(f.messages.at(-1), 'Отправление отменено в Ozon — этикетка недоступна');

  statuses.length = 0;
  const warnMsg = 'Этой этикетки нет в приложении (её не печатали здесь — вероятно, печатали через сам Ozon), а отправление отменено в Ozon — этикетка недоступна';
  f.state.api = async () => { throw Object.assign(Error(warnMsg), { body: { warn: true } }); };
  await f.state.ozLabel(['0152342351-0080-3'], false, null, null, (msg, kind) => statuses.push({ msg, kind }));
  assert.deepEqual(statuses, [{ msg: warnMsg, kind: 'warn' }]);
  assert.equal(f.messages.at(-1), warnMsg);

  statuses.length = 0;
  let step = 0;
  f.state.api = async () => {
    if (++step === 1) throw Object.assign(Error('Ozon ещё готовит этикетку'), { body: { retry: true } });
    return imageReply('0240047307-0413-1');
  };
  await f.state.ozLabel(['0240047307-0413-1'], false, null, null, (msg, kind) => statuses.push({ msg, kind }));
  assert.deepEqual(statuses, [{ msg: 'Ozon ещё готовит этикетку', kind: 'ok' }]);
  assert.equal(f.timers.length, 1);
  f.timers[0]();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(statuses, [
    { msg: 'Ozon ещё готовит этикетку', kind: 'ok' },
    { msg: '', kind: 'ok' },
  ]);
  assert.equal(f.shown.length, 1);

  // 2. Интеграция с обработчиком клика .mk-oz и setMkTotal
  const classes = new Set();
  const mkTotalEl = {
    textContent: '',
    classList: {
      toggle(cls, on) { if (on) classes.add(cls); else classes.delete(cls); },
      contains(cls) { return classes.has(cls); },
    },
  };
  const mkBody = {};
  const mkDlg = { open: true };
  const bySel = { '#mkTotal': mkTotalEl, '#mkBody': mkBody, '#marksDlg': mkDlg };
  const pluralFn = html.match(/const plural = \(n, one, few, many\) => \{[^]*?\n\};/)[0];
  const mkCountSrc = html.slice(html.indexOf('const mkCountText ='), html.indexOf('function mkRender('));
  const clickStart = html.indexOf("$('#mkBody').onclick = async (e) => {");
  const clickEnd = html.indexOf('\n};', clickStart) + 3;
  const clickSrc = html.slice(clickStart, clickEnd);
  const ctx = {
    $: s => bySel[s],
    myPlatform: 'oz',
    mkRows: [
      { orderId: '0240047307-0413-1#5680267742#1', src: 'oz' },
      { orderId: '0240047307-0413-1#5680267900#1', src: 'oz' },
    ],
    mkTotal: 2,
    chosen: 'oz:2026-11-03', myAcc: 'oz', tab: 'me', stickerSequence: 1,
    ozWaiting: new Map(), ozLabelRequests: new Map(), URLSearchParams,
    clearTimeout() {}, setTimeout() { return 1; },
    pdfToPng: async () => [{ data: 'png', mime: 'image/png' }],
    ozShipped: [], renderOzShipped() {}, showImages() {}, toast() {},
    confirm: () => true, load: async () => {},
    api: async () => { throw Error('Отправление отменено в Ozon — этикетка недоступна'); },
  };
  runInNewContext(`${pluralFn}\n${fn('cancelOzLabels')}\n${fn('ozLabel')}\n${mkCountSrc}\n${clickSrc}`, ctx);

  const btn = { dataset: { i: '0' }, disabled: false, textContent: 'Этикетка Ozon',
    closest: sel => (sel === '.mk-oz' ? btn : null) };
  await mkBody.onclick({ target: btn });
  assert.equal(mkTotalEl.textContent, 'Отправление отменено в Ozon — этикетка недоступна');
  assert.equal(classes.has('err'), true);
  assert.equal(classes.has('warn'), false);
  assert.equal(btn.disabled, false);
  assert.equal(btn.textContent, 'Этикетка Ozon');

  // Варнинг (нет локального PDF — печатали через Ozon) показывает #mkTotal.warn вместо .err
  ctx.api = async () => { throw Object.assign(Error(warnMsg), { body: { warn: true } }); };
  await mkBody.onclick({ target: btn });
  assert.equal(mkTotalEl.textContent, warnMsg);
  assert.equal(classes.has('warn'), true);
  assert.equal(classes.has('err'), false);

  // Повторный успешный клик снимает предупреждение/ошибку и возвращает счётчик «2 строки»
  ctx.api = async () => imageReply('0240047307-0413-1');
  await mkBody.onclick({ target: btn });
  assert.equal(mkTotalEl.textContent, '2 строки');
  assert.equal(classes.has('err'), false);
  assert.equal(classes.has('warn'), false);
});
