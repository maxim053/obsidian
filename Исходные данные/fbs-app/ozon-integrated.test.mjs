import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('Ozon integration audit: crash windows, cancellation, ambiguity and next Moscow day', async t => {
  const f = await batchFixture(); t.after(() => f.close());
  const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  const day = 'oz:2026-10-15';
  const make = async posting => {
    await f.add(posting);
    const p = ok(await f.call('preview', { supply: day }));
    return ok(await f.call('confirm', { previewId: p.id }));
  };
  async function crash(batch, kind) {
    await f.server.closeDb();
    writeFileSync(join(f.dir, 'synthetic-state.json'), JSON.stringify(f.save()));
    const child = spawnSync(process.execPath, ['test-support/ozon-batch-crash.mjs', f.dir, batch.id, kind], { encoding: 'utf8', timeout: 30000 });
    assert.equal(child.status, 85, child.stdout + child.stderr);
    const provider = JSON.parse(readFileSync(join(f.dir, 'provider-after-crash.json'), 'utf8'));
    for (const [id, document] of provider.documents) f.documents.set(id, document);
    assert.equal(f.db.prepare('SELECT state FROM oz_batch_operation WHERE batch=? AND kind=?').get(batch.id, kind === 'retire' ? 'retireorder' : kind).state, 'attempted');
    const n = f.writes.length;
    const result = ok(await f.call(kind, { batchId: batch.id }));
    assert.equal(f.writes.length, n, 'recovery must only read');
    assert.equal(result[kind === 'retire' ? 'retire' : 'demand'].state, 'confirmed');
    assert.equal([...f.documents.values()].filter(d => d.externalCode.includes(batch.id) && d.kind === (kind === 'retire' ? 'retireorder' : kind)).length, 1);
  }
  await t.test('actual abrupt death after demand creation before any local acknowledgement', async () => {
    const b = await make('crash-demand'); await crash(b, 'demand');
    assert.ok(f.db.prepare('SELECT demandAt FROM oz_ship WHERE posting=?').get('crash-demand').demandAt);
  });
  await t.test('actual abrupt death after withdrawal creation preserves the successful demand', async () => {
    const b = await make('crash-retire'); ok(await f.call('demand', { batchId: b.id }));
    const demands = JSON.stringify([...f.documents.values()].filter(d => d.kind === 'demand'));
    await crash(b, 'retire');
    assert.equal(JSON.stringify([...f.documents.values()].filter(d => d.kind === 'demand')), demands);
  });
  await t.test('cancellation after confirmation stops demand and reserve writes', async () => {
    const b = await make('cancel-before-doc'); f.postings.get('cancel-before-doc').status = 'cancelled';
    const n = f.writes.length, reserves = f.db.prepare('SELECT count(*) n FROM reserve_pending_v2').get().n;
    const r = await f.call('demand', { batchId: b.id }); assert.equal(r.status, 423); assert.match(r.body.error, /отмен|возврат/);
    assert.equal(f.writes.length, n); assert.equal(f.db.prepare('SELECT count(*) n FROM reserve_pending_v2').get().n, reserves);
    assert.equal(f.db.prepare('SELECT demandAt FROM oz_ship WHERE posting=?').get('cancel-before-doc').demandAt, null);
  });
  await t.test('multiple external matches stop recovery without a second write', async () => {
    const b = await make('ambiguous-document'); f.controls.lose = 'demand';
    assert.equal((await f.call('demand', { batchId: b.id })).status, 502);
    const doc = [...f.documents.values()].find(d => d.externalCode.includes(b.id));
    f.documents.set('duplicate-external', { ...structuredClone(doc), id: 'duplicate-external' });
    const n = f.writes.length, r = await f.call('demand', { batchId: b.id });
    assert.equal(r.status, 409); assert.match(r.body.error, /несколько/); assert.equal(f.writes.length, n);
    f.documents.delete('duplicate-external'); ok(await f.call('demand', { batchId: b.id }));
  });
  await t.test('tomorrow batch with yesterday Ozon deadline does not append yesterday documents', async () => {
    const before = JSON.stringify([...f.documents]);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 86400000 });
    try {
      const b = await make('tomorrow-old-deadline'); assert.equal(b.supply, day);
      assert.notEqual(b.day, '2026-10-15'); assert.equal(b.number, 1);
      ok(await f.call('demand', { batchId: b.id })); ok(await f.call('retire', { batchId: b.id }));
      assert.equal(JSON.stringify([...f.documents].slice(0, JSON.parse(before).length)), before);
    } finally { t.mock.timers.reset(); }
  });
});
