import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';
const f = await batchFixture();
const { confirmOzShip } = f.server;

test('Ozon accepted ship waits for asynchronous status using reads only', async () => {
  const reads = [], pauses = [];
  await confirmOzShip(['one', 'two'], async posting => {
    reads.push(posting);
    return { posting_number: posting, status: posting === 'two' && reads.filter(x => x === 'two').length < 3
      ? 'awaiting_packaging' : 'awaiting_deliver' };
  }, async ms => pauses.push(ms));
  assert.deepEqual(reads, ['one', 'two', 'two', 'two']);
  assert.deepEqual(pauses, [2000, 2000]);
});

test('Ozon confirmation preserves ambiguous outcome on timeout and never retries ship', async () => {
  let reads = 0;
  await assert.rejects(confirmOzShip(['one'], async posting => {
    reads++; return { posting_number: posting, status: 'awaiting_packaging' };
  }, async () => {}, 3), /нужна сверка/);
  assert.equal(reads, 3);
});

test('Ozon confirmation rejects cancellation, wrong identity, ship failure and unknown status immediately', async () => {
  for (const row of [
    { posting_number: 'other', status: 'awaiting_deliver' },
    { posting_number: 'one', status: 'cancelled' },
    { posting_number: 'one', status: 'awaiting_deliver', substatus: 'ship_failed' },
    { posting_number: 'one', status: 'awaiting_deliver', cancellation: { cancel_reason: 1 } },
    { posting_number: 'one', status: 'unknown' },
  ]) {
    let pauses = 0;
    await assert.rejects(confirmOzShip(['one'], async () => row, async () => { pauses++; }), /не подтвердил/);
    assert.equal(pauses, 0);
  }
});

test('real assembly handler acknowledges delayed ship once and saves its response', async t => {
  t.after(() => f.close());
  const posting = 'delayed-confirmation', supply = 'oz:2026-10-15';
  await f.add(posting, { marked: false, status: 'awaiting_packaging' });
  f.db.prepare('DELETE FROM oz_ship WHERE posting=?').run(posting);
  process.env.FBS_WORKERS_ENABLED = '1';
  let ships = 0, readsAfterShip = 0;
  const upstream = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (new URL(url).pathname === '/v4/posting/fbs/ship') {
      ships++;
      return new Response(JSON.stringify({ result: [posting] }), { headers: { 'content-type': 'application/json' } });
    }
    return upstream(url, options);
  };
  f.controls.onRead = row => {
    if (ships && row?.posting_number === posting && ++readsAfterShip >= 3) row.status = 'awaiting_deliver';
  };
  assert.equal((await f.request('/assembly?supply=' + supply)).status, 200);
  const marked = await f.request('/assembly/done', { supply, orderId: posting });
  assert.equal(marked.status, 200, JSON.stringify(marked.body));
  let saved;
  for (let i = 0; i < 700; i++) {
    saved = f.db.prepare('SELECT result,err FROM oz_ship WHERE posting=?').get(posting);
    if (saved && saved.err !== 'Ожидается подтверждение сборки Ozon') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(ships, 1);
  assert.ok(readsAfterShip >= 3);
  assert.equal(saved?.err, null);
  assert.deepEqual(JSON.parse(saved.result), [posting]);
});
