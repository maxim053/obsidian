import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('Склад: старое неизвестное намерение не обходится новым ключом, зачтённая история не теряется', async t => {
  const f = await inventoryFixture(); t.after(() => f.close()); f.state.stocks = [10, 1];
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const call = (path, body) => f.request(path, body, cookie);
  const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  ok(await call('/slot/move', { from: 'A-111', to: 'B-222', items: [{ id: 'good-1', acc: '1', qty: 1 }] }));
  const ledger = new DatabaseSync(join(f.dir, 'admission', 'warehouse.sqlite'));
  const record = ledger.prepare("select * from operation where path='/entity/move'").get();
  const oldBody = JSON.parse(record.payload), oldCode = 'spread:a-111:1:2020-01-01';
  oldBody.externalCode = oldCode; f.state.docs[0].externalCode = oldCode;
  ledger.prepare("update operation set epoch='previous-activation',payload=?,status='attempted',response=null where key=?").run(JSON.stringify(oldBody), record.key);
  const scan = n => call('/spread/scan', { src: 'A-111', dst: 'B-222', acc: '1',
    code: '010462045861087121' + String(n).padStart(13, '0') });
  ok(await scan(1));
  const unknown = await call('/spread/move', { src: 'A-111' });
  assert.ok(unknown.status >= 400); assert.match(unknown.body.error, /несверенная|сверка/);
  assert.equal(f.state.writes.length, 1);
  ledger.prepare("update operation set epoch=?,status='acknowledged',response=?,response_status=200 where key=?").run(record.epoch, JSON.stringify(f.state.docs[0]), record.key);
  const mismatch = await call('/spread/move', { src: 'A-111' });
  assert.ok(mismatch.status >= 400); assert.match(mismatch.body.error, /зачтёнными/);
  assert.equal(f.state.writes.length, 1);
  const db = new DatabaseSync(join(f.dir, 'fbs.db'));
  db.prepare('update spread set sent=1,docId=?,docAt=?').run(f.state.docs[0].id, Date.now()); db.close();
  ok(await scan(2)); ok(await call('/spread/move', { src: 'A-111' }));
  assert.equal(f.state.writes.length, 2);
  assert.equal(f.state.docs[0].positions[0].quantity, 1);
  assert.equal(f.state.docs[1].positions[0].quantity, 1);
  ledger.close();
});
