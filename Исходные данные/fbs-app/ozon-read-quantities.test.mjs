import {test} from 'node:test';import assert from 'node:assert/strict';import {batchFixture} from './test-support/ozon-batch-fixture.mjs';
test('Ozon: количество экземпляров не округляется и состав SKU однозначен',async t=>{
 const f=await batchFixture();t.after(()=>f.close());const p={posting_number:'00001-001-1',products:[{sku:10,quantity:1}]};
 for(const quantity of [0,-1,1.5,'bad',null,Infinity,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>f.server.ozUnits([{...p,products:[{sku:10,quantity}]}],new Map()),/состав|колич|Ozon/);
 assert.throws(()=>f.server.ozUnits([{...p,products:[{sku:10,quantity:1},{sku:10,quantity:1}]}],new Map()),/состав|SKU|Ozon/);
 const units=f.server.ozUnits([{...p,products:[{sku:10,quantity:2},{sku:20,quantity:1}]}],new Map());assert.equal(units.length,3);assert.deepEqual(units.map(u=>u.id),['00001-001-1#10#1','00001-001-1#10#2','00001-001-1#20#1']);
});
