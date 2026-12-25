import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {warehouseCycleFixture} from './test-support/warehouse-cycle-fixture.mjs';

const mode=process.env.FBS_READBACK_CASE;
const cases=['append-before','append-empty','append-changed','append-other-code','set-before','set-other-code','set-unconfirmed','loss-before','loss-changed','loss-other-store'];
if(!mode)for(const name of cases)test('Сверка без повторной записи: '+name,()=>{
  const env={...process.env,FBS_READBACK_CASE:name};delete env.NODE_TEST_CONTEXT;
  const child=spawnSync(process.execPath,['--test',import.meta.filename],{env,encoding:'utf8',timeout:30000});
  assert.equal(child.status,0,child.stdout+child.stderr);
});
else test(mode,async t=>{
  const f=await warehouseCycleFixture();t.after(()=>f.close());
  const oz=mode.startsWith('set'),cookie=await f.login('lead',oz?'oz':'1');
  const call=(p,b)=>f.request(p,b,cookie),ok=r=>{assert.equal(r.status,200,JSON.stringify(r));return r.body;};
  const code=n=>'010462045861087121'+String(n).padStart(13,'0')+'\x1d91TEST\x1d92SYNTHETIC';
  let path,body,retryPath;
  if(oz) {
    f.postings.delete('CYCLE-001');f.postings.delete('CYCLE-003');
    const assembly=ok(await call('/assembly')),supply=assembly.supply.id;
    for(const [i,o]of assembly.orders.entries())ok(await call('/assembly/ki',{supply,orderId:o.id,sku:o.skus[0],ki:code(i+1)}));
    process.env.FBS_WORKERS_ENABLED='1';path='/v6/fbs/posting/product/exemplar/set';
    f.state.faults.push({path,mode:mode==='set-before'?'before':'after',remaining:1});
    body={supply,orderId:'CYCLE-002'};retryPath='/assembly/oz/complete';
    assert.equal((await call(retryPath,body)).status,409);
    if(mode==='set-other-code')f.postings.get('CYCLE-002').exemplars[0].exemplars[0].marks[0].mark=code(99);
    if(mode==='set-unconfirmed')f.state.faults.push({path:'/v5/fbs/posting/product/exemplar/status',mode:'empty',body:{status:'validation_in_process'},remaining:1});
  } else if(mode.startsWith('loss')) {
    const {supplyId:supply}=ok(await call('/assembly/take',{count:6}));ok(await call('/assembly?supply='+supply));
    ok(await call('/assembly/done',{supply,orderId:910001,lost:true}));
    const order=f.state.orders.find(o=>o.id===910001);order.wbStatus='canceled_by_client';order.removed=true;
    path='/api/remap/1.2/entity/loss';body={supply};retryPath='/assembly/loss';
    f.state.faults.push({path,method:'POST',mode:mode==='loss-before'?'before':'after',remaining:1});
    assert.notEqual((await call(retryPath,body)).status,200);
    const doc=[...f.documents.values()].find(d=>d.kind==='loss');
    if(mode==='loss-changed')doc.positions[0].quantity++;
    if(mode==='loss-other-store')doc.store.meta.href+='/other';
  } else {
    const {supplyId:supply}=ok(await call('/assembly/take',{count:6}));ok(await call('/assembly?supply='+supply));
    ok(await call('/assembly/ki',{supply,orderId:910003,sku:'2048073564799',ki:code(1)}));
    const first=ok(await call('/assembly/retire',{supply}));path='/api/remap/1.2/entity/retireorder/'+first.id+'/positions';
    ok(await call('/assembly/ki',{supply,orderId:910004,sku:'2048073564799',ki:code(2)}));
    f.state.faults.push({path,method:'POST',mode:mode==='append-before'?'before':mode==='append-empty'?'empty':'after',remaining:1});
    body={supply};retryPath='/assembly/retire';assert.notEqual((await call(retryPath,body)).status,200);
    const doc=f.documents.get(first.id);
    if(mode==='append-changed')doc.positions[0].quantity++;
    if(mode==='append-other-code')doc.positions[0].trackingCodes[0].cis=code(99).split('\x1d')[0];
  }
  await f.server.closeDb();const events=f.state.events.filter(e=>e.path===path&&e.method==='POST').length;
  assert.notEqual((await call(retryPath,body)).status,200);
  assert.equal(f.state.events.filter(e=>e.path===path&&e.method==='POST').length,events,'Сомнительный результат не вызывает повтор внешней записи');
  if(mode==='set-unconfirmed') {
    ok(await call(retryPath,body));assert.equal(f.state.events.filter(e=>e.path===path&&e.method==='POST').length,events);
  }
  assert.equal(f.state.unexpected.length,0);
});
