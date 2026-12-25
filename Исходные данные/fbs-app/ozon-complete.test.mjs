import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

test('Ozon: сохранённая сборка завершается явно без перескана, частичная и неоднозначная блокируются', async t => {
  const f = await batchFixture();
  t.after(() => f.close());
  const supply = 'oz:2026-10-17';
  for (const posting of ['saved', 'partial', 'ambiguous']) {
    await f.add(posting, { marked: false, quantity: posting === 'partial' ? 2 : 1, status: 'awaiting_packaging', supply });
    f.postings.get(posting).products[0].sku = 10;
    f.db.prepare('DELETE FROM oz_ship WHERE posting=?').run(posting);
    const id = posting === 'partial' ? `${posting}#10#1` : posting;
    const ki = '010204807356479921' + (posting === 'saved' ? '0000000000002' : posting === 'partial' ? '0000000000003' : '0000000000004');
    f.db.prepare('INSERT INTO mark(src,orderId,supply,sku,ki,scan,who,at) VALUES(?,?,?,?,?,?,?,?)')
      .run('oz', id, supply, '2048073564799', ki, ki + '91ABCD92tail', 'Мария', 123);
    f.db.prepare('INSERT INTO done(supply,key,who,at) VALUES(?,?,?,?)').run(supply, 'oz:' + id, 'Мария', 123);
  }
  process.env.FBS_WORKERS_ENABLED = '1';
  const before = f.db.prepare('SELECT * FROM done ORDER BY key').all();
  const upstream = globalThis.fetch, writes = [];
  globalThis.fetch = async (url, options) => {
    const path = new URL(url).pathname, body = options.body && JSON.parse(options.body);
    const reply = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
    if (path.endsWith('/exemplar/create-or-get')) {
      writes.push(path);
      return reply({ products: [{ product_id: 10, is_mandatory_mark_needed: true, exemplars: [{ exemplar_id: 101 }] }] });
    }
    if (path.endsWith('/exemplar/set')) { writes.push(path); return reply({}); }
    if (path.endsWith('/exemplar/status')) return reply({ status: 'ship_available' });
    if (path === '/v4/posting/fbs/ship') {
      writes.push(path); f.postings.get(body.posting_number).status = 'awaiting_deliver';
      return reply({ result: [body.posting_number] });
    }
    return upstream(url, options);
  };
  const complete = orderId => f.request('/assembly/oz/complete', { orderId, supply });
  const label = await f.request(`/assembly/oz/label?id=saved&supply=${supply}`);
  assert.equal(label.body.canComplete, true);
  assert.equal(writes.length, 0, 'получение этикетки не запускает сборку');
  f.db.prepare('INSERT INTO oz_ship(posting,supply,at,err) VALUES(?,?,?,?)')
    .run('saved', supply, Date.now(), 'Временная ошибка чтения до сборки');
  const retryLabel = await f.request(`/assembly/oz/label?id=saved&supply=${supply}`);
  assert.equal(retryLabel.body.canComplete, true, 'сохранённая ошибка не запирает явное завершение по готовым сканам');
  assert.equal(writes.length, 0, 'проверка возможности повтора остаётся только чтением');
  assert.equal((await f.request('/assembly/oz/complete', { orderId: 'saved', supply }, '')).status, 401);
  assert.equal((await complete('partial')).status, 409);
  assert.equal(writes.length, 0, 'частичная сборка не отправляет экземпляры и ship');
  const result = await complete('saved');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(f.db.prepare('SELECT * FROM done ORDER BY key').all(), before, 'автор и время сборки сохранены');
  assert.equal(writes.filter(p => p.endsWith('/ship')).length, 1);
  assert.equal((await complete('saved')).status, 200);
  assert.equal(writes.filter(p => p.endsWith('/ship')).length, 1, 'повтор не собирает отправление дважды');
  const ledger = new DatabaseSync(join(f.dir, 'state', 'new-orders.sqlite'));
  try {
    const prior = ledger.prepare("SELECT * FROM operation WHERE action='oz.exemplar.create'").get();
    ledger.prepare('INSERT INTO operation(key,epoch,platform,account,action,orders_json,payload_hash,status,at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run('ambiguous-attempt', prior.epoch, 'oz', 'oz', 'oz.exemplar.create', '["ambiguous"]', 'unknown', 'attempted', new Date().toISOString());
    ledger.prepare('INSERT INTO operation_order VALUES(?,?,?,?,?,?)').run('oz', 'oz', 'ambiguous', 'oz.exemplar.create', '', 'ambiguous-attempt');
  } finally { ledger.close(); }
  const count = writes.length;
  const blocked = await complete('ambiguous');
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /сверки/);
  assert.equal(writes.length, count, 'неизвестный исход не повторяется');
});

