import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('Склад: три параллельных дописывания документов и независимое чтение завершаются', { timeout: 8000 }, async t => {
  const f = await inventoryFixture(); t.after(() => f.close()); f.state.stocks = [100, 100];
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const ok = result => { assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body; };
  const scan = (id, n) => f.request('/task/scan', { id, src: 'A-111', acc: '1',
    code: '010462045861087121' + String(n).padStart(13, '0') }, cookie);
  const ids = [];
  for (let n = 1; n <= 3; n++) {
    const created = ok(await f.request('/task', { goodId: 'good-1', dst: 'B-222', qty: 2 }, cookie));
    const id = created.task.id; ids.push(id); ok(await scan(id, n));
    ok(await f.request('/task/move', { id }, cookie));
  }
  assert.equal(f.state.docs.length, 3);
  for (let i = 0; i < ids.length; i++) ok(await scan(ids[i], i + 11));
  f.state.delay = 20;
  const results = await Promise.all([
    ...ids.map(id => f.request('/task/move', { id }, cookie)),
    f.request('/slot?name=A-111', undefined, cookie),
  ]);
  for (const result of results) ok(result);
  assert.equal(f.state.docs.length, 3);
  assert.ok(f.state.docs.every(d => d.positions.reduce((n, p) => n + p.quantity, 0) === 2));
  for (const id of ids) {
    const state = ok(await f.request('/task?id=' + id, undefined, cookie));
    assert.equal(state.taken, 2); assert.equal(state.sent, 2);
    const repeat = await f.request('/task/move', { id }, cookie);
    assert.equal(repeat.status, 400); assert.match(repeat.body.error, /всё уже уехало/);
  }
  assert.equal(f.state.docs.length, 3);
});
