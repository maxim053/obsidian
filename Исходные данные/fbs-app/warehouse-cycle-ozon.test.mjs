import {test} from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {warehouseCycleFixture} from './test-support/warehouse-cycle-fixture.mjs';

test('Сквозной Ozon: разные товары и экземпляры, ЧЗ, ship, этикетки, партия, отмена и перезапуск',async t=>{
  const f=await warehouseCycleFixture();t.after(()=>f.close());process.env.FBS_WORKERS_ENABLED='1';
  const picker=await f.login('picker','oz'),lead=await f.login('lead','oz');
  const matrix=[];t.after(()=>{if(process.env.AUDIT_ISOLATION_ROOT)writeFileSync(join(process.env.AUDIT_ISOLATION_ROOT,'cycle-ozon-matrix.json'),JSON.stringify(matrix,null,2));});
  const call=async(role,path,body,status=200)=>{
    const r=await f.request(path,body,{picker,lead}[role]);
    matrix.push({operation:path,role,before:body??null,service:'локальная подмена',expectedStatus:status,actualStatus:r.status,result:r.body,method:'настоящий HTTP handler'});
    assert.equal(r.status,status,JSON.stringify(r));return r.body;
  };
  const wait=async(fn)=>{for(let i=0;i<300;i++){if(fn())return;await new Promise(r=>setTimeout(r,10));}assert.fail('Учебный ship не завершился');};
  const first=await call('picker','/assembly');const supply=first.supply.id;
  assert.equal(first.orders.length,5);
  assert.equal(first.orders.filter(o=>o.posting==='CYCLE-001').length,2);
  assert.equal(first.orders.filter(o=>o.posting==='CYCLE-002').length,2);
  let serial=0;
  for(const order of first.orders) {
    if(order.marked) {
      const ki='010462045861087121'+String(++serial).padStart(13,'0')+'\x1d91TEST\x1d92SYNTHETIC';
      await call('picker','/assembly/ki',{supply,orderId:order.id,sku:order.skus[0],ki});
    } else await call('picker','/assembly/done',{supply,orderIds:[order.id]});
  }
  await wait(()=>f.db.prepare('SELECT count(*) n FROM oz_ship WHERE result IS NOT NULL AND err IS NULL').get().n===3);
  assert.equal(f.state.events.filter(e=>e.path==='/v4/posting/fbs/ship').length,3);
  assert.equal(f.db.prepare('SELECT count(*) n FROM mark WHERE wbAt IS NOT NULL').get().n,3);
  assert.equal(f.state.customers.filter(c=>c.name.startsWith('CYCLE')).every(c=>c.applicable),true,'Ship сам по себе не снимает физический резерв');
  await f.server.closeDb();
  t.mock.timers.enable({apis:['Date'],now:Date.now()+60000});
  for(const posting of f.postings.keys()) {
    await call('picker','/assembly/oz/label?id='+posting+'&supply='+supply);
    assert.equal(f.db.prepare('SELECT printedAt FROM oz_ship WHERE posting=?').get(posting).printedAt,null);
    await call('picker','/assembly/oz/printed',{labels:[{posting,supply}]});
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM oz_label_document WHERE active=1').get().n,3);
  await call('picker','/assembly/oz/batches/preview',{supply},403);
  const preview=await call('lead','/assembly/oz/batches/preview',{supply});
  assert.equal(preview.snapshot.length,3);
  const batch=await call('lead','/assembly/oz/batches/confirm',{previewId:preview.id});
  await call('lead','/assembly/oz/batches/demand',{batchId:batch.id});
  const demand=[...f.documents.values()].find(d=>d.kind==='demand');
  assert.equal(demand.positions.reduce((n,p)=>n+p.quantity,0),5);
  await wait(()=>f.state.customers.filter(c=>c.name.startsWith('CYCLE')).every(c=>!c.applicable));
  assert.equal(f.state.customers.filter(c=>c.name.startsWith('CYCLE')).every(c=>!c.applicable),true);
  const before=JSON.stringify(demand),stockBefore=JSON.stringify(f.stores.map(f.stock));
  f.postings.get('CYCLE-002').status='cancelled';
  const selection=await call('lead','/assembly/oz/batches/retire-preview',{batchId:batch.id});
  assert.equal(selection.selection.codes,1);assert.equal(selection.selection.excluded.length,1);
  await call('lead','/assembly/oz/batches/retire',{batchId:batch.id,retireToken:selection.selection.token});
  const retirement=[...f.documents.values()].find(d=>d.kind==='retireorder');
  assert.equal(retirement.positions.flatMap(p=>p.trackingCodes??[]).length,1);
  assert.equal(JSON.stringify(demand),before,'Отмена не откатывает уже выполненную физическую отгрузку');
  assert.equal(JSON.stringify(f.stores.map(f.stock)),stockBefore);
  const count=f.documents.size;await f.server.closeDb();
  await call('lead','/assembly/oz/batches/retire',{batchId:batch.id,retireToken:selection.selection.token});
  assert.equal(f.documents.size,count);assert.equal(f.state.events.filter(e=>e.path==='/v4/posting/fbs/ship').length,3);
  assert.equal(f.state.unexpected.length,0);
});
