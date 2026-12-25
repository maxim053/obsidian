import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { buildStats, buildStatsCsv, computeActivityAndIdle, dayStartMsk } from './stats.mjs';

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE user (login TEXT PRIMARY KEY, name TEXT, role TEXT, hash TEXT, disabled INTEGER DEFAULT 0, createdAt INTEGER, sid TEXT);
    CREATE TABLE mark (
      orderId TEXT NOT NULL, src TEXT NOT NULL DEFAULT 'wb', supply TEXT, sku TEXT, gtin TEXT,
      ki TEXT UNIQUE, scan TEXT, stickerA TEXT, stickerB TEXT, stickerBarcode TEXT,
      who TEXT, at INTEGER, wbAt INTEGER, acc TEXT, login TEXT, PRIMARY KEY (src, orderId)
    );
    CREATE TABLE done (
      supply TEXT, key TEXT, who TEXT, at INTEGER, lost INTEGER, bulk INTEGER, acc TEXT, login TEXT,
      PRIMARY KEY (supply, key)
    );
    CREATE TABLE closed_supply (key TEXT PRIMARY KEY, at INTEGER);
    CREATE TABLE supply_meta (
      src TEXT NOT NULL, supply TEXT NOT NULL, acc TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '', done INTEGER, updatedAt INTEGER NOT NULL, PRIMARY KEY (src, supply)
    );
    CREATE TABLE receiving (
      id INTEGER PRIMARY KEY, acc TEXT NOT NULL, waybill TEXT NOT NULL DEFAULT '', name TEXT NOT NULL,
      targetSlot TEXT NOT NULL DEFAULT 'приемка', note TEXT NOT NULL DEFAULT '',
      placesTotal INTEGER NOT NULL DEFAULT 0, priority TEXT NOT NULL DEFAULT '', sheetNote TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open', moveDocId TEXT, moveDocName TEXT, moveExternalCode TEXT, moveSentAt INTEGER,
      login TEXT NOT NULL, who TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
      sheetRowNum INTEGER NOT NULL DEFAULT 0, sheetPlacesMarked INTEGER NOT NULL DEFAULT 0,
      sheetPlacesDone INTEGER, sheetStatus TEXT NOT NULL DEFAULT '', sheetWorkers TEXT NOT NULL DEFAULT '',
      sheetMarkedAt INTEGER, moveVersion INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE receiving_scan (
      id INTEGER PRIMARY KEY, recId INTEGER NOT NULL, goodId TEXT NOT NULL, goodType TEXT NOT NULL,
      sku TEXT NOT NULL DEFAULT '', article TEXT NOT NULL DEFAULT '', name TEXT NOT NULL,
      marked INTEGER NOT NULL DEFAULT 0, boxQty INTEGER NOT NULL DEFAULT 0,
      composition TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT '', brand TEXT NOT NULL DEFAULT '',
      price INTEGER NOT NULL DEFAULT 0, buyPrice INTEGER NOT NULL DEFAULT 0,
      qty INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0, defect INTEGER NOT NULL DEFAULT 0,
      chzDone INTEGER NOT NULL DEFAULT 0, manual INTEGER NOT NULL DEFAULT 0, codeRaw TEXT NOT NULL DEFAULT '',
      login TEXT NOT NULL, who TEXT NOT NULL, at INTEGER NOT NULL, undoneAt INTEGER
    );
    CREATE TABLE receiving_place_log (
      id INTEGER PRIMARY KEY, recId INTEGER NOT NULL, delta INTEGER NOT NULL,
      login TEXT NOT NULL DEFAULT '', who TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL
    );
    CREATE TABLE receiving_emission (
      id INTEGER PRIMARY KEY, recId INTEGER NOT NULL, acc TEXT NOT NULL, seq INTEGER NOT NULL,
      docId TEXT NOT NULL, docName TEXT NOT NULL, externalCode TEXT NOT NULL,
      documentState TEXT NOT NULL DEFAULT '', printedFully INTEGER NOT NULL DEFAULT 0,
      positionsCount INTEGER NOT NULL DEFAULT 0, totalQty INTEGER NOT NULL DEFAULT 0,
      itemsJson TEXT NOT NULL DEFAULT '[]', login TEXT NOT NULL, who TEXT NOT NULL,
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER
    );
    CREATE TABLE spread (
      id INTEGER PRIMARY KEY, src TEXT, dst TEXT, acc TEXT, store TEXT,
      goodId TEXT, goodType TEXT, sku TEXT, name TEXT, marked INTEGER, ki TEXT, scan TEXT,
      qty INTEGER DEFAULT 1, sent INTEGER DEFAULT 0, extra INTEGER DEFAULT 0, srcSlot TEXT,
      login TEXT, who TEXT, at INTEGER, docId TEXT, docAt INTEGER, task INTEGER
    );
    CREATE TABLE mv_task (
      id INTEGER PRIMARY KEY, goodId TEXT, goodType TEXT, sku TEXT, name TEXT, marked INTEGER,
      dst TEXT, qty INTEGER, login TEXT, who TEXT, at INTEGER, closedAt INTEGER, goods_json TEXT
    );
    CREATE TABLE inv_check (
      id TEXT PRIMARY KEY, goodId TEXT NOT NULL, product TEXT NOT NULL, places TEXT NOT NULL,
      login TEXT NOT NULL, who TEXT NOT NULL, at INTEGER NOT NULL, finished INTEGER, docs TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE inv_scan (
      id TEXT PRIMARY KEY, checkId TEXT NOT NULL, place TEXT NOT NULL, ki TEXT, scan TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE TABLE slot_work (
      key TEXT PRIMARY KEY, scope TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, at INTEGER
    );
    CREATE TABLE mark_history (
      id INTEGER PRIMARY KEY, src TEXT, orderId TEXT, supply TEXT, ki TEXT, scan TEXT,
      who TEXT, at INTEGER, wbAt INTEGER, replacedAt INTEGER, replacedBy TEXT
    );
  `);
  return db;
}

test('разделение WB (1/2/unknown) и Ozon, восстановление кабинета и связь mark через полночь', async () => {
  const db = makeDb();
  const prevEnd = Date.parse('2026-12-15T23:59:00+03:00');
  const dayStart = dayStartMsk('2026-12-16', 0);
  const dayEnd = dayStart + 86_400_000 - 1;
  const t1 = Date.parse('2026-12-16T00:01:00+03:00');
  const t2 = Date.parse('2026-12-16T10:00:00+03:00');

  db.prepare('INSERT INTO user(login,name,role,disabled) VALUES(?,?,?,?)').run('u1', 'Анна Новая', 'picker', 0);
  db.prepare('INSERT INTO supply_meta(src,supply,acc,name,done,updatedAt) VALUES(?,?,?,?,?,?)')
    .run('wb', 'WB-M1', '1', '16.12 Альфа утро', 0, t2);
  db.prepare('INSERT INTO closed_supply(key,at) VALUES(?,?)').run('2|WB-K1', t2);

  // mark вчера 23:59, done сегодня 00:01 — должна засчитаться как ЧЗ и попасть в Альфу по supply_meta.
  db.prepare("INSERT INTO mark(src,orderId,supply,sku,ki,who,at,wbAt) VALUES('wb','101','WB-M1','SKU-M1','0100000000000021AAA','Анна Новая',?,?)")
    .run(prevEnd, prevEnd);
  db.prepare("INSERT INTO done(supply,key,who,at,login) VALUES('WB-M1','wb:101','Анна Старая',?,'u1')").run(t1);

  // Историческая WB Бета без acc (восстанавливается из closed_supply).
  db.prepare("INSERT INTO done(supply,key,who,at,acc,login) VALUES('WB-K1','wb:102','Анна Новая',?,NULL,'u1')").run(t2);
  // Историческая WB без acc и без метаданных -> wb:unknown.
  db.prepare("INSERT INTO done(supply,key,who,at,acc,login) VALUES('WB-OLD','wb:103','Анна Новая',?,NULL,'u1')").run(t2 + 60_000);
  // Восстановление из extraWbOwners (new-order.sqlite).
  db.prepare("INSERT INTO done(supply,key,who,at,acc,login) VALUES('WB-EXTRA','wb:104','Анна Новая',?,NULL,'u1')").run(t2 + 120_000);

  // Ozon: 3 штуки в 2 отправлениях + 1 не найдена.
  db.prepare("INSERT INTO done(supply,key,who,at,acc,login) VALUES('oz:2026-12-16','oz:P1#10#0','Анна Новая',?,'oz','u1')").run(t2 + 180_000);
  db.prepare("INSERT INTO done(supply,key,who,at,acc,login) VALUES('oz:2026-12-16','oz:P1#10#1','Анна Новая',?,'oz','u1')").run(t2 + 240_000);
  db.prepare("INSERT INTO done(supply,key,who,at,acc,login) VALUES('oz:2026-12-16','oz:P2#20#0','Анна Новая',?,'oz','u1')").run(t2 + 300_000);
  db.prepare("INSERT INTO done(supply,key,who,at,lost,acc,login) VALUES('oz:2026-12-16','oz:P3#30#0','Анна Новая',?,1,'oz','u1')").run(t2 + 360_000);

  const catsLoadedFor = [];
  const res = await buildStats(db, {
    from: dayStart, to: dayEnd, fromDay: '2026-12-16', toDay: '2026-12-16',
    extraWbOwners: [{ supply: 'WB-EXTRA', acc: '2', name: 'Бета extra' }],
    includeCats: true,
    loadCatsByAcc: async (acc, skus) => { catsLoadedFor.push({ acc, skus }); },
    getCat: (sku, acc) => (sku === 'SKU-M1' && acc === '1' ? 'Куртки' : ''),
  });

  assert.equal(res.wb.total.done, 4);
  assert.equal(res.wb.total.kiDone, 1, 'ЧЗ из предыдущего дня не потерялась на границе суток');
  assert.equal(res.wb.total.bcSingle, 3);
  assert.equal(res.meta.unknownWbRows, 1);

  const anna = res.summary.people.find((p) => p.login === 'u1');
  assert.ok(anna);
  assert.equal(anna.who, 'Анна Новая', 'переименованный пользователь объединяется по login');
  assert.equal(anna.wb1Done, 1);
  assert.equal(anna.wb2Done, 2, 'WB-K1 (closed_supply) + WB-EXTRA (extraWbOwners)');
  assert.equal(anna.wbUnknownDone, 1);
  assert.equal(anna.ozDone, 3);
  assert.equal(anna.ozPostings, 2, '3 штуки в 2 уникальных отправлениях Ozon');
  assert.equal(anna.ozLost, 1);
  assert.equal('totalUnits' in anna, false, 'нет смешивающего totalUnits');

  assert.ok(catsLoadedFor.some((c) => c.acc === '1' && c.skus.includes('SKU-M1')));
  assert.equal(res.wb.cats.find((c) => c.cat === 'Куртки')?.done, 1);

  // Фильтр по acc='1' исключает WB-2, wb:unknown и Ozon.
  const onlyM = await buildStats(db, {
    from: dayStart, to: dayEnd, fromDay: '2026-12-16', toDay: '2026-12-16', accFilter: '1',
  });
  assert.equal(onlyM.wb.total.done, 1);
  assert.equal(onlyM.oz.total.done, 0);

  // Фильтр по acc='oz' исключает WB.
  const onlyOz = await buildStats(db, {
    from: dayStart, to: dayEnd, fromDay: '2026-12-16', toDay: '2026-12-16', accFilter: 'oz',
  });
  assert.equal(onlyOz.wb.total.done, 0);
  assert.equal(onlyOz.oz.total.done, 3);
});

test('пачка (bulk) и потеря (lost) не раздувают поштучный темп; тёзки без login не склеиваются', async () => {
  const db = makeDb();
  const base = Date.parse('2026-12-16T09:00:00+03:00');
  const min = 60_000;

  db.prepare('INSERT INTO user(login,name,role,disabled) VALUES(?,?,?,?)').run('iv1', 'Иван', 'picker', 0);
  db.prepare('INSERT INTO user(login,name,role,disabled) VALUES(?,?,?,?)').run('iv2', 'Иван', 'picker', 1);

  // 6 поштучных сканов ШК по 1 минуте (5 интервалов = 5 мин -> 60 шт/ч).
  for (let i = 0; i < 6; i++) {
    db.prepare("INSERT INTO done(supply,key,who,at,acc,login) VALUES('S1',?,'Иван',?,'1','iv1')")
      .run(`wb:s${i}`, base + i * min);
  }
  // 50 штук пачкой «Все» в один timestamp (+1 мин) — 1 нажатие, не должно раздувать bcRate!
  for (let i = 0; i < 50; i++) {
    db.prepare("INSERT INTO done(supply,key,who,at,bulk,acc,login) VALUES('S1',?,'Иван',?,1,'1','iv1')")
      .run(`wb:b${i}`, base + 6 * min);
  }
  // 10 «не нашли» — не должны попадать в темп.
  for (let i = 0; i < 10; i++) {
    db.prepare("INSERT INTO done(supply,key,who,at,lost,acc,login) VALUES('S1',?,'Иван',?,1,'1','iv1')")
      .run(`wb:l${i}`, base + 7 * min);
  }
  // Старая запись тёзки без login — не должна приклеиться ни к iv1, ни к iv2.
  db.prepare("INSERT INTO done(supply,key,who,at,acc,login) VALUES('S1','wb:old','Иван',?,'1',NULL)").run(base + 8 * min);
  // Запись второго (отключённого) Ивана.
  db.prepare("INSERT INTO done(supply,key,who,at,acc,login) VALUES('S1','wb:iv2','Иван',?,'1','iv2')").run(base + 8 * min);

  const res = await buildStats(db, {
    from: base - min, to: base + 60 * min, fromDay: '2026-12-16', toDay: '2026-12-16',
  });
  assert.equal(res.wb.people.length, 3, 'iv1, iv2 и безымянный по login Иван разделены');
  const p1 = res.wb.people.find((p) => p.login === 'iv1');
  assert.equal(p1.done, 56);
  assert.equal(p1.bcSingle, 6);
  assert.equal(p1.bulk, 50);
  assert.equal(p1.bulkBatches, 1);
  assert.equal(p1.lost, 10);
  assert.equal(p1.bcRate, 60, 'пачка из 50 шт и lost не завысили поштучный темп ШК');
  assert.equal(p1.singleRate, 60);
  assert.equal(res.wb.people.find((p) => p.login === 'iv2')?.disabled, true);
});

test('приёмка (receiving_place_log, без двойного брака, ручной темп) и склад (spread/task/inv/slot + CSV)', async () => {
  const db = makeDb();
  const base = Date.parse('2026-12-16T11:00:00+03:00');
  const min = 60_000;

  db.prepare('INSERT INTO user(login,name,role,disabled) VALUES(?,?,?,?)').run('creator', 'Создатель', 'picker', 0);
  db.prepare('INSERT INTO user(login,name,role,disabled) VALUES(?,?,?,?)').run('marker', '=SUM(1,2)', 'picker', 0);

  db.prepare("INSERT INTO receiving(id,acc,waybill,name,login,who,createdAt,updatedAt,sheetPlacesMarked,sheetMarkedAt) VALUES(1,'1','Н-001','Тюк 1','creator','Создатель',?,?,2,?)")
    .run(base, base, base + min);
  // Старый тюк без лога -> fallback на creator.
  db.prepare("INSERT INTO receiving(id,acc,waybill,name,login,who,createdAt,updatedAt,sheetPlacesMarked,sheetMarkedAt) VALUES(2,'2','Н-002','Тюк 2','creator','Создатель',?,?,3,?)")
    .run(base, base, base + min);
  // Фактический исполнитель отметки мест по тюку 1 — marker.
  db.prepare("INSERT INTO receiving_place_log(recId,delta,login,who,at) VALUES(1,2,'marker','=SUM(1,2)',?)").run(base + min);

  // 10 сканов годных + 2 скана брак + 500 вручную годных (ручной ввод не должен раздувать scanRate!).
  for (let i = 0; i < 6; i++) {
    db.prepare("INSERT INTO receiving_scan(recId,goodId,goodType,name,qty,defect,manual,login,who,at) VALUES(1,'g1','product','Товар',1,0,0,'creator','Создатель',?)")
      .run(base + i * min);
  }
  db.prepare("INSERT INTO receiving_scan(recId,goodId,goodType,name,qty,defect,manual,login,who,at) VALUES(1,'g1','product','Товар',2,1,0,'creator','Создатель',?)")
    .run(base + 6 * min);
  db.prepare("INSERT INTO receiving_scan(recId,goodId,goodType,name,qty,defect,manual,login,who,at) VALUES(1,'g1','product','Товар',500,0,1,'creator','Создатель',?)")
    .run(base + 7 * min);

  // Склад: раскладка, перенос, инвентаризация, slot_work + fallback из warehouse.sqlite (1 дубль по workId, 1 новый).
  db.prepare("INSERT INTO spread(src,dst,acc,marked,qty,sent,extra,login,who,at,task) VALUES('Сектор А','A-1','1',1,12,12,0,'creator','Создатель',?,NULL)").run(base + 10 * min);
  db.prepare("INSERT INTO mv_task(id,name,dst,qty,login,who,at) VALUES(7,'Худи','B-2',10,'creator','Создатель',?)").run(base);
  db.prepare("INSERT INTO spread(src,dst,acc,marked,qty,sent,extra,login,who,at,task) VALUES('A-1','B-2','1',0,8,0,0,'creator','Создатель',?,7)").run(base + 11 * min);
  db.prepare("INSERT INTO inv_check(id,goodId,product,places,login,who,at,finished) VALUES('chk1','g1',?,?,?, ?,?,?)")
    .run(JSON.stringify({ name: 'Брюки' }), JSON.stringify([{ key: 'A-1', acc: '1' }]), 'creator', 'Создатель', base + 12 * min, base + 15 * min);
  db.prepare("INSERT INTO inv_scan(id,checkId,place,ki,scan,at) VALUES('s1','chk1','A-1','KI1','KI1',?)").run(base + 13 * min);
  db.prepare("INSERT INTO inv_scan(id,checkId,place,ki,scan,at) VALUES('s2','chk1','A-1',NULL,'BC',?)").run(base + 14 * min);
  db.prepare("INSERT INTO slot_work(key,scope,payload,state,at) VALUES(?,?,?,'completed',?)")
    .run('creator:/slot/move:w-1', 'A-1', JSON.stringify({ path: '/slot/move', from: 'A-1', to: 'B-1', items: [{ id: 'g1', acc: '1', qty: 5 }] }), base + 16 * min);

  const res = await buildStats(db, {
    from: base - min, to: base + 60 * min, fromDay: '2026-12-16', toDay: '2026-12-16',
    storeToAcc: new Map([['store-1', '1']]),
    listSlotWarehouseOps: () => [
      { key: 'op-dup', kind: 'move', workId: 'w-1', login: 'creator', at: base + 16 * min, positions: 1, qty: 5, storeId: 'store-1' },
      { key: 'op-old', kind: 'loss', workId: '', login: 'creator', at: base + 17 * min, positions: 1, qty: 2, storeId: 'store-1' },
    ],
  });

  const cRec = res.receiving.people.find((p) => p.login === 'creator');
  const mRec = res.receiving.people.find((p) => p.login === 'marker');
  assert.equal(cRec.qty, 508);
  assert.equal(cRec.scannedGood, 6);
  assert.equal(cRec.manualGood, 500);
  assert.equal(cRec.defect, 2);
  assert.equal(cRec.scannedGood + cRec.manualGood + cRec.defect, cRec.qty, 'полоса приёмки не превышает 100%');
  assert.ok(cRec.scanRate !== null && cRec.scanRate <= 100, `ручной ввод не раздул темп скана: ${cRec.scanRate}`);
  assert.equal(mRec.placesMarked, 2, 'места из receiving_place_log начислены фактическому исполнителю');
  assert.equal(cRec.placesMarked, 3, 'исторические места без лога остались за автором тюка');

  const cWh = res.warehouse.people.find((p) => p.login === 'creator');
  assert.equal(cWh.spreadQty, 12);
  assert.equal(cWh.taskQty, 8);
  assert.equal(cWh.invScans, 2);
  assert.equal(cWh.invFinished, 1);
  assert.equal(cWh.slotMoves, 1, 'дубль по workId из warehouse.sqlite не задвоен');
  assert.equal(cWh.slotMoveQty, 5);
  assert.equal(cWh.slotLosses, 1, 'старая операция без slot_work подтянулась из warehouse.sqlite');
  assert.equal(cWh.slotLossQty, 2);

  // CSV-защита от формул Excel и имя файла с периодом.
  const csv = buildStatsCsv(res, { tab: 'summary' });
  assert.equal(csv.filename, 'itogi-summary-2026-12-16_2026-12-16.csv');
  assert.ok(csv.content.startsWith('\uFEFF'));
  assert.ok(csv.content.includes(`"'=SUM(1,2)"`), 'формула в имени экранируется апострофом');

  // Карточка одного сотрудника.
  const detail = await buildStats(db, {
    from: base - min, to: base + 60 * min, fromDay: '2026-12-16', toDay: '2026-12-16', personKey: 'creator',
  });
  assert.equal(detail.summary.people.length, 1);
  assert.equal(detail.personDays.length, 1);
  assert.equal(detail.personDays[0].spreadQty, 12);
  assert.equal(detail.personDays[0].slotOps, 1);
});

test('подробная карточка сотрудника: сессии, перерывы, почасовка, lost, замены ЧЗ, товары, лента событий и CSV', async () => {
  const db = makeDb();
  const d1 = Date.parse('2026-12-15T10:00:00+03:00');
  const d2 = Date.parse('2026-12-16T09:00:00+03:00');
  const min = 60_000;

  db.prepare('INSERT INTO user(login,name,role,disabled) VALUES(?,?,?,?)').run('u1', 'Анна Соколова', 'picker', 0);
  db.prepare("INSERT INTO supply_meta(src,supply,acc,name,done,updatedAt) VALUES('wb','S-M','1','16.12 Маст утро',0,?)").run(d2);

  // День 1: 1 скан.
  db.prepare("INSERT INTO done(supply,key,who,at,acc,login) VALUES('S-M','wb:D1-1','Анна Соколова',?,'1','u1')").run(d1);

  // День 2, сессия 1: 09:00 ЧЗ + 09:02 пачка из 10 штук + 09:05 не нашли.
  db.prepare("INSERT INTO mark(src,orderId,supply,sku,ki,who,at,wbAt,acc,login) VALUES('wb','D2-1','S-M','SKU-1','0100000000000121KI1','Анна Соколова',?,?,'1','u1')").run(d2, d2);
  db.prepare("INSERT INTO done(supply,key,who,at,acc,login) VALUES('S-M','wb:D2-1','Анна Соколова',?,'1','u1')").run(d2);
  for (let i = 0; i < 10; i++) {
    db.prepare("INSERT INTO done(supply,key,who,at,bulk,acc,login) VALUES('S-M',?,'Анна Соколова',?,1,'1','u1')").run(`wb:D2-B${i}`, d2 + 2 * min);
  }
  db.prepare("INSERT INTO done(supply,key,who,at,lost,acc,login) VALUES('S-M','wb:D2-LOST','Анна Соколова',?,1,'1','u1')").run(d2 + 5 * min);

  // Перерыв 40 минут -> сессия 2 в 09:45: раскладка (с опасным названием для проверки CSV).
  db.prepare("INSERT INTO spread(src,dst,acc,goodId,sku,name,marked,qty,sent,extra,login,who,at,task) VALUES('Сектор А','A-1','1','g1','SKU-SP','=Куртка',1,4,4,0,'u1','Анна Соколова',?,NULL)").run(d2 + 45 * min);

  // Замена ЧЗ.
  db.prepare("INSERT INTO mark_history(src,orderId,supply,ki,who,at,replacedAt,replacedBy) VALUES('wb','D2-1','S-M','0100000000000121OLD','Анна Соколова',?,?,?)").run(d2 - min, d2 + 1 * min, 'Старший');

  const full = await buildStats(db, {
    from: d1 - min, to: d2 + 120 * min, fromDay: '2026-12-15', toDay: '2026-12-16',
    personKey: 'u1',
    includeCats: true,
    loadCatsByAcc: async () => {},
    getCat: (sku) => (sku === 'SKU-1' ? 'Куртки' : ''),
    getName: (sku) => (sku === 'SKU-1' ? 'Куртка зимняя' : ''),
  });
  assert.equal(full.personDays.length, 2, 'оба дня присутствуют в таблице дней');
  assert.equal(full.personDetail.eventsAllTotal, 5, '1 (д1) + 1 (ЧЗ) + 1 (свёрнутая пачка ×10) + 1 (lost) + 1 (spread) = 5');

  // Фильтр на конкретный день 2026-12-16.
  const oneDay = await buildStats(db, {
    from: d1 - min, to: d2 + 120 * min, fromDay: '2026-12-15', toDay: '2026-12-16',
    personKey: 'u1', personDay: '2026-12-16', evDir: 'asc',
    getName: (sku) => (sku === 'SKU-1' ? 'Куртка зимняя' : ''),
  });
  assert.equal(oneDay.personDays.length, 2, 'список всех дней периода сохраняется при выборе одного дня');
  assert.equal(oneDay.wb.total.done, 11, 'сводка пересчитана только на 16.12 (1 + 10)');
  assert.equal(oneDay.wb.total.lost, 1);

  const pd = oneDay.personDetail;
  assert.equal(pd.day, '2026-12-16');
  assert.equal(pd.sessions.length, 2, 'разрыв 40 мин разделил день на 2 рабочих отрезка');
  assert.equal(pd.sessions[0].minutes, 5);
  assert.equal(pd.sessions[1].gapBeforeMin, 40);
  assert.equal(pd.hourly.length, 1);
  assert.equal(pd.hourly[0].hour, '09');
  assert.equal(pd.hourly[0].wb, 11);
  assert.equal(pd.hourly[0].wh, 4);
  assert.equal(pd.hourly[0].lost, 1);

  assert.equal(pd.lostItems.length, 1);
  assert.equal(pd.lostItems[0].orderId, 'D2-LOST');
  assert.equal(pd.markReplacements.length, 1);
  assert.equal(pd.markReplacements[0].oldKi, '0100000000000121OLD');
  assert.ok(pd.goods.assembly.some((g) => g.sku === 'SKU-1' && g.name === 'Куртка зимняя' && g.ki === 1));
  assert.ok(pd.goods.warehouse.some((g) => g.name === '=Куртка' && g.qty === 4));

  const bulkEv = pd.events.find((e) => e.action === 'wb_bulk');
  assert.ok(bulkEv && bulkEv.qty === 10 && bulkEv.bulkIds.length === 10);
  const spreadEv = pd.events.find((e) => e.group === 'spread');
  assert.equal(spreadEv.isBreak, true, 'событие после 40 мин помечено как перерыв');

  // Фильтр по типу lost и пагинация.
  const onlyLost = await buildStats(db, {
    from: d1 - min, to: d2 + 120 * min, fromDay: '2026-12-15', toDay: '2026-12-16',
    personKey: 'u1', personDay: '2026-12-16', evType: 'lost',
  });
  assert.equal(onlyLost.personDetail.eventsTotal, 1);
  assert.equal(onlyLost.personDetail.events[0].ref, 'D2-LOST');

  const paged = await buildStats(db, {
    from: d1 - min, to: d2 + 120 * min, fromDay: '2026-12-15', toDay: '2026-12-16',
    personKey: 'u1', personDay: '2026-12-16', evDir: 'asc', evOffset: 2, evLimit: 2,
  });
  assert.equal(paged.personDetail.events.length, 2);
  assert.equal(paged.personDetail.eventsTotal, 4);

  // CSV ленты событий.
  const csv = buildStatsCsv(oneDay, { tab: 'person_events', personKey: 'u1' });
  assert.equal(csv.filename, 'itogi-person_events-2026-12-16.csv');
  assert.ok(csv.content.includes(`"'=Куртка"`), 'формула в названии товара экранируется');
  assert.ok(csv.content.includes('D2-LOST'));
});

test('инвентаризация: точный фильтр склада, завершённые без сканов, имя ячейки и склейка старых /slot/count', async () => {
  const db = makeDb();
  const base = Date.parse('2026-12-16T10:00:00+03:00');
  const min = 60_000;
  db.prepare('INSERT INTO user(login,name,role,disabled) VALUES(?,?,?,?)').run('u1', 'Сергей', 'lead', 0);

  // Проверка товара на ДВУХ складах: 2 скана на Альфы (1), 1 скан на Бете (2).
  const placesBoth = JSON.stringify([
    { key: '1:uuid-1', slot: 'A-12', acc: '1', stock: 2, checked: base + 5 * min },
    { key: '2:uuid-2', slot: 'B-07', acc: '2', stock: 1, checked: base + 5 * min },
  ]);
  db.prepare("INSERT INTO inv_check(id,goodId,product,places,login,who,at,finished) VALUES('chk-both','g1',?,?,?,?,?,NULL)")
    .run(JSON.stringify({ name: 'Худи' }), placesBoth, 'u1', 'Сергей', base);
  db.prepare("INSERT INTO inv_scan(id,checkId,place,ki,scan,at) VALUES('s1','chk-both','1:uuid-1',NULL,'BC',?)").run(base + min);
  db.prepare("INSERT INTO inv_scan(id,checkId,place,ki,scan,at) VALUES('s2','chk-both','1:uuid-1',NULL,'BC',?)").run(base + 2 * min);
  db.prepare("INSERT INTO inv_scan(id,checkId,place,ki,scan,at) VALUES('s3','chk-both','2:uuid-2',NULL,'BC',?)").run(base + 3 * min);

  // Завершённая проверка БЕЗ сканов (пустая ячейка, 0 шт) на Альфы.
  const placesEmpty = JSON.stringify([
    { key: '1:uuid-9', slot: 'C-01', acc: '1', stock: 3, checked: base + 10 * min },
  ]);
  db.prepare("INSERT INTO inv_check(id,goodId,product,places,login,who,at,finished) VALUES('chk-empty','g2',?,?,?,?,?,?)")
    .run(JSON.stringify({ name: 'Пустая' }), placesEmpty, 'u1', 'Сергей', base + 9 * min, base + 10 * min);

  // Старый пересчёт /slot/count в slot_work с at IS NULL + 2 документа (loss + enter) в warehouse.sqlite с тем же workId.
  db.prepare("INSERT INTO slot_work(key,scope,payload,state,at) VALUES(?,?,?,'completed',NULL)")
    .run('u1:/slot/count:old-w-1', 'D-05', JSON.stringify({
      path: '/slot/count', slot: 'D-05',
      items: [
        { id: 'g1', acc: '1', stock: 5, counted: 3 },
        { id: 'g2', acc: '1', stock: 1, counted: 4 },
      ],
    }));

  const legacyOps = () => [
    { key: 'op1', kind: 'loss', externalCode: 'slot:loss:s-d5:h1:work:old-w-1', workId: 'old-w-1', login: 'u1', at: base + 20 * min, positions: 1, qty: 2, storeId: 'st1' },
    { key: 'op2', kind: 'enter', externalCode: 'slot:enter:s-d5:h2:work:old-w-1', workId: 'old-w-1', login: 'u1', at: base + 20 * min + 1000, positions: 1, qty: 3, storeId: 'st1' },
  ];

  const all = await buildStats(db, {
    from: base - min, to: base + 60 * min, fromDay: '2026-12-16', toDay: '2026-12-16',
    listSlotWarehouseOps: legacyOps, storeToAcc: new Map([['st1', '1'], ['st2', '2']]),
    personKey: 'u1',
  });
  const pAll = all.warehouse.people[0];
  assert.equal(pAll.invScans, 3);
  assert.equal(pAll.invChecks, 2, 'chk-both и chk-empty (без сканов) обе в invChecks');
  assert.equal(pAll.invFinished, 1);
  assert.equal(all.warehouse.inventory.length, 2, 'пустая завершённая проверка не пропала из таблицы');
  assert.ok(all.warehouse.inventory.some((c) => c.id === 'chk-empty' && c.finished && c.scans === 0));
  assert.equal(pAll.slotCounts, 1, 'два документа (loss + enter) одного workId склеены в 1 пересчёт');
  assert.equal(pAll.slotLosses, 0, 'недостача из /slot/count не ушла в списания');
  assert.equal(all.warehouse.slots[0].slot, 'D-05', 'имя ячейки восстановлено из slot_work');
  assert.ok(all.personDetail.events.some((e) => e.action === 'inv' && e.place === 'A-12'), 'в ленте читаемое имя ячейки вместо 1:uuid');
  assert.ok(all.personDetail.events.some((e) => e.action === 'inv_finish' && e.name === 'Пустая'), 'завершение проверки есть в ленте');

  // Фильтр по складу 1 (Альфа) и 2 (Бета) — без задвоения!
  const only1 = await buildStats(db, {
    from: base - min, to: base + 60 * min, fromDay: '2026-12-16', toDay: '2026-12-16', accFilter: '1',
  });
  const only2 = await buildStats(db, {
    from: base - min, to: base + 60 * min, fromDay: '2026-12-16', toDay: '2026-12-16', accFilter: '2',
  });
  assert.equal(only1.warehouse.total.invScans, 2);
  assert.equal(only2.warehouse.total.invScans, 1);
  assert.equal(only1.warehouse.total.invFinished, 1);
  assert.equal(only2.warehouse.total.invFinished, 0);
});

test('бездействие (простой >= 15 м внутри дня МСК, ночь не в счёт, lost = активность)', async () => {
  const min = 60_000;
  const d1 = Date.parse('2026-12-15T09:00:00+03:00');
  const d2 = Date.parse('2026-12-16T09:00:00+03:00');
  const night1 = Date.parse('2026-12-16T23:55:00+03:00');
  const night2 = Date.parse('2026-12-17T00:02:00+03:00');

  const act = computeActivityAndIdle([
    { at: d1 },
    { at: d1 + 10 * min },
    { at: d1 + 50 * min }, // перерыв 40 мин внутри 15.12
    { at: d1 + 60 * min },
    { at: d2 }, // ночь -> не считается простоем
    { at: d2 + 5 * min },
    { at: night1 }, // 23:55 -> 00:02 (7 мин, < 15) -> активность, а 09:05 -> 23:55 (890 мин) внутри 16.12 -> простой
    { at: night2 },
  ]);
  assert.equal(act.activeMinutes, 10 + 10 + 5 + 7);
  assert.equal(act.idleBreaks, 2);
  assert.equal(act.byDay.get('2026-12-15').idleMinutes, 40);
  assert.equal(act.byDay.get('2026-12-15').activeMinutes, 20);
  assert.equal(act.byDay.get('2026-12-15').spanMinutes, 60);
  assert.equal(act.byDay.get('2026-12-15').idlePct, 66.7);

  // Проверка через buildStats: lost внутри 20-минутного окна убирает ложный простой.
  const db = makeDb();
  db.prepare('INSERT INTO user(login,name,role,disabled) VALUES(?,?,?,?)').run('u1', 'Анна', 'picker', 0);
  db.prepare("INSERT INTO done(supply,key,who,at,acc,login) VALUES('S1','wb:1','Анна',?,'1','u1')").run(d1);
  db.prepare("INSERT INTO done(supply,key,who,at,lost,acc,login) VALUES('S1','wb:2','Анна',?,1,'1','u1')").run(d1 + 10 * min);
  db.prepare("INSERT INTO done(supply,key,who,at,acc,login) VALUES('S1','wb:3','Анна',?,'1','u1')").run(d1 + 20 * min);
  const res = await buildStats(db, {
    from: d1 - min, to: d1 + 60 * min, fromDay: '2026-12-15', toDay: '2026-12-15',
  });
  const anna = res.summary.people[0];
  assert.equal(anna.minutes, 20);
  assert.equal(anna.idleMinutes, 0, 'отметка «не нашли» в 09:10 не создаёт ложного простоя');
  assert.equal(res.summary.avg.wbDone, 2);
  const csv = buildStatsCsv(res, { tab: 'summary' });
  assert.ok(csv.content.includes('Простой мин'));
});
