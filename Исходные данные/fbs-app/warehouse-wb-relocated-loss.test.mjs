import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {warehouseCycleFixture} from './test-support/warehouse-cycle-fixture.mjs';

const mode=process.env.FBS_RELOCATED_LOSS;
const cases=['active','cancelled','cancelled-removed','marked-lost','foreign-target','missing-target-member','unmarked-neighbour'];
if(!mode)for(const scenario of cases)test('Закрытие WB после переноса ненайденного: '+scenario,()=>{
  const env={...process.env,FBS_RELOCATED_LOSS:scenario};delete env.NODE_TEST_CONTEXT;
  const r=spawnSync(process.execPath,['--test',import.meta.filename],{env,encoding:'utf8',timeout:30000});
  assert.equal(r.status,0,r.stdout+r.stderr);
});
else test(mode,async t=>{
  const f=await warehouseCycleFixture();t.after(()=>f.close());
  const lead=await f.login('lead'),picker=await f.login();
  const call=(path,body,cookie=lead)=>f.request(path,body,cookie);
  const ok=r=>{assert.equal(r.status,200,JSON.stringify(r));return r.body;};
  const {supplyId:supply}=ok(await call('/assembly/take',{count:6}));
  for(const o of f.state.orders.filter(o=>o.account==='1'&&o.id!==910006)){
    ok(await call(o.id<910003?'/assembly/done':'/assembly/ki',o.id<910003?{supply,orderId:o.id}:
      {supply,orderId:o.id,sku:o.skus[0],ki:'010462045861087121'+String(o.id).padStart(13,'0')+'\x1d91TEST\x1d92SYNTHETIC'},picker));
    const label=ok(await call('/wb/api/v3/orders/stickers?type=png&width=40&height=30',{orders:[o.id]},picker)).stickers[0];
    assert.equal((await call('/assembly/sticker',{supply,orderId:o.id,partA:label.partA,partB:label.partB,barcode:label.barcode},picker)).status,204);
  }
  if(mode==='marked-lost')ok(await call('/assembly/ki',{supply,orderId:910006,sku:'2048073564799',
    ki:'0104620458610871210000000910006\x1d91TEST\x1d92SYNTHETIC'},picker));
  ok(await call('/assembly/done',{supply,orderId:910006,lost:true},picker));
  const loss=ok(await call('/assembly/loss',{supply}));assert.equal(loss.moved,1);
  const moved=f.state.orders.find(o=>o.id===910006),target=moved.supplyId;
  if(mode.startsWith('cancelled'))moved.wbStatus='canceled_by_client';
  if(mode==='cancelled-removed')moved.removed=true;
  if(mode==='foreign-target')moved.supplyId='WB-FOREIGN';
  if(mode==='missing-target-member')f.state.faults.push({path:`/api/marketplace/v3/supplies/${target}/order-ids`,mode:'empty',body:{orderIds:[]}});
  if(mode==='unmarked-neighbour')f.state.orders.find(o=>o.id===910005).supplyId=target;
  await f.server.closeDb();
  const before=JSON.stringify([...f.documents]);
  if(['foreign-target','missing-target-member','unmarked-neighbour'].includes(mode)){
    for(const path of ['/assembly/resend','/assembly/retire','/assembly/deliver'])assert.notEqual((await call(path,{supply})).status,200);
    assert.equal(JSON.stringify([...f.documents]),before);assert.equal(f.state.supplies.find(s=>s.id===supply).done,false);return;
  }
  const markSends=f.state.events.filter(e=>e.method==='PUT'&&e.path.includes('/910006/')).length;
  ok(await call('/assembly/resend',{supply}));
  assert.equal(f.state.events.filter(e=>e.method==='PUT'&&e.path.includes('/910006/')).length,markSends);
  assert.equal(ok(await call('/assembly/retire',{supply})).added,3);
  const retired=JSON.stringify([...f.documents]);
  await f.server.closeDb();ok(await call('/assembly/retire',{supply}));
  assert.equal(JSON.stringify([...f.documents]),retired);
  assert.equal(ok(await call('/assembly/deliver',{supply})).delivered,true);
  assert.equal(f.state.supplies.find(s=>s.id===target).done,false);
  await f.server.closeDb();assert.equal((await call('/assembly/deliver',{supply})).status,400);
  assert.equal(f.state.events.filter(e=>e.path.endsWith('/deliver')&&e.method==='PATCH').length,1);
  assert.equal(f.state.unexpected.length,0);
});
