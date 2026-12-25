import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NEW_ORDER_ACTIONS } from './new-order-runtime.mjs';
import { warehouseEnabled, warehouseRouteAllowed, withWarehouseRequest, warehouseTransport,
  setWarehouseReadClient, closeWarehouseLedger } from './warehouse-runtime.mjs';

test('warehouse admission: all workflows, independent scope, readback and durable unknown outcomes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fbs-warehouse-')), state = join(dir, 'state');
  mkdirSync(state, { mode: 0o700 });
  const saved = { ...process.env }, path = join(dir, 'activation.json');
  const activation = { version: 2, enabled: true, activationId: 'warehouse-synthetic',
    notBefore: new Date(Date.now() - 60000).toISOString(), accounts: [{ id: '1', platform: 'wb' }],
    orderAdmission: 'pending-any-age', actions: [...NEW_ORDER_ACTIONS] };
  const save = () => writeFileSync(path, JSON.stringify(activation), { mode: 0o600 }); save();
  Object.assign(process.env, { FBS_ACTIVATION_FILE: path, FBS_NEW_ORDER_NOT_BEFORE: activation.notBefore,
    FBS_ADMISSION_STATE_DIR: state, MS_WRITE: '1' });
  t.after(() => { closeWarehouseLedger(); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved); rmSync(dir, { recursive: true, force: true }); });
  const docs = new Map(); let writes = 0;
  setWarehouseReadClient(async url => {
    const u = new URL(url, 'https://test.invalid');
    const match = /^\/entity\/([^/]+)\/([^/]+)(?:\/(positions))?$/.exec(u.pathname);
    if (match) { const d = docs.get(match[2]); return match[3] ? { rows: d.positions } : d; }
    const code = u.searchParams.get('filter')?.slice('externalCode='.length);
    return { rows: [...docs.values()].filter(d => d.externalCode === code) };
  });
  const meta = name => ({ meta: { href: `https://test.invalid/${name}` } });
  const row = { assortment: meta('variant/good'), quantity: 1, price: 123, sourceSlot: meta('slot/a'), targetSlot: meta('slot/b') };
  const body = code => ({ externalCode: code, applicable: true, organization: meta('org'), sourceStore: meta('store'), targetStore: meta('store'), positions: [row] });
  const request = (code, type = 'move') => ({ kind: 'ms', account: '1', path: `/entity/${type}`, method: 'POST', body: body(code) });
  const scoped = (fn, route = '/spread/move', method = 'POST') => withWarehouseRequest({ path: route, method, account: '1', login: 'lead' }, fn);
  const send = req => async () => { writes++; const id = `doc-${writes}`; const doc = { id, ...structuredClone(req.body) }; docs.set(id, doc);
    return new Response(JSON.stringify(doc)); };
  assert.equal(warehouseEnabled(), false);
  assert.throws(() => scoped(() => true), /допуска/);
  activation.warehouseEnabled = true; save();
  for (const [route, method] of [['/slots','GET'], ['/slot/check/list','GET'], ['/slot/check/correct','POST'],
    ['/spread/scan','POST'], ['/spread/move','POST'], ['/spread/enter','POST'], ['/task','POST'], ['/task/move','POST']]) assert.equal(warehouseRouteAllowed(route, method), true);
  assert.equal(warehouseRouteAllowed('/ms/entity/demand', 'POST'), false);
  assert.equal(warehouseRouteAllowed('/spread/move', 'GET'), false);
  const req = request('first'); await scoped(() => warehouseTransport(req, send(req)));
  await scoped(() => warehouseTransport(req, send(req))); assert.equal(writes, 1, 'create is never repeated');
  await assert.rejects(scoped(() => warehouseTransport({ ...req, account: '2' }, send(req))), /контекста|операции/);
  await assert.rejects(scoped(() => warehouseTransport({ ...req, path: '/entity/customerorder' }, send(req))), /ресурс/);
  await assert.rejects(scoped(() => warehouseTransport({ ...req, kind: 'wb', path: '/api/v3/supplies' }, send(req))), /операции/);
  const lost = request('lost');
  await assert.rejects(scoped(() => warehouseTransport(lost, async () => { await send(lost)(); throw Error('lost response'); })), /lost response/);
  closeWarehouseLedger();
  await scoped(() => warehouseTransport(lost, send(lost))); assert.equal(writes, 2, 'restart recovers by readback, without POST');
  const absent = request('absent');
  await assert.rejects(scoped(() => warehouseTransport(absent, async () => { writes++; throw Error('unknown'); })), /unknown/);
  const count = writes;
  await assert.rejects(scoped(() => warehouseTransport({ ...absent, body: { ...absent.body, name: 'changed' } }, send(absent))), /неизвестен/);
  assert.equal(writes, count);
  const append = { kind: 'ms', account: '1', path: '/entity/move/doc-1/positions', method: 'POST', body: [row] };
  const appendSend = async () => { writes++; docs.get('doc-1').positions.push(structuredClone(row)); return new Response(JSON.stringify([row])); };
  await scoped(() => warehouseTransport(append, appendSend));
  await scoped(() => warehouseTransport(append, appendSend));
  assert.equal(docs.get('doc-1').positions.length, 3, 'equal later deltas are distinct operations against a new baseline');
  await assert.rejects(scoped(() => warehouseTransport(append, async () => { await appendSend(); throw Error('append lost'); })), /append lost/);
  const before = writes; closeWarehouseLedger();
  await assert.rejects(scoped(() => warehouseTransport(append, appendSend)), /сверена/);
  assert.equal(writes, before, 'an unknown append is reconciled without repeating it');
  const partial = request('partial');
  await assert.rejects(scoped(() => warehouseTransport(partial, async () => { const response = await send(partial)(); docs.get(`doc-${writes}`).positions = []; return response; })), /Состав/);
  activation.warehouseEnabled = false; save();
  assert.equal(warehouseRouteAllowed('/spread/move', 'POST'), false);
  assert.throws(() => scoped(() => true), /допуска/);
});
