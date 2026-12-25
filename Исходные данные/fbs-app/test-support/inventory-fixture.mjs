// Изолированный сервер с синтетическим МойСкладом. Ни .env, ни рабочая база не читаются.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { NEW_ORDER_ACTIONS } from '../new-order-runtime.mjs';

export async function inventoryFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'fbs-inventory-'));
  const before = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^(FBS_|WB_|MS_|OZON_|DATA_DIR|APP_PIN|SESSION_SECRET)/.test(key)) delete process.env[key];
  process.env.SESSION_SECRET = 'isolated-warehouse-test';
  process.env.DATA_DIR = dir;
  process.env.APP_PIN_LEAD = 'inventory-test-only';
  process.env.WB_TOKEN_1 = 'test-only'; process.env.WB_TOKEN_2 = 'test-only';
  process.env.MS_TOKEN = 'test-only';
  const stateDir = join(dir, 'admission'); mkdirSync(stateDir, { mode: 0o700 });
  const activation = join(dir, 'activation.json'), notBefore = new Date(Date.now() - 60000).toISOString();
  const manifest = { version: 2, enabled: true, activationId: 'synthetic-warehouse-http', notBefore,
    warehouseEnabled: true, orderAdmission: 'pending-any-age', accounts: [{ id: '1', platform: 'wb' }, { id: '2', platform: 'wb' }], actions: [...NEW_ORDER_ACTIONS] };
  writeFileSync(activation, JSON.stringify(manifest), { mode: 0o600 });
  Object.assign(process.env, { FBS_ACTIVATION_FILE: activation, FBS_ADMISSION_STATE_DIR: stateDir,
    FBS_NEW_ORDER_NOT_BEFORE: notBefore, MS_WRITE: '1', FBS_WORKERS_ENABLED: '0' });
  const stores = ['10000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000004'];
  const good = { id: 'good-1', name: 'Рубашка для проверки (XL)', meta: { type: 'variant' },
    barcodes: [{ ean13: '2048073564799' }, { gtin: '04620458610871' }],
    product: { trackingType: 'LP_CLOTHES' }, buyPrice: { value: 50000 } };
  const state = { docs: [], writes: [], attempts: [], stocks: [2, 1], goods: [good],
    loseEnterResponse: false, failEnterBeforeCreate: false, delay: 0 };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return realFetch(url, opts);
    if (u.hostname !== 'api.moysklad.ru') throw new Error('Unexpected external request blocked: ' + u.hostname);
    if (state.delay) await new Promise(r => setTimeout(r, state.delay));
    const path = u.pathname.replace('/api/remap/1.2', '');
    const json = x => new Response(JSON.stringify(x), { headers: { 'content-type': 'application/json' } });
    if (path === '/entity/assortment') return json({ rows: state.goods });
    const store = /^\/entity\/store\/([^/]+)\/slots$/.exec(path)?.[1];
    if (store) return json({ rows: [{ id: `slot-${stores.indexOf(store)}`, name: 'A-111' }, { id: `extra-${stores.indexOf(store)}`, name: 'B-222' }] });
    if (path === '/report/stock/byslot/current') {
      const i = stores.indexOf(u.searchParams.get('filter').slice('storeId='.length));
      return json([{ assortmentId: good.id, slotId: `slot-${i}`, stock: state.stocks[i] },
        { assortmentId: 'unrelated-product', slotId: `slot-${i}`, stock: 100 }]);
    }
    if (path.startsWith('/entity/customentity/')) return json({ rows: [{ meta: { type: 'customentity', href: 'https://test.invalid/employee' } }] });
    if (path === '/context/employee') return json({ id: 'test-employee' });
    const docPath = /^\/entity\/(loss|enter|move)\/([^/]+)(?:\/(positions))?$/.exec(path);
    if (docPath) {
      const doc = state.docs.find(d => d.id === docPath[2]);
      if (!doc) return new Response('{}', { status: 404 });
      if (docPath[3] && opts.method === 'POST') { doc.positions.push(...JSON.parse(opts.body)); return json(JSON.parse(opts.body)); }
      const expanded = doc.positions.map(p => ({ ...p, assortment: { ...p.assortment, id: p.assortment.meta.href.split('/').at(-1) },
        ...(p.sourceSlot && { sourceSlot: { ...p.sourceSlot, name: 'A-111' } }),
        ...(p.targetSlot && { targetSlot: { ...p.targetSlot, name: 'B-222' } }),
        ...(p.slot && { slot: { ...p.slot, name: 'B-222' } }) }));
      return json(docPath[3] ? { rows: expanded } : doc);
    }
    if (/^\/entity\/(loss|enter|move)$/.test(path)) {
      const type = path.split('/').at(-1);
      if ((opts.method || 'GET') === 'GET') {
        const filter = u.searchParams.get('filter') || '';
        return json({ rows: state.docs.filter(d => d.type === type && (filter.startsWith('id=')
          ? d.id === filter.slice(3) : d.externalCode === filter.slice('externalCode='.length))) });
      }
      state.attempts.push(type);
      if (type === 'enter' && state.failEnterBeforeCreate) {
        state.failEnterBeforeCreate = false; throw new Error('имитация обрыва до создания прихода');
      }
      const doc = { ...JSON.parse(opts.body), id: `doc-${state.docs.length + 1}`, type };
      state.docs.push(doc); state.writes.push(doc);
      if (type === 'enter' && state.loseEnterResponse) { state.loseEnterResponse = false; throw new Error('simulated lost response'); }
      return json(doc);
    }
    throw new Error('Unexpected external request blocked: ' + path);
  };
  const { handler, closeDb } = await import('../server.mjs');
  const server = createServer((req, res) => {
    handler(req, res).catch(e => {
      res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: e.message }));
    });
  });
  const BAD_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
  const heldPorts = [];
  try {
    for (;;) {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      const { port } = server.address();
      if (!BAD_PORTS.has(port)) break;
      await new Promise(r => server.close(r));
      const blocker = createServer();
      await new Promise(r => blocker.listen(port, '127.0.0.1', r)).catch(() => {});
      heldPorts.push(blocker);
    }
  } finally {
    await Promise.all(heldPorts.map(b => new Promise(r => b.close(r))));
  }
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, body, cookie = '') {
    const response = await realFetch(base + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0], body: text ? JSON.parse(text) : null };
  }
  return { base, request, state, dir, async close() {
    server.closeAllConnections(); await new Promise(r => server.close(r)); await closeDb();
    globalThis.fetch = realFetch;
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before); await rm(dir, { recursive: true, force: true });
  } };
}
