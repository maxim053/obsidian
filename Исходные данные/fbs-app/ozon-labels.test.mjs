import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { extractOzLabel, initOzLabels, saveOzLabel, ozLabelMetadata } from './ozon-labels.mjs';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';
const pdf = name => readFile(new URL(`./test-support/ozon-labels/${name}.pdf`, import.meta.url));

test('real PDF layout: leading zeros, original subset font, multiple pages, unknown template', async () => {
  assert.equal((await extractOzLabel(await pdf('single-0047'))).pages[0].number, 'ii00000010047');
  assert.equal((await extractOzLabel(await pdf('original-font-0067'))).pages[0].last4, '0067');
  const multi = await extractOzLabel(await pdf('multiple'));
  assert.deepEqual(multi.pages.map(p => p.number), ['ii00000020047', 'ii00000010047']);
  assert.deepEqual(multi.pages.map(p => p.last4), ['0047', '0047']);
  assert.equal((await extractOzLabel(await pdf('unknown-format'))).pages[0].number, null);
  assert.ok((await extractOzLabel(Buffer.from('%PDF-not-a-document'))).error);
});

test('confirmed scanit has priority, mismatches fail visibly, multi-page labels stay separate', async () => {
  const db = new DatabaseSync(':memory:'); initOzLabels(db);
  try {
    const bytes = await pdf('single-0047');
    const good = await saveOzLabel(db, 'oz', 'parent', 'child', bytes, 'ii00000010047');
    assert.equal(good.pages[0].source, 'ozon.scanit');
    assert.equal(good.pages[0].last4, '0047');
    const mismatch = await saveOzLabel(db, 'oz', 'parent', 'child', bytes, 'ii00000099999');
    assert.equal(mismatch.pages[0].number, null); assert.match(mismatch.pages[0].error, /не совпадает/);
    const unknown = await saveOzLabel(db, 'oz', 'parent', 'other', await pdf('unknown-format'), 'ii00000010047');
    assert.equal(unknown.pages[0].source, 'ozon.scanit'); assert.ok(unknown.pages[0].warning);
    const multi = await saveOzLabel(db, 'oz', 'parent', 'multi', await pdf('multiple'), 'ii00000099999');
    assert.deepEqual(multi.pages.map(p=>p.number), ['ii00000020047','ii00000010047']);
    assert.ok(multi.pages.every(p=>p.source==='pdf.text'));
    await Promise.all([1,2].map(()=>saveOzLabel(db, 'oz', 'parent', 'child', bytes, 'ii00000010047')));
    assert.equal(db.prepare('SELECT count(*) n FROM oz_label_document WHERE child=?').get('child').n, 1);
    await saveOzLabel(db, 'another-cabinet', 'parent', 'child', bytes, 'ii00000010047');
    assert.equal(ozLabelMetadata(db, 'another-cabinet', 'parent').length, 1);
    assert.equal(ozLabelMetadata(db, 'oz', 'parent').length, 4);
    await saveOzLabel(db, 'oz', 'clean-posting', 'clean-child', bytes);
    await saveOzLabel(db, 'oz', 'clean-posting', 'clean-child', await pdf('original-font-0067'));
    assert.equal(db.prepare('SELECT count(*) n FROM oz_label_document WHERE posting=?').get('clean-posting').n, 1,
      'superseded clean label PDFs are pruned while active one remains');
  } finally { db.close(); }
});

test('Ozon labels: real handlers, isolated durable DB, no ship/printing/batch writes', async t => {
  const f = await batchFixture();
  let ledger;
  t.after(() => { ledger?.close(); return f.close(); });
  await f.add('single', { quantity: 2 }); await f.add('split'); await f.add('unknown'); await f.add('waiting'); await f.add('failed', { error: 'ship failed' });
  await f.add('legacy', { admitted: false, supply: 'oz:2026-09-30' });
  await f.add('malformed', { admitted: false, supply: 'oz:2026-09-30' });
  f.db.prepare('UPDATE oz_ship SET result=? WHERE posting=?').run('[]', 'malformed');
  await f.add('unassembled', { admitted: false, marked: false, quantity: 2, status: 'awaiting_packaging' });
  f.db.prepare('DELETE FROM oz_ship WHERE posting=?').run('unassembled');
  f.postings.get('single').scanit = 'ii00000010047';
  f.db.prepare('UPDATE oz_ship SET items=? WHERE posting=?').run(JSON.stringify([
    {product_id:10,quantity:1,name:'Рубашка'}, {product_id:20,quantity:1,name:'Рюкзак'}]), 'single');
  f.db.prepare('UPDATE oz_ship SET at=? WHERE posting<>?').run(Date.now()-120000, 'waiting');
  f.db.prepare('UPDATE oz_ship SET result=? WHERE posting=?').run('["child-b","child-a"]', 'split');
  const external = globalThis.fetch, calls = [], tasks = new Map();
  let unknown = true, seq = 100;
  globalThis.fetch = async (url, options) => {
    const u = new URL(url);
    if (u.hostname === 'api-seller.ozon.ru' && u.pathname === '/v3/posting/fbs/package-label/create') {
      const body = JSON.parse(options.body); calls.push(body);
      assert.equal(body.posting_numbers.length, 1, 'each child has its own request');
      const taskId = ++seq;
      tasks.set(taskId, body.posting_numbers[0]);
      return new Response(JSON.stringify({ result: { tasks: [{ task_id: taskId, task_type: 'big_label' }] } }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.hostname === 'api-seller.ozon.ru' && u.pathname === '/v2/posting/fbs/package-label/get') {
      const body = JSON.parse(options.body);
      const child = tasks.get(body.task_id);
      assert.ok(child, 'known task_id');
      return new Response(JSON.stringify({
        result: { status: 'completed', file_url: `https://documents-s3.ozon.ru/${encodeURIComponent(child)}.pdf`, unprinted_postings: [] },
      }), { headers: { 'content-type': 'application/json' } });
    }
    if (u.hostname === 'documents-s3.ozon.ru') {
      const child = decodeURIComponent(u.pathname.slice(1, -4));
      const name = child === 'child-b' ? 'multiple' : child === 'unknown' && unknown ? 'unknown-format' : 'single-0047';
      return new Response(await pdf(name), { headers: { 'content-type': 'application/pdf' } });
    }
    return external(url, options); // fixture rejects every unexpected external action
  };
  const label = id => f.request(`/assembly/oz/label?id=${id}`);
  assert.equal((await label('waiting')).status, 409);
  assert.equal((await label('failed')).status, 409);
  assert.equal((await label('malformed')).status, 409);
  assert.equal((await label('unassembled')).status, 409, 'label request never completes an unassembled posting');
  assert.equal((await label('no-journal')).status, 409);
  assert.equal((await f.request('/assembly/oz/label?id=single', undefined, '')).status, 401);
  assert.equal((await f.request('/assembly/oz/label?id=single&supply=oz:2026-09-30')).status, 409);
  assert.equal((await f.request('/assembly/oz/label?id=single&account=other')).status, 409);
  assert.equal(calls.length, 0);
  const assembly = await f.request('/assembly?supply=oz:2026-10-15');
  assert.equal(assembly.status, 200, JSON.stringify(assembly.body));
  const pendingLabel = () => f.request('/assembly/oz/label?id=unassembled&supply=oz:2026-10-15');
  const done = f.db.prepare('INSERT INTO done(supply,key,who,at) VALUES(?,?,?,?)');
  done.run('oz:2026-10-15', 'oz:unassembled#20#1', 'Админ', Date.now());
  process.env.FBS_WORKERS_ENABLED = '1';
  assert.equal((await pendingLabel()).body.retry, undefined, 'partial assembly is not a waiting label');
  done.run('oz:2026-10-15', 'oz:unassembled#20#2', 'Админ', Date.now());
  const inProgress = await pendingLabel();
  assert.equal(inProgress.status, 409); assert.equal(inProgress.body.retry, true, 'last scan may still be completing ship');
  f.db.prepare("UPDATE done SET lost=1 WHERE key='oz:unassembled#20#2'").run();
  assert.equal((await pendingLabel()).body.retry, undefined, 'a lost unit cannot become a pending label');
  process.env.FBS_WORKERS_ENABLED = '0';
  assert.equal(f.db.prepare("SELECT * FROM oz_ship WHERE posting='unassembled'").get(), undefined);
  assert.equal(calls.length, 0, 'waiting never requests a label or launches ship');
  ledger = new DatabaseSync(join(f.dir, 'state', 'new-orders.sqlite'), { readOnly: true });
  const legacyAdmission = () => ledger.prepare("SELECT * FROM admitted_order WHERE id='legacy'").all();
  assert.deepEqual(legacyAdmission(), []);
  const before = f.db.prepare('SELECT * FROM oz_ship ORDER BY posting').all();
  const one = await label('single');
  assert.equal(one.status, 200, JSON.stringify(one.body));
  assert.equal(one.body.labels[0].last4, '0047');
  assert.equal(one.body.labels[0].number, 'ii00000010047');
  assert.equal(one.body.labels[0].source, 'ozon.scanit');
  assert.equal(one.body.documents[0].pdf, (await pdf('single-0047')).toString('base64'));
  const old = await f.request('/assembly/oz/label?id=legacy&supply=oz:2026-09-30&account=oz');
  assert.equal(old.status, 200, JSON.stringify(old.body));
  assert.equal(old.body.supply, 'oz:2026-09-30');
  assert.equal(old.body.documents[0].pdf, one.body.documents[0].pdf);
  const originalRequest = Readable.from([]), original = {};
  const savedDocument = old.body.documents[0];
  Object.assign(originalRequest, { method: 'GET',
    url: `/assembly/oz/label?id=legacy&supply=oz:2026-09-30&account=oz&child=${savedDocument.child}&document=${savedDocument.document}`,
    headers: { cookie: f.cookie }, socket: { remoteAddress: '127.0.0.1' } });
  await f.server.handler(originalRequest, {
    writeHead(status, headers) { original.status = status; original.headers = headers; },
    end(value) { original.body = Buffer.from(value); },
  });
  assert.equal(original.status, 200); assert.equal(original.headers['content-type'], 'application/pdf');
  assert.equal(original.body.toString('base64'), savedDocument.pdf, 'original legacy PDF remains available by its saved identity');
  assert.deepEqual(legacyAdmission(), [], 'reprinting legacy labels never admits them for new external writes');
  const history = await f.request('/assembly/oz/batches/legacy?supply=oz:2026-09-30');
  const historical = history.body.rows.find(r => r.posting === 'legacy');
  assert.equal(historical.labelReady, true); assert.equal(historical.supply, 'oz:2026-09-30');
  assert.equal(historical.labels[0].last4, '0047'); assert.equal(historical.result, undefined);
  const currentHistory = await f.request('/assembly/oz/batches/legacy?supply=oz:2026-10-15');
  assert.equal(currentHistory.body.rows.find(r => r.posting === 'failed').labelReady, false);
  const split = await label('split');
  assert.equal(split.status, 200, JSON.stringify(split.body));
  assert.deepEqual(split.body.documents.map(d => d.child), ['child-b', 'child-a']);
  assert.equal(split.body.labels.length, 3);
  assert.equal(new Set(split.body.labels.map(l => l.id)).size, 3, 'same suffix and number across PDFs never merges packages');
  assert.equal(split.body.labels.filter(l => l.child === 'child-b').length, 2);
  await label('single'); await label('split');
  assert.equal(f.db.prepare('SELECT count(*) n FROM oz_label_document').get().n, 4, 'repeat PDFs are deduplicated');
  const bad = await label('unknown');
  assert.equal(bad.status, 200); assert.ok(bad.body.labels[0].error); assert.ok(bad.body.documents[0].pdf);
  assert.deepEqual(f.db.prepare('SELECT * FROM oz_ship ORDER BY posting').all(), before, 'label retrieval leaves ship and print state untouched');
  assert.equal(f.writes.length, 0, 'no batch documents');
  const poll = await f.request('/assembly/done?supply=oz:2026-10-15');
  assert.equal(poll.body.ozShipped.find(s => s.posting === 'single').labels[0].last4, '0047');
  assert.equal(poll.body.ozShipped.find(s => s.posting === 'waiting').labels[0].number, null);
  const snapshot = join(f.dir, 'label-snapshot.json'); await writeFile(snapshot, JSON.stringify(f.save()));
  const child = spawnSync(process.execPath, ['test-support/ozon-label-restart.mjs', f.dir, snapshot], { encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 0, child.stderr + child.stdout);
  const restarted = JSON.parse(child.stdout.split('\n').find(l => l.startsWith('LABEL_READBACK=')).slice(15));
  assert.equal(restarted.find(s => s.posting === 'single').labels[0].number, 'ii00000010047');
  const login = await f.request('/login', { login: 'admin', password: 'isolated-password' });
  const phone = login.headers['set-cookie'].split(';')[0] + '; fbs_acc=oz';
  const other = await f.request('/assembly/done?supply=oz:2026-10-15', undefined, phone);
  assert.equal(other.body.ozShipped.find(s => s.posting === 'single').labels[0].last4, '0047');
  // Only this explicit, isolated print acknowledgement changes print accounting.
  assert.equal((await f.request('/assembly/oz/printed', { labels: [{ posting: 'single', supply: 'oz:2026-10-15' }] }, phone)).status, 200);
  const printed = f.db.prepare("SELECT printedAt,printedBy FROM oz_ship WHERE posting='single'").get();
  assert.ok(printed.printedAt);
  await f.request('/assembly/oz/label?id=single', undefined, phone);
  await f.request('/assembly/oz/printed', { labels: [{ posting: 'single', supply: 'oz:2026-10-15' }] }, phone);
  assert.deepEqual(f.db.prepare("SELECT printedAt,printedBy FROM oz_ship WHERE posting='single'").get(), printed);
  assert.equal(ozLabelMetadata(f.db, 'oz', 'single').length, 1);
  const oldBeforePrint = f.db.prepare("SELECT * FROM oz_ship WHERE posting='legacy'").get();
  const printedOld = await f.request('/assembly/oz/printed', { labels: [{ posting: 'legacy', supply: 'oz:2026-09-30' }] }, phone);
  assert.equal(printedOld.status, 200, JSON.stringify(printedOld.body));
  const oldAfterPrint = f.db.prepare("SELECT * FROM oz_ship WHERE posting='legacy'").get();
  assert.ok(oldAfterPrint.printedAt); assert.equal(oldAfterPrint.printedBy, 'Админ');
  assert.deepEqual({ ...oldAfterPrint, printedAt: null, printedBy: null }, { ...oldBeforePrint },
    'legacy acknowledgement changes only local print fields');
  assert.deepEqual(legacyAdmission(), []);
  assert.equal(f.writes.length, 0);
  // Separate account must never see a label stored under another account.
  assert.deepEqual(ozLabelMetadata(f.db, 'different-account', 'single'), []);
  unknown = false;
  const retry = await f.request('/assembly/oz/label?id=unknown', undefined, phone);
  assert.equal(retry.body.labels[0].last4, '0047');
  assert.equal(f.db.prepare("SELECT count(*) n FROM oz_label_document WHERE posting='unknown'").get().n, 2, 'original error PDF retained with its own identity');
  const restricted = { ...f.manifest, accounts: [{ id: '1', platform: 'wb' }] };
  await writeFile(f.activation, JSON.stringify(restricted));
  assert.equal((await f.request('/assembly/oz/label?id=legacy', undefined, phone)).status, 423,
    'a configured Ozon key cannot bypass the activation account allowlist');
  assert.equal((await f.request('/assembly/oz/printed', { labels: [{ posting: 'legacy', supply: 'oz:2026-09-30' }] }, phone)).status, 423);
  await writeFile(f.activation, JSON.stringify(f.manifest));
});
