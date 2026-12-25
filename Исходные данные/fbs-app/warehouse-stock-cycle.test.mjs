import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {warehouseCycleFixture} from './test-support/warehouse-cycle-fixture.mjs';

test('Склад: размещение, подбор, перемещение, пересчёт, два склада и восстановление',async t=>{
  const f=await warehouseCycleFixture();t.after(()=>f.close());
  const roles={picker:await f.login(),picker2:await f.login('picker2'),lead:await f.login('lead')};
  const matrix=[];t.after(()=>{if(process.env.AUDIT_ISOLATION_ROOT)writeFileSync(join(process.env.AUDIT_ISOLATION_ROOT,'cycle-stock-matrix.json'),JSON.stringify(matrix,null,2));});
  const call=async(role,path,body,status=200)=>{
    const before=f.stores.map(f.stock),r=await f.request(path,body,roles[role]);
    matrix.push({operation:path,role,request:body??null,before,external:'синтетический МойСклад',expectedStatus:status,status:r.status,result:r.body,after:f.stores.map(f.stock),method:'HTTP + остатки внешней подмены'});
    assert.equal(r.status,status,path+': '+JSON.stringify(r.body));return r.body;
  };
  const code=n=>'010462045861087121'+String(n).padStart(13,'0');
  const stock=(acc,good,slot)=>f.stock(f.stores[acc-1]).find(r=>r.assortmentId===good&&r.slotId===`slot-${acc-1}-${slot}`)?.stock??0;
  for(const path of ['/slots','/slot?name=A-111','/slot/where?id=shirt','/label/search?q=рубашка','/spread/sectors','/slot/check/list'])await call('picker',path);
  await call('picker','/spread/open',{src:'A-111'});await call('picker','/spread/target',{src:'A-111',dst:'B-222'});
  const scan={src:'A-111',dst:'B-222',acc:'1',code:code(301)};
  await call('picker','/spread/scan',scan);await call('picker2','/spread/scan',scan,409);
  await call('picker','/spread/scan',{...scan,code:'1234567890123'});
  await call('picker','/spread/scan',{...scan,code:'1234567890123'});
  await call('picker','/spread/scan',{...scan,acc:'2',code:code(302)});
  assert.equal(stock(1,'shirt','a'),20,'Скан сам не проводит перемещение');
  await call('picker','/spread/move',{src:'A-111'},403);
  await f.server.closeDb();await call('picker','/spread?src=A-111');
  const moved=await call('lead','/spread/move',{src:'A-111'});assert.equal(moved.qty,4);
  assert.equal(stock(1,'shirt','a'),19);assert.equal(stock(1,'shirt','b'),1);
  assert.equal(stock(1,'bag','a'),18);assert.equal(stock(1,'bag','b'),2);
  assert.equal(stock(2,'shirt','a'),19);assert.equal(stock(2,'shirt','b'),1);
  const count=f.documents.size;await call('lead','/spread/move',{src:'A-111'},400);assert.equal(f.documents.size,count);
  const {task}=await call('lead','/task',{goodId:'shirt',dst:'C-333',qty:2});
  const lock={supply:'task:'+task.id,group:'1:a-111'};
  await call('picker','/assembly/lock',lock);await call('picker2','/assembly/lock',lock,409);
  for(const n of [303,304])await call('picker','/task/scan',{id:task.id,src:'A-111',acc:'1',code:code(n)});
  await call('picker','/assembly/unlock',lock);
  await f.server.closeDb();const taskMove=await call('lead','/task/move',{id:task.id});assert.equal(taskMove.qty,2);
  await call('lead','/task/close',{id:task.id});assert.equal(stock(1,'shirt','a'),17);assert.equal(stock(1,'shirt','c'),2);
  await call('picker','/task',{goodId:'shirt',dst:'C-333',qty:1},403);
  const opened=await call('picker','/slot/check/open',{goodId:'bag'});
  const edit=(action,place,extra={})=>call('picker','/slot/check/edit',{id:opened.id,action,place,...extra});
  const place=opened.places.find(p=>p.key==='1:slot-0-b');assert.ok(place,JSON.stringify(opened.places));
  const requestId=randomUUID();await edit('scan',place.key,{code:'1234567890123',requestId});
  await edit('scan',place.key,{code:'1234567890123',requestId});
  for(const p of opened.places) {
    if(p.key!==place.key)for(let i=0;i<p.stock;i++)await edit('scan',p.key,{code:'1234567890123',requestId:randomUUID()});
    await edit('confirm',p.key,{counted:p.key===place.key?1:p.stock});
  }
  await edit('finish');await call('picker','/slot/check/correct',{id:opened.id},403);
  const before=JSON.stringify(f.stores.map(f.stock));const result=await call('lead','/slot/check/correct',{id:opened.id});
  assert.equal(result.docs.length,1);const draft=[...f.documents.values()].find(d=>d.kind==='loss');
  assert.equal(draft.applicable,false);assert.equal(draft.positions[0].quantity,1);
  assert.equal(JSON.stringify(f.stores.map(f.stock)),before,'Черновик не уменьшает остатки');
  const finalCount=f.documents.size;await f.server.closeDb();await call('lead','/slot/check/correct',{id:opened.id});
  assert.equal(f.documents.size,finalCount);assert.equal(f.state.unexpected.length,0);
});
