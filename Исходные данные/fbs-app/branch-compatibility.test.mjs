import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('combined branches: Ozon batch withdrawal accepts provider-normalized assortment links without duplicate writes', async t => {
  const f = await batchFixture(); t.after(() => f.close());
  f.manifest.warehouseEnabled = true;
  writeFileSync(f.activation, JSON.stringify(f.manifest));
  await f.add('combined-expanded-links');
  const downstream = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const response = await downstream(url, options);
    if (new URL(url).pathname === '/api/remap/1.2/entity/assortment') {
      const data = await response.json();
      for (const row of data.rows) row.meta.href += '?expand=product';
      return new Response(JSON.stringify(data));
    }
    return response;
  };
  const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  const preview = ok(await f.call('preview', { supply: 'oz:2026-10-15' }));
  const batch = ok(await f.call('confirm', { previewId: preview.id }));
  const [demand, warehouse] = await Promise.all([
    f.call('demand', { batchId: batch.id }), f.request('/task/list'),
  ]);
  ok(demand); ok(warehouse);
  f.controls.beforeWrite = doc => {
    assert.equal(doc.kind, 'retireorder');
    assert.ok(doc.positions.every(p => p.assortment.meta.href.includes('?expand=product')));
    for (const position of doc.positions) position.assortment.meta.href = position.assortment.meta.href.split('?')[0];
  };
  const retired = ok(await f.call('retire', { batchId: batch.id }));
  assert.equal(retired.retire.state, 'confirmed');
  const count = f.writes.length;
  ok(await f.call('retire', { batchId: batch.id }));
  assert.equal(f.writes.length, count);
  assert.equal(f.documents.size, 2);
  const doc = f.documents.get(retired.retire.documentId);
  doc.positions[0].assortment.meta.href += '-wrong-product';
  assert.equal((await f.call('retire', { batchId: batch.id })).status, 409);
  assert.equal(f.writes.length, count, 'a genuinely different product still stops reconciliation');
});
