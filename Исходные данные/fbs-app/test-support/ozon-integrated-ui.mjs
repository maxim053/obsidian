// Local audit only: real app handlers, temporary SQLite, fail-closed provider simulator.
// Never loads .env. Provider state is persisted beside the temporary app databases.
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { batchFixture } from './ozon-batch-fixture.mjs';
import { withNewOrders, bindNewResource } from '../new-order-runtime.mjs';

const restoreDir = process.env.OZ_AUDIT_DIR;
const restored = restoreDir && existsSync(join(restoreDir, 'provider.json'))
  ? JSON.parse(readFileSync(join(restoreDir, 'provider.json'))) : null;
const f = await batchFixture({ directory: restoreDir, restored });
process.env.FBS_WORKERS_ENABLED = '1';
process.env.WB_TOKEN_1 = 'isolated-wb'; process.env.WB_WRITE = '1';
f.manifest.accounts.push({ id: '1', platform: 'wb' });
f.manifest.warehouseEnabled = process.env.OZ_AUDIT_WAREHOUSE === '1';
writeFileSync(f.activation, JSON.stringify(f.manifest));
const events = restored?.events ?? [], customer = new Map(restored?.customer ?? []);
let wbAssigned = false;
const wbCreatedAt = new Date(Date.parse(f.manifest.notBefore) + 1000).toISOString();
const base = 'https://api.moysklad.ru/api/remap/1.2/entity/';
const specs = [
  { sku: 10, barcode: '2048073564799', good: 'shirt', marked: true,
    article: 'OZ-РУБАШКА-ОЧЕНЬ-ДЛИННЫЙ-АРТИКУЛ-ДЛЯ-ПРОВЕРКИ/синий/48', name: 'Название из Ozon: рубашка женская с очень длинным названием для проверки экрана телефона' },
  { sku: 20, barcode: '1234567890123', good: 'bag', marked: false, article: 'OZ-РЮКЗАК/чёрный/единый', name: 'Название из Ozon: рюкзак городской' },
  { sku: 30, barcode: '2048073564799', good: 'shirt', marked: true, article: 'ДРУГОЙ-АРТИКУЛ/красный/50', name: 'Другое название из Ozon: та же складская модификация' },
];
const reply = x => new Response(JSON.stringify(x), { headers: { 'content-type': 'application/json' } });
const product = (sku, quantity = 1) => { const s = specs.find(x => x.sku === sku); return { sku, quantity, offer_id: s.article, name: s.name, price: '120' }; };
async function pending(number, products) {
  await f.add(number, { marked: false });
  f.db.prepare('DELETE FROM oz_ship WHERE posting=?').run(number);
  const p = f.postings.get(number); p.status = 'awaiting_packaging'; p.products = products;
  p.scanit = 'ii00000010047';
  customer.set(number, { id: `customer-${number}`, name: number, applicable: true,
    meta: { href: base + `customerorder/customer-${number}` },
    organization: { meta: { href: base + 'organization/10000000-0000-4000-8000-000000000003' } },
    agent: { meta: { href: base + 'counterparty/10000000-0000-4000-8000-000000000006' } } });
}
if (!restored) {
  await pending('AUDIT-001', [product(10), product(20)]);
  await pending('AUDIT-002', [product(30)]);
  await f.request('/users', { create: true, login: 'second', name: 'Второй старший', password: 'isolated-second', role: 'lead' });
}
const downstream = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(url), path = u.pathname.replace('/api/remap/1.2', ''), method = options.method ?? 'GET';
  const body = options.body ? JSON.parse(options.body) : null;
  events.push({ host: u.hostname, path, method, body });
  if (u.hostname === 'documents-s3.ozon.ru') {
    const child = f.postings.get(decodeURIComponent(u.pathname.slice(1, -4)));
    return new Response(readFileSync(new URL(`./ozon-labels/${child?.labelFormat ?? 'single-0047'}.pdf`, import.meta.url)), { headers: { 'content-type': 'application/pdf' } });
  }
  if (u.hostname === 'api-seller.ozon.ru') {
    const p = f.postings.get(body?.posting_number);
    if (path === '/v3/product/info/list') return reply({ items: specs.map(s => ({ sku: s.sku, barcodes: [s.barcode] })) });
    if (path === '/v6/fbs/posting/product/exemplar/create-or-get') return reply({ products: p.products.map(x => ({ product_id: x.sku,
      is_mandatory_mark_needed: specs.find(s => s.sku === x.sku).marked,
      exemplars: Array.from({ length: x.quantity }, (_, i) => ({ exemplar_id: x.sku * 100 + i + 1 })) })) });
    if (path === '/v6/fbs/posting/product/exemplar/set') return reply({});
    if (path === '/v5/fbs/posting/product/exemplar/status') return reply({ status: 'ship_available' });
    if (path === '/v4/posting/fbs/ship') { p.status = 'awaiting_deliver'; persist(); return reply({ result: [p.posting_number] }); }
    if (path === '/v3/posting/fbs/package-label/create') {
      return reply({ result: { tasks: [{ task_id: body.posting_numbers[0], task_type: 'big_label' }] } });
    }
    if (path === '/v2/posting/fbs/package-label/get') {
      return reply({ result: { status: 'completed', file_url: `https://documents-s3.ozon.ru/${encodeURIComponent(body.task_id)}.pdf`, unprinted_postings: [] } });
    }
  }
  if (u.hostname === 'api.moysklad.ru') {
    if (path === '/entity/demand' && method === 'GET' && !u.searchParams.get('filter')?.startsWith('externalCode=')) return reply({ rows: [{ id: 'wb-readonly-demand', name: 'Проверка WB' }] });
    if (path === '/entity/demand/wb-readonly-demand/positions') return reply({ rows: [{ quantity: 1, slot: { name: 'B-202' }, assortment: {
      name: 'Рюкзак WB', barcodes: [{ ean13: '1234567890123' }], trackingType: 'NOT_TRACKED' } }] });
    if (path === '/report/stock/byslot/current') return reply([{ assortmentId: 'shirt', stock: 100, slotId: 'slot-a' }, { assortmentId: 'bag', stock: 100, slotId: 'slot-b' }]);
    if (/\/entity\/store\/[^/]+\/slots/.test(path)) return reply({ rows: [{ id: 'slot-a', name: 'A-101' }, { id: 'slot-b', name: 'B-202' }] });
    if (path === '/entity/customerorder') {
      if (method === 'POST') {
        const updated = body.map(x => { const c = [...customer.values()].find(c => c.id === (x.id ?? x.meta?.href?.split('/').at(-1)));
          if (!c) throw Error('Unknown isolated customer order'); Object.assign(c, x); return c; });
        persist(); return reply(updated);
      }
      return reply({ rows: [...customer.values()].filter(c => !u.searchParams.get('filter') || u.searchParams.get('filter').includes(`name=${c.name}`)) });
    }
    if (path.startsWith('/entity/customerorder/')) return reply([...customer.values()].find(c => c.id === path.split('/').at(-1)));
  }
  if (u.hostname.includes('wildberries.ru')) {
    if (path === '/api/v3/supplies') return reply({ supplies: [{ id: 'WB-AUDIT', name: 'Проверка WB', createdAt: new Date().toISOString(), done: false }], next: 0 });
    if (path === '/api/v3/orders') return reply({ orders: [{ id: 9001, supplyId: 'WB-AUDIT', article: 'WB-АРТИКУЛ', skus: ['1234567890123'], createdAt: wbCreatedAt }], next: 0 });
    if (path === '/api/v3/orders/status') return reply({ orders: [{ id: 9001, supplierStatus: wbAssigned ? 'confirm' : 'new', wbStatus: 'waiting' }] });
    if (path === '/api/marketplace/v3/supplies/WB-AUDIT/order-ids') return reply({ orderIds: [9001] });
    if (path === '/api/v3/orders/new') return reply({ orders: [{ id: 9001, article: 'WB-АРТИКУЛ', skus: ['1234567890123'], createdAt: wbCreatedAt }] });
    if (path.startsWith('/api/v3/orders/stickers')) return reply({ stickers: [{ orderId: 9001, partA: '123', partB: '0047', barcode: 'wb-isolated', file: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==' }] });
  }
  const result = await downstream(url, options); persist(); return result;
};
await f.server.runAs('1', () => withNewOrders({ account: '1', platform: 'wb', ids: ['9001'] }, async () => {
  bindNewResource('wb.supply', 'WB-AUDIT', ['9001']);
}));
wbAssigned = true;
function persist() { writeFileSync(join(f.dir, 'provider.json'), JSON.stringify({ ...f.save(), events, customer: [...customer] })); }
persist();
const http = createServer(async (req, res) => {
  try {
    if (req.url === '/__audit/state') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ directory: f.dir, events, documents: [...f.documents.values()], customers: [...customer.values()],
        ships: f.db.prepare('SELECT * FROM oz_ship').all(), marks: f.db.prepare('SELECT orderId,sku,ki,wbAt FROM mark').all(),
        batches: f.db.prepare('SELECT * FROM oz_batch').all(), members: f.db.prepare('SELECT * FROM oz_batch_member').all(),
        operations: f.db.prepare('SELECT * FROM oz_batch_operation').all(), labels: f.db.prepare('SELECT posting,child,pages,active FROM oz_label_document').all(),
        reserves: f.db.prepare('SELECT * FROM reserve_pending_v2').all() }));
    }
    if (req.url === '/__audit/next' && req.method === 'POST') { await pending('AUDIT-003', [product(10)]); persist(); res.end('{}'); return; }
    if (req.url === '/__audit/plain' && req.method === 'POST') { await pending('AUDIT-004', [product(20)]); persist(); res.end('{}'); return; }
    if (req.url === '/__audit/labels-ready' && req.method === 'POST') {
      // Simulates provider's 45 second wait without altering a frozen batch.
      f.db.prepare('UPDATE oz_ship SET at=? WHERE demandAt IS NULL AND NOT EXISTS (SELECT 1 FROM oz_batch_member m WHERE m.posting=oz_ship.posting)').run(Date.now() - 60000);
      res.end('{}'); return;
    }
    if (req.url === '/__audit/lose-retire' && req.method === 'POST') { f.controls.lose = 'retireorder'; res.end('{}'); return; }
    if (req.url === '/__audit/unknown-label' && req.method === 'POST') {
      Object.assign(f.postings.get('AUDIT-004'), { scanit: null, labelFormat: 'unknown-format' }); persist(); res.end('{}'); return;
    }
    if (req.url === '/__audit/normal-label' && req.method === 'POST') {
      Object.assign(f.postings.get('AUDIT-004'), { scanit: 'ii00000010047', labelFormat: 'single-0047' }); persist(); res.end('{}'); return;
    }
    if (req.url === '/__audit/stop' && req.method === 'POST') { persist(); res.end('{}'); return setTimeout(stop, 100); }
    // Real authentication/cookies: two sessions must use two distinct accounts.
    await f.server.handler(req, res); persist();
  } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: e.message })); }
});
async function stop() { persist(); http.close(); f.server.stopBackgroundProcessing(); await f.close({ remove: false }); process.exit(0); }
const port = Number(process.env.OZ_AUDIT_PORT ?? 18769);
http.listen(port, '127.0.0.1', () => console.log(`Isolated integrated audit http://127.0.0.1:${port} directory=${f.dir}`));
process.on('SIGTERM', stop);
