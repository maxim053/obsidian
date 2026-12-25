import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('Задание: ожидающий справочник запрос перечитывает sent под замком до любого POST', { timeout: 10000 }, async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const call = (path, body) => f.request(path, body, cookie);
  const created = await call('/task', { goodId: 'good-1', dst: 'B-222', qty: 1 });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.task.id;
  assert.equal((await call('/task/scan', { id, src: 'A-111', acc: '1', code: '0104620458610871210000000000001' })).status, 200);
  const upstream = globalThis.fetch;
  let pause = true, entered, release, posts = 0;
  const waiting = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    if (pause && u.hostname === 'api.moysklad.ru' && u.pathname.endsWith('/entity/assortment')) {
      pause = false; entered(); await gate;
    }
    if (u.hostname === 'api.moysklad.ru' && options.method === 'POST'
      && /\/entity\/move(?:\/[^/]+\/positions)?$/.test(u.pathname)) posts++;
    return upstream(url, options);
  };
  let delayed;
  try {
    delayed = call('/task/move', { id });
    await waiting;
    const winner = await call('/task/move', { id });
    assert.equal(winner.status, 200, JSON.stringify(winner.body));
    assert.equal(posts, 1); assert.equal(f.state.docs.length, 1);
    release();
    const resumed = await delayed;
    assert.equal(posts, 1, JSON.stringify({ status: resumed.status, posts,
      documentQuantity: f.state.docs[0].positions.reduce((sum, row) => sum + row.quantity, 0) }));
    assert.equal(resumed.status, 400, JSON.stringify(resumed.body));
    assert.match(resumed.body.error, /всё уже уехало/);
    assert.equal(posts, 1, 'ожидающий запрос не отправляет повторное дописывание до отказа CAS');
    assert.equal(f.state.docs[0].positions.reduce((sum, row) => sum + row.quantity, 0), 1);
    const state = await call('/task?id=' + id);
    assert.equal(state.status, 200); assert.equal(state.body.sent, 1); assert.equal(state.body.wait, 0);
  } finally {
    release();
    await delayed?.catch(() => {});
    globalThis.fetch = upstream;
  }
});
