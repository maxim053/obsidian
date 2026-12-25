import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {warehouseCycleFixture} from './test-support/warehouse-cycle-fixture.mjs';

const mode=process.env.FBS_SPLIT_RECOVERY;
if(!mode)for(const name of ['before-lineage','after-lineage','foreign-child'])test('Разделение Ozon после обрыва: '+name,()=>{
  const env={...process.env,FBS_SPLIT_RECOVERY:name};delete env.NODE_TEST_CONTEXT;
  const r=spawnSync(process.execPath,['--test',import.meta.filename],{env,encoding:'utf8',timeout:30000});assert.equal(r.status,0,r.stdout+r.stderr);
});
else test(mode,async t=>{
  const f=await warehouseCycleFixture();t.after(()=>f.close());f.postings.delete('CYCLE-001');f.postings.delete('CYCLE-003');
  const cookie=await f.login('lead','oz'),call=(p,b)=>f.request(p,b,cookie),ok=r=>{assert.equal(r.status,200,JSON.stringify(r));return r.body;};
  const a=ok(await call('/assembly')),supply=a.supply.id,root='CYCLE-002',numbers=['CYCLE-002-A','CYCLE-002-B'];
  for(const [i,o]of a.orders.entries())ok(await call('/assembly/ki',{supply,orderId:o.id,sku:o.skus[0],ki:'010462045861087121'+String(i+1).padStart(13,'0')+'\x1d91TEST\x1d92SYNTHETIC'}));
  const provider=globalThis.fetch;let childReads=0,failed=false;
  globalThis.fetch=async(url,options={})=>{
    const path=new URL(url).pathname,body=options.body?JSON.parse(options.body):{};
    if(path==='/v3/posting/fbs/get'&&numbers.includes(body.posting_number)){
      childReads++;
      if(!failed&&childReads===(mode==='after-lineage'?3:1)){failed=true;throw Error('Учебный обрыв чтения дочернего отправления');}
    }
    if(path==='/v4/posting/fbs/ship'){
      const parent=structuredClone(f.postings.get(root));await provider(url,options);
      for(const number of numbers)f.postings.set(number,{...parent,posting_number:number,parent_posting_number:root,status:'awaiting_deliver',products:[{...parent.products[0],quantity:1}]});
      f.postings.delete(root);
      return new Response(JSON.stringify({result:numbers}),{headers:{'content-type':'application/json'}});
    }
    return provider(url,options);
  };
  process.env.FBS_WORKERS_ENABLED='1';assert.equal((await call('/assembly/oz/complete',{supply,orderId:root})).status,409);assert.ok(failed);
  await f.server.closeDb();
  if(mode==='foreign-child'){
    f.postings.get(numbers[0]).parent_posting_number='OTHER';
    assert.notEqual((await call('/assembly/oz/complete',{supply,orderId:root})).status,200);
    assert.equal(f.db.prepare('SELECT result FROM oz_ship WHERE posting=?').get(root).result,null);
    f.postings.get(numbers[0]).parent_posting_number=root;
  }
  ok(await call('/assembly/oz/complete',{supply,orderId:root}));
  assert.deepEqual(JSON.parse(f.db.prepare('SELECT result FROM oz_ship WHERE posting=?').get(root).result),numbers);
  assert.equal(f.state.events.filter(e=>e.path==='/v4/posting/fbs/ship').length,1);
  const preview=ok(await call('/assembly/oz/batches/preview',{supply})),batch=ok(await call('/assembly/oz/batches/confirm',{previewId:preview.id}));
  ok(await call('/assembly/oz/batches/demand',{batchId:batch.id}));
  assert.equal([...f.documents.values()].find(d=>d.kind==='demand').positions.reduce((n,p)=>n+p.quantity,0),2);
  await f.server.closeDb();ok(await call('/assembly/oz/complete',{supply,orderId:root}));
  assert.equal(f.state.events.filter(e=>e.path==='/v4/posting/fbs/ship').length,1);assert.equal(f.state.unexpected.length,0);
});
