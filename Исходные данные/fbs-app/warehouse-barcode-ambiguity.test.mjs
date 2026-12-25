import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('Раскладка: неоднозначный штрихкод закрыт и в секторе, и в точечном поиске', async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const original = structuredClone(f.state.goods[0]);
  f.state.goods.push({ ...structuredClone(original), id: 'good-duplicate', name: 'Другой товар с тем же кодом' });
  const upstream = globalThis.fetch;
  let fallback = false;
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    if (u.hostname === 'api.moysklad.ru' && u.pathname.endsWith('/report/stock/byslot/current')) {
      const response = await upstream(url, options), rows = await response.json();
      return new Response(JSON.stringify([...rows, { ...rows[0], assortmentId: 'good-duplicate', stock: 1 }]));
    }
    if (fallback && u.hostname === 'api.moysklad.ru' && u.pathname.endsWith('/entity/assortment')) {
      return new Response(JSON.stringify({ rows: f.state.goods, meta: { size: 2 } }));
    }
    return upstream(url, options);
  };
  try {
    const scan = code => f.request('/spread/scan', { src: 'A-111', dst: 'B-222', acc: '1', code }, cookie);
    const main = await scan('0104620458610871210000000000001');
    assert.equal(main.status, 409); assert.match(main.body.error, /нескольким/);
    fallback = true;
    const point = await scan('2048073564700');
    assert.equal(point.status, 409); assert.match(point.body.error, /однозначный/);
    const db = new DatabaseSync(join(f.dir, 'fbs.db'), { readOnly: true });
    assert.equal(db.prepare('select count(*) n from spread').get().n, 0); db.close();
    assert.equal(f.state.writes.length, 0);
  } finally { globalThis.fetch = upstream; }
});
