import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('Ozon: предпросмотр партии читает каждый источник один раз за проверку', async t => {
  const f = await batchFixture();
  t.after(() => f.close());
  const supply = 'oz:2026-10-15';
  const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  const calls = [], fixtureFetch = globalThis.fetch;
  let latency = 0;
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ path, posting: body?.posting_number });
    if (latency) await new Promise(resolve => setTimeout(resolve, latency));
    return fixtureFetch(url, options);
  };
  const count = path => calls.filter(c => c.path === path).length;
  const reads = () => ({
    ozon: count('/v3/posting/fbs/get'),
    assortment: count('/api/remap/1.2/entity/assortment'),
  });
  const preview = async (day = supply) => ok(await f.call('preview', { supply: day }));
  let initial;

  await t.test('72 отправления двух товаров: 72 чтения Ozon и один поиск товаров', async st => {
    for (let i = 0; i < 72; i++) await f.add(`perf-${String(i).padStart(3, '0')}`, { marked: i % 2 === 0 });
    const shipped = f.db.prepare('SELECT * FROM oz_ship ORDER BY posting').all();
    const marks = f.db.prepare('SELECT * FROM mark ORDER BY orderId').all();
    calls.length = 0;
    latency = 40;
    const started = performance.now();
    try { initial = await preview(); } finally { latency = 0; }
    st.diagnostic(`72 отправления, задержка каждого ответа 40 мс: ${Math.round(performance.now() - started)} мс; чтения ${JSON.stringify(reads())}`);
    assert.equal(initial.postings, 72);
    assert.equal(initial.units, 72);
    assert.equal(initial.excluded.length, 0);
    assert.deepEqual(reads(), { ozon: 72, assortment: 1 });
    assert.equal(new Set(calls.filter(c => c.path === '/v3/posting/fbs/get').map(c => c.posting)).size, 72);
    assert.deepEqual(f.db.prepare('SELECT * FROM oz_ship ORDER BY posting').all(), shipped);
    assert.deepEqual(f.db.prepare('SELECT * FROM mark ORDER BY orderId').all(), marks);
    assert.equal(f.db.prepare('SELECT count(*) n FROM oz_batch').get().n, 0);
    assert.equal(f.writes.length, 0);
  });

  await t.test('повторный предпросмотр и подтверждение заново проверяют отмену', async () => {
    f.postings.get('perf-000').status = 'cancelled';
    calls.length = 0;
    const changed = await preview();
    assert.equal(changed.postings, 71);
    assert.equal(changed.excluded.length, 1);
    assert.equal(changed.excluded[0].posting, 'perf-000');
    assert.deepEqual(reads(), { ozon: 72, assortment: 1 });
    calls.length = 0;
    assert.equal((await f.call('confirm', { previewId: initial.id })).status, 409);
    assert.deepEqual(reads(), { ozon: 72, assortment: 1 });
    assert.equal(f.db.prepare('SELECT count(*) n FROM oz_batch').get().n, 0);
    assert.equal(f.writes.length, 0);
    f.postings.get('perf-000').status = 'awaiting_deliver';
  });

  await t.test('подтверждение читает свежие данные, сохраняя состав без позднего отправления', async () => {
    await f.add('perf-later');
    calls.length = 0;
    const batch = ok(await f.call('confirm', { previewId: initial.id }));
    assert.deepEqual(batch.snapshot, initial.snapshot);
    assert.equal(batch.postings, 72);
    assert.equal(batch.snapshot.some(r => r.posting === 'perf-later'), false);
    assert.deepEqual(reads(), { ozon: 72, assortment: 1 });
    assert.equal(calls.some(c => c.posting === 'perf-later'), false);
    assert.equal(f.db.prepare('SELECT count(*) n FROM oz_batch_member').get().n, 72);
    assert.equal(f.writes.length, 0);
    const next = await preview();
    assert.deepEqual(next.snapshot.map(r => r.posting), ['perf-later']);
  });

  await t.test('потеря подтверждения маркировки после предпросмотра блокирует партию', async () => {
    const day = 'oz:2026-10-16';
    await f.add('perf-marking', { supply: day });
    const p = await preview(day);
    f.db.prepare('UPDATE mark SET wbAt=NULL WHERE orderId=?').run('perf-marking');
    calls.length = 0;
    assert.equal((await f.call('confirm', { previewId: p.id })).status, 409);
    assert.deepEqual(reads(), { ozon: 1, assortment: 1 });
    assert.equal(f.db.prepare('SELECT count(*) n FROM oz_batch_member WHERE posting=?').get('perf-marking').n, 0);
    assert.equal(f.writes.length, 0);
  });

  await t.test('товарный справочник не кэшируется между предпросмотром и подтверждением', async () => {
    const day = 'oz:2026-10-17';
    await f.add('perf-catalog', { supply: day });
    const p = await preview(day);
    f.controls.missingGood = true;
    calls.length = 0;
    try {
      assert.equal((await f.call('confirm', { previewId: p.id })).status, 409);
      assert.deepEqual(reads(), { ozon: 1, assortment: 1 });
      assert.equal(f.db.prepare('SELECT count(*) n FROM oz_batch_member WHERE posting=?').get('perf-catalog').n, 0);
      assert.equal(f.writes.length, 0);
    } finally { f.controls.missingGood = false; }
  });
});
