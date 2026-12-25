import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('Ozon: неизвестная маркировка не разрешает ship или документ партии', async t => {
  const f = await batchFixture(); t.after(() => f.close());
  const supply = 'oz:2026-10-15', posting = 'UNKNOWN-MARKING';
  await f.add(posting, { marked: false, status: 'awaiting_packaging' });
  f.db.prepare('DELETE FROM oz_ship WHERE posting=?').run(posting);
  process.env.FBS_WORKERS_ENABLED = '1';
  const downstream = globalThis.fetch; let ships = 0;
  globalThis.fetch = async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/api/remap/1.2/entity/assortment') {
      const response = await downstream(url, options), body = await response.json();
      for (const row of body.rows) { delete row.trackingType; if (row.product) delete row.product.trackingType; }
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    }
    if (path === '/v4/posting/fbs/ship') {
      ships++; f.postings.get(posting).status = 'awaiting_deliver';
      return new Response(JSON.stringify({ result: [posting] }), { headers: { 'content-type': 'application/json' } });
    }
    return downstream(url, options);
  };
  const feed = await f.request('/assembly?supply=' + supply);
  assert.equal(feed.status, 200); assert.equal(feed.body.orders[0].marked, null);
  assert.equal((await f.request('/assembly/done', { supply, orderId: posting })).status, 200);
  let state;
  for (let i = 0; i < 200; i++) {
    state = f.db.prepare('SELECT result,err FROM oz_ship WHERE posting=?').get(posting);
    if (state) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(ships, 0, 'неизвестный trackingType не равен NOT_TRACKED');
  assert.equal(state?.result, null); assert.match(state?.err, /маркировк.*неизвест|неизвест.*маркировк/i);
  await f.add('UNKNOWN-BATCH', { marked: false });
  const preview = await f.call('preview', { supply });
  assert.equal(preview.status, 200); assert.equal(preview.body.id, null);
  assert.ok(preview.body.excluded.some(row => row.posting === 'UNKNOWN-BATCH' && /маркировк/i.test(row.reason)));
  assert.equal(f.writes.length, 0);
});
