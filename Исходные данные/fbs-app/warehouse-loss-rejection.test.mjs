import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {warehouseCycleFixture} from './test-support/warehouse-cycle-fixture.mjs';

const mode=process.env.FBS_LOSS_REJECT_CASE;
if(!mode)for(const name of ['create-401','create-403','create-429','append-401','append-429','create-500','append-500'])test('Списание после отказа: '+name,()=>{
  const env={...process.env,FBS_LOSS_REJECT_CASE:name};delete env.NODE_TEST_CONTEXT;
  const child=spawnSync(process.execPath,['--test',import.meta.filename],{env,encoding:'utf8',timeout:30000});
  assert.equal(child.status,0,child.stdout+child.stderr);
});
else test(mode,async t=>{
  const f=await warehouseCycleFixture();t.after(()=>f.close());const cookie=await f.login('lead');
  const call=(p,b)=>f.request(p,b,cookie),ok=r=>{assert.equal(r.status,200,JSON.stringify(r));return r.body;};
  const {supplyId:supply}=ok(await call('/assembly/take',{count:6}));ok(await call('/assembly?supply='+supply));
  const lost=async id=>{ok(await call('/assembly/done',{supply,orderId:id,lost:true}));const o=f.state.orders.find(o=>o.id===id);o.wbStatus='canceled_by_client';o.removed=true;};
  await lost(910001);let path='/api/remap/1.2/entity/loss';const append=mode.startsWith('append');
  if(append){const first=ok(await call('/assembly/loss',{supply}));path+='/'+first.id+'/positions';await lost(910002);}
  f.state.faults.push({path,method:'POST',mode:'status',status:Number(mode.slice(-3)),remaining:1});
  assert.notEqual((await call('/assembly/loss',{supply})).status,200);
  await f.server.closeDb();t.mock.timers.enable({apis:['Date'],now:Date.now()+60000});
  const retry=await call('/assembly/loss',{supply});
  const events=f.state.events.filter(e=>e.path===path&&e.method==='POST');
  if(mode.endsWith('500')){
    assert.notEqual(retry.status,200,JSON.stringify(retry));assert.equal(events.length,1);
  }else{
    const result=ok(retry);assert.equal(result.pending,undefined,JSON.stringify(result));
    assert.equal(events.length,2);assert.deepEqual(events[0].body,events[1].body,'Исходное тело, включая время, не меняется');
    const docs=[...f.documents.values()],loss=docs.filter(d=>d.kind==='loss');assert.equal(loss.length,1);
    assert.equal(loss[0].positions.reduce((n,p)=>n+p.quantity,0),append?2:1);
    assert.equal(docs.find(d=>d.kind==='demand').positions.reduce((n,p)=>n+p.quantity,0),append?4:5);
    ok(await call('/assembly/loss',{supply}));assert.equal(f.state.events.filter(e=>e.path===path&&e.method==='POST').length,2);
  }
  assert.equal(f.state.unexpected.length,0);
});
