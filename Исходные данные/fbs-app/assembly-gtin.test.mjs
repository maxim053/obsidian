import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';
import { withNewOrders, bindNewResource } from './new-order-runtime.mjs';

test('Сборка WB и Ozon: отдельный GTIN ЧЗ связан со штрихкодом задания', async t => {
  const f = await batchFixture();
  t.after(() => f.close());
  process.env.WB_TOKEN_1 = 'isolated';
  f.manifest.accounts.push({ id: '1', platform: 'wb' });
  writeFileSync(f.activation, JSON.stringify(f.manifest));
  const sku = '2048073564799', gtin = '04627130338894';
  const upstream = globalThis.fetch;
  let goods = [], unavailable = false;
  const orders = Array.from({ length: 12 }, (_, n) => ({ id: 910000 + n,
    createdAt: new Date().toISOString(), skus: [sku] }));
  const good = (id, codes) => ({ id, meta: { type: 'variant' },
    barcodes: codes.map(code => ({ ean13: code })), product: { trackingType: 'LP_CLOTHES' } });
  globalThis.fetch = async (url, options) => {
    const u = new URL(url);
    const reply = value => new Response(JSON.stringify(value));
    if (u.hostname.includes('wildberries')) {
      if (u.pathname === '/api/v3/orders/new') return reply({ orders });
      if (u.pathname === '/api/v3/orders/status') return reply({ orders: orders.map(o => ({
        id: o.id, supplierStatus: 'new', wbStatus: 'waiting' })) });
    }
    if (u.hostname === 'api.moysklad.ru' && u.pathname.endsWith('/entity/assortment')) {
      if (unavailable) throw new Error('Учебная недоступность справочника');
      return reply({ rows: goods });
    }
    return upstream(url, options);
  };
  await f.server.runAs('1', () => withNewOrders({ account: '1', platform: 'wb', ids: orders.map(o => String(o.id)) },
    () => bindNewResource('wb.supply', 'WB-GI-GTIN')));
  let n = 0;
  for (const platform of ['wb', 'oz']) {
    for (const scenario of ['связанный GTIN', 'чужой GTIN', 'подменённый sku', 'неоднозначный штрихкод', 'неоднозначный GTIN', 'нет товара', 'нет справочника', 'прямое совпадение']) {
      await t.test(`${platform}: ${scenario}`, async () => {
        const serial = String(++n).padStart(13, '0');
        const codeGtin = scenario === 'прямое совпадение' ? sku.padStart(14, '0') : gtin;
        const scan = '01' + codeGtin + '21' + serial + '\x1d91ABCD\x1d92TEST';
        goods = [good('right', [sku, gtin])];
        unavailable = scenario === 'нет справочника';
        if (scenario === 'чужой GTIN') goods = [good('right', [sku]), good('wrong', [gtin])];
        if (scenario === 'неоднозначный штрихкод') goods.push(good('duplicate', [sku]));
        if (scenario === 'неоднозначный GTIN') goods.push(good('duplicate', [gtin]));
        if (scenario === 'нет товара' || scenario === 'прямое совпадение') goods = [];
        let orderId = orders[n % orders.length].id, supply = 'WB-GI-GTIN';
        let cookie = f.cookie.replace('fbs_acc=oz', 'fbs_acc=1');
        if (platform === 'oz') {
          orderId = `gtin-${n}`; supply = 'oz:2026-10-15'; cookie = f.cookie;
          await f.add(orderId, { marked: false, status: 'awaiting_packaging' });
          f.postings.get(orderId).products[0].sku = 10;
          f.db.prepare('DELETE FROM oz_ship WHERE posting=?').run(orderId);
        }
        const r = await f.request('/assembly/ki', { supply, orderId,
          sku: scenario === 'подменённый sku' ? '1234567890123' : sku, ki: scan }, cookie);
        const accepted = ['связанный GTIN', 'прямое совпадение'].includes(scenario);
        assert.equal(r.status, accepted ? 200 : unavailable ? 502 : 400, JSON.stringify(r.body));
        const row = f.db.prepare('SELECT scan FROM mark WHERE src=? AND orderId=?').get(platform, String(orderId));
        const done = f.db.prepare('SELECT count(*) n FROM done WHERE key=?').get(`${platform}:${orderId}`).n;
        assert.equal(row?.scan, accepted ? scan : undefined);
        assert.equal(done, accepted ? 1 : 0);
        if (accepted) assert.equal((await f.request('/assembly/ki', { supply, orderId, sku, ki: scan }, cookie)).status, 409);
      });
    }
  }
});
