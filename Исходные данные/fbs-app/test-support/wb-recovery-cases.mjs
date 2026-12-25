import {test as nodeTest} from 'node:test';
let number=0;const test=(name,fn)=>{if(String(number++)===process.env.FBS_WB_CASE)nodeTest(name,fn);};
import assert from 'node:assert/strict';
import {wbRecoveryFixture} from './wb-recovery-fixture.mjs';
import {ownedNewResource,withNewOrders,newOrderTransport} from '../new-order-runtime.mjs';

test('WB: запуск 101 задания продолжает ту же поставку после отказа последней пачки и перезапуска',async t=>{
  const f=await wbRecoveryFixture(t,{count:101});f.control.rejectLast=true;
  const first=await f.request('/assembly/take',{count:101});
  assert.equal(first.status,502,JSON.stringify(first));
  assert.equal(f.accepted.size,100);assert.equal(f.demand,null);
  assert.equal(ownedNewResource('wb.supply',f.supply.id,'1').length,100);
  assert.equal((await f.request('/assembly/take',{count:1})).status,409);
  assert.equal((await f.request('/assembly/demand',{supply:f.supply.id})).status,409);
  assert.equal((await f.request('/assembly/deliver',{supply:f.supply.id,force:true})).status,409);
  let list=await f.request('/assembly/new');assert.equal(list.body.pendingTakes[0].confirmed,100);assert.equal(list.body.pendingTakes[0].remaining,1);
  await f.runtime.closeDb();f.control.rejectLast=false;
  const resumed=await f.request('/assembly/take',{resumeSupply:f.supply.id});
  assert.equal(resumed.status,200,JSON.stringify(resumed));assert.equal(resumed.body.added,101);assert.equal(f.accepted.size,101);
  assert.equal(f.writes.filter(w=>w.p==='/api/v3/supplies').length,1);
  assert.equal(f.writes.filter(w=>w.p.endsWith('/orders') && w.body.orders.length===100).length,1);
  assert.equal(f.demand.positions.reduce((n,p)=>n+p.quantity,0),101);
  assert.equal(ownedNewResource('wb.supply',f.supply.id,'1').length,101);
  list=await f.request('/assembly/new');assert.deepEqual(list.body.pendingTakes,[]);
});

test('WB: потерянный ответ PATCH сверяется после перезапуска без второй отправки',async t=>{
  const f=await wbRecoveryFixture(t,{count:1});f.control.loseLast=true;
  const first=await f.request('/assembly/take',{count:1});
  assert.equal(first.status,502,JSON.stringify(first));
  assert.equal((await f.request('/assembly/new')).body.pendingTakes[0].unknown,true);
  assert.equal(f.accepted.size,1);const writes=f.writes.filter(w=>w.p.endsWith('/orders')).length;
  await f.runtime.closeDb();f.control.unknownMembership=false;f.control.loseLast=false;
  const resumed=await f.request('/assembly/take',{resumeSupply:f.supply.id});
  assert.equal(resumed.status,200,JSON.stringify(resumed));assert.equal(f.writes.filter(w=>w.p.endsWith('/orders')).length,writes);
  const d=f.ledger();try {assert.equal(d.prepare("SELECT status FROM operation WHERE action='wb.supply.add'").get().status,'acknowledged');}finally{d.close();}
});

for(const mode of ['foreign','duplicate']) test(`WB: продолжение не пишет при нарушенном составе (${mode})`,async t=>{
  const f=await wbRecoveryFixture(t,{count:101});f.control.rejectLast=true;
  assert.equal((await f.request('/assembly/take',{count:101})).status,502);
  f.control.rejectLast=false;f.control[mode]=true;const count=f.writes.length;
  const result=await f.request('/assembly/take',{resumeSupply:f.supply.id});
  assert.ok(result.status>=400,JSON.stringify(result));assert.equal(f.writes.length,count);
});

for(const removed of [false,true]) test(`WB: вывод активного кода при ${removed?'исчезнувшей':'оставшейся'} отмене исходного заказа`,async t=>{
  const f=await wbRecoveryFixture(t);
  assert.equal((await f.request('/assembly/take',{count:3})).status,200);
  const d=f.db();try {for(const id of [990001,990002])d.prepare('INSERT INTO mark(src,orderId,supply,sku,ki,at,wbAt) VALUES(?,?,?,?,?,?,?)')
    .run('wb',String(id),f.supply.id,'1234567890123',`010123456789012321CODE${id}XXXXX`,Date.now(),Date.now());}finally{d.close();}
  f.cancelled.add(990001);f.control.removed=removed;
  const result=await f.request('/assembly/retire',{supply:f.supply.id});
  assert.equal(result.status,200,JSON.stringify(result));assert.equal(result.body.added,1);assert.equal(result.body.cancelled,1);
  assert.equal(f.retirement.positions.flatMap(p=>p.trackingCodes).length,1);
  const count=f.writes.length;
  await f.runtime.closeDb();assert.equal((await f.request('/assembly/retire',{supply:f.supply.id})).status,200);assert.equal(f.writes.length,count);
  await f.runtime.runAs('1',()=>withNewOrders({account:'1',platform:'wb',ids:f.orders.map(o=>String(o.id)),
    aggregate:{kind:'wb.retire',id:f.supply.id,ids:f.orders.map(o=>String(o.id))}},async()=>{
    await assert.rejects(newOrderTransport({kind:'wb',account:'1',method:'PATCH',path:`/api/v3/supplies/${f.supply.id}/deliver`},()=>{throw Error('Запись запрещена');}),/контекст вывода/);
  }));
});

for(const mode of ['unposted','short','extra','organization','store']) test(`WB: первый резерв не снимается при изменённой отгрузке (${mode}), в том числе после перезапуска`,async t=>{
  const f=await wbRecoveryFixture(t,{count:1});
  assert.equal((await f.request('/assembly/take',{count:1})).status,200);
  assert.equal(f.reserved,true);
  const original=structuredClone(f.demand);
  if(mode==='unposted')f.demand.applicable=false;
  if(mode==='short')f.demand.positions[0].quantity=0;
  if(mode==='extra')f.demand.positions[0].quantity=2;
  if(mode==='organization')f.demand.organization.meta.href+='foreign';
  if(mode==='store')f.demand.store.meta.href+='foreign';
  const count=f.writes.length;
  const result=await f.request('/assembly/demand',{supply:f.supply.id});
  assert.ok(result.status>=400,JSON.stringify(result));assert.equal(f.reserved,true);assert.equal(f.writes.length,count);
  await f.runtime.closeDb();process.env.FBS_WORKERS_ENABLED='1';
  await f.runtime.retryNewReserves();assert.equal(f.reserved,true);assert.equal(f.writes.length,count);
  const d=f.db();try {assert.equal(d.prepare('SELECT count(*) n FROM reserve_pending_v2').get().n,1);d.prepare('UPDATE reserve_pending_v2 SET retryAt=0').run();}finally{d.close();}
  Object.assign(f.demand,original);
  await f.runtime.retryNewReserves();assert.equal(f.reserved,false);
  assert.equal(f.writes.filter(w=>w.p==='/entity/customerorder' && w.method==='POST').length,1);
});

test('WB: параллельное продолжение не вмешивается в ещё работающий запуск',async t=>{
  const f=await wbRecoveryFixture(t,{count:1});let release,entered;
  const waiting=new Promise(r=>entered=r), gate=new Promise(r=>release=r);
  f.control.beforeAssign=()=>{entered();return gate;};
  const running=f.request('/assembly/take',{count:1});
  await waiting;
  try {
    assert.equal((await f.request('/assembly/take',{resumeSupply:f.supply.id})).status,409);
    assert.equal((await f.request('/assembly/take',{count:1})).status,409);
  } finally {release();}
  assert.equal((await running).status,200);assert.equal(f.writes.filter(w=>w.p.endsWith('/orders')).length,1);
});

for(const mode of ['missingStatus','foreign','duplicate']) test(`WB: вывод кодов требует полного свежего чтения (${mode})`,async t=>{
  const f=await wbRecoveryFixture(t);assert.equal((await f.request('/assembly/take',{count:3})).status,200);
  const d=f.db();try {d.prepare('INSERT INTO mark(src,orderId,supply,sku,ki,at,wbAt) VALUES(?,?,?,?,?,?,?)')
    .run('wb','990002',f.supply.id,'1234567890123','010123456789012321CODE990002XXXXX',Date.now(),Date.now());}finally{d.close();}
  f.control[mode]=true;const count=f.writes.length;
  const result=await f.request('/assembly/retire',{supply:f.supply.id});assert.ok(result.status>=400,JSON.stringify(result));assert.equal(f.writes.length,count);
});

test('WB: неизвестная попытка остатка сохраняет исходную пачку и безопасно сверяется повторно',async t=>{
  const f=await wbRecoveryFixture(t,{count:100});f.control.partialOnce='409';
  assert.equal((await f.request('/assembly/take',{count:100})).status,502);assert.equal(f.accepted.size,99);
  let failed=false;f.control.beforeAssign=()=>{if(!failed){failed=true;throw new Error('Учебный обрыв до принятия остатка');}};
  const first=await f.request('/assembly/take',{resumeSupply:f.supply.id});
  assert.equal(first.status,502);assert.equal(f.accepted.size,99);
  await f.runtime.closeDb();
  const last=await f.request('/assembly/take',{resumeSupply:f.supply.id});
  assert.equal(last.status,200,JSON.stringify(last));assert.equal(last.body.added,100);assert.equal(f.accepted.size,100);
  const ledger=f.ledger();try {
    const ops=ledger.prepare("SELECT orders_json,status FROM operation WHERE action='wb.supply.add'").all();
    assert.deepEqual(ops.map(op=>JSON.parse(op.orders_json).length).sort((a,b)=>a-b),[1,100]);assert.ok(ops.every(op=>op.status==='acknowledged'));
  } finally {ledger.close();}
});
