import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('Ozon: общий каталог партии читается полностью и заново перед подтверждением', async t => {
  const f = await batchFixture();
  t.after(() => f.close());
  const supply = 'oz:2026-10-15';
  const samples = new Map(), catalogReads = [];
  let changedLastGood = false;
  for (let i = 0; i < 72; i++) {
    const posting = `catalog-${String(i).padStart(2, '0')}`;
    const p = await f.add(posting, { marked: false });
    const sku = 1000 + i, barcode = String(2000000000000 + i);
    p.products[0].sku = sku;
    f.db.prepare('UPDATE oz_ship SET items=? WHERE posting=?').run(JSON.stringify([
      { product_id: sku, quantity: 1, offer_id: `АРТ-${sku}`, name: `Товар ${sku}` },
    ]), posting);
    samples.set(sku, barcode);
  }
  const fixtureFetch = globalThis.fetch;
  const reply = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url), body = options.body ? JSON.parse(options.body) : null;
    if (u.pathname === '/v3/product/info/list') {
      return reply({ items: body.sku.map(sku => ({ sku, barcodes: [samples.get(sku)] })) });
    }
    if (u.pathname === '/api/remap/1.2/entity/assortment') {
      const barcodes = u.searchParams.get('filter').split(';').map(value => value.slice('barcode='.length));
      const rows = barcodes.flatMap(barcode => [0, 1].map(() => {
        const changed = changedLastGood && barcode === samples.get(1071);
        const id = `good-${barcode}${changed ? '-changed' : ''}`;
        return { id, name: `Товар ${barcode}`, trackingType: 'NOT_TRACKED',
          meta: { type: 'variant', href: `https://api.moysklad.ru/api/remap/1.2/entity/variant/${id}` },
          barcodes: [{ ean13: barcode }] };
      }));
      const limit = Number(u.searchParams.get('limit')), offset = Number(u.searchParams.get('offset') ?? 0);
      catalogReads.push({ barcodes: barcodes.length, offset, total: rows.length });
      return reply({ meta: { size: rows.length }, rows: rows.slice(offset, offset + limit) });
    }
    return fixtureFetch(url, options);
  };
  const checkPages = () => assert.deepEqual(catalogReads, [
    { barcodes: 72, offset: 0, total: 144 }, { barcodes: 72, offset: 100, total: 144 },
  ]);
  let preview;

  await t.test('144 строки с повторами тех же товаров по 72 баркодам не обрезают состав партии', async () => {
    const r = await f.call('preview', { supply });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    preview = r.body;
    assert.equal(preview.postings, 72);
    assert.equal(preview.units, 72);
    assert.deepEqual(preview.excluded, []);
    const last = preview.snapshot.find(row => row.posting === 'catalog-71');
    assert.equal(last.units[0].goodId, `good-${samples.get(1071)}`);
    checkPages();
    assert.equal(f.db.prepare('SELECT count(*) n FROM oz_batch').get().n, 0);
    assert.equal(f.writes.length, 0);
  });

  await t.test('изменение товара на второй странице блокирует подтверждение старого состава', async () => {
    changedLastGood = true;
    catalogReads.length = 0;
    const r = await f.call('confirm', { previewId: preview.id });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    checkPages();
    assert.equal(f.db.prepare('SELECT count(*) n FROM oz_batch').get().n, 0);
    assert.equal(f.db.prepare('SELECT count(*) n FROM oz_batch_member').get().n, 0);
    assert.equal(f.writes.length, 0);
  });

  await t.test('полная свежая карта подтверждает все 72 отправления без внешних записей', async () => {
    changedLastGood = false;
    catalogReads.length = 0;
    const r = await f.call('confirm', { previewId: preview.id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.postings, 72);
    assert.deepEqual(r.body.snapshot, preview.snapshot);
    checkPages();
    assert.equal(f.db.prepare('SELECT count(*) n FROM oz_batch_member').get().n, 72);
    assert.equal(f.writes.length, 0);
  });
});
