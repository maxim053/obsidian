import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('Инвентаризация: неизвестный документ до docs.push закрывает новую проверку только того же товара', async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const call = (path, body) => f.request(path, body, cookie);
  const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  async function finished(goodId) {
    const st = ok(await call('/slot/check/open', { goodId }));
    for (const p of st.places) ok(await call('/slot/check/edit', { id: st.id, action: 'confirm', place: p.key, counted: 0 }));
    ok(await call('/slot/check/edit', { id: st.id, action: 'finish' }));
    return st.id;
  }
  const first = await finished('good-1'), upstream = globalThis.fetch;
  let lose = true, malformed = false;
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    if (malformed && u.hostname === 'api.moysklad.ru' && u.pathname.endsWith('/entity/loss')
      && u.searchParams.get('filter')?.includes(`inventory:${first}:`)) {
      return new Response(JSON.stringify({ rows: [], meta: { size: 1 } }));
    }
    const result = await upstream(url, options);
    if (lose && u.hostname === 'api.moysklad.ru' && u.pathname.endsWith('/entity/loss') && options.method === 'POST') {
      lose = false; throw Error('Учебный обрыв до сохранения docs');
    }
    return result;
  };
  try {
    assert.equal((await call('/slot/check/correct', { id: first })).status, 502);
    assert.equal(f.state.docs.length, 1);
    assert.deepEqual(ok(await call('/slot/check?id=' + first)).docs, []);
    const next = await finished('good-1'), writes = f.state.writes.length;
    const blocked = await call('/slot/check/correct', { id: next });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body)); assert.match(blocked.body.error, /неизвестный исход/);
    assert.equal(f.state.writes.length, writes);

    f.state.goods.push({ ...structuredClone(f.state.goods[0]), id: 'good-2', name: 'Другой товар',
      barcodes: [{ ean13: '2048073564700' }], product: { trackingType: 'NOT_TRACKED' } });
    const other = ok(await call('/slot/check/open', { goodId: 'good-2' }));
    const added = ok(await call('/slot/check/add', { id: other.id, place: '1:slot-0' })), place = added.places[0].key;
    ok(await call('/slot/check/edit', { id: other.id, action: 'scan', place, code: '2048073564700', requestId: randomUUID() }));
    ok(await call('/slot/check/edit', { id: other.id, action: 'confirm', place, counted: 1 }));
    ok(await call('/slot/check/edit', { id: other.id, action: 'finish' }));
    ok(await call('/slot/check/correct', { id: other.id }));
    assert.equal(f.state.writes.length, writes + 1, 'неизвестное исправление другого товара не блокирует эту позицию');

    ok(await call('/slot/check/correct', { id: first }));
    const before = f.state.writes.length;
    const drafts = await call('/slot/check/correct', { id: next });
    assert.equal(drafts.status, 409); assert.match(drafts.body.error, /черновик/); assert.equal(f.state.writes.length, before);
    for (const doc of f.state.docs.filter(doc => doc.type === 'loss')) doc.applicable = true;
    malformed = true;
    const incomplete = await call('/slot/check/correct', { id: next });
    assert.equal(incomplete.status, 409); assert.match(incomplete.body.error, /Не подтверждён/);
    assert.equal(f.state.writes.length, before, 'неполный readback не превращается в отсутствие документа');
  } finally { globalThis.fetch = upstream; }
});
