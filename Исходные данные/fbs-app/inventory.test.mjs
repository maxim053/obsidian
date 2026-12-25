import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initInventory, inventoryState, openInventory, editInventory, addInventoryPlace, inventoryPlan } from './inventory.mjs';
import { inventoryCode } from './server.mjs';

const good = { id: 'good-1', name: 'Рубашка', marked: true, barcodes: ['2048073564799', '04620458610871'] };
const places = [
  { key: '1:a', slot: 'A-111', stock: 2, acc: '1', accName: 'Склад 1', checked: null },
  { key: '2:a', slot: 'A-111', stock: 1, acc: '2', accName: 'Склад 2', checked: null },
];
const code = n => '010462045861087121' + String(n).padStart(13, '0');
function setup(t, product = good) {
  const db = new DatabaseSync(':memory:'); initInventory(db); t.after(() => db.close());
  const st = openInventory(db, product, places, { login: 'ira', name: 'Ира' });
  const edit = (body, login = 'ira') => editInventory(db, { id: st.id, place: '1:a', ...body }, login, inventoryCode);
  const scan = (n, place = '1:a', requestId = randomUUID()) => edit({ action: 'scan', code: code(n), place, requestId });
  return { db, st, edit, scan };
}
test('проверка возобновляется с сохранёнными сканами, другой сотрудник её не меняет', t => {
  const { db, st, scan, edit } = setup(t); scan(1);
  const resumed = openInventory(db, good, [], { login: 'ira', name: 'Ира' });
  assert.equal(resumed.id, st.id); assert.equal(resumed.places[0].counted, 1);
  assert.throws(() => edit({ action: 'confirm', counted: 1 }, 'petya'), /не найдена/);
  assert.equal(inventoryState(db, st.id, null).who, 'Ира');
});
test('ЧЗ уникален на всю проверку, включая другой склад; товар и полный серийник проверяются', t => {
  const { scan, edit } = setup(t); scan(1);
  assert.throws(() => scan(1, '2:a'), /уже проверен/);
  assert.throws(() => edit({ action: 'scan', code: '2048073564799', requestId: randomUUID() }), /Сканируй код ЧЗ/);
  assert.throws(() => edit({ action: 'scan', code: code(2).replace('04620458610871', '04620458610872'), requestId: randomUUID() }), /другой товар/);
  assert.throws(() => inventoryCode(code(2).slice(0, -1)), /не полностью/);
  assert.equal(inventoryCode(']d2' + code(1) + '\x1d91ABCD').ki, code(1));
});
test('повтор запроса после потери ответа не добавляет вторую немаркированную вещь', t => {
  const { edit } = setup(t, { ...good, marked: false });
  const body = { action: 'scan', code: '2048073564799', requestId: randomUUID() };
  assert.equal(edit(body).places[0].counted, 1);
  assert.equal(edit(body).places[0].counted, 1);
  assert.equal(edit({ ...body, requestId: randomUUID() }).places[0].counted, 2);
  assert.throws(() => edit({ ...body, place: '2:a' }), /уже использован/);
});

test('сохранённая проверка с неизвестной маркировкой не считает ШК обычной вещью', t => {
  const { edit, scan } = setup(t, { ...good, marked: null });
  assert.throws(() => edit({ action: 'scan', code: '2048073564799', requestId: randomUUID() }), /[Мм]аркировка.*неизвестна/);
  assert.equal(scan(1).places[0].counted, 1);
});
test('подтверждение привязано к числу сканов; снятие и новый скан снимают подтверждение', t => {
  const { edit, scan } = setup(t); const s = scan(1).scans[0];
  assert.throws(() => edit({ action: 'confirm', counted: 0 }), /изменилось/);
  assert.ok(edit({ action: 'confirm', counted: 1 }).places[0].checked);
  assert.equal(scan(2).places[0].checked, null);
  edit({ action: 'confirm', counted: 2 });
  assert.equal(edit({ action: 'undo', scanId: s.id }).places[0].checked, null);
});
test('исправления содержат только проверенный товар и расхождения по конкретным складам', t => {
  const { st, db, edit, scan } = setup(t);
  scan(1); scan(2, '2:a'); scan(3, '2:a');
  assert.throws(() => edit({ action: 'finish' }), /каждой ячейке/);
  edit({ action: 'confirm', counted: 1 });
  edit({ action: 'confirm', place: '2:a', counted: 2 });
  const finished = edit({ action: 'finish' });
  assert.deepEqual(inventoryPlan(finished).map(g => [g.type, g.acc, g.places[0].qty]), [['loss', '1', 1], ['enter', '2', 1]]);
  assert.throws(() => scan(4), /завершена/);
  assert.throws(() => addInventoryPlace(db, st.id, 'ira', { key: '1:b' }), /завершена/);
  assert.notEqual(openInventory(db, good, places, { login: 'ira', name: 'Ира' }).id, st.id);
});
test('излишек можно подтвердить в ячейке с нулевым учётом', t => {
  const { db, st, scan } = setup(t);
  addInventoryPlace(db, st.id, 'ira', { key: '1:b', slot: 'B-1', stock: 0, acc: '1', checked: null });
  const result = scan(1, '1:b');
  assert.equal(result.places[2].counted, 1); assert.equal(result.places[2].stock, 0);
  assert.equal(addInventoryPlace(db, st.id, 'ira', { key: '1:b' }).places.length, 3);
});
test('ошибка записи результата откатывает скан целиком', t => {
  const { db, st, scan } = setup(t);
  db.exec("create trigger fail_inventory before update on inv_check begin select raise(abort, 'disk test'); end");
  assert.throws(() => scan(1), /disk test/);
  assert.equal(inventoryState(db, st.id, 'ira').scans.length, 0);
});
test('сканы и подтверждение читаются после закрытия и открытия файла базы', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fbs-inventory-persist-'));
  let db;
  try {
    const file = join(dir, 'test.db'); db = new DatabaseSync(file); initInventory(db);
    const st = openInventory(db, good, places, { login: 'ira', name: 'Ира' });
    editInventory(db, { id: st.id, place: '1:a', action: 'scan', code: code(1), requestId: randomUUID() }, 'ira', inventoryCode);
    editInventory(db, { id: st.id, place: '1:a', action: 'confirm', counted: 1 }, 'ira', inventoryCode);
    db.close(); db = new DatabaseSync(file); initInventory(db);
    const saved = inventoryState(db, st.id, 'ira');
    assert.equal(saved.places[0].counted, 1); assert.ok(saved.places[0].checked);
  } finally { db?.close(); rmSync(dir, { recursive: true, force: true }); }
});
