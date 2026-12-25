import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { NEW_ORDER_ACTIONS, withNewOrders } from '../new-order-runtime.mjs';

export async function batchFixture({ directory, restored } = {}) {
  const dir = directory ?? mkdtempSync(join(tmpdir(), 'oz-batches-'));
  const now = Date.now(), cutoff = restored?.cutoff ?? new Date(now - 60_000).toISOString();
  const state = join(dir, 'state'); mkdirSync(state, { recursive: true, mode: 0o700 });
  const activation = join(dir, 'activation.json');
  const manifest = { version: 2, enabled: true, activationId: 'isolated-oz-batches', notBefore: cutoff,
    orderAdmission: 'pending-any-age', accounts: [{ id: 'oz', platform: 'oz' }], actions: [...NEW_ORDER_ACTIONS] };
  writeFileSync(activation, JSON.stringify(manifest), { mode: 0o600 });
  const before = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(FBS_|WB_|OZON_|MS_|DATA_DIR|APP_PIN|SESSION_SECRET)/.test(k)) delete process.env[k];
  Object.assign(process.env, { DATA_DIR: join(dir, 'data'), APP_PIN_LEAD: 'isolated-password', SESSION_SECRET: 'isolated-session',
    OZON_CLIENT_ID: 'isolated', OZON_API_KEY: 'isolated', MS_TOKEN: 'isolated', MS_WRITE: '1', OZON_WRITE: '1',
    FBS_WORKERS_ENABLED: '0', FBS_ACTIVATION_FILE: activation, FBS_ADMISSION_STATE_DIR: state, FBS_NEW_ORDER_NOT_BEFORE: cutoff });
  const base = 'https://api.moysklad.ru/api/remap/1.2/entity/';
  const postings = new Map(restored?.postings ?? []), documents = new Map(restored?.documents ?? []);
  const writes = [], controls = { lose: null, beforeWrite: null, missingGood: false, gate: null, onRead: null, beforeFailure: null };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url), path = u.pathname.replace('/api/remap/1.2', ''), method = options.method ?? 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    const reply = x => new Response(JSON.stringify(x), { headers: { 'content-type': 'application/json' } });
    if (u.hostname === 'api-seller.ozon.ru') {
      if (path === '/v3/posting/fbs/get') {
        const p = postings.get(body.posting_number);
        controls.onRead?.(p);
        return reply({ result: p ?? {} });
      }
      if (path === '/v4/posting/fbs/unfulfilled/list') return reply({ postings: [...postings.values()].filter(p => p.status === 'awaiting_packaging'), has_next: false, cursor: '' });
      if (path === '/v3/product/info/list') return reply({ items: [{ sku: 10, barcodes: ['2048073564799'] }, { sku: 20, barcodes: ['1234567890123'] }] });
      // Physical ship, exemplar and printing APIs are deliberately unavailable in this fixture.
    }
    if (u.hostname === 'api.moysklad.ru') {
      if (path === '/entity/assortment') return reply({ rows: controls.missingGood ? [] : [
        { id: 'shirt', name: 'Рубашка длинное название для мобильной проверки', meta: { type: 'variant', href: base + 'variant/shirt' },
          barcodes: [{ ean13: '2048073564799' }], trackingType: 'LP_CLOTHES', salePrices: [{ priceType: { name: 'Цена продажи' }, value: 12000 }] },
        { id: 'bag', name: 'Рюкзак', meta: { type: 'variant', href: base + 'variant/bag' },
          barcodes: [{ ean13: '1234567890123' }], trackingType: 'NOT_TRACKED', salePrices: [] },
      ] });
      if (path === '/report/stock/byslot/current') return reply([]);
      if (/\/entity\/store\/[^/]+\/slots/.test(path)) return reply({ rows: [] });
      if (path === '/entity/customerorder' && method === 'GET') return reply({ rows: [] });
      const m = /^\/entity\/(demand|retireorder)(?:\/([^/]+)(\/positions)?)?$/.exec(path);
      if (m) {
        const [, kind, id, positions] = m;
        if (!id && method === 'GET') {
          const code = u.searchParams.get('filter')?.replace(/^externalCode=/, '');
          const rows = [...documents.values()].filter(d => d.kind === kind && d.externalCode === code);
          return reply({ rows, meta: { size: rows.length } });
        }
        if (!id && method === 'POST') {
          writes.push({ kind, body });
          if (controls.beforeFailure === kind) { controls.beforeFailure = null; throw new Error('isolated failure before provider commit'); }
          const doc = { ...structuredClone(body), id: `${kind}-${documents.size + 1}`, kind };
          documents.set(doc.id, doc);
          if (controls.beforeWrite) { const fn = controls.beforeWrite; controls.beforeWrite = null; await fn(doc); }
          if (controls.gate) await controls.gate;
          if (controls.lose === kind) { controls.lose = null; throw new Error('isolated response lost after provider commit'); }
          return reply(doc);
        }
        const doc = documents.get(id);
        if (method === 'GET' && doc) {
          if (positions) { const offset = Number(u.searchParams.get('offset') ?? 0); return reply({ rows: doc.positions.slice(offset, offset + 1000) }); }
          return reply(doc);
        }
      }
    }
    throw new Error(`ISOLATED: unexpected network blocked ${method} ${u.hostname}${path}`);
  };
  const server = await import('../server.mjs');
  let cookie = restored?.cookie;
  const request = async (path, body, auth = cookie) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { url: path, method: body === undefined ? 'GET' : 'POST', headers: { cookie: auth ?? '' }, socket: { remoteAddress: '127.0.0.1' } });
    const r = {};
    await server.handler(req, { writeHead(status, headers = {}) { r.status = status; r.headers = headers; }, end(value) { r.body = value ? JSON.parse(value) : null; } });
    return r;
  };
  if (!cookie) {
    const login = await request('/login', { login: 'admin', password: 'isolated-password' });
    cookie = login.headers['set-cookie'].split(';')[0] + '; fbs_acc=oz';
  }
  const db = new DatabaseSync(join(dir, 'data', 'fbs.db'));
  let serial = restored?.serial ?? 0;
  async function add(posting, { quantity = 1, marked = true, supply = 'oz:2026-10-15', admitted = true, error = null, demandAt = null, status = 'awaiting_deliver' } = {}) {
    const sku = marked ? 10 : 20;
    const p = { posting_number: posting, order_id: `root-${posting}`, order_number: `number-${posting}`, parent_posting_number: '',
      in_process_at: new Date(now - 86400000).toISOString(), shipment_date: `${supply.slice(3)}T12:00:00Z`, status: 'awaiting_packaging',
      products: [{ sku, quantity, offer_id: `АРТ-${sku}`, name: marked ? 'Рубашка с длинным названием' : 'Рюкзак' }], cancellation: { cancel_reason: 0 } };
    postings.set(posting, p);
    if (admitted) await server.runAs('oz', () => withNewOrders({ account: 'oz', platform: 'oz', ids: [posting] }, async () => {}));
    p.status = status;
    db.prepare('INSERT INTO oz_ship(posting,supply,at,result,err,items,demandAt) VALUES(?,?,?,?,?,?,?)')
      .run(posting, supply, now, error ? null : JSON.stringify([posting]), error,
        JSON.stringify([{ product_id: sku, quantity, offer_id: `АРТ-${sku}`, name: p.products[0].name }]), demandAt);
    if (marked) for (let i = 1; i <= quantity; i++) {
      const id = quantity > 1 ? `${posting}#${sku}#${i}` : posting;
      const ki = '01' + '2048073564799'.padStart(14, '0') + '21' + String(++serial).padStart(13, '0');
      db.prepare('INSERT INTO mark(orderId,src,supply,sku,ki,at,wbAt) VALUES(?,?,?,?,?,?,?)')
        .run(id, 'oz', supply, '2048073564799', ki, now, now);
    }
    return p;
  }
  const call = (action, body) => request('/assembly/oz/batches' + (action ? `/${action}` : ''), body);
  const save = () => ({ cutoff, cookie, serial, postings: [...postings], documents: [...documents] });
  const close = async ({ remove = true } = {}) => {
    await new Promise(resolve => setImmediate(resolve));
    await server.closeDb(); db.close(); globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    Object.assign(process.env, before);
    if (remove) rmSync(dir, { recursive: true, force: true });
  };
  return { dir, db, manifest, activation, server, request, call, add, postings, documents, writes, controls, close, save, get cookie() { return cookie; } };
}
