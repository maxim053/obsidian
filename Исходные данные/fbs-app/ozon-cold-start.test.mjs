import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('Ozon: скан из открытого телефона после перезапуска завершает сборку без загрузки ленты', async t => {
  const f = await batchFixture();
  t.after(() => f.close());
  const posting = 'cold-start-scan', supply = 'oz:2026-10-16';
  await f.add(posting, { marked: false, status: 'awaiting_packaging', supply });
  f.postings.get(posting).products[0].sku = 10;
  f.db.prepare('DELETE FROM oz_ship WHERE posting=?').run(posting);
  process.env.FBS_WORKERS_ENABLED = '1';
  const upstream = globalThis.fetch;
  let ships = 0;
  globalThis.fetch = async (url, options) => {
    const path = new URL(url).pathname;
    const reply = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
    if (path.endsWith('/exemplar/create-or-get')) return reply({ products: [{ product_id: 10,
      is_mandatory_mark_needed: true, exemplars: [{ exemplar_id: 101 }] }] });
    if (path.endsWith('/exemplar/set')) return reply({});
    if (path.endsWith('/exemplar/status')) return reply({ status: 'ship_available' });
    if (path === '/v4/posting/fbs/ship') {
      ships++; f.postings.get(posting).status = 'awaiting_deliver';
      return reply({ result: [posting] });
    }
    return upstream(url, options);
  };
  const scan = '0102048073564799210000000000001' + '91ABCD92tail';
  const accepted = await f.request('/assembly/ki', { supply, orderId: posting, sku: '2048073564799', ki: scan });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  let saved;
  for (let i = 0; i < 100; i++) {
    saved = f.db.prepare('SELECT * FROM oz_ship WHERE posting=?').get(posting);
    if (saved && saved.err !== 'Ожидается подтверждение сборки Ozon') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(ships, 1, 'сборка не зависит от кэша, потерянного при перезапуске');
  assert.equal(saved?.err, null);
  assert.deepEqual(JSON.parse(saved.result), [posting]);
  assert.ok(f.db.prepare("SELECT wbAt FROM mark WHERE src='oz' AND orderId=?").get(posting).wbAt);
  const poll = await f.request('/assembly/done?supply=' + supply);
  assert.ok(poll.body.ozShipped.some(row => row.posting === posting));
});
