import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('Пересчёт: новый и старый клиенты не создают второй черновик и сохраняют свой точный повтор', async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const count = body => f.request('/slot/count', body, cookie);
  const body = { slot: 'A-111', items: [{ id: 'good-1', acc: '1', stock: 2, counted: 1 }] };
  const modern = { ...body, workId: randomUUID() };
  assert.equal((await count(modern)).status, 200);
  assert.equal((await count(body)).status, 409, 'старый клиент не обходит новый черновик другим externalCode');
  assert.equal((await count(modern)).status, 200, 'точный повтор нового клиента разрешён');
  assert.equal(f.state.writes.length, 1);
  f.state.docs[0].applicable = true; f.state.stocks[0] = 1;
  const legacy = { slot: 'A-111', items: [{ id: 'good-1', acc: '1', stock: 1, counted: 0 }] };
  assert.equal((await count(legacy)).status, 200);
  assert.equal((await count({ ...legacy, workId: randomUUID() })).status, 409, 'новый клиент не обходит старый черновик');
  assert.equal((await count(legacy)).status, 200, 'точный повтор старого клиента разрешён');
  assert.equal(f.state.writes.length, 2);
  const loss = await f.request('/slot/loss', { slot: 'A-111', items: [{ id: 'good-1', acc: '1', qty: 1 }] }, cookie);
  assert.equal(loss.status, 200, JSON.stringify(loss.body)); assert.equal(f.state.writes.length, 2);

  f.state.stocks[0] = 10;
  const move = body => f.request('/slot/move', body, cookie);
  const moveBody = { from: 'A-111', to: 'B-222', items: [{ id: 'good-1', acc: '1', qty: 1 }] };
  const modernMove = { ...moveBody, workId: randomUUID() };
  assert.equal((await move(modernMove)).status, 200);
  const afterModern = f.state.writes.length;
  assert.equal((await move(moveBody)).status, 409, 'старое действие без ID нельзя принять за новую работу после UUID-перемещения');
  assert.equal(f.state.writes.length, afterModern);
  assert.equal((await move(modernMove)).status, 200); assert.equal(f.state.writes.length, afterModern);
  const legacyMove = { ...moveBody, items: [{ ...moveBody.items[0], qty: 2 }] };
  assert.equal((await move(legacyMove)).status, 200);
  assert.equal((await move({ ...legacyMove, workId: randomUUID() })).status, 200, 'явный новый ID разрешает самостоятельную работу после подтверждённой старой');

  const uncertain = { ...moveBody, items: [{ ...moveBody.items[0], qty: 3 }] };
  const upstream = globalThis.fetch; let lose = true;
  globalThis.fetch = async (url, options = {}) => {
    const result = await upstream(url, options);
    if (lose && new URL(url).hostname === 'api.moysklad.ru' && new URL(url).pathname.endsWith('/entity/move') && options.method === 'POST') {
      lose = false; throw Error('Учебный обрыв ответа старому клиенту');
    }
    return result;
  };
  try {
    assert.equal((await move(uncertain)).status, 502);
    const before = f.state.writes.length;
    const blocked = await move({ ...uncertain, workId: randomUUID() });
    assert.ok(blocked.status >= 400); assert.match(blocked.body.error, /несверенная/);
    assert.equal(f.state.writes.length, before);
    assert.equal((await move(uncertain)).status, 200); assert.equal(f.state.writes.length, before);
    assert.equal((await move({ ...uncertain, workId: randomUUID() })).status, 200);
    assert.equal(f.state.writes.length, before + 1);
  } finally { globalThis.fetch = upstream; }
});
