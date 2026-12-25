import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('Склад: обрыв второго POST при 1001 позиции восстанавливается без повтора первой тысячи', async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  f.state.stocks = [2000, 1];
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const db = new DatabaseSync(join(f.dir, 'fbs.db'));
  const insert = db.prepare(`insert into spread(src,dst,acc,store,goodId,goodType,name,marked,ki,qty,login,who,at)
    values('A-111','B-222','1','10000000-0000-4000-8000-000000000002','good-1','variant','Учебный товар',1,?,1,'admin','Админ',?)`);
  db.exec('begin immediate');
  for (let n = 0; n < 1001; n++) insert.run('010462045861087121' + String(n).padStart(13, '0'), Date.now() + n);
  db.exec('commit'); db.close();
  const upstream = globalThis.fetch;
  let lose = true, posts = 0;
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url), response = await upstream(url, options);
    if (u.hostname !== 'api.moysklad.ru') return response;
    if (options.method === 'POST' && /\/entity\/move(?:\/[^/]+\/positions)?$/.test(u.pathname)) {
      posts++;
      if (lose && u.pathname.endsWith('/positions')) { lose = false; throw Error('Учебная потеря второго ответа'); }
    }
    if ((!options.method || options.method === 'GET') && u.pathname.endsWith('/positions')) {
      const body = await response.json(), offset = Number(u.searchParams.get('offset') ?? 0), limit = Number(u.searchParams.get('limit') ?? 1000);
      return new Response(JSON.stringify({ rows: body.rows.slice(offset, offset + limit), meta: { size: body.rows.length } }));
    }
    return response;
  };
  try {
    const partial = await f.request('/spread/move', { src: 'A-111' }, cookie);
    assert.equal(partial.status, 502); assert.equal(posts, 2);
    assert.equal(f.state.docs.length, 1); assert.equal(f.state.docs[0].positions.length, 1001);
    await (await import('./server.mjs')).closeDb();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() }); t.mock.timers.tick(25 * 3600000);
    const recovered = await f.request('/spread/move', { src: 'A-111' }, cookie);
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(posts, 2); assert.equal(f.state.docs.length, 1); assert.equal(f.state.docs[0].positions.length, 1001);
    const restored = new DatabaseSync(join(f.dir, 'fbs.db'), { readOnly: true });
    assert.equal(restored.prepare('select sum(sent) n from spread').get().n, 1001);
    assert.equal(restored.prepare('select count(*) n from warehouse_pending').get().n, 0); restored.close();
  } finally { globalThis.fetch = upstream; }
});
