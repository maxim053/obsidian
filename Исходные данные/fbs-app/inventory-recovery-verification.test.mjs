import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('Инвентаризация: восстановление и повтор проверяют полный прежний документ', async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const call = (path, body) => f.request(path, body, cookie);
  const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  const opened = ok(await call('/slot/check/open', { goodId: 'good-1' }));
  let n = 0;
  for (const [i, place] of opened.places.entries()) {
    for (let j = 0; j < i + 1; j++) ok(await call('/slot/check/edit', {
      id: opened.id, action: 'scan', place: place.key, requestId: randomUUID(),
      code: '010462045861087121' + String(++n).padStart(13, '0'),
    }));
    ok(await call('/slot/check/edit', { id: opened.id, action: 'confirm', place: place.key, counted: i + 1 }));
  }
  ok(await call('/slot/check/edit', { id: opened.id, action: 'finish' }));
  f.state.loseEnterResponse = true;
  assert.equal((await call('/slot/check/correct', { id: opened.id })).status, 502);
  const doc = f.state.docs.find(doc => doc.type === 'enter'), saved = structuredClone(doc);
  const changes = [
    () => { doc.positions[0].quantity = 99; },
    () => { doc.store.meta.href += '-wrong'; },
    () => { doc.organization.meta.href += '-wrong'; },
    () => { doc.positions[0].slot.meta.href += '-wrong'; },
  ];
  for (const change of changes) {
    Object.assign(doc, structuredClone(saved)); change();
    const result = await call('/slot/check/correct', { id: opened.id });
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(f.state.writes.length, 2);
  }
  Object.assign(doc, structuredClone(saved));
  doc.applicable = true;
  const recovered = ok(await call('/slot/check/correct', { id: opened.id }));
  assert.equal(recovered.docs.length, 2); assert.equal(f.state.writes.length, 2);
  doc.positions[0].quantity = 99;
  assert.equal((await call('/slot/check/correct', { id: opened.id })).status, 409);
  assert.equal(f.state.writes.length, 2);
});
