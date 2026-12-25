// Снимок проверки хранится отдельно от текущих остатков МойСклада.
// Все изменения одного скана синхронны: между проверкой дубля и записью нет await.
import { randomUUID } from 'node:crypto';

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
export function initInventory(db) {
  db.exec(`create table if not exists inv_check (
    id text primary key, goodId text not null, product text not null, places text not null,
    login text not null, who text not null, at integer not null, finished integer,
    docs text not null default '[]'
  );
  create unique index if not exists inv_active on inv_check(goodId, login) where finished is null;
  create table if not exists inv_scan (
    id text primary key, checkId text not null, place text not null, ki text,
    scan text not null, at integer not null
  );
  create unique index if not exists inv_ki on inv_scan(checkId, ki) where ki is not null;
  create index if not exists inv_scans on inv_scan(checkId);`);
}
export function inventoryState(db, id, login) {
  const row = login === null ? db.prepare('select * from inv_check where id = ?').get(id)
    : db.prepare('select * from inv_check where id = ? and login = ?').get(id, login);
  if (!row) fail('Проверка не найдена', 404);
  const scans = db.prepare('select id, place, ki, at from inv_scan where checkId = ? order by at desc, rowid desc').all(id);
  const places = JSON.parse(row.places).map(p => ({ ...p, counted: scans.filter(s => s.place === p.key).length }));
  return { ...row, product: JSON.parse(row.product), places, docs: JSON.parse(row.docs), scans };
}
export function openInventory(db, product, places, me) {
  const old = db.prepare('select id from inv_check where goodId = ? and login = ? and finished is null').get(product.id, me.login);
  if (old) return inventoryState(db, old.id, me.login);
  const id = randomUUID();
  db.prepare('insert into inv_check(id,goodId,product,places,login,who,at) values(?,?,?,?,?,?,?)')
    .run(id, product.id, JSON.stringify(product), JSON.stringify(places), me.login, me.name, Date.now());
  return inventoryState(db, id, me.login);
}
export function editInventory(db, body, login, parseCode) {
  db.exec('savepoint inventory_edit');
  try {
    const result = edit(db, body, login, parseCode);
    db.exec('release inventory_edit');
    return result;
  } catch (e) {
    db.exec('rollback to inventory_edit; release inventory_edit');
    throw e;
  }
}
function edit(db, body, login, parseCode) {
  const st = inventoryState(db, body.id, login);
  if (st.finished) fail('Проверка завершена — начни новую', 409);
  const place = st.places.find(p => p.key === body.place);
  if (body.action !== 'finish' && !place) fail('Выбери ячейку и склад');
  if (body.action === 'scan') {
    if (typeof body.requestId !== 'string' || !/^[\w-]{16,80}$/.test(body.requestId)) fail('Нужен номер скана');
    const { ki, barcode, scan } = parseCode(body.code);
    const norm = s => String(s).padStart(14, '0');
    if (!st.product.barcodes.some(b => norm(b) === norm(barcode))) fail('Это другой товар');
    if (st.product.marked !== false && !ki) fail(st.product.marked
      ? 'Сканируй код ЧЗ каждой вещи, а не общий штрихкод'
      : 'Маркировка товара неизвестна — сканируй код ЧЗ или обнови справочник перед новой проверкой');
    const prior = db.prepare('select * from inv_scan where id = ?').get(body.requestId);
    if (prior) {
      if (prior.checkId !== st.id || prior.place !== place.key || prior.scan !== scan) fail('Номер скана уже использован', 409);
      return st;
    }
    const dup = ki && st.scans.find(s => s.ki === ki);
    if (dup) fail(`Этот код ЧЗ уже проверен: ${st.places.find(p => p.key === dup.place)?.slot}`, 409);
    db.prepare('insert into inv_scan(id,checkId,place,ki,scan,at) values(?,?,?,?,?,?)')
      .run(body.requestId, st.id, place.key, ki, scan, Date.now());
    place.checked = null;
  } else if (body.action === 'undo') {
    db.prepare('delete from inv_scan where id = ? and checkId = ? and place = ?').run(String(body.scanId), st.id, place.key);
    place.checked = null;
  } else if (body.action === 'confirm') {
    if (body.counted !== place.counted) fail('Число сканов изменилось — проверь результат ещё раз', 409);
    place.checked = Date.now();
  } else if (body.action === 'finish') {
    if (!st.places.length || st.places.some(p => !p.checked)) fail('Сначала подтверди результат в каждой ячейке');
    db.prepare('update inv_check set finished = ? where id = ?').run(Date.now(), st.id);
  } else fail('Неизвестное действие');
  db.prepare('update inv_check set places = ? where id = ?').run(JSON.stringify(st.places.map(({ counted, ...p }) => p)), st.id);
  return inventoryState(db, st.id, login);
}
export function addInventoryPlace(db, id, login, place) {
  const st = inventoryState(db, id, login);
  if (st.finished) fail('Проверка завершена', 409);
  if (!st.places.some(p => p.key === place.key)) {
    st.places.push(place);
    db.prepare('update inv_check set places = ? where id = ?').run(JSON.stringify(st.places.map(({ counted, ...p }) => p)), id);
  }
  return inventoryState(db, id, login);
}
export function inventoryPlan(st) {
  if (!st.finished) fail('Сначала заверши проверку');
  const groups = new Map();
  for (const p of st.places) {
    const diff = p.counted - p.stock;
    if (!diff) continue;
    const type = diff > 0 ? 'enter' : 'loss';
    const key = `${type}:${p.acc}`;
    if (!groups.has(key)) groups.set(key, { key, type, acc: p.acc, accName: p.accName, places: [] });
    groups.get(key).places.push({ ...p, qty: Math.abs(diff) });
  }
  return [...groups.values()];
}
