import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('Склад: атомарный добор, закрытие задания, полнота KI и независимые TTL', async t => {
  const f = await inventoryFixture();
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const db = new DatabaseSync(join(f.dir, 'fbs.db')); t.after(async () => { db.close(); await f.close(); });
  const code = n => '010462045861087121' + String(n).padStart(13, '0');
  let id;
  await t.test('закрытие задания во время чтения запрещает последующую вставку', async () => {
    const created = await f.request('/task', { goodId: 'good-1', dst: 'B-222', qty: 2 }, cookie);
    const task = created.body.task.id; f.state.delay = 40;
    const pending = f.request('/task/scan', { id: task, src: 'A-111', acc: '1', code: code(3) }, cookie);
    await new Promise(resolve => setTimeout(resolve, 10));
    db.prepare('UPDATE mv_task SET closedAt=? WHERE id=?').run(Date.now(), task);
    const result = await pending;
    assert.equal(result.status, 409); assert.match(result.body.error, /закрыто/);
    assert.equal(db.prepare('SELECT count(*) n FROM spread WHERE task=?').get(task).n, 0); f.state.delay = 0;
  });
  await t.test('два клиента не добирают последнюю штуку дважды', async () => {
    const created = await f.request('/task', { goodId: 'good-1', dst: 'B-222', qty: 1 }, cookie);
    assert.equal(created.status, 200); id = created.body.task.id;
    f.state.delay = 50;
    const results = await Promise.all([1, 2].map(n => f.request('/task/scan', { id, src: 'A-111', acc: String(n), code: code(n) }, cookie)));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    const after = await f.request('/task?id=' + id, undefined, cookie);
    assert.equal(after.body.taken, 1); assert.equal(after.body.task.qty, 1); f.state.delay = 0;
  });
  await t.test('неполный KI не меняет раскладку', async () => {
    const before = db.prepare('SELECT count(*) n FROM spread').get().n;
    for (const scan of ['010462045861087121', '010462045861087121short']) {
      const result = await f.request('/spread/scan', { src: 'A-111', dst: 'B-222', acc: '1', code: scan, enter: true }, cookie);
      assert.equal(result.status, 400);
    }
    assert.equal(db.prepare('SELECT count(*) n FROM spread').get().n, before);
    assert.equal((await f.request('/spread/scan', { src: 'A-111', dst: 'B-222', acc: '2', code: code(9), enter: true }, cookie)).status, 200);
  });
  await t.test('короткий посторонний замок не удаляет длинный, свой просроченный освобождается', async () => {
    const { lockOn } = await import('./server.mjs');
    db.prepare('INSERT INTO taking(job,at) VALUES(?,?)').run('take:1', Date.now() - 6 * 60_000);
    assert.equal(await lockOn('retire:2:other', 5 * 60_000), 0);
    assert.ok(await lockOn('take:1', 40 * 60_000));
    assert.ok(db.prepare('SELECT 1 FROM taking WHERE job=?').get('take:1'));
    db.prepare('UPDATE taking SET at=? WHERE job=?').run(Date.now() - 41 * 60_000, 'take:1');
    assert.equal(await lockOn('take:1', 40 * 60_000), 0);
  });
  await t.test('готовность проверяет основную БД и оба журнала без обращения к API', async () => {
    f.state.delay = 500;
    const ready = await f.request('/health/ready');
    assert.equal(ready.status, 200); assert.deepEqual(ready.body, { ready: true });
    assert.equal(f.state.writes.length, 0); f.state.delay = 0;
  });
});
