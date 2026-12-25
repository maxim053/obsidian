import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('Ozon: неоднозначный баркод исключает только затронутые отправления и не выбирает товар по порядку', async t => {
  const f = await batchFixture(); t.after(() => f.close());
  await f.add('ambiguous', { marked: false, quantity: 2 });
  await f.add('independent', { marked: true, quantity: 2 });
  let reversed = false, conflict = true;
  const upstream = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (new URL(url).pathname === '/api/remap/1.2/entity/assortment') {
      const good = (id, code, trackingType) => ({ id, name: 'Учебный товар', trackingType,
        meta: { type: 'variant', href: 'https://api.moysklad.ru/api/remap/1.2/entity/variant/' + id },
        barcodes: [{ ean13: code }, { ean13: code.padStart(14, '0') }] });
      const rows = [good('bag-a', '1234567890123', 'NOT_TRACKED'),
        ...Array.from({ length: 99 }, () => good('shirt', '2048073564799', 'LP_CLOTHES'))];
      if (conflict) rows.push(good('bag-b', '1234567890123', 'NOT_TRACKED'));
      if (reversed) rows.reverse();
      const u = new URL(url), offset = Number(u.searchParams.get('offset') ?? 0), limit = Number(u.searchParams.get('limit'));
      return new Response(JSON.stringify({ rows: rows.slice(offset, offset + limit), meta: { size: rows.length } }), { headers: { 'content-type': 'application/json' } });
    }
    return upstream(url, opts);
  };
  let preview;
  for (const reverse of [false, true]) {
    reversed = reverse;
    const r = await f.call('preview', { supply: 'oz:2026-10-15' });
    assert.equal(r.status, 200, JSON.stringify(r.body)); preview = r.body;
    assert.equal(preview.postings, 1); assert.equal(preview.units, 2);
    assert.deepEqual(preview.snapshot.map(r => r.posting), ['independent']);
    assert.ok(preview.snapshot[0].units.every(u => u.goodId === 'shirt'));
    assert.deepEqual(preview.excluded.map(r => r.posting), ['ambiguous']);
    assert.match(preview.excluded[0].reason, /Неоднозначный штрихкод.*1234567890123/);
    assert.equal(f.writes.length, 0);
  }
  const confirmed = await f.call('confirm', { previewId: preview.id });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  const shipped = await f.call('demand', { batchId: confirmed.body.id });
  assert.equal(shipped.status, 200, JSON.stringify(shipped.body));
  const document = [...f.documents.values()].find(d => d.kind === 'demand');
  assert.equal(document.positions.length, 1); assert.equal(document.positions[0].quantity, 2);
  assert.ok(document.positions[0].assortment.meta.href.endsWith('/shirt'));
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.db.prepare('SELECT posting FROM oz_batch_member').all().map(r => r.posting), ['independent']);

  conflict = false;
  const available = await f.call('preview', { supply: 'oz:2026-10-15' });
  assert.equal(available.status, 200); assert.equal(available.body.units, 2);
  assert.equal(available.body.snapshot[0].units[0].goodId, 'bag-a');
  conflict = true;
  const stale = await f.call('confirm', { previewId: available.body.id });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(f.writes.length, 1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM oz_batch_member').get().n, 1);
});
