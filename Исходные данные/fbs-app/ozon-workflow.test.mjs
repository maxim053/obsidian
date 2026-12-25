import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('Ozon: прежний журнал сохранён, печать подтверждается явно, вывод кодов относится к партии', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fbs-ozon-workflow-'));
  mkdirSync(join(dir, 'data'));
  const legacy = new DatabaseSync(join(dir, 'data', 'fbs.db'));
  legacy.exec('CREATE TABLE oz_ship(posting TEXT PRIMARY KEY,supply TEXT,at INTEGER,result TEXT,err TEXT,items TEXT,demandAt INTEGER)');
  legacy.prepare('INSERT INTO oz_ship VALUES(?,?,?,?,?,?,?)').run('legacy-posting', 'oz:2026-09-30', 1,
    '["legacy-posting"]', null, '[{"product_id":10,"quantity":1}]', 2);
  const oldRow = legacy.prepare('SELECT * FROM oz_ship').get(); legacy.close();
  let f;
  t.after(async () => { if (f) await f.close(); else rmSync(dir, { recursive: true, force: true }); });
  f = await batchFixture({ directory: dir });
  const day = 'oz:2026-10-15', ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  const cols = f.db.prepare('PRAGMA table_info(oz_ship)').all().map(c => c.name);
  for (const col of ['printedAt', 'printedBy', 'shipmentDate']) assert.ok(cols.includes(col));
  assert.deepEqual(f.db.prepare('SELECT posting,supply,at,result,err,items,demandAt FROM oz_ship').get(), oldRow);
  assert.equal((await f.request('/assembly/oz/printed', { labels: [] }, '')).status, 401);
  await f.add('001-1');
  f.db.prepare('UPDATE oz_ship SET at=? WHERE posting=?').run(Date.now() - 120000, '001-1');
  const external = globalThis.fetch, tasks = new Map();
  let seq = 1;
  globalThis.fetch = async (url, options) => {
    const u = new URL(url);
    if (u.hostname === 'api-seller.ozon.ru' && u.pathname === '/v3/posting/fbs/package-label/create') {
      assert.deepEqual(JSON.parse(options.body).posting_numbers, ['001-1']);
      const taskId = seq++;
      tasks.set(taskId, '001-1');
      return new Response(JSON.stringify({ result: { tasks: [{ task_id: taskId, task_type: 'big_label' }] } }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.hostname === 'api-seller.ozon.ru' && u.pathname === '/v2/posting/fbs/package-label/get') {
      assert.ok(tasks.has(JSON.parse(options.body).task_id));
      return new Response(JSON.stringify({
        result: { status: 'completed', file_url: 'https://documents-s3.ozon.ru/workflow-001-1.pdf', unprinted_postings: [] },
      }), { headers: { 'content-type': 'application/json' } });
    }
    if (u.hostname === 'documents-s3.ozon.ru') {
      return new Response(readFileSync(new URL('./test-support/ozon-labels/single-0047.pdf', import.meta.url)), {
        headers: { 'content-type': 'application/pdf' },
      });
    }
    return external(url, options); // Every other unexpected external action is blocked.
  };
  ok(await f.request('/assembly/oz/label?id=001-1'));
  const printState = () => f.db.prepare("SELECT printedAt,printedBy FROM oz_ship WHERE posting='001-1'").get();
  assert.equal(printState().printedAt, null, 'получение PDF не подтверждает печать');
  const wrongDay = await f.request('/assembly/oz/printed', { labels: [{ posting: '001-1', supply: 'oz:2026-10-01' }] });
  assert.equal(wrongDay.status, 409);
  const partial = await f.request('/assembly/oz/printed', { labels: [{ posting: '001-1', supply: day }, { posting: 'missing', supply: day }] });
  assert.equal(partial.status, 423, 'нет допуска отсутствующего отправления');
  assert.equal(printState().printedAt, null, 'битая пачка не отмечается частично');
  ok(await f.request('/assembly/oz/printed', { labels: [{ posting: '001-1', supply: day }] }));
  const printed = printState(); assert.ok(printed.printedAt); assert.equal(printed.printedBy, 'Админ');
  ok(await f.request('/assembly/oz/printed', { labels: [{ posting: '001-1', supply: day }] }));
  assert.deepEqual(printState(), printed, 'повтор сохраняет первую отметку');
  await f.server.closeDb();
  assert.equal(ok(await f.request(`/assembly/done?supply=${day}`)).ozShipped[0].printedAt, printed.printedAt);
  ok(await f.request('/users', { create: true, login: 'ira', name: 'Ира', password: 'picker-test-only', role: 'picker' }));
  const login = await f.request('/login', { login: 'ira', password: 'picker-test-only' });
  const picker = login.headers['set-cookie'].split(';')[0] + '; fbs_acc=oz';
  assert.equal((await f.request('/assembly/oz/batches/preview', { supply: day }, picker)).status, 403);
  assert.equal((await f.request('/assembly/retire', { supply: day }, picker)).status, 403);
  ok(await f.request('/assembly/oz/printed', { labels: [{ posting: '001-1', supply: day }] }, picker));
  assert.deepEqual(printState(), printed);
  await f.add('003-1', { status: 'cancelled' }); await f.add('004-1', { error: 'ship failed' });
  const preview = ok(await f.call('preview', { supply: day }));
  assert.deepEqual(preview.snapshot.map(r => r.posting), ['001-1']);
  assert.ok(preview.excluded.some(r => r.posting === '003-1'));
  const first = ok(await f.call('confirm', { previewId: preview.id }));
  ok(await f.call('demand', { batchId: first.id }));
  ok(await f.call('retire', { batchId: first.id }));
  const original = [...f.documents.values()].find(d => d.kind === 'retireorder');
  const saved = structuredClone(original);
  assert.match(original.organization.meta.href, /10000000-0000-4000-8000-000000000003$/);
  assert.equal(original.retireOrderType, 'DISTANCE'); assert.equal(original.supportingTransaction, 'UTD');
  assert.equal(original.positions[0].trackingCodes[0].type, 'trackingcode');
  assert.equal(original.positions[0].trackingCodes.length, 1);
  ok(await f.call('retire', { batchId: first.id })); assert.equal(f.writes.length, 2);
  await f.add('002-1');
  const next = ok(await f.call('preview', { supply: day }));
  assert.deepEqual(next.snapshot.map(r => r.posting), ['002-1']);
  const second = ok(await f.call('confirm', { previewId: next.id }));
  ok(await f.call('demand', { batchId: second.id })); ok(await f.call('retire', { batchId: second.id }));
  assert.equal(f.writes.length, 4); assert.deepEqual(f.documents.get(original.id), saved);
  delete f.postings.get('002-1').status;
  const failed = await f.call('retire', { batchId: second.id });
  assert.equal(failed.status, 409); assert.equal(f.writes.length, 4, 'без подтверждённого статуса запись остановлена при проверке состава');
  assert.equal((await f.request('/assembly/retire', { supply: day })).status, 409, 'старое дописывание по дню закрыто');
  assert.deepEqual(f.db.prepare('SELECT posting,supply,at,result,err,items,demandAt FROM oz_ship WHERE posting=?').get('legacy-posting'), oldRow);
  const times = f.server.ozDays([{ shipment_date: '2026-09-30T08:30:00Z', products: [] },
    { shipment_date: '2026-09-30T07:00:00Z', products: [] }]);
  assert.equal(times[0].cutoff, '2026-09-30T07:00:00Z');
});
