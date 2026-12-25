import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('Перемещение ячейки: количества, свежий остаток и проверка прежнего документа', async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const move = items => f.request('/slot/move', { from: 'A-111', to: 'B-222', items }, cookie);
  const item = { id: 'good-1', acc: '1', qty: 1 };
  await t.test('неверная строка не пропускается внутри допустимой пачки', async () => {
    for (const bad of [{ ...item, qty: 0 }, { ...item, qty: 1.5 }, { ...item, id: '../bad' }]) {
      const r = await move([item, bad]);
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.equal(f.state.writes.length, 0);
    }
  });
  await t.test('изменившийся остаток запрещает новое перемещение до внешней записи', async () => {
    f.state.stocks[0] = 0;
    const r = await move([item]);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(f.state.writes.length, 0);
  });
  await t.test('обычное выполнение и повтор подтверждают один документ; ручная правка требует сверки', async () => {
    f.state.stocks[0] = 3;
    const first = await move([item]); assert.equal(first.status, 200, JSON.stringify(first.body));
    const count = f.state.writes.length;
    const repeat = await move([item]); assert.equal(repeat.status, 200);
    assert.equal(f.state.writes.length, count);
    f.state.docs.at(-1).positions[0].quantity = 2;
    const changed = await move([item]); assert.equal(changed.status, 409, JSON.stringify(changed.body));
    assert.equal(f.state.writes.length, count);
  });
  await t.test('задание не округляет дробное количество', async () => {
    const r = await f.request('/task', { goodId: 'good-1', dst: 'B-222', qty: 1.5 }, cookie);
    assert.equal(r.status, 400, JSON.stringify(r.body));
  });
});
