import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('Ячейка: оба вида черновиков, два склада, потерянный ответ и повтор без дублей', async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  const admin = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  await f.request('/users', { create: true, login: 'ira', name: 'Ира', password: 'inventory-picker-test', role: 'picker' }, admin);
  const picker = (await f.request('/login', { login: 'ira', password: 'inventory-picker-test' })).cookie;
  f.state.goods.push({ ...f.state.goods[0], id: 'good-2', name: 'Найденный товар', buyPrice: { value: 12345 } });
  const body = { slot: 'A-111', items: [
    { id: 'good-1', acc: '1', stock: 2, counted: 0 },
    { id: 'good-2', acc: '1', stock: 0, counted: 5 },
    { id: 'good-1', acc: '2', stock: 1, counted: 0 },
    { id: 'good-2', acc: '2', stock: 0, counted: 3 },
  ] };
  assert.equal((await f.request('/slot/count', body)).status, 401);
  f.state.loseEnterResponse = true;
  const partial = await f.request('/slot/count', body, picker);
  assert.equal(partial.status, 502); assert.equal(partial.body.docs.length, 1);
  assert.equal(f.state.writes.length, 2, 'первый приход создан, ответ потерялся');
  const result = await f.request('/slot/count', body, picker);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.loss, 3); assert.equal(result.body.entered, 8);
  assert.equal(result.body.docs.length, 4); assert.equal(f.state.writes.length, 4);
  const stores = new Set();
  for (const doc of f.state.docs) {
    assert.equal(doc.applicable, false);
    assert.equal(doc.positions.length, 1, 'посторонний товар в документы не попал');
    assert.ok(doc.owner); assert.equal(doc.attributes.length, 1); assert.ok(doc.project.meta.href);
    stores.add(doc.store.meta.href);
    const position = doc.positions[0];
    const acc = doc.store.meta.href.endsWith('10000000-0000-4000-8000-000000000002') ? '1' : '2';
    assert.ok(position.slot.meta.href.startsWith(doc.store.meta.href + '/slots/'));
    if (doc.type === 'loss') {
      assert.equal(position.quantity, acc === '1' ? 2 : 1);
      assert.equal(position.price, 50000); assert.match(position.assortment.meta.href, /variant\/good-1$/);
    } else {
      assert.equal(doc.type, 'enter'); assert.equal(position.quantity, acc === '1' ? 5 : 3);
      assert.equal(position.price, 12345); assert.match(position.assortment.meta.href, /variant\/good-2$/);
    }
  }
  assert.equal(stores.size, 2);
  const repeat = await f.request('/slot/count', body, picker);
  assert.equal(repeat.status, 200); assert.ok(repeat.body.docs.every(d => d.already));
  assert.equal(f.state.writes.length, 4);
  const legacy = await f.request('/slot/loss', { slot: body.slot, items: [{ id: 'good-1', acc: '1', qty: 2 }] }, picker);
  assert.equal(legacy.status, 200); assert.equal(legacy.body.docs[0].already, true);
  assert.equal(f.state.writes.length, 4, 'старый клиент тоже находит прежнее списание');
  f.state.docs[0].positions[0].quantity = 99;
  const edited = await f.request('/slot/count', body, picker);
  assert.equal(edited.status, 409); assert.match(edited.body.error, /изменён/);
  assert.equal(f.state.writes.length, 4, 'ручные изменения требуют сверки, а не нового документа');
});

test('Ячейка: излишек без недостачи и параллельные нажатия', async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const body = { slot: 'B-222', items: [{ id: 'good-1', acc: '1', stock: 0, counted: 4 }] };
  f.state.delay = 15;
  const results = await Promise.all([f.request('/slot/count', body, cookie), f.request('/slot/count', body, cookie)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const result = results.find(r => r.status === 200).body;
  assert.equal(result.loss, 0); assert.equal(result.entered, 4);
  assert.equal(f.state.docs.length, 1); assert.equal(f.state.docs[0].type, 'enter');
  assert.match(f.state.docs[0].positions[0].slot.meta.href, /extra-0$/);
  assert.equal((await f.request('/slot/count', body, cookie)).status, 200);
  assert.equal(f.state.writes.length, 1);
});

test('Ячейка: неверные количества, чужой склад и устаревший учёт ничего не записывают', async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const item = { id: 'good-1', acc: '1', stock: 2, counted: 1 };
  const post = items => f.request('/slot/count', { slot: 'A-111', items }, cookie);
  for (const items of [null, {}, [], [{ ...item, counted: -1 }], [{ ...item, counted: 1.5 }],
    [{ ...item, stock: '2' }], [item, item], [{ ...item, id: '../bad' }]]) {
    assert.equal((await post(items)).status, 400);
  }
  assert.equal((await post([{ ...item, acc: 'unknown' }])).status, 404);
  const unchanged = await post([{ ...item, counted: 2 }]);
  assert.equal(unchanged.status, 200); assert.deepEqual(unchanged.body.docs, []);
  f.state.stocks[1] = 7;
  const changed = await post([item, { ...item, acc: '2', stock: 1, counted: 3 }]);
  assert.equal(changed.status, 409); assert.match(changed.body.error, /изменились/);
  assert.equal(f.state.writes.length, 0, 'устаревшая вторая часть блокирует и первую');
  const path = join(f.dir, 'activation.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...manifest, warehouseEnabled: false }));
  assert.equal((await post([item])).status, 423);
  assert.equal(f.state.writes.length, 0, 'закрытый складской допуск сохраняется');
});

test('Ячейка: неизвестный исход прихода не повторяет внешнюю запись', async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const body = { slot: 'A-111', items: [
    { id: 'good-1', acc: '1', stock: 2, counted: 1 },
    { id: 'good-1', acc: '2', stock: 1, counted: 2 },
  ] };
  f.state.failEnterBeforeCreate = true;
  const partial = await f.request('/slot/count', body, cookie);
  assert.equal(partial.status, 502); assert.equal(partial.body.docs.length, 1);
  assert.equal(f.state.writes.length, 1); assert.equal(f.state.attempts.length, 2);
  const repeat = await f.request('/slot/count', body, cookie);
  assert.equal(repeat.status, 423); assert.match(repeat.body.error, /неизвестен/);
  assert.equal(repeat.body.docs.length, 1); assert.equal(f.state.attempts.length, 2);
});
