import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inventoryFixture } from './test-support/inventory-closed-fixture.mjs';
import { NEW_ORDER_ACTIONS, newOrdersEnabled } from './new-order-runtime.mjs';

test('HTTP: инвентаризация закрыта до отдельного допуска, независимо от роли и активации FBS', async t => {
  const f = await inventoryFixture();
  let db;
  t.after(async () => { db?.close(); await f.close(); });
  // The global guard deliberately precedes login and even database initialization.
  const blocked = await f.request('/slot/check/list');
  assert.equal(blocked.status, 423); assert.match(blocked.body.error, /закрыты/);
  assert.equal(existsSync(join(f.dir, 'fbs.db')), false);
  assert.equal(f.calls.length, 0);
  const admin = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  assert.ok(admin);
  assert.equal((await f.request('/users', { create: true, login: 'ira', name: 'Ира', password: 'inventory-picker-test', role: 'picker' }, admin)).status, 200);
  const picker = (await f.request('/login', { login: 'ira', password: 'inventory-picker-test' })).cookie;
  assert.equal((await f.request('/users', { create: true, login: 'other', password: 'synthetic-password', role: 'admin' }, picker)).status, 403);
  db = new DatabaseSync(join(f.dir, 'fbs.db'));
  const snapshot = () => JSON.stringify(['inv_check', 'inv_scan'].map(table => db.prepare(`SELECT * FROM ${table}`).all()));
  const original = snapshot();
  const activation = join(f.dir, 'activation.json'), state = join(f.dir, 'state'); mkdirSync(state, { mode: 0o700 });
  const notBefore = new Date(Date.now() - 60000).toISOString();
  const manifest = { version: 2, enabled: true, activationId: 'synthetic-inventory-block', notBefore,
    accounts: [{ id: '1', platform: 'wb' }], actions: [...NEW_ORDER_ACTIONS] };
  const paths = [
    ['/slot/check/list'], ['/slot/check/slots'], ['/slot/check?id=old-check'],
    ['/slot/check/open', { goodId: 'good-1' }],
    ['/slot/check/edit', { id: 'old-check', action: 'scan', code: '1234567890123' }],
    ['/slot/check/add', { id: 'old-check', place: '1:a' }], ['/slot/check/correct', { id: 'old-check' }],
  ];
  for (const mode of ['closed', 'active-fbs', 'revoked']) {
    if (mode !== 'closed') {
      writeFileSync(activation, JSON.stringify({ ...manifest, enabled: mode === 'active-fbs' }), { mode: 0o600 });
      Object.assign(process.env, { FBS_ACTIVATION_FILE: activation, FBS_ADMISSION_STATE_DIR: state, FBS_NEW_ORDER_NOT_BEFORE: notBefore,
        WB_WRITE: '1', MS_WRITE: '1' });
    }
    assert.equal(newOrdersEnabled(), mode === 'active-fbs');
    for (const cookie of ['', picker, admin]) for (const [path, body] of paths) {
      const result = await f.request(path, body, cookie);
      assert.equal(result.status, 423, `${mode} ${path}`); assert.match(result.body.error, /закрыты/);
    }
    assert.equal(snapshot(), original, 'закрытые маршруты не изменяют локальные проверки');
    assert.equal(f.calls.length, 0, 'никаких запросов к внешним API, включая чтение');
  }
});
