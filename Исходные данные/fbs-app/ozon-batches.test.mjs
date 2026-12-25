import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('Ozon: immutable batches through real handlers, SQLite and activation ledger', async t => {
  const f = await batchFixture(); t.after(() => f.close());
  const supply = 'oz:2026-10-15';
  const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  const preview = async (day = supply) => ok(await f.call('preview', { supply: day }));
  const confirm = async p => ok(await f.call('confirm', { previewId: p.id }));
  const run = async (b, action = 'demand') => ok(await f.call(action, { batchId: b.id }));
  const docs = kind => [...f.documents.values()].filter(d => d.kind === kind);
  let first, second, firstDoc;

  await t.test('two batches of one day have separate demands and withdrawals for identical products', async () => {
    await f.add('first', { quantity: 2 });
    const p = await preview(); assert.equal(p.postings, 1); assert.equal(p.units, 2);
    first = await confirm(p); assert.equal(first.number, 1); assert.equal(first.author, 'admin'); assert.match(first.moscow, /\d\d:\d\d:\d\d/);
    first = await run(first); first = await run(first, 'retire');
    firstDoc = structuredClone(docs('demand')[0]);
    await f.add('second'); second = await confirm(await preview());
    assert.equal(second.number, 2); assert.notEqual(first.id, second.id);
    second = await run(second); second = await run(second, 'retire');
    assert.equal(docs('demand').length, 2); assert.equal(docs('retireorder').length, 2);
    assert.notEqual(first.demand.documentId, second.demand.documentId);
    assert.notEqual(first.retire.documentId, second.retire.documentId);
    assert.deepEqual(docs('demand')[0], firstDoc);
    assert.deepEqual(docs('demand').map(d => d.positions.reduce((n,p) => n+p.quantity, 0)), [2,1]);
    assert.equal(new Set([...f.documents.values()].map(d => d.externalCode)).size, 4);
    assert.equal(f.db.prepare('SELECT count(*) n FROM reserve_pending_v2').get().n, 2);
  });

  await t.test('double click and a second senior cannot claim the same postings; repeat uses same batch', async () => {
    ok(await f.request('/users', { create: true, login: 'senior', name: 'Второй старший', password: 'isolated-senior', role: 'lead' }));
    const login = await f.request('/login', { login: 'senior', password: 'isolated-senior' });
    const secondPhone = login.headers['set-cookie'].split(';')[0] + '; fbs_acc=oz';
    await f.add('phones'); const a = await preview(), b = await preview();
    const [one, two] = await Promise.all([f.call('confirm', { previewId: a.id }), f.request('/assembly/oz/batches/confirm', { previewId: b.id }, secondPhone)]);
    assert.equal([one,two].filter(r => r.status === 200).length, 1);
    const winner = one.status === 200 ? one : two, token = one.status === 200 ? a.id : b.id;
    assert.equal(ok(await f.call('confirm', { previewId: token })).id, winner.body.id);
    let release; f.controls.gate = new Promise(resolve => { release = resolve; });
    const pending = f.call('demand', { batchId: winner.body.id });
    for (let i=0;i<300 && !f.documents.has('demand-5');i++) await new Promise(r => setTimeout(r,10));
    try { assert.equal((await f.call('demand', { batchId: winner.body.id })).status, 409); }
    finally { release(); f.controls.gate = null; }
    ok(await pending); const writes = f.writes.length;
    await run(winner.body); assert.equal(f.writes.length, writes);
  });

  await t.test('new arrivals during preview and external write do not change frozen composition', async () => {
    await f.add('fixed'); const p = await preview();
    await f.add('later-preview'); const b = await confirm(p);
    assert.deepEqual(b.snapshot.map(r => r.posting), ['fixed']);
    f.controls.beforeWrite = () => f.add('later-write');
    const result = await run(b); assert.equal(result.units, 1);
    assert.deepEqual((await preview()).snapshot.map(r => r.posting), ['later-preview','later-write']);
    await run(await confirm(await preview()));
  });

  await t.test('lost demand response recovers in a new Node process with no second write', async () => {
    await f.add('restart'); const b = await confirm(await preview()); f.controls.lose = 'demand';
    assert.equal((await f.call('demand', { batchId: b.id })).status, 502);
    assert.equal(f.db.prepare('SELECT demandAt FROM oz_ship WHERE posting=?').get('restart').demandAt, null);
    await f.server.closeDb();
    writeFileSync(join(f.dir, 'synthetic-state.json'), JSON.stringify(f.save()));
    const child = spawnSync(process.execPath, ['test-support/ozon-batch-restart.mjs', f.dir, b.id], { encoding: 'utf8', timeout: 30000 });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.ok(f.db.prepare('SELECT demandAt FROM oz_ship WHERE posting=?').get('restart').demandAt);
    const n = f.writes.length; await run(b); assert.equal(f.writes.length, n);
  });

  await t.test('withdrawal failure recovers only withdrawal; demand is unchanged', async () => {
    await f.add('retire-failure'); const b = await run(await confirm(await preview()));
    const demandCount = docs('demand').length; f.controls.lose = 'retireorder';
    assert.equal((await f.call('retire', { batchId: b.id })).status, 502);
    await f.server.closeDb(); await run(b, 'retire');
    assert.equal(docs('demand').length, demandCount);
    assert.equal(docs('retireorder').filter(d => d.externalCode.includes(b.id)).length, 1);
  });

  await t.test('SQLite attempt claim also prevents duplicate writes from another server process', async () => {
    await f.add('process-race'); const b = await confirm(await preview());
    let release; f.controls.gate = new Promise(resolve => { release = resolve; });
    const pending = f.call('demand', { batchId: b.id });
    for(let i=0;i<300 && !docs('demand').some(d=>d.externalCode.includes(b.id));i++) await new Promise(r=>setTimeout(r,10));
    try {
      assert.ok(docs('demand').some(d=>d.externalCode.includes(b.id)));
      writeFileSync(join(f.dir,'synthetic-state.json'),JSON.stringify(f.save()));
      const child=spawnSync(process.execPath,['test-support/ozon-batch-restart.mjs',f.dir,b.id],{encoding:'utf8',timeout:30000});
      assert.equal(child.status,0,child.stdout+child.stderr);
    } finally {release();f.controls.gate=null;}
    ok(await pending);assert.equal(docs('demand').filter(d=>d.externalCode.includes(b.id)).length,1);
  });

  await t.test('cancelled, unshipped, old processed, missing items and unadmitted postings are excluded', async () => {
    await f.add('cancelled', { status: 'cancelled' }); await f.add('failed', { error: 'ship failed' });
    await f.add('unknown', { admitted: false }); await f.add('missing');
    f.db.prepare("UPDATE oz_ship SET items=NULL WHERE posting='missing'").run();
    await f.add('good'); const p = await preview(); assert.deepEqual(p.snapshot.map(r => r.posting), ['good']);
    assert.equal(p.excluded.length, 3);
    assert.ok(!p.snapshot.some(r => ['first','second'].includes(r.posting)));
    await run(await confirm(p));
  });

  await t.test('plain batch needs no withdrawal document', async () => {
    await f.add('plain', { marked: false }); const b = await run(await confirm(await preview()));
    assert.equal(b.retire.state, 'not_required'); const count = f.writes.length;
    await run(b, 'retire'); assert.equal(f.writes.length, count);
  });

  await t.test('cancellation and missing marking acknowledgement after preview stop confirmation', async () => {
    await f.add('cancel-after-preview'); const p = await preview(); f.postings.get('cancel-after-preview').status = 'cancelled';
    assert.equal((await f.call('confirm', { previewId: p.id })).status, 409);
    await f.add('no-ack'); f.db.prepare("UPDATE mark SET wbAt=NULL WHERE orderId='no-ack'").run();
    assert.ok((await preview()).excluded.some(r => r.posting === 'no-ack'));
  });

  await t.test('changed external composition blocks retry, including swapped code ownership', async () => {
    const doc = f.documents.get(first.retire.documentId), original = structuredClone(doc);
    doc.positions[0].trackingCodes[0].cis = 'another-code';
    const before = f.writes.length;
    assert.equal((await f.call('retire', { batchId: first.id })).status, 409);
    assert.equal(f.writes.length, before); Object.assign(doc, original);
    await run(first, 'retire');
  });

  await t.test('pagination reads every position and verifies code-to-product mapping', async () => {
    await f.add('many-lines',{quantity:1001}); const b = await confirm(await preview());
    f.controls.beforeWrite=doc=>{doc.positions=Array.from({length:1001},()=>({...doc.positions[0],quantity:1}));};
    const done=await run(b);assert.equal(done.demand.state,'confirmed');
    const doc=f.documents.get(done.demand.documentId);doc.positions[1000].quantity=2;
    const n=f.writes.length;assert.equal((await f.call('demand',{batchId:b.id})).status,409);assert.equal(f.writes.length,n);
    doc.positions[1000].quantity=1;
    await run(b,'retire');
  });

  await t.test('activation and account boundaries remain enforced for saved batches', async () => {
    const n=f.writes.length;
    f.db.prepare('UPDATE oz_batch SET epoch=? WHERE id=?').run('another-activation',first.id);
    assert.equal((await f.call('demand',{batchId:first.id})).status,409);
    f.db.prepare('UPDATE oz_batch SET epoch=? WHERE id=?').run('isolated-oz-batches',first.id);
    f.db.prepare('UPDATE oz_batch SET account=? WHERE id=?').run('other-account',first.id);
    assert.equal((await f.call('demand',{batchId:first.id})).status,409);
    f.db.prepare('UPDATE oz_batch SET account=? WHERE id=?').run('oz',first.id);
    writeFileSync(f.activation,JSON.stringify({...f.manifest,enabled:false}));
    assert.equal((await f.call('demand',{batchId:first.id})).status,423);
    writeFileSync(f.activation,JSON.stringify(f.manifest));
    assert.equal(f.writes.length,n);
  });

  await t.test('absent external document after an attempted write never triggers blind creation', async () => {
    await f.add('uncertain'); const b = await confirm(await preview()); f.controls.beforeFailure = 'demand';
    assert.equal((await f.call('demand', { batchId: b.id })).status, 502);
    const n = f.writes.length; const retry = await f.call('demand', { batchId: b.id });
    assert.equal(retry.status, 409); assert.match(retry.body.error, /неизвестен/); assert.equal(f.writes.length,n);
    assert.match(ok(await f.call('')).batches.find(x => x.id === b.id).issue, /неизвестен/);
  });

  await t.test('yesterday remains immutable and history survives DB reopening', async () => {
    const before = structuredClone([...f.documents]);
    await f.add('yesterday-late', { supply: 'oz:2026-10-14' });
    await run(await confirm(await preview('oz:2026-10-14')));
    for (const [id, doc] of before) assert.deepEqual(f.documents.get(id), doc);
    await f.server.closeDb(); assert.ok(ok(await f.call('')).batches.some(b => b.id === first.id && b.retire.state === 'confirmed'));
  });

  await t.test('stale day-wide clients and picker cannot write documents', async () => {
    const before = f.writes.length;
    assert.equal((await f.request('/assembly/demand', { supply })).status, 409);
    assert.equal((await f.request('/assembly/retire', { supply })).status, 409);
    ok(await f.request('/users', { create: true, login: 'picker', name: 'Сборщик', password: 'isolated-picker', role: 'picker' }));
    const r = await f.request('/login', { login: 'picker', password: 'isolated-picker' });
    const cookie = r.headers['set-cookie'].split(';')[0] + '; fbs_acc=oz';
    assert.equal((await f.request('/assembly/oz/batches/confirm', { previewId: first.preview }, cookie)).status, 403);
    assert.equal(f.writes.length, before);
  });
});
