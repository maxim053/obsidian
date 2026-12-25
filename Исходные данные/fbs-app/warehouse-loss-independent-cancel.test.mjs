import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {warehouseCycleFixture} from './test-support/warehouse-cycle-fixture.mjs';

const mode=process.env.FBS_LOSS_INDEPENDENT_CANCEL;
const cases=['removed','retained','found-removed','missing-active','missing-status','returned','foreign-supply'];
if(!mode)for(const scenario of cases)test('Ненайденное и независимая отмена: '+scenario,()=>{
  const env={...process.env,FBS_LOSS_INDEPENDENT_CANCEL:scenario};delete env.NODE_TEST_CONTEXT;
  const r=spawnSync(process.execPath,['--test',import.meta.filename],{env,encoding:'utf8',timeout:30000});
  assert.equal(r.status,0,r.stdout+r.stderr);
});
else test(mode,async t=>{
  const f=await warehouseCycleFixture();t.after(()=>f.close());
  const lead=await f.login('lead'),picker=await f.login();
  const call=(path,body,cookie=lead)=>f.request(path,body,cookie);
  const ok=r=>{assert.equal(r.status,200,JSON.stringify(r));return r.body;};
  const {supplyId:supply}=ok(await call('/assembly/take',{count:6}));
  ok(await call('/assembly/done',{supply,orderId:910005,lost:true},picker));
  if(mode==='found-removed')ok(await call('/assembly/ki',{supply,orderId:910006,sku:'2048073564799',
    ki:'0104620458610871210000000000606\x1d91TEST\x1d92SYNTHETIC'},picker));
  const cancelled=f.state.orders.find(o=>o.id===910006);
  cancelled.wbStatus=mode==='missing-active'?'waiting':mode==='returned'?'declined_by_client':'canceled_by_client';
  cancelled.removed=mode!=='retained';
  if(mode==='foreign-supply')cancelled.supplyId='WB-FOREIGN';
  if(mode==='missing-status')f.state.faults.push({path:'/api/v3/orders/status',mode:'empty',remaining:1,
    body:{orders:f.state.orders.filter(o=>o.account==='1'&&o.id!==910006).map(o=>({id:o.id,supplierStatus:o.supplierStatus,wbStatus:o.wbStatus}))}});
  const before=JSON.stringify([...f.documents]);
  const first=await call('/assembly/loss',{supply});
  if(['missing-active','missing-status','returned','foreign-supply'].includes(mode)){
    assert.notEqual(first.status,200,JSON.stringify(first));assert.equal(JSON.stringify([...f.documents]),before);
    assert.equal(f.state.supplies.length,1);assert.equal(f.state.unexpected.length,0);return;
  }
  const result=ok(first);assert.equal(result.added,1);assert.equal(result.cut,1);assert.equal(result.moved,1);
  const loss=[...f.documents.values()].find(d=>d.kind==='loss');
  assert.equal(loss.applicable,false);assert.equal(loss.positions.reduce((n,p)=>n+p.quantity,0),1);
  const demand=[...f.documents.values()].find(d=>d.kind==='demand');
  assert.equal(demand.positions.reduce((n,p)=>n+p.quantity,0),5,'Отмена соседнего заказа не откатывает проведённую отгрузку');
  assert.equal(cancelled.supplyId,supply,'Отменённый сосед не переносится');
  const moved=f.state.events.filter(e=>e.method==='PATCH'&&e.path.endsWith('/orders')).at(-1);
  assert.deepEqual(moved.body.orders,[910005]);
  const after=JSON.stringify([...f.documents]);
  const writes=f.state.events.filter(e=>!['GET'].includes(e.method)&&!e.path.endsWith('/status')).length;
  await f.server.closeDb();ok(await call('/assembly/loss',{supply}));
  assert.equal(JSON.stringify([...f.documents]),after);
  assert.equal(f.state.events.filter(e=>!['GET'].includes(e.method)&&!e.path.endsWith('/status')).length,writes);
  assert.equal(f.state.unexpected.length,0);
});
