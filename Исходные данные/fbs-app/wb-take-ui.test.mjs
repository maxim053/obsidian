import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

const html = readFileSync(new URL('./static/index.html', import.meta.url), 'utf8');
const fn = name => html.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n\\}`))[0];
function element(tag = '') {
  return { tag, children: [], hidden: false, disabled: false, textContent: '', value: '', checked: false,
    firstElementChild: { textContent: '' }, lastElementChild: { textContent: '' },
    append(...children) { this.children.push(...children); }, replaceChildren(...children) { this.children = children; },
    querySelector() { return this.firstElementChild; },
    querySelectorAll() { return this.children.flatMap(child => [child, ...child.querySelectorAll()]).filter(child => child.tag === 'button'); } };
}
function page() {
  const elements = new Map(), calls = [], messages = [], questions = [];
  const $ = selector => { if (!elements.has(selector)) elements.set(selector, element()); return elements.get(selector); };
  const state = { $, document: { createElement: element }, chosen: 'WB-EXISTING', supplies: [{ id: 'WB-EXISTING', name: 'Учебная' }],
    pendingTakes: [], takeQueueReady: false, taking: false, takeQueueSequence: 0, myAcc: '1', myAccName: 'WB · Учебный', SUPPLY_KEY: 'isolated',
    localStorage: { setItem() {} }, load: async () => {}, loadClosed() {}, paintSendProgress() {},
    toast: (text, kind) => messages.push({ text, kind }), confirm: text => { questions.push(text); return true; },
    api: async (path, options) => { calls.push({ path, body: options?.body && JSON.parse(options.body) }); return respond(path, options); } };
  let pending = [], result = {}, readError = false;
  const respond = path => {
    if (path.startsWith('/assembly/new')) {
      if (readError) throw Error('Нет связи');
      return { count: 250, plain: 50, marked: 200, orders: [], shown: 0, pendingTakes: pending };
    }
    if (path === '/assembly/take') {
      if (result instanceof Error) throw result;
      return result;
    }
    throw Error('Неожиданный адрес: ' + path);
  };
  const context = createContext(state);
  runInContext(['normalizePendingTakes', 'paintPendingTakes', 'loadNew', 'takeOrders'].map(fn).join('\n') + '\n'
    + html.match(/const busyTake = \(on\) => \{[^]*?\n\};/)[0], context);
  $('#takeCount').value = '250';
  return { state, $, calls, messages, questions, load: () => runInContext('loadNew()', context),
    start: supply => { state.resume = supply; return runInContext('takeOrders(resume)', context); },
    setPending: value => { pending = value; }, setResult: value => { result = value; }, failRead: () => { readError = true; } };
}
const plan = { supply: 'WB-EXISTING', name: 'Учебная', planned: 250, confirmed: 100, remaining: 150, unknown: true };

test('WB UI: частичный HTTP200 предупреждает, сохраняет поставку и продолжает только по resumeSupply', async () => {
  const p = page(); await p.load();
  p.setPending([plan]);
  p.setResult({ partial: true, supplyId: plan.supply, planned: 250, added: 100, remaining: 150, unknown: true,
    error: 'Ответ потерян', demand: null, unposting: 0 });
  await p.start('');
  assert.equal(p.state.chosen, plan.supply);
  assert.equal(p.$('#takeBtn').disabled, true);
  for (const id of ['#demandBtn', '#deliverBtn', '#retireBtn', '#lossBtn']) assert.equal(p.$(id).disabled, true);
  assert.equal(p.messages.filter(m => m.kind === 'ok').length, 0);
  assert.match(p.messages.at(-1).text, /100 из 250/);
  assert.match(p.messages.at(-1).text, /Отгрузка и снятие резерва не запущены/);
  const card = p.$('#takePending').children[0];
  assert.match(card.children[0].textContent, /Осталось подтвердить: 150/);
  assert.match(card.children[1].textContent, /сначала сверит состав в WB/);
  const button = card.children[2];
  assert.equal(button.textContent, 'Продолжить существующую поставку');
  const before = p.calls.length; await p.start('');
  assert.equal(p.calls.length, before, 'новая поставка при pending не запрашивается');
  p.setPending([]);
  p.setResult({ supplyId: plan.supply, added: 250, left: 0, demand: { added: 250, goods: 2 }, unposting: 250 });
  await button.onclick();
  const writes = p.calls.filter(c => c.path === '/assembly/take');
  assert.deepEqual(writes.map(c => c.body), [{ count: 250, plain: false }, { resumeSupply: plan.supply }]);
  assert.equal(p.$('#takePending').hidden, true);
  assert.equal(p.$('#takeBtn').disabled, false);
  assert.equal(p.messages.at(-1).kind, 'ok');
});

test('WB UI: перечитывание после перезагрузки показывает прежний pending и не позволяет обойти неизвестный исход', async () => {
  const p = page(); p.setPending([plan]); await p.load();
  assert.equal(p.$('#takePending').hidden, false);
  assert.equal(p.$('#takeCount').disabled, true);
  p.setResult(Object.assign(Error('Результат требует сверки'), { body: {} }));
  await p.start(plan.supply);
  assert.equal(p.messages.at(-1).kind, 'err');
  assert.equal(p.$('#takeBtn').disabled, true);
  assert.ok(p.calls.filter(c => c.path === '/assembly/take').every(c => Object.keys(c.body).join() === 'resumeSupply'));
  p.failRead(); await p.load();
  const before = p.calls.length; await p.start(plan.supply);
  assert.equal(p.calls.length, before, 'без свежего чтения новая попытка не отправляется');
  assert.equal(p.$('#demandBtn').disabled, true);
});

test('WB UI: отказ нового запуска с серверным pending-планом раскрывает его вместо ложного успеха', async () => {
  const p = page(); await p.load();
  p.setPending([plan]);
  p.setResult(Object.assign(Error('Сначала завершите прежний запуск'), { body: { pendingTakes: [{ ...plan, planned: Array(250), confirmed: Array(100) }] } }));
  await p.start('');
  assert.equal(p.$('#takePending').hidden, false);
  assert.equal(p.state.pendingTakes[0].remaining, 150);
  assert.equal(p.messages.filter(m => m.kind === 'ok').length, 0);
});

test('WB UI: устаревший ответ очереди не стирает уже показанный незавершённый запуск', async () => {
  const p = page(); let first, second, calls = 0;
  p.state.api = () => new Promise(resolve => { if (++calls === 1) first = resolve; else second = resolve; });
  const old = p.load(), fresh = p.load();
  const reply = pendingTakes => ({ count: 250, orders: [], pendingTakes });
  second(reply([plan])); await fresh;
  first(reply([])); await old;
  assert.equal(p.state.pendingTakes[0].supply, plan.supply);
  assert.equal(p.$('#takeBtn').disabled, true);
  assert.equal(p.$('#takePending').hidden, false);
});
