import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sep } from 'node:path';
import {
  resolveStatic, parseProxy, mayWrite, checkAuth, makeCookie, findSlot,
  placeOrders, migrateMarks, stampOf, csvCell, pickDemands, markKey,
  stripChz, gtinOf, fromRuLayout, readableKi, accounts, pickAccount, cancelOf, kiOwner, kiClash, clientIp,
  oz, ozAllowed, runAs, markKeys, ozDays, ozUnits, ozShipPlan, ozDemandOrders, ozReservablePostings,
  spread, labelItem, markIds, lostIds, lossPositions, cutPlan, activeSpan, catOf, msRetry, msPause, msRetryHint, msRateOptions,
  byStore, spreadPlan, whoseGood, spreadDiff, spreadDone, spreadLeft, mayUndo, docName, intentCode, slotKey,
  dupCode, mayDelete, itemBarcode,
} from './server.mjs';

const cookieOf = (setCookie) => setCookie.split(';')[0];

test('кука сессии подделывается только с секретом', () => {
  const ira = { role: 'picker', login: 'ira', sid: 'abc123' };
  const good = cookieOf(makeCookie(true, ira));
  assert.deepEqual(checkAuth(good), ira);
  assert.deepEqual(checkAuth(`other=1; ${good}`), ira);
  assert.deepEqual(checkAuth(cookieOf(makeCookie(true, { role: 'lead', login: 'admin', sid: 'zz' }))),
    { role: 'lead', login: 'admin', sid: 'zz' });

  assert.equal(checkAuth(undefined), null, 'без куки');
  assert.equal(checkAuth('fbs_auth=' + (Date.now() + 1e6) + '.lead.admin.abc123.deadbeef'), null, 'чужая подпись');
  assert.equal(checkAuth(good.replace(/\.\w/, '.0')), null, 'подпись подправлена');
  // Роль внутри подписи: сборщик не станет старшим, переписав кусок куки.
  const [exp, , , , sig] = cookieOf(makeCookie(true, ira)).split('=')[1].split('.');
  assert.equal(checkAuth(`fbs_auth=${exp}.lead.ira.abc123.${sig}`), null, 'роль подменена');
  // Логин — тоже: иначе чужой работой подписался бы кто угодно.
  assert.equal(checkAuth(`fbs_auth=${exp}.picker.petya.abc123.${sig}`), null, 'логин подменён');
  // Номер сессии в подписи: иначе вытесненный телефон вернул бы себе доступ, подставив свежий sid.
  assert.equal(checkAuth(`fbs_auth=${exp}.picker.ira.other1.${sig}`), null, 'номер сессии подменён');
  // Срок тоже в подписанной части: сдвинуть его, не переподписав, нельзя.
  const old = cookieOf(makeCookie(true, ira, 0)).split('=')[1].split('.');
  assert.equal(checkAuth(`fbs_auth=${old.join('.')}`), null, 'просроченная');
  assert.equal(checkAuth(`fbs_auth=${Date.now() + 1e6}.picker.ira.abc123.${old[4]}`), null, 'срок продлён без подписи');
  // Битая кука — не наша, но бросать нельзя: handler асинхронный, и исключение отсюда роняло
  // весь сервер на любом запросе, включая статику.
  assert.equal(checkAuth('fbs_auth=%'), null, 'битый %-энкодинг в куке');
});

test('статика не выпускает за пределы static/', () => {
  // Разделитель платформенный: на складе сервер живёт на винде, и путь там идёт через «\».
  assert.match(resolveStatic('/'), /static[\\/]index\.html$/);
  assert.match(resolveStatic('/manifest.json'), /static[\\/]manifest\.json$/);
  assert.equal(resolveStatic('/../.env'), null);
  assert.equal(resolveStatic('/%2e%2e/%2e%2e/.env'), null);
  // На винде «\» — тоже разделитель, а на маке обычный символ имени. Ответы поэтому разные,
  // а требование одно: за static/ выйти нельзя.
  for (const p of ['/..\\.env', '/%2e%2e%5c.env']) {
    const got = resolveStatic(p);
    assert.ok(got === null || got.includes(`static${sep}`), `${p} ушёл за static/: ${got}`);
  }
  assert.equal(resolveStatic('/%'), null); // битый %-энкодинг не должен ронять сервер
});

test('в бою пишущее закрыто, в песочнице открыто', () => {
  assert.equal(process.env.WB_SANDBOX, undefined);
  assert.equal(mayWrite({ kind: 'ms', path: '/api/remap/1.2/entity/demand' }), false);
  assert.equal(mayWrite({ kind: 'wb', path: '/api/v3/supplies/1/deliver' }), false);
  assert.equal(mayWrite({ kind: 'wb', path: '/api/v3/stocks/1' }), false);
  // WB помечает эти POST как x-readonly-method — их пускает и токен «только чтение».
  assert.equal(mayWrite({ kind: 'wb', path: '/api/v3/orders/stickers?type=png' }), true);

  process.env.WB_SANDBOX = '1';
  assert.equal(mayWrite({ kind: 'wb', path: '/api/v3/supplies/1/deliver' }), true);
  assert.equal(mayWrite({ kind: 'ms', path: '/api/remap/1.2/entity/demand' }), false);
  delete process.env.WB_SANDBOX;

  // Боевая запись открывается только явным решением владельца и только на запуск сервера.
  // МойСклада это не касается: у него нет ни песочницы, ни отдельного токена на чтение.
  process.env.WB_WRITE = '1';
  assert.equal(mayWrite({ kind: 'wb', path: '/api/v3/supplies/1/deliver' }), true);
  assert.equal(mayWrite({ kind: 'ms', path: '/api/remap/1.2/entity/demand' }), false);
  delete process.env.WB_WRITE;
  assert.equal(mayWrite({ kind: 'wb', path: '/api/v3/supplies/1/deliver' }), false, 'без флага снова закрыто');
});

test('товар из двух ячеек делится по количеству и не зависит от порядка заданий WB', () => {
  // WB отдаёт баркод из 13 цифр, МойСклад заводит тот же товар под 14-значным GTIN.
  const slots = new Map([['04601234567890', {
    title: 'Брюки', marked: true, gtin: '04601234567890',
    places: [{ slot: 'А-1', qty: 2 }, { slot: 'Б-2', qty: 1 }],
  }]]);
  const mk = (id) => ({ id, skus: ['4601234567890'] });
  const layout = (ids) => placeOrders(ids.map(mk), slots).map((o) => `${o.id}:${o.slot}`);

  // Заданий больше суммы количеств (4 против 3) — хвост в последнюю ячейку, а не «без ячейки»:
  // товар физически лежит там, а фантомная группа увела бы туда сканы.
  assert.deepEqual(layout([1, 2, 3, 4]), ['1:А-1', '2:А-1', '3:Б-2', '4:Б-2']);
  // Порядок от WB не гарантирован: раскладка обязана совпасть, иначе замок одного телефона
  // повиснет на группе, которой у другого телефона нет.
  assert.deepEqual(layout([3, 1, 4, 2]), ['1:А-1', '2:А-1', '3:Б-2', '4:Б-2']);
  assert.deepEqual(layout([1, 2]), ['1:А-1', '2:А-1'], 'заданий меньше — вторая ячейка не нужна');

  const [one] = placeOrders([mk(1)], slots);
  assert.equal(one.gtin, '04601234567890', '13-значный sku находит товар с 14-значным GTIN');
  assert.equal(one.marked, true);
  // Товара нет в отгрузке — про маркировку мы ничего не знаем, и false тут молча пропустил бы
  // маркированную вещь мимо скана кода Честного знака.
  const [miss] = placeOrders([{ id: 9, skus: ['9999999999999'] }], slots);
  assert.equal(miss.marked, null);
  assert.equal(miss.slot, null);
});

test('карточка получает штрихкод отдельно от GTIN и исходного sku задания', () => {
  const gtin = '4627130338894';
  const barcode = '2038065225739';
  for (const type of ['ean13', 'code128']) {
    const r = { barcodes: [{ gtin }, { [type]: barcode }] };
    assert.equal(itemBarcode(r), barcode);
    assert.equal(itemBarcode({ barcodes: [...r.barcodes].reverse() }), barcode);
    const order = { id: 1, skus: [gtin] };
    const [placed] = placeOrders([order], new Map([[`0${gtin}`, {
      barcode: itemBarcode(r), gtin: `0${gtin}`, marked: true, places: [],
    }]]));
    assert.equal(placed.barcode, barcode);
    assert.equal(placed.gtin, `0${gtin}`);
    assert.deepEqual(placed.skus, [gtin]);
  }
  assert.equal(itemBarcode({ barcodes: [{ gtin }] }), '');
  assert.equal(itemBarcode(), '');
  assert.equal(placeOrders([{ id: 2, skus: [gtin] }], new Map())[0].barcode, '');
});

test('код Честного знака, набранный сканером в русской раскладке, восстанавливается', () => {
  // Что напечатает HID-сканер, если телефон в русской раскладке: та же клавиша, другой символ.
  // Таблица обратная той, что в сервере, и знаки в ней тоже поимённо: «>» приходит как «Ю».
  const RU_LETTERS = 'йцукенгшщзфывапролдячсмить';
  const EN_LETTERS = 'qwertyuiopasdfghjklzxcvbnm';
  const ЗНАКИ = {
    '[': 'х', '{': 'Х', ']': 'ъ', '}': 'Ъ', ';': 'ж', ':': 'Ж', "'": 'э', '"': 'Э',
    ',': 'б', '<': 'Б', '.': 'ю', '>': 'Ю', '`': 'ё', '~': 'Ё',
    '/': '.', '?': ',', '@': '"', '#': '№', $: ';', '^': ':', '&': '?',
  };
  const вРусскую = (s) => [...s].map((c) => {
    if (ЗНАКИ[c]) return ЗНАКИ[c];
    const i = EN_LETTERS.indexOf(c.toLowerCase());
    if (i < 0) return c;
    return c === c.toLowerCase() ? RU_LETTERS[i] : RU_LETTERS[i].toUpperCase();
  }).join('');

  // Настоящий код с этикетки склада: буквы обоих регистров и специальные знаки.
  const код = '0104600000000017215F%_>,kk(+1i3';
  assert.equal(fromRuLayout(вРусскую(код)), код, 'скан в русской раскладке возвращается к исходному');

  // Ровно из-за этого порча была молчаливой: код начинается с цифр, поэтому кириллица
  // не мешала ни проверке «это код ЧЗ», ни разбору GTIN — задание отмечалось, стикер печатался.
  const испорченный = вРусскую(код);
  assert.notEqual(испорченный, код);
  assert.equal(gtinOf(stripChz(испорченный)), '04600000000017');

  // Весь набор символов, который GS1 разрешает в серийнике, должен пережить раскладку.
  const gs1 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
    + '!"%&\'()*+,-./:;<=>?_';
  const полный = '010460000000001721' + gs1;
  assert.equal(fromRuLayout(вРусскую(полный)), полный, 'ни один разрешённый символ не теряется');

  // Правильно прочитанный код не трогаем: без кириллицы точку от слэша уже не отличить.
  assert.equal(fromRuLayout(код), код);
  assert.equal(fromRuLayout('4601234567890'), '4601234567890', 'обычный штрихкод — одни цифры');
  assert.equal(fromRuLayout(''), '');
});

test('нечитаемый код отбивается, а не пишется в реестр', () => {
  assert.equal(readableKi('0104600000000017215F%_>,kk(+1i3'), true);
  assert.equal(readableKi('010460000000001721ФИс7В'), false, 'кириллица осталась — код испорчен');
  assert.equal(readableKi('01046000000000172 1'), false, 'пробел внутри кода');
});

test('поставка забирает свои дополнительные отгрузки, но не чужие', () => {
  // Имена настоящие, с боевого кабинета за 05–06.08.2026.
  const rows = [
    '05. 08 альфа утро 1', '05. 08 альфа утро 2', '05. 08 альфа утро 11',
    '06.08 альфа утро 1', '06.08 альфа утро 2', '06.08 бета утро 1',
    'ФБО OZON Оренбург Рюкзаки 30.07', '5.08 тест',
  ].map((name) => ({ name }));
  const supplies = new Set(['05.08альфаутро1', '06.08альфаутро1', '06.08альфаутро2']);
  const names = (name) => pickDemands(rows, name, supplies).map((r) => r.name);

  // Смена раздробила поставку на «утро 1…11» — все они наши: по одной отгрузке ячейку
  // получали 688 заданий из 988, по всем — 988.
  assert.deepEqual(names('05.08 альфа утро 1'),
    ['05. 08 альфа утро 1', '05. 08 альфа утро 2', '05. 08 альфа утро 11']);
  // А «06.08 альфа утро 1» — уже отдельная поставка: её отгрузку брать нельзя, иначе
  // количества сложатся с нашими и задания уедут в ячейки, где их нет.
  assert.deepEqual(names('06.08 альфа утро 2'), ['06.08 альфа утро 2']);
  // Чужая смена и OZON — мимо.
  assert.deepEqual(names('06.08 бета утро 1'), ['06.08 бета утро 1']);
  assert.deepEqual(names('05.08 неведомая'), []);
  // Пустой набор — это сервер сразу после перезапуска, имён поставок он ещё не читал.
  // Тогда поставка забирает отгрузку соседней с тем же именем, количества складываются
  // и задания уезжают в ячейки, где их нет. Поэтому набор заполняется в allSupplies:
  // через него идут все пути, а не только «Сборка».
  assert.deepEqual(pickDemands(rows, '06.08 альфа утро 2', new Set()).map((r) => r.name),
    ['06.08 альфа утро 1', '06.08 альфа утро 2']);
});

test('версия состава меняется, когда у задания появилась ячейка', () => {
  // Ключ группы на телефоне — «ячейка|товар», а отгрузку в МойСкладе заводят через 4–9 минут
  // после поставки. Пока ячейка не входила в версию, телефон, открывший ленту до отгрузки,
  // держал группы «—|sku», сосед — «А-1|sku», и замки друг друга они не видели.
  const noSlot = [{ id: 1, slot: null }, { id: 2, slot: null }];
  const withSlot = [{ id: 1, slot: 'А-1' }, { id: 2, slot: 'А-1' }];
  assert.notEqual(stampOf(noSlot), stampOf(withSlot));
  // Товар переехал на другую полку — состав тот же, версия обязана измениться.
  assert.notEqual(stampOf(withSlot), stampOf([{ id: 1, slot: 'А-1' }, { id: 2, slot: 'Б-2' }]));
  assert.equal(stampOf(withSlot), stampOf([{ id: 1, slot: 'А-1' }, { id: 2, slot: 'А-1' }]));
  // Задание доложили — версия меняется и без ячеек.
  assert.notEqual(stampOf(noSlot), stampOf([...noSlot, { id: 3, slot: null }]));
  // Задание отменили: состав и ячейки те же, но лента обязана перезагрузиться — иначе телефон
  // продолжит предлагать его к сборке.
  assert.notEqual(stampOf(withSlot), stampOf([{ id: 1, slot: 'А-1', cancel: 'отменил покупатель' }, { id: 2, slot: 'А-1' }]));
  // Строковые номера второй площадки: раньше подпись начиналась с суммы id, и на строках она
  // склеивалась в конкатенацию — версия росла до килобайтов и зависела от порядка страниц.
  const oz = [{ id: '0191448476-0032-1', slot: 'А-1' }, { id: '38688331-0017-1', slot: 'А-1' }];
  assert.match(stampOf(oz), /^2\/[0-9a-f]{8}$/, 'подпись короткая и без суммы номеров');
  assert.notEqual(stampOf(oz), stampOf([{ id: '0191448476-0032-1', slot: 'А-1' }, { id: '38688331-0017-1', slot: 'Б-2' }]));
});

test('раскладка по ячейкам детерминирована и на строковых номерах', () => {
  // Порядок заданий от площадки не гарантирован, а от него зависит, кому какая ячейка достанется:
  // разойдись он у двух телефонов — замок одного повиснет на группе, которой у другого нет.
  const slots = new Map([['00000000000001', { places: [{ slot: 'А-1', qty: 1 }, { slot: 'Б-2', qty: 5 }] }]]);
  const of = (list) => placeOrders(list, slots).map((o) => `${o.id}:${o.slot}`);
  const wb = [{ id: 2, skus: ['1'] }, { id: 1, skus: ['1'] }, { id: 10, skus: ['1'] }];
  assert.deepEqual(of(wb), ['1:А-1', '2:Б-2', '10:Б-2'], 'числа сравниваются числами, а не строками');
  assert.deepEqual(of(wb), of([...wb].reverse()), 'порядок на входе ничего не меняет');
  // Строковый номер: вычитание давало NaN, то есть компаратор, который не сортирует вовсе.
  const ozon = [{ id: '38688331-0017-1', skus: ['1'] }, { id: '0191448476-0032-1', skus: ['1'] }];
  assert.deepEqual(of(ozon), of([...ozon].reverse()), 'раскладка одинакова при любом порядке');
  assert.equal(of(ozon)[0], '0191448476-0032-1:А-1');
});

test('ключ отметки несёт источник площадки', () => {
  // Номера площадок живут в своих пространствах: без источника сборщик увидел бы чужие отметки.
  assert.equal(markKey(5438145458), 'wb:5438145458');
  assert.equal(markKey('0191448476-0032-1', 'oz'), 'oz:0191448476-0032-1');
  // Пачка ключей — не через map(markKey): индекс массива вставал бы источником («0:…»).
  assert.deepEqual(markKeys(['5682078058', 7]), ['wb:5682078058', 'wb:7']);
  assert.deepEqual(markKeys(['a'], 'oz'), ['oz:a']);
});

test('отмена задания читается из статуса WB', () => {
  // Реальный ответ с боевой поставки 07.08: 900 заданий, одно отменено покупателем.
  assert.equal(cancelOf({ supplierStatus: 'confirm', wbStatus: 'canceled_by_client' }), 'отменил покупатель');
  assert.equal(cancelOf({ supplierStatus: 'cancel', wbStatus: 'waiting' }), 'отменено продавцом');
  assert.equal(cancelOf({ supplierStatus: 'confirm', wbStatus: 'defect' }), 'брак');
  // Рабочее задание и молчание WB — это не отмена: собирать нельзя только то, про что точно
  // известно, что оно отменено.
  assert.equal(cancelOf({ supplierStatus: 'confirm', wbStatus: 'waiting' }), null);
  assert.equal(cancelOf(undefined), null);
});

test('выгрузка не подсовывает Excel формулу', () => {
  // Имя сборщик вводит с телефона, и оно ничем не проверяется.
  assert.equal(csvCell('=1+1'), `"'=1+1"`);
  assert.equal(csvCell('-2+3'), `"'-2+3"`);
  assert.equal(csvCell('Пётр "Большой"'), `"Пётр ""Большой"""`);
  assert.equal(csvCell(null), '""');
});

test('выгрузка не теряет ведущий ноль', () => {
  // stickerB «0610» Excel открывал как 610, а сколько нулей было — из числа не следует.
  assert.equal(csvCell('0610'), `"'0610"`);
  assert.equal(csvCell('04670258869351'), `"'04670258869351"`, 'GTIN');
  // Код маркировки тоже начинается с «01», но он не число — апостроф там только мешал бы.
  assert.equal(csvCell('0104670258869351215>F.;WYTuIkJY'), `"0104670258869351215>F.;WYTuIkJY"`);
  assert.equal(csvCell('5438145458'), `"5438145458"`, 'без ведущего нуля не трогаем');
  assert.equal(csvCell('0'), `"0"`, 'один ноль числом и остаётся');
});

test('снятая отметка возвращается тому же заданию, а не чужому', () => {
  // Кода в реестре нет — берём то задание, что выбрал телефон. Номер строкой: в реестре он
  // текст, и число легло бы туда как «5438145458.0», не найдясь потом ни одним запросом.
  assert.equal(kiOwner(undefined, '5438145458', false), '5438145458');
  assert.equal(kiOwner(undefined, 5438145458, false), '5438145458', 'число с телефона тоже строкой');
  assert.equal(kiOwner(undefined, '0191448476-0032-1', false), '0191448476-0032-1', 'номер второй площадки');
  // Код записан, его задание отмечено собранным — вещь действительно повторная.
  assert.equal(kiOwner(5438203568, 5438145458, true), null);
  // Код записан, отметку с его задания сняли: телефон предложил другое, но стикер напечатан
  // на этой вещи от прежнего — возвращаем отметку ему, иначе вещь не отметить уже никак.
  assert.equal(kiOwner(5438203568, 5438145458, false), 5438203568);
  // Повторный скан по тому же заданию как работал, так и работает.
  assert.equal(kiOwner(5438203568, 5438203568, false), 5438203568);
  // Код из чужой поставки приходит сюда как «собранный»: отметка по ключу её задания в этой
  // поставке была бы мусором. Условие считает saveKi, здесь фиксируем сам ответ.
  assert.equal(kiOwner(5438203568, 5438145458, true), null, 'чужая поставка = повтор');
});

test('задание запирает только код собранной вещи', () => {
  // Два скана подряд на одно задание: вещь отмечена, второй код затёр бы первый.
  assert.equal(kiClash('01…AAA', '01…BBB', true), true);
  // Отметку сняли — вещь вернули на полку, сборщик держит другую: код уступает ей место,
  // иначе задание заперто навсегда (freeOrder отдаёт то же самое, обойти нечем).
  assert.equal(kiClash('01…AAA', '01…BBB', false), false);
  // Повтор того же кода — не столкновение ни при какой отметке.
  assert.equal(kiClash('01…AAA', '01…AAA', true), false);
  // Строка есть, но кода в ней нет — её завела печать этикетки.
  assert.equal(kiClash(null, '01…BBB', true), false);
});

test('отметка принимает и одно задание, и пачку', () => {
  // Одиночный скан как ходил, так и ходит: старые телефоны шлют orderId.
  assert.deepEqual(markIds({ orderId: 5438145458 }), [5438145458]);
  // Полка целиком — один запрос на все её задания.
  assert.deepEqual(markIds({ orderIds: [1, 2, 3] }), [1, 2, 3]);
  // Повтор в списке отметил бы одно и то же дважды, пустое место — завёл бы ключ «wb:».
  assert.deepEqual(markIds({ orderIds: [1, 1, null, '', 2], orderId: 2 }), [1, 2]);
  // Пустое тело отбивается 400-м, а не пишет мусор в marks.json.
  assert.deepEqual(markIds({}), []);
});

test('пауза перед повтором слушает МойСклад и не строит потоки в строй', () => {
  // Без разброса параллельные вызовы просыпаются в одну миллисекунду и бьют тем же залпом,
  // который отказ и вызвал — 20.08 в логе три потока получали 429 одновременно, все три раза.
  assert.equal(msPause(0, null, 0), 1000, 'нижний край разброса — половина базовой паузы');
  assert.equal(msPause(0, null, 1), 3000, 'верхний — полторы');
  assert.equal(msPause(2, null, 0.5), 6000, 'база растёт с попытками');
  // Сколько ждать, МойСклад говорит сам: x-lognex-retry-after / x-lognex-reset в миллисекундах.
  assert.equal(msPause(0, '5000', 0.5), 5000, 'просьба сервера главнее нашей лесенки');
  assert.equal(msPause(0, '3000', 0), 3000, 'не ждём меньше, чем попросил сервер');
  assert.equal(msPause(0, '3000', 1), 4500, 'разброс поверх просьбы сервера идёт только вверх');
  assert.equal(msPause(3, '0', 0.5), 8000, 'ноль — это «не сказал», а не «не жди»');
  // Разбор заголовков МойСклада: reset и retry-after приоритетнее, микропаузы поднимаются до 500 мс.
  assert.equal(msRetryHint(new Headers({ 'x-lognex-retry-after': '12', 'x-lognex-reset': '1800' })), 1800);
  assert.equal(msRetryHint(new Headers({ 'x-lognex-retry-after': '12' })), 500);
  assert.equal(msRetryHint(new Headers({ 'x-lognex-retry-timeinterval': '3000' })), 3000);
  assert.equal(msRetryHint(new Headers()), 0);
  // В боевом окружении (без NODE_TEST_CONTEXT) всегда действует жёсткий лимит под декабрьский порог МС 11 req/3 с.
  assert.deepEqual(msRateOptions({}), { maxRequests: 9, windowMs: 3000, minCooldownMs: 1500 });
});

test('отбитый запрос к МойСкладу повторяется, оборванная запись — нет', () => {
  // 429 и 503: запрос не обработан, повтор безопасен и на записи.
  assert.equal(msRetry(0, 429, 'GET'), true);
  assert.equal(msRetry(0, 503, 'POST'), true);
  assert.equal(msRetry(2, 429, 'POST'), true);
  assert.equal(msRetry(4, 429, 'POST'), true, 'пятая попытка ещё в бюджете');
  assert.equal(msRetry(5, 429, 'POST'), false, 'повторы не бесконечны');
  // Оборванный запрос (status null): прошла запись или нет — неизвестно, повтор завёл бы
  // второй документ. Чтение повторяем.
  assert.equal(msRetry(0, null, 'GET'), true);
  assert.equal(msRetry(0, null, 'POST'), false);
  assert.equal(msRetry(0, null, 'PUT'), false);
  // Отказ по делу повторять нечего: 412 — незаполненное поле, 405 — удаление вывода из оборота.
  assert.equal(msRetry(0, 412, 'POST'), false);
  assert.equal(msRetry(0, 404, 'GET'), false);
});

test('ненайденное списывается разницей с тем, что уже в документе', () => {
  // «Не нашли» живёт среди отметок сборки и отличается от собранного только полем lost:
  // задание закрыто в обоих случаях, но в коробку вещь не легла.
  assert.deepEqual(lostIds({
    'wb:1': { who: 'Пётр' }, 'wb:2': { who: 'Пётр', lost: 1 }, 'wb:3': { who: 'Ира', lost: 1 },
  }), [2, 3]);
  assert.deepEqual(lostIds(undefined), [], 'по поставке не отмечали ничего');

  const need = new Map([['variant/v1', { qty: 3, price: 95830 }], ['product/p2', { qty: 1, price: 0 }]]);
  const cells = (pos) => pos.map((p) => [p.assortment.meta.type, p.quantity, p.price]);
  // Документа ещё нет — уходит всё помеченное, по себестоимости.
  assert.deepEqual(cells(lossPositions(need, new Map())), [['variant', 3, 95830], ['product', 1, 0]]);
  // Кнопку жмут не раз: недостача копится всю смену. Дописываем разницу — второй документ
  // на ту же поставку списал бы те же вещи повторно.
  assert.deepEqual(cells(lossPositions(need, new Map([['variant/v1', 2]]))),
    [['variant', 1, 95830], ['product', 1, 0]]);
  // Всё уже в документе — повтор не портит ничего.
  assert.deepEqual(lossPositions(need, new Map([['variant/v1', 3], ['product/p2', 1]])), []);
  // В документе оказалось больше, чем помечено (дописали руками) — минусовой позиции не будет.
  assert.deepEqual(lossPositions(need, new Map([['variant/v1', 9], ['product/p2', 9]])), []);
});

test('ненайденное убавляется в отгрузке, а нехватка позиций видна числом', () => {
  const at = (type, id, quantity, posId) => ({
    id: posId, quantity, assortment: { meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/${type}/${id}` } },
  });
  const need = [at('variant', 'v1', 3), at('product', 'p2', 1)];
  // Один товар лежит в нескольких ячейках, поэтому позиций у него несколько: снимаем подряд.
  const rows = [at('variant', 'v1', 2, 'a'), at('variant', 'v1', 5, 'b'), at('product', 'p2', 4, 'c')];
  assert.deepEqual(cutPlan(need, rows), {
    // Позиция целиком уходит удалением: quantity 0 МойСклад не принимает (412).
    out: [{ id: 'a', take: 2, rest: 0 }, { id: 'b', take: 1, rest: 4 }, { id: 'c', take: 1, rest: 3 }],
    left: 0,
  });
  // Позиции правили руками, и убавлять уже нечего — остаток склада занижен ровно на это число.
  assert.deepEqual(cutPlan(need, [at('variant', 'v1', 1, 'a')]),
    { out: [{ id: 'a', take: 1, rest: 0 }], left: 3 });
  assert.deepEqual(cutPlan(need, []), { out: [], left: 4 });
});

test('старые отметки читаются с ключом источника', () => {
  assert.deepEqual(
    migrateMarks({ 'WB-GI-1': { 50683: { who: 'Иван' }, 'wb:50687': { who: 'Пётр' } } }),
    { 'WB-GI-1': { 'wb:50683': { who: 'Иван' }, 'wb:50687': { who: 'Пётр' } } },
  );
});

test('кабинет берётся из куки, чужое значение — в первый', () => {
  assert.deepEqual(accounts(), [], 'без нумерованных токенов выбирать нечего');
  assert.equal(pickAccount('fbs_acc=2'), undefined);

  process.env.WB_TOKEN_1 = 'a';
  process.env.WB_TOKEN_2 = 'b';
  assert.deepEqual(accounts().map((a) => a.id), ['1', '2']);
  assert.equal(pickAccount('fbs_acc=2'), '2');
  assert.equal(pickAccount('other=x; fbs_acc=1'), '1');
  assert.equal(pickAccount(undefined), '1', 'без куки — первый кабинет');
  // Кука не подписана, поэтому единственная защита — белый список: подобранное значение
  // не должно ни выбрать несуществующий токен, ни оставить кабинет пустым.
  assert.equal(pickAccount('fbs_acc=3'), '1');
  assert.equal(pickAccount('fbs_acc=../.env'), '1');

  delete process.env.WB_TOKEN_2;
  assert.equal(pickAccount('fbs_acc=2'), '1', 'токен убрали — кабинет больше не выбирается');
  delete process.env.WB_TOKEN_1;
});

test('кабинет Ozon появляется парой ключей, и клиенты площадок не путают кабинеты', async () => {
  assert.deepEqual(accounts(), []);
  process.env.OZON_CLIENT_ID = 'c';
  assert.deepEqual(accounts(), [], 'одного Client-Id мало');
  process.env.OZON_API_KEY = 'k';
  process.env.WB_TOKEN_1 = 'a';
  assert.deepEqual(accounts().map((a) => `${a.id}:${a.platform}`), ['1:wb', 'oz:oz']);
  assert.equal(pickAccount('fbs_acc=oz'), 'oz');

  // Белый список читающих путей, остальное — только под OZON_WRITE=1.
  delete process.env.OZON_WRITE;
  assert.equal(ozAllowed('/v4/posting/fbs/unfulfilled/list'), true);
  assert.equal(ozAllowed('/v2/posting/fbs/package-label'), true, 'этикетка ничего не пишет');
  assert.equal(ozAllowed('/v3/posting/fbs/package-label/create'), true, 'задача этикетки ничего не пишет');
  assert.equal(ozAllowed('/v2/posting/fbs/package-label/get'), true, 'получение этикетки ничего не пишет');
  assert.equal(ozAllowed('/v4/posting/fbs/ship'), false);
  assert.equal(ozAllowed('/v6/fbs/posting/product/exemplar/set'), false, 'коды ЧЗ — запись');
  process.env.OZON_WRITE = '1';
  assert.equal(ozAllowed('/v4/posting/fbs/ship'), true);
  delete process.env.OZON_WRITE;

  // Обе проверки стоят до fetch — сети в тесте нет.
  await assert.rejects(runAs('oz', () => oz('/v4/posting/fbs/ship', {})), /OZON_WRITE=1/);
  await assert.rejects(runAs('1', () => oz('/v4/posting/fbs/unfulfilled/list')), /кабинет WB/);

  delete process.env.OZON_CLIENT_ID;
  delete process.env.OZON_API_KEY;
  delete process.env.WB_TOKEN_1;
});

test('роутинг прокси', () => {
  assert.deepEqual(parseProxy('/wb/api/v3/orders/new'), { kind: 'wb', path: '/api/v3/orders/new' });
  assert.deepEqual(parseProxy('/ms/api/remap/1.2/entity/demand'), { kind: 'ms', path: '/api/remap/1.2/entity/demand' });
  assert.equal(parseProxy('/index.html'), null);
  assert.equal(parseProxy('/wb'), null);
});

test('позиции отгрузки раскладываются по ячейкам, а нехватка остатка не теряется', () => {
  // Влезло в первую же ячейку — вторую не трогаем: сборщик идёт к одной полке.
  assert.deepEqual(spread(3, [{ slotId: 'a', stock: 9 }, { slotId: 'b', stock: 5 }]),
    [{ slotId: 'a', qty: 3 }]);
  // Не влезло — добираем из следующей.
  assert.deepEqual(spread(10, [{ slotId: 'a', stock: 9 }, { slotId: 'b', stock: 5 }]),
    [{ slotId: 'a', qty: 9 }, { slotId: 'b', qty: 1 }]);
  // Остатков меньше, чем заданий: хвост уходит без ячейки, а не пропадает из документа.
  assert.deepEqual(spread(10, [{ slotId: 'a', stock: 3 }]),
    [{ slotId: 'a', qty: 3 }, { slotId: null, qty: 7 }]);
  // Товара нет в остатках вовсе — позиция всё равно есть, просто без ячейки.
  assert.deepEqual(spread(2, []), [{ slotId: null, qty: 2 }]);
  // Ячейка с минусовым остатком (пересорт) пропускается: позиция «quantity: -1» отбивала
  // всю отгрузку 412-м, а с ней молча пропадало и снятие резерва с заказов.
  assert.deepEqual(spread(5, [{ slotId: 'a', stock: 3 }, { slotId: 'b', stock: -1 }]),
    [{ slotId: 'a', qty: 3 }, { slotId: null, qty: 2 }]);
  assert.deepEqual(spread(2, [{ slotId: 'a', stock: 0 }]), [{ slotId: null, qty: 2 }]);
});

test('этикетка модификации берёт артикул и короб у товара-родителя', () => {
  // Своих артикула и доп. полей у модификации в МойСкладе нет — они только у товара, и шаблон
  // «На коробку 60_40_40» печатает именно родительские (разобрано 11.08.2026).
  assert.deepEqual(labelItem({
    id: 'v1',
    name: 'Брюки классические (XXL, Молочный)',
    barcodes: [{ ean13: '2042065843015' }, { gtin: '04660367821104' }],
    product: { article: 'fbbrukiklass', attributes: [{ name: 'Кол-во едениц в короб', value: 50 }] },
  }), {
    id: 'v1',
    name: 'Брюки классические (XXL, Молочный)',
    marked: null,
    article: 'fbbrukiklass',
    // ean13 вперёд gtin: на коробке печатают его, и он же лежит в шаблоне МойСклада.
    barcode: '2042065843015',
    box: 50,
  });
  // GTIN не обязан лежать первым: перед ним часто стоит внутренний код WB (code128), и раньше
  // такая модификация уезжала на печать вообще без штрихкода.
  assert.equal(labelItem({
    id: 'v2',
    name: 'Ветровка базовая ASRV (Черный, L)',
    barcodes: [{ code128: '2038065225739' }, { gtin: '4627130338894' }],
  }).barcode, '4627130338894');
  // У товара всё своё, а штрихкода может не быть вовсе — этикетка тогда печатается без него.
  assert.deepEqual(labelItem({ id: 'p1', name: 'Брюки широкие', article: 'fbshtan' }),
    { id: 'p1', name: 'Брюки широкие', marked: null, article: 'fbshtan', barcode: '', box: '' });
});

test('темп считается отдельно по видам работы, а перерыв не считается вовсе', () => {
  const min = 60_000;
  // Смена: код ЧЗ, обычный штрихкод, снова код — и через час, после перерыва, ещё один.
  // Промежуток приписывается той вещи, к которой он привёл: взяв времена одного вида,
  // мы посчитали бы паузу на чужую вещь как своё рабочее время.
  const span = activeSpan([
    { at: 0, kind: 'ki' },
    { at: 2 * min, kind: 'bc' },
    { at: 3 * min, kind: 'ki' },
    { at: 63 * min, kind: 'bc' },
  ]);
  assert.equal(span.ms, 3 * min); // час простоя в работу не вошёл
  assert.equal(span.n, 2);
  assert.deepEqual(span.ki, { ms: min, n: 1 }); // третья вещь: минута после второй
  assert.deepEqual(span.bc, { ms: 2 * min, n: 1 }); // вторая вещь: две минуты после первой
  // Первая вещь смены знаменателя не имеет: промежутка перед ней нет.
  assert.equal(activeSpan([{ at: 0, kind: 'ki' }]).n, 0);
});

test('категория товара — тип вещи, а не путь целиком', () => {
  assert.equal(catOf('ACCOUNT_A/Одежда/Куртки'), 'Куртки');
  // Группы заведены с пробелом после слэша — «ACCOUNT_B/ Штаны».
  assert.equal(catOf('ACCOUNT_B/ Штаны'), 'Штаны');
  // Товар без группы и товар, которого не нашли в МойСкладе, попадают в одну корзину.
  assert.equal(catOf(''), '');
  assert.equal(catOf(undefined), '');
});

test('ячейка ищется как её называет человек, а не байт в байт', () => {
  const slots = [{ id: '1', name: 'Приёмка 9-1' }, { id: '2', name: 'Зона В' }, { id: '3', name: 'А-111' }];
  // Наклейку на стеллаже сканируют, а имя набирают руками: регистр, двойной пробел и «ё»
  // разницей не считаются — иначе полка «не нашлась бы» на ровном месте.
  assert.equal(findSlot(slots, 'приемка 9-1')?.id, '1');
  assert.equal(findSlot(slots, '  Зона   В ')?.id, '2');
  assert.equal(findSlot(slots, 'а-111')?.id, '3');
  // А вот чужого имени быть не должно: перемещение ушло бы не в ту ячейку молча.
  assert.equal(findSlot(slots, 'А-112'), undefined);
  assert.equal(findSlot(slots, ''), undefined);
});

test('позиции полки делятся по складам, безымянные идут своему кабинету', () => {
  // Ячейка «123» есть на обоих складах: полка одна, а вещи в ней от двух кабинетов. Документ
  // заводится по складу строки, иначе списание уменьшило бы остаток чужого юрлица.
  const parts = byStore([
    { id: 'a', qty: 1, acc: '1' }, { id: 'b', qty: 2, acc: '2' }, { id: 'c', qty: 3, acc: '1' },
  ], '1');
  assert.deepEqual([...parts.keys()], ['1', '2']);
  assert.deepEqual(parts.get('1').map((i) => i.id), ['a', 'c']);
  assert.deepEqual(parts.get('2').map((i) => i.id), ['b']);
  // Старый телефон склада не присылает вовсе — тогда это свой кабинет, как было до двух складов.
  const old = byStore([{ id: 'a', qty: 1 }], '2');
  assert.deepEqual([...old.keys()], ['2']);
});

test('раскладка увозит только то, что числится в секторе, и не лезет в соседние ячейки', () => {
  // Донор нашёлся бы у 73% строк, и документ двигал бы остаток полок, которых никто
  // не разбирал: там осталось бы физически десять при учётных восьми. Поэтому недостающее
  // остаётся расхождением, а не тянется из чужой ячейки.
  const stock = new Map([['1:зона в:куртка', 3], ['2:зона в:карабин', 500]]);
  const plan = spreadPlan([
    { id: 1, acc: '1', goodId: 'куртка', qty: 5, sent: 0 },
    { id: 2, acc: '2', goodId: 'карабин', qty: 12, sent: 0 },
    { id: 3, acc: '1', goodId: 'рюкзак', qty: 2, sent: 0 },
  ], stock, 'Зона В');
  assert.deepEqual(plan.map((p) => [p.move, p.short]), [[3, 2], [12, 0], [0, 2]]);
  // Две строки одного товара делят учёт между собой, а не берут его дважды.
  const two = spreadPlan([
    { id: 1, acc: '1', goodId: 'куртка', qty: 3, sent: 0 },
    { id: 2, acc: '1', goodId: 'куртка', qty: 4, sent: 0 },
  ], new Map([['1:зона в:куртка', 5]]), 'Зона В');
  assert.deepEqual(two.map((p) => p.move), [3, 2]);
  // Уехавшее не уезжает второй раз: считается только остаток строки.
  const part = spreadPlan([{ id: 1, acc: '1', goodId: 'куртка', qty: 5, sent: 3 }],
    new Map([['1:зона в:куртка', 9]]), 'Зона В');
  assert.deepEqual(part.map((p) => p.move), [2]);
  // Пересорт: человек подтвердил, что по учёту вещь в другой ячейке, — берём её оттуда,
  // и остаток проверяется по той же ячейке, а не по сектору.
  const cross = spreadPlan([{ id: 1, acc: '1', goodId: 'худи', qty: 2, sent: 0, srcSlot: 'А-263' }],
    new Map([['1:а-263:худи', 5], ['1:зона в:худи', 0]]), 'Зона В');
  assert.deepEqual(cross.map((p) => [p.move, p.slot]), [[2, 'А-263']]);
});

test('чей товар: сперва учёт этого сектора, потом весь склад, дальше спрашиваем человека', () => {
  const ctx = {
    stock: new Map([['1:куртка', 4], ['1:карабин', 1], ['2:карабин', 512]]),
    anywhere: new Map([['куртка', new Set(['1'])], ['карабин', new Set(['1', '2'])],
      ['худи', new Set(['2'])]]),
  };
  const accs = ['1', '2'];
  // Числится в секторе на одном складе — это и есть ответ (99.7% пар на боевых остатках).
  assert.deepEqual(whoseGood('куртка', ctx, accs), { acc: '1' });
  // На обоих — не гадаем «у кого больше»: ошибка двигает остаток чужого юрлица.
  assert.deepEqual(whoseGood('карабин', ctx, accs), { ask: ['1', '2'] });
  // В секторе нет вовсе — пересорт: смотрим, где вещь числится хоть где-то.
  assert.deepEqual(whoseGood('худи', ctx, accs), { acc: '2', elsewhere: true });
  // Нет нигде — вещь пойдёт приходом, а приход задирает остаток конкретного юрлица.
  // Поэтому склад спрашиваем, а не берём из куки телефона: гадать тут нельзя ровно так же,
  // как и в ветке «числится в секторе на обоих».
  assert.deepEqual(whoseGood('ремень', ctx, accs), { extra: true, ask: ['1', '2'] });
  // Кабинет один — спрашивать не о чем, лишний вопрос у стеллажа стоит дороже.
  assert.deepEqual(whoseGood('ремень', ctx, ['1']), { extra: true });
});

test('повтор после обрыва дописывает разницу, а не весь документ заново', () => {
  // Документ создан, а отметка в базе не прошла (перезапуск, обрыв прокси). Строки остались
  // неуехавшими, и повторное нажатие собирает те же позиции: без вычитания уже лежащего
  // проведённое перемещение задвоилось бы, и вещи уехали бы дважды.
  const pos = (goodId, from, to, quantity) => ({ body: { goodId, quantity }, quantity, row: { goodId, from, to } });
  const positions = [pos('куртка', 'Зона В', 'A-1', 3), pos('худи', 'Зона В', 'A-2', 2)];
  // Всё уже в документе — дописывать нечего.
  assert.deepEqual(spreadDiff(positions, new Map([['куртка|зона в|a-1', 3], ['худи|зона в|a-2', 2]])), []);
  // Половина уехала: дописываем только остаток.
  assert.deepEqual(spreadDiff(positions, new Map([['куртка|зона в|a-1', 1]])),
    [{ goodId: 'куртка', quantity: 2 }, { goodId: 'худи', quantity: 2 }]);
  // Документа не было вовсе — уходит всё.
  assert.deepEqual(spreadDiff(positions, new Map()).map((p) => p.quantity), [3, 2]);
  // Одна и та же пара «товар + ячейки» двумя строками делит уже лежащее между собой,
  // а не вычитает его из каждой.
  const twice = [pos('куртка', 'Зона В', 'A-1', 2), pos('куртка', 'Зона В', 'A-1', 2)];
  assert.deepEqual(spreadDiff(twice, new Map([['куртка|зона в|a-1', 3]])).map((p) => p.quantity), [1]);
});

test('адрес клиента: заголовку не верим, за прокси берём последний элемент', () => {
  const req = (xff, sock) => ({ headers: xff ? { 'x-forwarded-for': xff } : {}, socket: { remoteAddress: sock } });
  // Заголовок присылает клиент. Поверив ему, счётчик промахов «логин + адрес» обходится сменой
  // одной строки на каждом запросе — перебор пароля перестаёт упираться в паузу вовсе.
  assert.equal(clientIp(req('1.2.3.4', '10.0.0.1')), '10.0.0.1', 'без флага заголовок не в счёт');
  assert.equal(clientIp(req('1.2.3.4, 5.6.7.8', '10.0.0.1')), '10.0.0.1');
  assert.equal(clientIp(req(null, '10.0.0.1')), '10.0.0.1');
  // За своим прокси адрес есть только в заголовке, и верен там ПОСЛЕДНИЙ: и Caddy, и nginx
  // дописывают увиденный ими адрес в конец, всё левее прислал сам клиент.
  assert.equal(clientIp(req('1.2.3.4', '172.20.0.9'), true), '1.2.3.4', 'один хоп');
  assert.equal(clientIp(req('9.9.9.9, 1.2.3.4', '172.20.0.9'), true), '1.2.3.4', 'подставленное клиентом слева');
  assert.equal(clientIp(req(null, '172.20.0.9'), true), '172.20.0.9', 'заголовка нет — остаётся сокет');
});

test('свой скан раскладки снимает сам, чужой — только старший', () => {
  const mine = { login: 'petr', who: 'Пётр' };
  const alien = { login: 'ivan', who: 'Иван' };
  const nobody = { login: '', who: '' };
  assert.equal(mayUndo(mine, { login: 'petr', role: 'picker' }), true);
  assert.equal(mayUndo(alien, { login: 'petr', role: 'picker' }), false);
  assert.equal(mayUndo(alien, { login: 'petr', role: 'lead' }), true);
  assert.equal(mayUndo(alien, { login: 'root', role: 'admin' }), true);
  // Строка без логина ничья: такие остались от прежних версий, и запирать их не на кого.
  assert.equal(mayUndo(nobody, { login: 'petr', role: 'picker' }), true);
});

test('повтор прихода дописывает разницу: ключ строки — товар и одна ячейка', () => {
  // У прихода ячейка одна вместо пары, поэтому «откуда» пустое — тот же ключ читает spreadDiff
  // и на перемещении. Без этого оборванная связь между документом и отметкой в базе завела бы
  // приход второй раз, и остаток вырос бы вдвое.
  const pos = (goodId, to, quantity) => ({ body: { quantity }, quantity, row: { goodId, from: '', to } });
  const had = new Map([['g1||a-111', 2]]);
  const out = spreadDiff([pos('g1', 'A-111', 3), pos('g2', 'A-111', 1), pos('g1', 'Г-532', 1)], had);
  // Первой строки не хватает одной штуки, остальные две в документе не лежат вовсе.
  assert.deepEqual(out.map((p) => p.quantity), [1, 1, 1]);
  // Уже лежащее целиком не дописывается вовсе.
  assert.deepEqual(spreadDiff([pos('g1', 'A-111', 2)], new Map([['g1||a-111', 2]])), []);
});

test('имя документа различает склады и заходы: дубль МойСклад не принимает', () => {
  // Кнопка заводит по документу на затронутый склад, а МойСклад проверяет уникальность имени
  // внутри типа документа (412, код 3006). Без склада в имени второй документ не сохранялся
  // вовсе — и это не «часть не доехала»: первый уже создан, строки отмечены уехавшими.
  const at = new Date('2026-08-27T13:03:54');
  const a = docName('недостача Зона В', 'Альфа', at);
  const b = docName('недостача Зона В', 'Бета', at);
  assert.notEqual(a, b);
  assert.equal(a, '27.08 недостача Зона В Альфа 13:03:54');
  // Начало имени прежнее — склад ищет свои документы по сути.
  assert.ok(a.startsWith('27.08 недостача Зона В'));
  // Второй заход того же дня по той же ячейке — другое имя, а не отказ.
  assert.notEqual(a, docName('недостача Зона В', 'Альфа', new Date('2026-08-27T18:20:01')));
  // Кабинета без имени двойного пробела в имени не оставляет.
  assert.equal(docName('раскладка Зона В', '', at), '27.08 раскладка Зона В 13:03:54');
});

test('повтор того же намерения не заводит второй документ ячейки', () => {
  // Перемещение проводится сразу и двигает вещи. Ответ может не дойти, человек жмёт снова —
  // и без ключа намерения вещи уехали бы дважды. Порядок строк и лишние поля значения не имеют.
  const a = intentCode('slot:move', 'src:dst', [{ id: 'g1', qty: 2 }, { id: 'g2', qty: 1 }]);
  const b = intentCode('slot:move', 'src:dst', [{ id: 'g2', qty: 1, acc: '2' }, { id: 'g1', qty: '2' }]);
  assert.equal(a, b);
  // Другой состав — другая работа, ей нужен свой документ.
  assert.notEqual(a, intentCode('slot:move', 'src:dst', [{ id: 'g1', qty: 3 }, { id: 'g2', qty: 1 }]));
  // Та же вещь, но между другими ячейками — тоже другая работа.
  assert.notEqual(a, intentCode('slot:move', 'src:третья', [{ id: 'g1', qty: 2 }, { id: 'g2', qty: 1 }]));
  // Списание и перемещение не путаются между собой.
  assert.notEqual(a, intentCode('slot:loss', 'src:dst', [{ id: 'g1', qty: 2 }, { id: 'g2', qty: 1 }]));
  // Ключ короткий: у externalCode МойСклада потолок 255 знаков.
  assert.ok(a.length < 120, a);
});

test('доложенное за смену дописывается, а не глохнет об уже уехавшее', () => {
  // Строка на 3 шт. уехала документом, сборщик доложил ещё 2. Второе нажатие видит в документе
  // 3 штуки и без поправки даёт разницу 0: в МойСклад не уходит ничего, а строка закрывается
  // как уехавшая — две вещи пропадают навсегда.
  const keyOf = (r) => `${r.goodId}||${slotKey(r.dst)}`;
  const done = spreadDone([{ goodId: 'g1', dst: 'A-111', sent: 3, qty: 5 }], keyOf);
  assert.deepEqual([...done], [['g1||a-111', 3]]);
  const had = new Map([['g1||a-111', 3]]);                       // столько лежит в документе
  const pos = [{ body: {}, quantity: 2, row: { goodId: 'g1', from: '', to: 'A-111' } }];
  assert.deepEqual(spreadDiff(pos, had).length, 0);              // как было: доложенное глохло
  assert.deepEqual(spreadDiff(pos, spreadLeft(had, done)).map((p) => p.quantity), [2]);

  // А оборванное нажатие по-прежнему не задваивается: документ полон, отметки не прошли.
  const notMarked = spreadDone([{ goodId: 'g1', dst: 'A-111', sent: 0, qty: 3 }], keyOf);
  const all3 = [{ body: {}, quantity: 3, row: { goodId: 'g1', from: '', to: 'A-111' } }];
  assert.deepEqual(spreadDiff(all3, spreadLeft(had, notMarked)), []);

  // Правка документа руками в минус нас не роняет: «лежит меньше нуля» не бывает.
  assert.deepEqual([...spreadLeft(new Map([['k', 1]]), new Map([['k', 5]]))], [['k', 0]]);
});

test('уехавшую вещь можно переложить дальше, но не разложить второй раз с той же полки', () => {
  // Кода раньше не встречали — обычный скан.
  assert.equal(dupCode(undefined, 'Сектор Б-1'), null);
  // Строка ещё не уехала: вещь просто уже разложена, и куда бы её ни несли — это повтор.
  assert.equal(dupCode({ dst: 'A-542', sent: 0 }, 'Сектор Б-1'), 'here');
  assert.equal(dupCode({ dst: 'A-542', sent: 0 }, 'A-542'), 'here');
  // Переложили дальше: человек стоит там, куда вещь уехала прошлый раз.
  assert.equal(dupCode({ dst: 'B-143', sent: 1 }, 'B-143'), null);
  assert.equal(dupCode({ dst: 'B-143', sent: 1 }, 'b-143 '), null, 'регистр и пробелы не в счёт');
  // А это и есть тот случай, что задвоил 193 шт. по «Сектору Б-1»: вещь уехала вчера в A-523,
  // а её сканируют снова в том же секторе. Учёта там уже нет, и приход задрал бы остаток.
  assert.equal(dupCode({ dst: 'A-523', sent: 1 }, 'Сектор Б-1'), 'gone');
  // Третья полка — тоже не цепочка: вещь туда не уезжала.
  assert.equal(dupCode({ dst: 'A-523', sent: 1 }, 'A-531'), 'gone');
});

test('Ozon: отправления раскладываются по дням срока и разворачиваются в штуки', () => {
  const postings = [
    { posting_number: '23133917-1112-1', status: 'awaiting_packaging', in_process_at: '2026-09-07T08:14:12Z',
      shipment_date: '2026-09-08T08:30:00Z', cancellation: { cancel_reason: '' },
      products: [{ sku: 5693283221, offer_id: 'jersey/xxl', quantity: 1, price: '1200.0000' }] },
    // Срок 21:30 UTC — это уже следующий день по Москве: день считается по МСК, как имя отгрузки.
    { posting_number: '0131668876-0900-5', status: 'awaiting_packaging', in_process_at: '2026-09-07T06:00:00Z',
      shipment_date: '2026-09-08T21:30:00Z', cancellation: { cancel_reason: '' },
      products: [{ sku: 1, offer_id: 'a', quantity: 2, price: '10' }, { sku: 2, offer_id: 'b', quantity: 1, price: '20' }] },
  ];
  const days = ozDays(postings);
  assert.deepEqual(days.map((d) => [d.id, d.name]), [['oz:2026-09-09', 'Ozon до 09.09'], ['oz:2026-09-08', 'Ozon до 08.09']],
    'ближайший день последним — его берёт pickSupply');
  assert.equal(days[1].createdAt, '2026-09-07T08:14:12Z');

  const codes = new Map([[5693283221, ['2041045179663']], [1, ['111']]]);
  const units = ozUnits(postings, codes);
  assert.deepEqual(units.map((u) => u.id), ['23133917-1112-1', '0131668876-0900-5#1#1', '0131668876-0900-5#1#2', '0131668876-0900-5#2#1'],
    'однопозиционное зовётся номером отправления, многопозиционное — с суффиксом');
  assert.equal(units[0].src, 'oz');
  assert.equal(units[0].posting, '23133917-1112-1');
  assert.deepEqual(units[0].skus, ['2041045179663']);
  assert.deepEqual(units[3].skus, [], 'карточка без штрихкода — без sku, а не падение');
  assert.equal(units[0].cancel, undefined);
  assert.equal(units.every((u) => u.id.split('#')[0] === u.posting), true, 'номер отправления читается до первого #');
  assert.deepEqual(units.map((u) => u.ozSku), [5693283221, 1, 1, 2], 'sku Ozon нужен для ship');
});

test('Ozon: отправление уходит в ship на последней штуке, с кодами ЧЗ на экземплярах', () => {
  const units = [
    { id: '0131-5#1#1', posting: '0131-5', ozSku: 1, marked: true },
    { id: '0131-5#1#2', posting: '0131-5', ozSku: 1, marked: true },
    { id: '0131-5#2#1', posting: '0131-5', ozSku: 2, marked: false },
  ];
  const m = { who: 'ira', at: 1 };
  const marks = new Map([['0131-5#1#1', { scan: 'A' }], ['0131-5#1#2', { scan: 'B' }]]);
  // Не всё отмечено — не готово и без причины: это обычное состояние полки.
  assert.deepEqual(ozShipPlan(units, { 'oz:0131-5#1#1': m }, marks), { ok: false, why: null });
  const all = { 'oz:0131-5#1#1': m, 'oz:0131-5#1#2': m, 'oz:0131-5#2#1': m };
  const plan = ozShipPlan(units, all, marks);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.packages, [{ products: [{ product_id: 1, quantity: 2 }, { product_id: 2, quantity: 1 }] }],
    'штуки одного товара складываются в quantity');
  assert.deepEqual(plan.exemplars[0].exemplars.map((e) => e.marks?.[0].mark), ['A', 'B'], 'код на каждый экземпляр');
  assert.deepEqual(plan.exemplars[1].exemplars, [{}], 'немаркированному — пустой экземпляр');
  assert.equal(plan.codes, true);
  // Маркированная без кода: отметили «Все» или скан не дошёл — собирать нельзя, вещь уедет без кода.
  assert.match(ozShipPlan(units, all, new Map([['0131-5#1#1', { scan: 'A' }]])).why, /нет кода ЧЗ у 0131-5#1#2/);
  // Ненайденная и отменённая — не собирается вовсе, и это причина, а не «ещё не всё».
  assert.match(ozShipPlan(units, { ...all, 'oz:0131-5#2#1': { ...m, lost: 1 } }, marks).why, /ненайденная/);
  assert.match(ozShipPlan([{ ...units[0], cancel: 'покупатель' }], all, marks).why, /отменено: покупатель/);
  // Немаркированное отправление: без кодов, exemplar/set не нужен.
  const plain = ozShipPlan([units[2]], all, new Map());
  assert.equal(plain.ok, true);
  assert.equal(plain.codes, false);
  assert.deepEqual(ozShipPlan([], all, marks).ok, false);
});

test('Ozon: отгрузка МойСклада берёт только сохранённый состав успешного ship', () => {
  const rows = [
    { posting: '0131-5', items: JSON.stringify([{ product_id: 10, quantity: 2 }, { product_id: 20, quantity: 1 }]) },
    { items: null }, // старый журнал без состава нельзя угадывать по исчезнувшей ленте Ozon
  ];
  const orders = ozDemandOrders(rows, new Map([[10, ['4600000000001']], [20, ['4600000000002']]]));
  assert.deepEqual(orders.map((o) => o.skus[0]), ['4600000000001', '4600000000001', '4600000000002']);
  assert.deepEqual(orders.map((o) => o.posting), ['0131-5', '0131-5', '0131-5']);
});

test('Ozon: резерв снимается только с целиком учтённого отправления с прежним номером', () => {
  const at = Date.parse('2026-09-28T08:00:00Z');
  const rows = ['ok', 'split', 'missing'].map((posting) => ({
    posting, at, result: JSON.stringify(posting === 'split' ? ['child'] : [posting]),
  }));
  const orders = [
    { posting: 'ok', skus: ['a'] },
    { posting: 'split', skus: ['a'] },
    { posting: 'missing', skus: ['b'] },
  ];
  assert.deepEqual(ozReservablePostings(rows, orders, ['b']), [
    { name: 'ok', createdAt: '2026-09-28T08:00:00.000Z' },
  ]);
});

test('задание на перемещение: план берёт остаток по ячейке строки, а не по одному сектору', () => {
  const stock = new Map([['1:a-1:g', 2], ['1:a-2:g', 5]]);
  const rows = [
    { id: 1, src: 'A-1', acc: '1', goodId: 'g', qty: 3, sent: 0, srcSlot: null },
    { id: 2, src: 'A-2', acc: '1', goodId: 'g', qty: 4, sent: 1, srcSlot: null },
  ];
  const plan = spreadPlan(rows, stock, (r) => r.src);
  assert.deepEqual(plan.map((p) => [p.slot, p.move, p.short]), [['A-1', 2, 1], ['A-2', 3, 0]]);
  // Строкой — по-прежнему один сектор на всех.
  assert.deepEqual(spreadPlan(rows, stock, 'A-2').map((p) => p.move), [3, 2]);
});

test('учётки удаляет админ, но не свою и не .env-овскую', () => {
  const admin = { login: 'lead_demo', role: 'admin' };
  assert.equal(mayDelete('picker8', admin), true);
  // Себя нельзя: последний админ запер бы «Сотрудников» вместе с собой.
  assert.equal(mayDelete('lead_demo', admin), false);
  // Учётка из .env — путь назад, её не выключить и не удалить никому.
  assert.equal(mayDelete('admin', admin), false);
  // Старший заводит сборщиков, но не стирает их: имя стоит на собранных заданиях.
  assert.equal(mayDelete('picker8', { login: 'lead2', role: 'lead' }), false);
  assert.equal(mayDelete('picker8', { login: 'ira', role: 'picker' }), false);
});
