import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {warehouseCycleFixture} from './test-support/warehouse-cycle-fixture.mjs';

const mode=process.env.FBS_RECOVERY_BOUNDARY;
const cases=['demand-401','retire-401','retire-nextday-401','demand-before','demand-changed','retire-duplicate','ship-before','ship-changed','ship-cancelled','ship-other-root'];
if(!mode)for(const name of cases)test('Граница восстановления: '+name,()=>{
  const env={...process.env,FBS_RECOVERY_BOUNDARY:name};delete env.NODE_TEST_CONTEXT;
  const child=spawnSync(process.execPath,['--test',import.meta.filename],{env,encoding:'utf8',timeout:30000});
  assert.equal(child.status,0,child.stdout+child.stderr);
});
else test(mode,async t=>{
  const f=await warehouseCycleFixture();t.after(()=>f.close());
  const oz=mode.startsWith('ship'),lead=await f.login('lead',oz?'oz':'1');
  const call=(p,b)=>f.request(p,b,lead),ok=r=>{assert.equal(r.status,200,JSON.stringify(r));return r.body;};
  const code=n=>'010462045861087121'+String(n).padStart(13,'0')+'\x1d91TEST\x1d92SYNTHETIC';
  if(oz) {
    f.postings.delete('CYCLE-001');
    const a=ok(await call('/assembly')),supply=a.supply.id;
    for(const [i,o]of a.orders.filter(o=>o.posting==='CYCLE-002').entries())ok(await call('/assembly/ki',{supply,orderId:o.id,sku:o.skus[0],ki:code(i+1)}));
    process.env.FBS_WORKERS_ENABLED='1';
    f.state.faults.push({path:'/v4/posting/fbs/ship',mode:mode==='ship-before'?'before':'after',remaining:1});
    assert.equal((await call('/assembly/oz/complete',{supply,orderId:'CYCLE-002'})).status,409);
    const posting=f.postings.get('CYCLE-002');
    if(mode==='ship-changed')posting.products[0].quantity=1;
    if(mode==='ship-cancelled')posting.status='cancelled';
    if(mode==='ship-other-root')posting.order_id='another-root';
    await f.server.closeDb();
    const writes=f.state.events.filter(e=>e.path==='/v4/posting/fbs/ship').length;
    const retry=await call('/assembly/oz/complete',{supply,orderId:'CYCLE-002'});
    assert.notEqual(retry.status,200,JSON.stringify(retry));
    assert.equal(f.state.events.filter(e=>e.path==='/v4/posting/fbs/ship').length,writes);
    assert.equal(f.db.prepare("SELECT result FROM oz_ship WHERE posting='CYCLE-002'").get().result,null);
    ok(await call('/assembly/done',{supply,orderId:'CYCLE-003'}));
    for(let i=0;i<100&&!f.db.prepare("SELECT result FROM oz_ship WHERE posting='CYCLE-003'").get()?.result;i++)await new Promise(r=>setTimeout(r,10));
    assert.ok(f.db.prepare("SELECT result FROM oz_ship WHERE posting='CYCLE-003'").get().result,'Другой заказ продолжает работу');
  } else {
    const kind=mode.startsWith('demand')?'demand':'retireorder',path='/api/remap/1.2/entity/'+kind;
    const fault={path,method:'POST',mode:mode.endsWith('401')?'status':mode.endsWith('before')?'before':'after',status:401,remaining:1};
    if(kind==='demand')f.state.faults.push(fault);
    const take=ok(await call('/assembly/take',{count:6})),supply=take.supplyId;
    if(kind==='retireorder') {
      ok(await call('/assembly?supply='+supply));ok(await call('/assembly/ki',{supply,orderId:910003,sku:'2048073564799',ki:code(1)}));
      f.state.faults.push(fault);assert.notEqual((await call('/assembly/retire',{supply})).status,200);
    } else assert.ok(take.demand.error);
    const doc=[...f.documents.values()].find(d=>d.kind===kind);
    if(mode==='demand-changed')doc.positions[0].quantity++;
    if(mode==='retire-duplicate')f.documents.set('duplicate',{...structuredClone(doc),id:'duplicate'});
    const count=f.documents.size;await f.server.closeDb();
    t.mock.timers.enable({apis:['Date'],now:Date.now()+(mode.includes('nextday')?86400000:60000)});
    const retry=await call(kind==='demand'?'/assembly/demand':'/assembly/retire',{supply});
    if(mode.endsWith('401')) {
      ok(retry);assert.equal(f.documents.size,count+1);
      const events=f.state.events.filter(e=>e.path===path&&e.method==='POST');
      assert.equal(events.length,2);assert.deepEqual(events[0].body,events[1].body,'Повторяет исходный запрос, включая время');
    } else {
      assert.notEqual(retry.status,200,JSON.stringify(retry));assert.equal(f.documents.size,count);
      assert.equal(f.state.events.filter(e=>e.path===path&&e.method==='POST').length,1);
    }
  }
  assert.equal(f.state.unexpected.length,0);
});
