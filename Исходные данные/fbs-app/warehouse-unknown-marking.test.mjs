import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('Склад: отсутствующая маркировка не считается немаркированным товаром', async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  delete f.state.goods[0].product.trackingType;
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const slot = await f.request('/slot?name=A-111', undefined, cookie);
  assert.equal(slot.status, 200);
  const item = slot.body.items?.[0] ?? slot.body.rows?.[0];
  assert.equal(item.marked, null);
  for (const [path, body] of [
    ['/slot/check/open', { goodId: 'good-1' }],
    ['/task', { goodId: 'good-1', dst: 'B-222', qty: 1 }],
    ['/spread/scan', { src: 'A-111', dst: 'B-222', acc: '1', code: '2048073564799' }],
  ]) {
    const r = await f.request(path, body, cookie);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, /маркировк.*неизвест|неизвест.*маркировк/i);
  }
  assert.equal(f.state.writes.length, 0);
});
