import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('HTTP: проверка, права, исправления, потерянный ответ и изменившиеся остатки', async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  assert.equal((await f.request('/slot/check/list')).status, 401);
  const admin = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  assert.ok(admin);
  const made = await f.request('/users', { create: true, login: 'ira', name: 'Ира', password: 'inventory-picker-test', role: 'picker' }, admin);
  assert.equal(made.status, 200);
  const picker = (await f.request('/login', { login: 'ira', password: 'inventory-picker-test' })).cookie;
  const scanModule = await fetch(f.base + '/scan-code.mjs', { headers: { cookie: picker } });
  assert.equal(scanModule.status, 200);
  assert.match(scanModule.headers.get('content-type'), /javascript/);
  assert.match(await scanModule.text(), /export function fromRuLayout/);
  const opened = await f.request('/slot/check/open', { goodId: 'good-1' }, picker);
  assert.equal(opened.status, 200); assert.equal(opened.body.places.length, 2);
  assert.equal(opened.body.product.buy, undefined);
  const id = opened.body.id;
  const edit = (action, place, rest = {}) => f.request('/slot/check/edit', { id, action, place, ...rest }, picker);
  let serial = 0;
  const scan = p => edit('scan', p, { code: '010462045861087121' + String(++serial).padStart(13, '0'), requestId: randomUUID() });
  const [a, b] = opened.body.places.map(p => p.key);
  assert.equal((await scan(a)).status, 200);
  assert.equal((await scan(b)).status, 200);
  assert.equal((await scan(b)).status, 200);
  assert.equal((await edit('confirm', a, { counted: 1 })).status, 200);
  assert.equal((await edit('confirm', b, { counted: 2 })).status, 200);
  assert.equal((await edit('finish')).status, 200);
  assert.equal((await f.request('/slot/check/correct', { id }, picker)).status, 403);
  f.state.loseEnterResponse = true;
  assert.equal((await f.request('/slot/check/correct', { id }, admin)).status, 502);
  assert.equal(f.state.writes.length, 2, 'оба документа созданы, ответ второго потерялся');
  const recovered = await f.request('/slot/check/correct', { id }, admin);
  assert.equal(recovered.status, 200); assert.equal(recovered.body.docs.length, 2);
  assert.equal(f.state.writes.length, 2, 'повтор не задвоил документы');
  for (const doc of f.state.docs) {
    assert.equal(doc.applicable, false); assert.equal(doc.positions.length, 1);
    assert.equal(doc.positions[0].quantity, 1);
    assert.match(doc.positions[0].assortment.meta.href, /variant\/good-1$/);
    assert.ok(doc.positions[0].slot.meta.href);
  }
  assert.notEqual(f.state.docs[0].store.meta.href, f.state.docs[1].store.meta.href);
  f.state.delay = 10;
  const concurrent = await Promise.all([f.request('/slot/check/correct', { id }, admin), f.request('/slot/check/correct', { id }, admin)]);
  assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 409]);
  assert.equal(f.state.writes.length, 2);
  f.state.delay = 0;
  const next = await f.request('/slot/check/open', { goodId: 'good-1' }, picker);
  for (const p of next.body.places) assert.equal((await f.request('/slot/check/edit', {
    id: next.body.id, action: 'confirm', place: p.key, counted: 0,
  }, picker)).status, 200);
  await f.request('/slot/check/edit', { id: next.body.id, action: 'finish' }, picker);
  const drafts = await f.request('/slot/check/correct', { id: next.body.id }, admin);
  assert.equal(drafts.status, 409); assert.match(drafts.body.error, /уже есть черновик/);
  for (const doc of f.state.docs) doc.applicable = true;
  f.state.stocks[1] = 7;
  const changed = await f.request('/slot/check/correct', { id: next.body.id }, admin);
  assert.equal(changed.status, 409); assert.match(changed.body.error, /изменился/);
  assert.equal(f.state.writes.length, 2, 'не пишет первую часть, если вторая устарела');
});
