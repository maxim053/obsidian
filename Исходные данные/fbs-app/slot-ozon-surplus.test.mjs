import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('Пересчёт излишка: склад Беты создаёт приход, отказ до записи помечен явно', async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  f.state.stocks = [2, 0];
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const body = { slot: 'A-111', items: [{ id: 'good-1', acc: '2', stock: 0, counted: 4 }], workId: randomUUID() };
  const invalid = await f.request('/slot/count', { ...body, slot: 'Несуществующая ячейка' }, cookie);
  assert.equal(invalid.status, 404);
  assert.equal(invalid.body.workOutcome, 'not_started');
  assert.equal(f.state.writes.length, 0);

  const result = await f.request('/slot/count', body, cookie);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.entered, 4);
  assert.equal(f.state.writes.length, 1);
  const doc = f.state.writes[0];
  assert.equal(doc.type, 'enter');
  assert.equal(doc.applicable, false);
  assert.ok(doc.store.meta.href.endsWith('/10000000-0000-4000-8000-000000000004'));
  assert.ok(doc.positions[0].slot.meta.href.endsWith('/slots/slot-1'));
  assert.equal(doc.positions[0].quantity, 4);
  const repeat = await f.request('/slot/count', body, cookie);
  assert.equal(repeat.status, 200, JSON.stringify(repeat.body));
  assert.equal(f.state.writes.length, 1);
});
