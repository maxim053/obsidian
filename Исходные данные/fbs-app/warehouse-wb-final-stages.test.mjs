import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {warehouseCycleFixture} from './test-support/warehouse-cycle-fixture.mjs';

const mode=process.env.FBS_WB_FINAL_STAGE;
const cases=['cancel-before','cancel-after-code','cancel-after-label','cancel-after-sent','cancel-after-retire','cancel-multiple','cancel-all','boxes-lost','deliver-lost','qr-failed'];
if(!mode)for(const name of cases)test('Последние этапы WB: '+name,()=>{
  const env={...process.env,FBS_WB_FINAL_STAGE:name};delete env.NODE_TEST_CONTEXT;
  const r=spawnSync(process.execPath,['--test',import.meta.filename],{env,encoding:'utf8',timeout:30000});assert.equal(r.status,0,r.stdout+r.stderr);
});
else test(mode,async t=>{
  const f=await warehouseCycleFixture();t.after(()=>f.close());const lead=await f.login('lead'),picker=await f.login();
  const call=(p,b,c=lead)=>f.request(p,b,c),ok=r=>{assert.equal(r.status,200,JSON.stringify(r));return r.body;};
  const {supplyId:supply}=ok(await call('/assembly/take',{count:6}));ok(await call('/assembly?supply='+supply,undefined,picker));
  const originals=f.state.orders.filter(o=>o.account==='1'),cancelled=mode==='cancel-all'?originals.map(o=>o.id):mode==='cancel-multiple'?[910003,910004]:[910003];
  const code=id=>'010462045861087121'+String(id).padStart(13,'0')+'\x1d91TEST\x1d92SYNTHETIC';
  const scan=async o=>ok(await call(o.id<910003?'/assembly/done':'/assembly/ki',o.id<910003?{supply,orderId:o.id}:{supply,orderId:o.id,sku:o.skus[0],ki:code(o.id)},picker));
  const label=async id=>{
    const labels=ok(await call('/wb/api/v3/orders/stickers?type=png&width=40&height=30',{orders:[id]},picker));
    assert.equal(labels.stickers.length,1);const s=labels.stickers[0];
    assert.equal((await call('/assembly/sticker',{supply,orderId:id,partA:s.partA,partB:s.partB,barcode:s.barcode},picker)).status,204);
  };
  const cancel=()=>{for(const id of cancelled){const o=originals.find(x=>x.id===id);o.wbStatus='canceled_by_client';o.removed=mode!=='cancel-after-sent';}};
  if(['cancel-after-code','cancel-after-label','cancel-after-sent'].includes(mode)){
    await scan(originals.find(o=>o.id===910003));
    if(mode==='cancel-after-label')await label(910003);
    if(mode==='cancel-after-sent')ok(await call('/assembly/resend',{supply}));
  }
  if(mode.startsWith('cancel')&&mode!=='cancel-after-retire')cancel();
  for(const o of originals.filter(o=>o.wbStatus==='waiting')){await scan(o);await label(o.id);}
  ok(await call('/assembly/resend',{supply}));
  const stockBefore=JSON.stringify(f.stores.map(f.stock));
  if(mode==='cancel-all'){
    assert.equal((await call('/assembly/retire',{supply})).status,423);
    assert.equal([...f.documents.values()].filter(d=>d.kind==='retireorder').length,0);
    assert.equal((await call('/assembly/deliver',{supply})).status,423,'Пустая поставка не передаётся');
    assert.equal(f.state.supplies[0].done,false);
    assert.equal(f.state.events.filter(e=>e.path.endsWith('/deliver')&&e.method==='PATCH').length,0);
    assert.equal(JSON.stringify(f.stores.map(f.stock)),stockBefore);
    const other=await f.login('lead','2');ok(await call('/assembly/take',{count:2},other));
    assert.equal(f.state.supplies.filter(s=>s.account==='2').length,1,'Отмена всех заказов первого кабинета не блокирует другой кабинет');
    assert.equal(f.state.unexpected.length,0);return;
  }else{
    ok(await call('/assembly/retire',{supply}));
    if(mode==='cancel-after-retire')cancel();
    const retired=[...f.documents.values()].find(d=>d.kind==='retireorder');
    const wanted=mode==='cancel-after-retire'||!mode.startsWith('cancel')?4:mode==='cancel-multiple'?2:3;
    assert.equal(retired.positions.flatMap(p=>p.trackingCodes).length,wanted);
    const frozen=JSON.stringify(retired);await f.server.closeDb();ok(await call('/assembly/retire',{supply}));assert.equal(JSON.stringify(retired),frozen);
  }
  assert.equal(JSON.stringify(f.stores.map(f.stock)),stockBefore,'Отмена и вывод не откатывают уже проведённое физическое действие');
  if(mode==='boxes-lost')f.state.faults.push({path:`/api/v3/supplies/${supply}/trbx`,method:'POST',mode:'after',remaining:1});
  if(mode==='deliver-lost')f.state.faults.push({path:`/api/v3/supplies/${supply}/deliver`,mode:'after',remaining:1});
  if(mode==='qr-failed')f.state.faults.push({path:`/api/v3/supplies/${supply}/barcode`,mode:'status',status:503,remaining:1});
  const request={supply,...(mode==='boxes-lost'&&{boxes:2})},first=await call('/assembly/deliver',request);
  if(mode==='boxes-lost'){
    assert.notEqual(first.status,200);assert.equal(f.state.supplies[0].done,false);assert.equal(f.state.supplies[0].boxes.length,2);
    await f.server.closeDb();ok(await call('/assembly/deliver',request));
    assert.equal(f.state.events.filter(e=>e.path.endsWith('/trbx')&&e.method==='POST').length,1);
  }else if(mode==='deliver-lost'){
    assert.notEqual(first.status,200);assert.equal(f.state.supplies[0].done,true);
  }else{
    ok(first);if(mode==='qr-failed')assert.ok(first.body.qrError);
  }
  assert.equal(f.state.supplies[0].done,true);await f.server.closeDb();
  assert.equal((await call('/assembly/deliver',request)).status,400);
  assert.equal(f.state.events.filter(e=>e.path.endsWith('/deliver')&&e.method==='PATCH').length,1);
  ok(await call('/assembly/barcode?supply='+supply));assert.equal(f.state.unexpected.length,0);
});
