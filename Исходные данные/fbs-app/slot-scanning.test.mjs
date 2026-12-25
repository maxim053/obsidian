import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import { fromRuLayout } from './server.mjs';

const html = readFileSync(new URL('./static/index.html', import.meta.url), 'utf8');
const code = n => '010462045861087121' + String(n).padStart(13, '0');
const good = () => ({ id: 'good-1', name: 'Рубашка', marked: false, barcodes: ['04620458610871'], stock: 3, acc: '1' });

// Запускаем настоящие обработчики страницы; сеть и элементы интерфейса изолированы.
function page() {
  const storage = new Map();
  const elements = new Map();
  let storeChoice;
  const storeQuestions = [];
  const element = () => ({ value: '', hidden: true, open: false, textContent: '',
    children: [], replaceChildren(...children) { this.children = children; },
    showModal() {
      this.open = true;
      if (this !== elements.get('#slStoreDlg')) return;
      storeQuestions.push(this.children.map(c => c.textContent));
      if (storeChoice === 'wait') return;
      queueMicrotask(() => {
        const acc = storeChoice === undefined ? (context.myAcc === 'oz' ? '2' : context.myAcc) : storeChoice;
        if (acc === null) return this.close();
        this.children.find(c => c.value === acc).onclick();
      });
    }, close() { this.open = false; this.onclose?.(); }, focus() {} });
  const $ = id => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const messages = [], calls = [];
  let respond = async path => {
    if (path.startsWith('/slot?')) return { slot: { name: decodeURIComponent(path.split('name=')[1]) }, items: [good()] };
    if (path.startsWith('/label/search?')) return { items: [{ ...good(), barcode: '04620458610871' }] };
    throw new Error('Неожиданный запрос: ' + path);
  };
  let keydown;
  const context = createContext({ $, document: { createElement: element, addEventListener(type, fn) { keydown = fn; } },
    login: 'anna', localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    myAcc: '1', myAccName: 'Склад 1', tab: 'slot', confirm: () => true, fromRuLayout,
    crypto: { randomUUID }, structuredClone,
    toast: (...args) => messages.push(args), closeCamera() {}, buzz() {}, slRender() {},
    api: async (path, options) => {
      calls.push(path);
      if (path === '/slot/check/slots') return { slots: ['1', '2'].map(acc => ({
        key: `${acc}:slot-${acc}`, name: 'A-111', accName: acc === '1' ? 'Альфа' : 'Бета',
      })).flatMap(p => [p, { ...p, name: 'B-633' }, { ...p, name: 'B-222' }]) };
      return respond(path, options);
    },
    pad14: s => String(s).padStart(14, '0'),
  });
  const functions = ['clean', 'slOpen', 'slAskSwitch', 'slScanned', 'slChooseStore', 'slScanOne', 'slCount'];
  const source = functions.map(name => html.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n\\}`))?.[0] ?? '').join('\n');
  const state = html.slice(html.indexOf('const RU_LAT ='), html.indexOf('async function slLoadSlots()'));
  runInContext(`${state}
    const isChz = s => /^01\\d{14}21/.test(s);
    const gtinOf = s => /^01(\\d{14})21/.exec(s)?.[1];
    const slLoadSlots = async () => slSlots;
    const slFind = raw => slSlots.find(s => slKey(s.name) === slKey(raw));
    ${source}
    slSlots = [{ name: 'A-111' }, { name: 'B-222' }];
  `, context);
  const inputStart = html.indexOf("let buf = '';");
  runInContext(html.slice(inputStart, html.indexOf('\n});', inputStart) + 5), context);
  const resetStart = html.indexOf("$('#slClear').onclick = () => {");
  runInContext(html.slice(resetStart, html.indexOf('\n};', resetStart) + 3), context);
  return { $, messages, calls, context, storeQuestions,
    chooseStore: choice => { storeChoice = choice; },
    run: script => runInContext(script, context),
    scan: raw => { context.raw = raw; return runInContext('slScanned(raw)', context); },
    idle: () => runInContext('slScanTail', context),
    open: name => { context.name = name; return runInContext('slOpen(name)', context); },
    hid: async raw => {
      let prevented = false;
      for (const key of [...raw, 'Enter']) await keydown({ key, target: { tagName: 'BUTTON' }, preventDefault() { prevented = true; } });
      return prevented;
    },
    get take() { return runInContext('slItems.reduce((n, i) => n + i.take, 0)', context); },
    get slot() { return runInContext('slSlot?.name', context); },
    respond: fn => { respond = fn; },
  };
}

test('Ячейка Ozon: новый излишек отправляется в пересчёт на склад Беты', async () => {
  const p = page(); await p.open('B-633');
  p.run("myAcc = 'oz'; myAccName = 'Бета · Ozon'; slItems = []");
  await p.scan(code(1));
  assert.equal(p.run('slItems[0].acc'), '2');
  assert.equal(p.run('slItems[0].accName'), 'Бета');
  let sent;
  p.respond(async (path, options) => {
    assert.equal(path, '/slot/count'); sent = JSON.parse(options.body);
    return { docs: [], loss: 0, entered: 1 };
  });
  await p.run('slCount()');
  assert.equal(sent.items[0].acc, '2');
  assert.equal(sent.items[0].stock, 0);
  assert.equal(sent.items[0].counted, 1);
});

test('Ячейка Ozon: общий товар учитывается у явно выбранного Беты', async () => {
  const p = page(); await p.open('B-633');
  p.run("myAcc = 'oz'; slItems.push({ ...slItems[0], acc: '2', take: 0 })");
  await p.scan(code(1));
  assert.equal(p.run('slItems[0].take'), 0);
  assert.equal(p.run('slItems[1].take'), 1);
  assert.equal(p.storeQuestions.length, 1);
});

for (const account of ['1', '2', 'oz']) test(`Ячейка ${account}: единственный склад товара важнее кабинета, ложного переноса нет`, async () => {
  const p = page(); await p.open('A-111');
  const stockAcc = account === '1' ? '2' : '1';
  p.context.myAcc = account;
  p.run(`slItems[0].acc = '${stockAcc}'; slItems[0].take = 0`);
  await p.scan(code(1)); await p.scan(code(1));
  await p.scan(code(2)); await p.scan(code(3));
  assert.equal(p.run('slItems.length'), 1);
  assert.equal(p.run('slItems[0].take'), 3);
  await p.run('slCount()');
  assert.equal(p.calls.includes('/slot/count'), false);
  await p.scan(code(4));
  let sent;
  p.respond(async (path, options) => {
    assert.equal(path, '/slot/count'); sent = JSON.parse(options.body);
    return { docs: [], loss: 0, entered: 1 };
  });
  await p.run('slCount()');
  assert.deepEqual(sent.items, [{ id: 'good-1', acc: stockAcc, stock: 3, counted: 4 }]);
  assert.equal(p.storeQuestions.length, 0);
  assert.equal(p.calls.some(path => path.startsWith('/label/search?')), false);
});

for (const acc of ['1', '2']) test(`Ячейка WB ${acc}: новый излишек получает явно выбранный склад`, async () => {
  const p = page(); await p.open('B-633');
  p.context.myAcc = acc; p.run('slItems = []');
  await p.scan(code(1));
  assert.equal(p.run('slItems[0].acc'), acc);
  assert.equal(p.run('slItems[0].accName'), acc === '1' ? 'Альфа' : 'Бета');
  assert.equal(p.storeQuestions.length, 1);
});

for (const existing of [true, false]) test(`Ячейка: явный выбор владельца не зависит от кабинета, строки ${existing}`, async () => {
  const p = page(); await p.open('A-111');
  p.chooseStore('2');
  if (existing) p.run("slItems.push({ ...slItems[0], acc: '2', accName: 'Бета', take: 0 })");
  else p.run('slItems = []');
  await p.scan(code(1)); await p.scan(code(1)); await p.scan(code(2));
  assert.equal(p.run("slItems.find(i => i.acc === '2').take"), 2);
  assert.equal(p.run("slItems.find(i => i.acc === '1')?.take ?? 0"), 0);
  assert.ok(p.storeQuestions.length > 0);
});

for (const existing of [true, false]) test(`Ячейка: отмена выбора склада не меняет строки и не занимает ЧЗ, строки ${existing}`, async () => {
  const p = page(); await p.open('A-111');
  if (existing) p.run("slItems.push({ ...slItems[0], acc: '2', accName: 'Бета', take: 0 })");
  else p.run('slItems = []');
  const before = p.run('JSON.stringify(slItems)');
  p.chooseStore(null);
  await p.scan(code(1));
  assert.equal(p.run('JSON.stringify(slItems)'), before);
  assert.equal(p.run('slSeenKi.size'), 0);
  p.chooseStore('2');
  await p.scan(code(1));
  assert.equal(p.take, 1);
});

test('Ячейка: Enter не выбирает склад; очередь сканов ждёт явного выбора', async () => {
  const p = page(); await p.open('A-111');
  p.run("slItems.push({ ...slItems[0], acc: '2', accName: 'Бета', take: 0 })");
  p.chooseStore('wait');
  const first = p.scan(code(1));
  while (!p.$('#slStoreDlg').open) await new Promise(resolve => setImmediate(resolve));
  let prevented = false;
  p.$('#slStoreDlg').onkeydown({ key: 'Enter', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(p.take, 0);
  const next = p.scan(code(2));
  assert.equal(p.take, 0);
  p.chooseStore('2');
  p.$('#slStoreDlg').children.find(b => b.value === '2').onclick();
  await Promise.all([first, next]);
  assert.equal(p.run("slItems.find(i => i.acc === '2').take"), 2);
  assert.equal(p.run("slItems.find(i => i.acc === '1').take"), 0);
});

test('Ячейка: смена контекста во время выбора не учитывает старый скан', async () => {
  const p = page(); await p.open('A-111');
  p.run('slItems = []'); p.chooseStore('wait');
  const scan = p.scan(code(1));
  while (!p.$('#slStoreDlg').open) await new Promise(resolve => setImmediate(resolve));
  p.run("myAcc = '2'");
  p.$('#slStoreDlg').children.find(b => b.value === '2').onclick();
  await scan;
  assert.equal(p.take, 0);
  assert.equal(p.run('slItems.length'), 0);
  assert.equal(p.run('slSeenKi.size'), 0);
});

for (const outcome of ['not_started', 'unknown', 'partial']) test(`Пересчёт: сообщение при исходе ${outcome}`, async () => {
  const p = page(); await p.open('B-633'); await p.scan(code(1));
  p.respond(async () => {
    const error = new Error('Проверочная ошибка');
    if (outcome === 'not_started') error.body = { workOutcome: 'not_started' };
    if (outcome === 'partial') error.body = { docs: [{ name: 'Первый документ', type: 'loss', accName: 'Бета', qty: 1 }] };
    throw error;
  });
  await p.run('slCount()');
  const result = p.$('#slCountResult');
  const message = result.children[0].textContent;
  assert.match(message, /Проверочная ошибка/);
  if (outcome === 'not_started') {
    assert.match(message, /Новые документы в этой попытке не создавались/);
    assert.doesNotMatch(message, /могла уже создаться/);
  } else {
    assert.match(message, /Часть документов могла уже создаться/);
    if (outcome === 'partial') assert.match(result.children[1].textContent, /Первый документ/);
  }
});

test('Ячейка: один ЧЗ считается один раз, другой серийник добавляет вещь', async () => {
  const p = page(); await p.open('A-111');
  await p.scan(code(1)); await p.scan(code(1));
  assert.equal(p.take, 1);
  assert.match(p.messages.at(-1)[0], /уже/);
  await p.scan(code(2)); assert.equal(p.take, 2);
});

test('Ячейка: обрезанный или повреждённый КИ не увеличивает пересчёт', async () => {
  const p = page(); await p.open('A-111');
  await p.scan(code(1).slice(0, -1));
  await p.scan(code(1).slice(0, -1) + '\x07');
  assert.equal(p.take, 0);
  await p.scan(code(1)); assert.equal(p.take, 1);
});

test('Ячейка: префикс сканера и крипточасть не обходят защиту ЧЗ', async () => {
  const p = page(); await p.open('A-111');
  await p.scan(']d2' + code(1) + '\x1d91ABCD\x1d92one');
  await p.scan(code(1));
  await p.scan(code(1) + '91ABCD92two');
  assert.equal(p.take, 1);
});

test('Ячейка: одинаковые штрихкоды немаркированных вещей считаются поштучно', async () => {
  const p = page(); await p.open('A-111');
  await p.scan('4620458610871'); await p.scan('4620458610871');
  assert.equal(p.take, 2);
});

test('Ячейка: ШК маркированной вещи не меняет счётчик, следующий ЧЗ принимается один раз', async () => {
  const p = page(); await p.open('A-111'); p.run('slItems[0].marked = true');
  await p.scan('4620458610871');
  assert.equal(p.take, 0); assert.match(p.messages.at(-1)[0], /ЧЗ/);
  await p.scan(code(1)); await p.scan('4620458610871'); await p.scan(code(1));
  assert.equal(p.take, 1);
  await p.scan(code(2)); assert.equal(p.take, 2);
});

test('Ячейка: маркированный излишек не принимается по ШК ни при поиске, ни после ЧЗ', async () => {
  const p = page(); await p.open('A-111'); p.run('slItems = []');
  p.respond(async () => ({ items: [{ ...good(), marked: true, barcode: '04620458610871' }] }));
  await p.scan('4620458610871');
  assert.equal(p.take, 0); assert.match(p.messages.at(-1)[0], /ЧЗ/);
  await p.scan(code(1)); assert.equal(p.take, 1);
  assert.equal(p.run('slItems[0].marked'), true);
  await p.scan('4620458610871'); assert.equal(p.take, 1);
  await p.scan(code(1)); assert.equal(p.take, 1);
});

test('Ячейка: неизвестная маркировка не разрешает зачесть ШК', async () => {
  const p = page(); await p.open('A-111'); p.run('slItems[0].marked = null');
  await p.scan('4620458610871'); assert.equal(p.take, 0);
  assert.match(p.messages.at(-1)[0], /[Мм]аркировк/);
  p.run('slItems = []');
  p.respond(async () => ({ items: [{ ...good(), marked: null }] }));
  await p.scan('4620458610871'); assert.equal(p.take, 0);
});

test('Ячейка: неоднозначный поиск не выбирает немаркированную вещь вместо маркированной', async () => {
  const p = page(); await p.open('A-111'); p.run('slItems = []');
  p.respond(async () => ({ items: [{ ...good(), id: 'plain', marked: false }, { ...good(), id: 'marked', marked: true }] }));
  await p.scan('4620458610871'); assert.equal(p.take, 0);
  assert.match(p.messages.at(-1)[0], /[Нн]еоднознач|несколько/);
});

test('Ячейка: неоднозначный ШК текущего состава не выбирает произвольную строку', async () => {
  const p = page(); await p.open('A-111');
  p.run("slItems.push({ ...slItems[0], id: 'another-good', marked: true })");
  await p.scan('4620458610871'); assert.equal(p.take, 0);
  await p.scan(code(1)); assert.equal(p.take, 0);
  assert.match(p.messages.at(-1)[0], /несколько/);
});

test('Ячейка: повтор её наклейки сохраняет количество и защиту ЧЗ без загрузки', async () => {
  const p = page(); await p.scan('A-111'); await p.scan(code(1));
  const calls = p.calls.length;
  await p.scan('a-111'); await p.scan(code(1));
  assert.equal(p.take, 1); assert.equal(p.calls.length, calls);
  assert.equal(p.$('#slSwitchDlg').open, false);
});

test('Ячейка: остаться сохраняет пересчёт, повторная наклейка не подтверждает переход', async () => {
  const p = page(); await p.open('A-111'); await p.scan(code(1));
  await p.scan('B-222');
  assert.equal(p.$('#slSwitchDlg').open, true);
  assert.equal(p.slot, 'A-111'); assert.equal(p.take, 1);
  assert.match(p.$('#slSwitchQuestion').textContent, /A-111.*B-222/);
  await p.scan('B-222'); await p.scan(code(2));
  assert.equal(p.slot, 'A-111'); assert.equal(p.take, 1);
  p.$('#slStay').onclick();
  assert.equal(p.$('#slSwitchDlg').open, false);
  await p.scan(code(1)); assert.equal(p.take, 1);
  await p.scan(code(2)); assert.equal(p.take, 2);
});

test('Ячейка: перейти открывает новую ячейку только после кнопки', async () => {
  const p = page(); await p.open('A-111'); await p.scan(code(1));
  await p.scan('B-222'); await p.$('#slSwitch').onclick();
  assert.equal(p.slot, 'B-222'); assert.equal(p.take, 0);
  assert.equal(p.$('#slSwitchDlg').open, false);
  await p.scan(code(1)); assert.equal(p.take, 1);
});

test('Ячейка: ошибка перехода сохраняет прежние сканы и защиту ЧЗ', async () => {
  const p = page(); await p.open('A-111'); await p.scan(code(1));
  p.respond(async () => { throw new Error('Нет связи'); });
  await p.scan('B-222'); await p.$('#slSwitch').onclick();
  assert.equal(p.slot, 'A-111'); assert.equal(p.take, 1);
  await p.scan(code(1)); assert.equal(p.take, 1);
});

test('Ячейка: излишек тоже защищён от повторного ЧЗ', async () => {
  const p = page(); await p.open('A-111'); p.run('slItems = []');
  await p.scan(code(1)); await p.scan(code(1));
  assert.equal(p.take, 1);
  assert.equal(p.calls.filter(path => path.startsWith('/label/search')).length, 1);
});

test('Ячейка: неуспешный поиск не занимает ЧЗ', async () => {
  const p = page(); await p.open('A-111'); p.run('slItems = []');
  p.respond(async () => ({ items: [] })); await p.scan(code(1)); assert.equal(p.take, 0);
  p.respond(async () => ({ items: [{ ...good(), barcode: '04620458610871' }] }));
  await p.scan(code(1)); assert.equal(p.take, 1);
});

test('Ячейка: параллельные сканы ЧЗ не дают дубль', async () => {
  const p = page(); await p.open('A-111');
  await Promise.all([p.scan(code(1)), p.scan(code(1))]); assert.equal(p.take, 1);
});

test('Ячейка: HID после тапа работает; скан и Enter не подтверждают смену ячейки', async () => {
  const p = page(); await p.open('A-111');
  assert.equal(await p.hid(code(1)), true); assert.equal(p.take, 1);
  await p.hid(code(1)); assert.equal(p.take, 1);
  await p.hid('B-222'); assert.equal(p.$('#slSwitchDlg').open, true);
  assert.equal(await p.hid('B-222'), true);
  await p.hid(code(2)); assert.equal(p.slot, 'A-111'); assert.equal(p.take, 1);
  p.$('#slStay').onclick();
  await p.hid(code(2)); assert.equal(p.take, 2);
});

test('Ячейка: подтверждённый сброс начинает новый пересчёт ЧЗ', async () => {
  const p = page(); await p.open('A-111'); await p.scan(code(1));
  p.context.confirm = () => false;
  p.$('#slClear').onclick(); await p.scan(code(1)); assert.equal(p.take, 1);
  p.context.confirm = () => true;
  p.$('#slClear').onclick(); assert.equal(p.slot, undefined); assert.equal(p.take, 0);
  await p.scan('A-111'); await p.scan(code(1)); assert.equal(p.take, 1);
});

test('Ячейка: очередь излишка сохраняет дубли и спрашивает переход только после обработки', async () => {
  const p = page(); await p.open('A-111'); p.run('slItems = []');
  let release;
  p.respond(() => new Promise(resolve => { release = resolve; }));
  const first = p.scan(code(1));
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  const duplicate = p.scan(code(1)), switchSlot = p.scan('B-222');
  assert.equal(p.slot, 'A-111'); assert.equal(p.$('#slSwitchDlg').open, false);
  release({ items: [{ ...good(), barcode: '04620458610871' }] });
  await Promise.all([first, duplicate, switchSlot]);
  assert.equal(p.take, 1); assert.equal(p.$('#slSwitchDlg').open, true);
  p.$('#slStay').onclick();
  await p.scan(code(1)); assert.equal(p.take, 1);
  await p.scan(code(2)); assert.equal(p.take, 2);
});

test('Ячейка: закрытие вопроса без выбора сохраняет прежний пересчёт', async () => {
  const p = page(); await p.open('A-111'); await p.scan(code(1));
  await p.scan('B-222'); p.$('#slSwitchDlg').close();
  assert.equal(p.slot, 'A-111'); await p.scan(code(1)); assert.equal(p.take, 1);
});

test('Ячейка: русская раскладка принимается и не обходит защиту того же ЧЗ', async () => {
  const p = page(); await p.open('A-111'); p.run('slItems[0].marked = true');
  const ru = '010462045861087121ФиСвУаПрШоЛдЬ';
  await p.scan(']d2' + ru + '\x1d91фисв\x1d92тест');
  assert.equal(p.take, 1);
  await p.scan(fromRuLayout(ru));
  assert.equal(p.take, 1); assert.match(p.messages.at(-1)[0], /уже/);
  await p.scan(code(2)); assert.equal(p.take, 2);
});

test('Ячейка: медленный поиск не теряет серию разных ЧЗ и не удваивает повторы', async () => {
  const p = page(); await p.open('A-111'); p.run('slItems = []');
  let release;
  p.respond(() => new Promise(resolve => { release = resolve; }));
  const first = p.scan(code(1));
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  const rest = [];
  for (let n = 1; n <= 50; n++) {
    rest.push(p.scan(code(n)), p.scan(']d2' + code(n) + '\x1d91ABCD\x1d92tail'));
  }
  release({ items: [{ ...good(), marked: true, barcode: '04620458610871' }] });
  await Promise.all([first, ...rest]);
  assert.equal(p.take, 50);
  assert.equal(p.run('slSeenKi.size'), 50);
  assert.equal(p.calls.filter(path => path.startsWith('/label/search')).length, 1);
  assert.equal(p.run('slBusy'), false);
});

test('Ячейка: ошибка поиска одного ЧЗ не блокирует следующий скан и повтор', async () => {
  const p = page(); await p.open('A-111'); p.run('slItems = []');
  let release, requests = 0;
  p.respond(() => ++requests === 1 ? new Promise((resolve, reject) => { release = reject; })
    : Promise.resolve({ items: [{ ...good(), marked: true, barcode: '04620458610871' }] }));
  const first = p.scan(code(1));
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  const second = p.scan(code(2));
  release(new Error('Нет связи'));
  await Promise.all([first, second]);
  assert.equal(p.take, 1);
  await p.scan(code(1)); await p.scan(code(2));
  assert.equal(p.take, 2);
});

test('Ячейка: очередь не переносит ЧЗ в другой экран или новый пересчёт', async () => {
  const p = page(); await p.open('A-111'); p.run('slItems = []');
  let release;
  p.respond(() => new Promise(resolve => { release = resolve; }));
  const first = p.scan(code(1));
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  const second = p.scan(code(2));
  p.run("tab = 'pick'");
  release({ items: [{ ...good(), marked: true, barcode: '04620458610871' }] });
  await Promise.all([first, second]);
  assert.equal(p.take, 0);
  assert.match(p.messages.at(-1)[0], /[Ээ]кран|[Яя]чейк.*измен/);
  assert.equal(p.run('slBusy'), false);
});

test('Ячейка: после ухода и возврата старый ответ и очередь не меняют количество', async () => {
  const p = page(); await p.open('A-111'); p.run('slItems = []');
  let release;
  p.respond(() => new Promise(resolve => { release = resolve; }));
  const first = p.scan(code(1));
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  const second = p.scan(code(2));
  p.run('slScanGeneration++');
  release({ items: [{ ...good(), marked: true, barcode: '04620458610871' }] });
  await Promise.all([first, second]);
  assert.equal(p.take, 0); assert.equal(p.run('slSeenKi.size'), 0);
  assert.match(html.match(/function show\(name\) \{[^]*?\n\}/)[0], /slScanGeneration\+\+/);
});

test('Ячейка: быстрый HID учитывает разные вещи, а повторный ЧЗ и общий ШК не добавляют штуку', async () => {
  const p = page(); await p.open('A-111'); p.run('slItems[0].marked = true');
  for (let n = 1; n <= 20; n++) {
    await p.hid('4620458610871');
    await p.hid(code(n)); await p.hid(code(n));
  }
  await p.idle();
  assert.equal(p.take, 20); assert.equal(p.run('slSeenKi.size'), 20);
});

test('Ячейка: одинаковые немаркированные вещи в очереди считаются поштучно', async () => {
  const p = page(); await p.open('A-111'); p.run('slItems = []');
  let release;
  p.respond(() => new Promise(resolve => { release = resolve; }));
  const first = p.scan('4620458610871');
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  const rest = Array.from({ length: 19 }, () => p.scan('4620458610871'));
  release({ items: [{ ...good(), barcode: '04620458610871' }] });
  await Promise.all([first, ...rest]);
  assert.equal(p.take, 20);
});

test('Ячейка: общий товар в ячейке с разными id на Альфы и Бете предлагает выбор склада', async () => {
  const p = page(); await p.open('A-111');
  p.run("slItems = [{ ...slItems[0], id: 'good-fb-1', acc: '1', accName: 'Альфа', take: 0 }, { ...slItems[0], id: 'good-rz-2', acc: '2', accName: 'Бета', take: 0 }]");
  p.chooseStore('2');
  await p.scan('4620458610871');
  assert.equal(p.storeQuestions.length, 1);
  assert.equal(p.run("slItems.find(i => i.acc === '2').take"), 1);
  assert.equal(p.run("slItems.find(i => i.acc === '1').take"), 0);
});

test('Ячейка: излишек code128 с остатком только у Беты выбирается автоматически без вопроса', async () => {
  const p = page(); await p.open('A-111');
  p.run("myAcc = '1'; slItems = []");
  p.respond(async path => {
    assert.equal(path, '/label/search?q=2046170290054&stock=1');
    return { items: [{
      id: 'fb-c128', name: 'Рюкзак мягкий (Черный)', article: 'ozrukmagkiy',
      marked: false, barcode: '',
      idsByAcc: { '1': 'fb-c128', '2': 'rz-c128' },
      stockByAcc: { '1': 0, '2': 40 },
    }] };
  });
  await p.scan('2046170290054');
  assert.equal(p.storeQuestions.length, 0);
  assert.equal(p.run('slItems.length'), 1);
  assert.equal(p.run('slItems[0].acc'), '2');
  assert.equal(p.run('slItems[0].id'), 'rz-c128');
  assert.equal(p.run('slItems[0].take'), 1);
  await p.scan('2046170290054');
  assert.equal(p.run('slItems[0].take'), 2);
  assert.equal(p.calls.filter(path => path.startsWith('/label/search')).length, 1);
});

test('Ячейка: излишек с остатком на обоих складах или только у Альфы спрашивает склад', async () => {
  for (const stockByAcc of [{ '1': 5, '2': 40 }, { '1': 5, '2': 0 }]) {
    const p = page(); await p.open('A-111');
    p.run("myAcc = '2'; slItems = []");
    p.chooseStore('1');
    p.respond(async () => ({ items: [{
      id: 'fb-1', name: 'Сумка', article: 'ART', marked: false, barcode: '4620458610871',
      idsByAcc: { '1': 'fb-1', '2': 'rz-2' },
      stockByAcc,
    }] }));
    await p.scan('4620458610871');
    assert.equal(p.storeQuestions.length, 1);
    assert.equal(p.run('slItems[0].acc'), '1');
    assert.equal(p.run('slItems[0].id'), 'fb-1');
  }
});

test('Ячейка: если у Беты нет этой ячейки, излишек не привязывается молча и спрашивает склад', async () => {
  const p = page(); await p.open('A-111');
  p.run("myAcc = '1'; slItems = []");
  p.chooseStore('1');
  const origApi = p.context.api;
  p.context.api = async (path, options) => {
    if (path === '/slot/check/slots') {
      p.calls.push(path);
      return { slots: [{ key: '1:slot-1', name: 'A-111', accName: 'Альфа' }] };
    }
    return origApi(path, options);
  };
  p.respond(async () => ({ items: [{
    id: 'fb-c128', name: 'Рюкзак мягкий (Черный)', article: 'ozrukmagkiy',
    marked: false, barcode: '',
    idsByAcc: { '1': 'fb-c128', '2': 'rz-c128' },
    stockByAcc: { '1': 0, '2': 40 },
  }] }));
  await p.scan('2046170290054');
  assert.equal(p.storeQuestions.length, 1);
  assert.equal(p.run('slItems[0].acc'), '1');
  assert.equal(p.run('slItems[0].id'), 'fb-c128');
});
