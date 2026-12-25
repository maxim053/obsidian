import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NEW_ORDER_ACTIONS, setNewOrderResolver, withNewOrders, withNewOrderCancellation,
  newOrderTransport, closeNewOrderLedger } from './new-order-runtime.mjs';

test('lost WB orders can move from an admitted working supply into its cancellation supply exactly once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fbs-loss-')), state = join(dir, 'state'); mkdirSync(state, { mode: 0o700 });
  const saved = { ...process.env }, activation = join(dir, 'activation.json'), now = new Date(Date.now() - 60000).toISOString();
  const manifest = { version: 2, enabled: true, warehouseEnabled: true, activationId: 'synthetic-loss-cycle',
    notBefore: now, orderAdmission: 'pending-any-age', accounts: [{ id: '1', platform: 'wb' }], actions: [...NEW_ORDER_ACTIONS] };
  writeFileSync(activation, JSON.stringify(manifest), { mode: 0o600 });
  Object.assign(process.env, { FBS_ACTIVATION_FILE: activation, FBS_NEW_ORDER_NOT_BEFORE: now, FBS_ADMISSION_STATE_DIR: state, WB_WRITE: '1' });
  t.after(() => { closeNewOrderLedger(); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved); rmSync(dir, { recursive: true, force: true }); });
  let status = 'new', writes = 0;
  setNewOrderResolver(async ({ ids, platform, account }) => ids.map(id => ({ id, platform, account, createdAt: now,
    observedAt: new Date().toISOString(), creationSource: 'provider_original_created_at', source: 'test-provider',
    cancelled: false, returned: false, split: false, complete: true, identityVerified: true, providerStatus: status })));
  const scoped = fn => withNewOrders({ account: '1', platform: 'wb', ids: ['123'], aggregate: { kind: 'wb.supply', id: 'original', ids: ['123'] } }, fn);
  const create = { kind: 'wb', account: '1', method: 'POST', path: '/api/v3/supplies', body: { name: 'working' } };
  const sendCreate = id => async () => { writes++; return new Response(JSON.stringify({ id })); };
  await scoped(() => newOrderTransport(create, sendCreate('original')));
  const add = id => ({ kind: 'wb', account: '1', method: 'PATCH', path: `/api/marketplace/v3/supplies/${id}/orders`, body: { orders: [123] } });
  const send = async () => { writes++; return new Response(null, { status: 204 }); };
  await scoped(() => newOrderTransport(add('original'), send));
  status = 'confirm';
  await scoped(() => withNewOrderCancellation(['123'], async () => {
    await newOrderTransport({ ...create, body: { name: 'working (отмена)' } }, sendCreate('cancel'));
    await newOrderTransport(add('cancel'), send);
  }));
  assert.equal(writes, 4);
  closeNewOrderLedger();
  await scoped(() => withNewOrderCancellation(['123'], async () => {
    await newOrderTransport({ ...create, body: { name: 'working (отмена)' } }, sendCreate('cancel'));
    await newOrderTransport(add('cancel'), send);
  }));
  assert.equal(writes, 4, 'reopening ledger cannot move the order twice');
  await assert.rejects(scoped(() => withNewOrderCancellation(['unrelated'], () => true)), /заблокирована/);
  manifest.warehouseEnabled = false; writeFileSync(activation, JSON.stringify(manifest));
  await assert.rejects(scoped(() => withNewOrderCancellation(['123'], () => true)), /заблокирована/);
});
