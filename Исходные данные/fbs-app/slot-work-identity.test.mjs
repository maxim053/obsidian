import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('Ячейка: самостоятельная работа отличается от повтора сохранённого намерения', async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  f.state.stocks = [10, 1];
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const move = { from: 'A-111', to: 'B-222', items: [{ id: 'good-1', acc: '1', qty: 1 }], workId: randomUUID() };
  const call = (path, body) => f.request(path, body, cookie);
  const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  ok(await call('/slot/move', move));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() }); t.mock.timers.tick(25 * 3600000);
  const repeat = ok(await call('/slot/move', move)); assert.equal(repeat.docs[0].already, true);
  assert.equal(f.state.docs.length, 1);
  ok(await call('/slot/move', { ...move, workId: randomUUID() })); assert.equal(f.state.docs.length, 2);
  assert.equal((await call('/slot/move', { ...move, items: [{ ...move.items[0], qty: 2 }] })).status, 409);

  const upstream = globalThis.fetch; let lose = true;
  globalThis.fetch = async (url, options = {}) => {
    const response = await upstream(url, options);
    if (lose && new URL(url).hostname === 'api.moysklad.ru' && new URL(url).pathname.endsWith('/entity/move') && options.method === 'POST') {
      lose = false; throw Error('Учебная потеря ответа');
    }
    return response;
  };
  try {
    const uncertain = { ...move, workId: randomUUID() };
    const first = await call('/slot/move', uncertain); assert.equal(first.status, 502);
    assert.equal(first.body.workOutcome, undefined);
    assert.equal((await call('/slot/move', { ...move, workId: randomUUID() })).status, 409);
    const writes = f.state.writes.length;
    ok(await call('/slot/move', uncertain)); assert.equal(f.state.writes.length, writes);
    ok(await call('/slot/move', { ...move, workId: randomUUID() })); assert.equal(f.state.writes.length, writes + 1);
  } finally { globalThis.fetch = upstream; }

  const invalid = await call('/slot/move', { ...move, workId: randomUUID(), items: [{ ...move.items[0], qty: 0 }] });
  assert.equal(invalid.status, 400); assert.equal(invalid.body.workOutcome, 'not_started');

  const count = { slot: 'A-111', items: [{ id: 'good-1', acc: '1', stock: 10, counted: 9 }], workId: randomUUID() };
  ok(await call('/slot/count', count));
  const draft = f.state.docs.find(doc => doc.type === 'loss'), before = f.state.writes.length;
  ok(await call('/slot/count', count)); assert.equal(f.state.writes.length, before);
  const duplicate = await call('/slot/count', { ...count, workId: randomUUID() });
  assert.equal(duplicate.status, 409); assert.equal(duplicate.body.workOutcome, 'not_started');
  assert.equal(f.state.writes.length, before);
  draft.applicable = true; f.state.stocks[0] = 9;
  ok(await call('/slot/count', { ...count, workId: randomUUID(), items: [{ ...count.items[0], stock: 9, counted: 8 }] }));
  assert.equal(f.state.writes.length, before + 1);
});
