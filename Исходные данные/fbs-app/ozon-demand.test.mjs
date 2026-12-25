import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('Ozon transition: old daily history is preserved and uncertain operations are reconciled read-only', async t => {
  const f = await batchFixture(); t.after(() => f.close());
  const supply = 'oz:2026-10-01', base = 'https://api.moysklad.ru/api/remap/1.2/entity/';
  const p = { assortment: { meta: { href: base+'variant/shirt', type: 'variant' } }, quantity: 1, price: 12000 };
  const old = { id: 'legacy-demand', kind: 'demand', name: 'Старая отгрузка', externalCode: `oz:demand:${supply}`, applicable: true,
    organization: { meta: { href: base+'organization/10000000-0000-4000-8000-000000000003' } },
    store: { meta: { href: base+'store/placeholder' } }, positions: [p] };
  await f.add('reference', { supply: 'oz:2026-10-15' });
  let preview = await f.call('preview', { supply:'oz:2026-10-15' });
  let batch = await f.call('confirm', { previewId: preview.body.id });
  assert.equal((await f.call('demand', { batchId: batch.body.id })).status,200);
  const ref = [...f.documents.values()][0]; old.store=ref.store; old.agent=ref.agent;
  const oldWrites = f.writes.length;
  await f.add('already', { supply, demandAt: Date.now() });
  await f.add('late', { supply }); f.documents.set(old.id,old);
  const before = JSON.stringify(old);
  preview = await f.call('preview', { supply }); assert.equal(preview.status,200,JSON.stringify(preview.body));
  assert.deepEqual(preview.body.snapshot.map(r=>r.posting),['late']);
  batch = await f.call('confirm', { previewId:preview.body.id }); assert.equal(batch.status,200);
  assert.equal((await f.call('demand', { batchId:batch.body.id })).status,200);
  assert.equal(JSON.stringify(old),before,'new batch never changes the old daily document');
  assert.equal(f.writes.length,oldWrites+1);
  assert.ok((await f.call('')).body.legacy.some(r=>r.supply===supply && r.processed===1));
  const history=await f.request(`/assembly/oz/batches/legacy?supply=${supply}`);
  assert.equal(history.status,200);assert.deepEqual(history.body.rows.map(r=>r.posting),['already']);
  assert.equal(history.body.rows[0].items[0].quantity,1);

  const retiredDay='oz:2026-10-02'; await f.add('retired-only',{supply:retiredDay});
  const code=f.db.prepare("SELECT ki FROM mark WHERE orderId='retired-only'").get().ki;
  f.documents.set('old-retire',{id:'old-retire',kind:'retireorder',externalCode:`oz:retire:${retiredDay}`,
    positions:[{...p,trackingCodes:[{cis:code,type:'trackingcode'}]}]});
  preview=await f.call('preview',{supply:retiredDay});assert.equal(preview.status,200);
  assert.equal(preview.body.postings,0);assert.match(preview.body.excluded[0].reason,/уже оформлены/);

  const pendingDay='oz:2026-10-03';await f.add('pending-old',{supply:pendingDay});
  const pendingDoc={...structuredClone(old),id:'pending-doc',externalCode:`oz:demand:${pendingDay}`};
  f.documents.set(pendingDoc.id,pendingDoc);
  const after=JSON.stringify([[JSON.stringify([p.assortment.meta.href,null,p.price]),1]]);
  const plan={supply:pendingDay,id:null,postings:['pending-old'],body:{...pendingDoc},before:'[]',after,eligible:[]};
  const serialized=JSON.stringify(plan);
  f.db.prepare('INSERT INTO oz_demand_pending VALUES(?,?)').run(pendingDay,serialized);
  assert.equal((await f.call('preview',{supply:pendingDay})).status,409);
  const n=f.writes.length;
  const reconciled=await f.call('legacy-reconcile',{supply:pendingDay});assert.equal(reconciled.status,200,JSON.stringify(reconciled.body));
  assert.equal(f.writes.length,n);assert.ok(f.db.prepare("SELECT demandAt FROM oz_ship WHERE posting='pending-old'").get().demandAt);
  assert.equal(f.db.prepare('SELECT plan FROM oz_batch_legacy WHERE supply=?').get(pendingDay).plan,serialized);
  assert.equal((await f.call('preview',{supply:pendingDay})).body.postings,0);

  const uncertainDay='oz:2026-10-04';await f.add('unknown-old',{supply:uncertainDay});
  const uncertain={...plan,supply:uncertainDay,postings:['unknown-old'],body:{...plan.body,externalCode:`oz:demand:${uncertainDay}`}};
  f.db.prepare('INSERT INTO oz_demand_pending VALUES(?,?)').run(uncertainDay,JSON.stringify(uncertain));
  const result=await f.call('legacy-reconcile',{supply:uncertainDay});assert.equal(result.status,502);assert.match(result.body.error,/ручная сверка/);
  assert.equal(f.writes.length,n);assert.equal(f.db.prepare("SELECT demandAt FROM oz_ship WHERE posting='unknown-old'").get().demandAt,null);
  assert.ok(f.db.prepare('SELECT 1 FROM oz_demand_pending WHERE supply=?').get(uncertainDay));
  f.db.prepare('UPDATE oz_demand_pending SET plan=? WHERE supply=?').run(JSON.stringify({
    ...uncertain, body: plan.body, id: pendingDoc.id,
  }), uncertainDay);
  const wrongDay=await f.call('legacy-reconcile',{supply:uncertainDay});
  assert.equal(wrongDay.status,502);assert.match(wrongDay.body.error,/другому дню/);
  assert.equal(f.writes.length,n);assert.equal(f.db.prepare("SELECT demandAt FROM oz_ship WHERE posting='unknown-old'").get().demandAt,null);
});
