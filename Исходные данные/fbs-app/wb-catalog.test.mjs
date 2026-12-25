import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';
import { withNewOrders, bindNewResource } from './new-order-runtime.mjs';

test('WB: полный состав ячеек и неизвестная маркировка', async t => {
  const f = await batchFixture(); t.after(() => f.close());
  process.env.WB_TOKEN_1 = 'synthetic-wb';
  f.manifest.accounts.push({ id: '1', platform: 'wb' });
  writeFileSync(f.activation, JSON.stringify(f.manifest));
  const cookie = f.cookie.replace('fbs_acc=oz', 'fbs_acc=1');
  const createdAt = new Date().toISOString(), barcode = '1234567890123';
  let supply, rows, offsets;
  const downstream = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url), path = u.pathname.replace('/api/remap/1.2', '');
    const reply = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
    if (u.hostname === 'marketplace-api.wildberries.ru') {
      if (path === '/api/v3/supplies') return reply({ supplies: [supply], next: 0 });
      if (path === '/api/v3/orders/new' || path === '/api/v3/orders') return reply({ orders: [{ id: 999001, createdAt, skus: [barcode], supplyId: supply.id }], next: 0 });
      if (path === '/api/v3/orders/status') return reply({ orders: [{ id: 999001, supplierStatus: 'new', wbStatus: 'waiting' }] });
    }
    if (u.hostname === 'api.moysklad.ru') {
      if (path === '/entity/demand') return reply({ rows: [{ id: supply.id, name: supply.name }] });
      if (path === `/entity/demand/${supply.id}/positions`) {
        const offset = Number(u.searchParams.get('offset') ?? 0); offsets.push(offset);
        return reply({ rows: rows.slice(offset, offset + 1000), meta: { size: rows.length } });
      }
    }
    return downstream(url, options);
  };
  async function load(name, positions) {
    supply = { id: name, name, createdAt, done: false }; rows = positions; offsets = [];
    await f.server.runAs('1', () => withNewOrders({ account: '1', platform: 'wb', ids: ['999001'] }, () => bindNewResource('wb.supply', name)));
    const r = await f.request('/assembly', undefined, cookie);
    assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body;
  }
  const position = (id, trackingType, code = barcode) => ({ id, quantity: 1, slot: { name: 'A-001' },
    assortment: { name: 'Учебный товар', barcodes: [{ ean13: code }], product: { trackingType } } });
  await t.test('неизвестный признак не даёт разрешение массовой сборки', async () => {
    const data = await load('WB-UNKNOWN', [position('p1', undefined)]);
    assert.equal(data.orders[0].marked, null);
  });
  await t.test('известные маркированные и немаркированные товары различаются', async () => {
    for (const [tracking, expected] of [['NOT_TRACKED', false], ['LP_CLOTHES', true]]) {
      const data = await load(`WB-${tracking}`, [position('p1', tracking)]);
      assert.equal(data.orders[0].marked, expected);
    }
  });
  await t.test('позиция после первой тысячи приходит в ленту с ячейкой', async () => {
    const filler = Array.from({ length: 1000 }, (_, i) => position(`other-${i}`, 'NOT_TRACKED', `000000000${String(i).padStart(4, '0')}`));
    const data = await load('WB-PAGED', [...filler, position('last', 'LP_CLOTHES')]);
    assert.deepEqual(offsets, [0, 1000]);
    assert.equal(data.orders[0].slot, 'A-001'); assert.equal(data.orders[0].marked, true);
    assert.equal(data.withSlot, 1);
  });
});
