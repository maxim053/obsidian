import {test} from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {warehouseCycleFixture} from './test-support/warehouse-cycle-fixture.mjs';

test('Сквозной WB: роли, запуск, сканы, этикетки, отмена, вывод, доставка, перезапуск',async t=>{
  const f=await warehouseCycleFixture();t.after(()=>f.close());
  // Разрешены только реакции на учебные запросы; периодические задачи не запускаются.
  process.env.FBS_WORKERS_ENABLED='1';
  const picker=await f.login(),lead=await f.login('lead'),second=await f.login('picker2');
  const matrix=[];
  t.after(()=>{if(process.env.AUDIT_ISOLATION_ROOT)writeFileSync(join(process.env.AUDIT_ISOLATION_ROOT,'cycle-wb-matrix.json'),JSON.stringify(matrix,null,2));});
  const call=async(role,path,body,status=200)=>{
    const r=await f.request(path,body,{picker,lead,second}[role]);
    matrix.push({operation:path,role,before:body??null,service:'локальная подмена',expectedStatus:status,actualStatus:r.status,result:r.body,method:'настоящий HTTP handler'});
    assert.equal(r.status,status,JSON.stringify(r));return r.body;
  };
  const wait=async(fn)=>{for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,10));}assert.fail('Учебная операция не завершилась');};
  await call('picker','/assembly/take',{count:6},403);
  const taken=await call('lead','/assembly/take',{count:6});
  const supply=taken.supplyId;
  assert.equal(taken.added,6);assert.equal(f.state.supplies.length,1);
  assert.equal([...f.documents.values()].filter(d=>d.kind==='demand').length,1);
  await wait(()=>f.state.customers.filter(c=>/^91000/.test(c.name)).every(c=>!c.applicable));
  const assembly=await call('picker','/assembly?supply='+supply);
  assert.equal(assembly.orders.length,6);assert.equal(assembly.withSlot,6);
  await call('picker','/assembly/lock',{supply,group:'bag'});
  await call('second','/assembly/lock',{supply,group:'bag'},409);
  await call('picker','/assembly/done',{supply,orderIds:[910001],group:'bag'});
  await call('picker','/assembly/done',{supply,orderIds:[910001],group:'bag'});
  assert.equal(f.db.prepare('SELECT count(*) n FROM done').get().n,1);
  await call('picker','/assembly/done',{supply,orderIds:[910002],group:'bag'});
  for(let i=3;i<=6;i++) {
    const ki='010462045861087121'+String(i).padStart(13,'0')+'\x1d91TEST\x1d92SYNTHETIC';
    await call('picker','/assembly/ki',{supply,orderId:910000+i,sku:'2048073564799',ki,group:'shirt'});
  }
  await wait(()=>f.db.prepare('SELECT count(*) n FROM mark WHERE wbAt IS NOT NULL').get().n===4);
  assert.equal(f.db.prepare('SELECT count(*) n FROM done').get().n,6);
  await call('picker','/assembly/ki',{supply,orderId:910004,sku:'2048073564799',ki:'0104620458610871210000000000003\x1d91TEST\x1d92SYNTHETIC'},409);
  const labels=await call('picker','/wb/api/v3/orders/stickers?type=png&width=40&height=30',{orders:f.state.orders.filter(o=>o.account==='1').map(o=>o.id)});
  assert.equal(labels.stickers.length,6);
  for(const label of labels.stickers)await call('picker','/assembly/sticker',{supply,orderId:label.orderId,partA:label.partA,partB:label.partB,barcode:label.barcode},204);
  f.state.orders.find(o=>o.id===910006).wbStatus='canceled_by_client';
  await call('picker','/assembly/retire',{supply},403);
  const retired=await call('lead','/assembly/retire',{supply});
  assert.equal(retired.added,3);assert.equal(retired.cancelled,1);
  const before=JSON.stringify([...f.documents]);
  await f.server.closeDb();
  await call('lead','/assembly/retire',{supply});assert.equal(JSON.stringify([...f.documents]),before);
  const refreshed=await call('picker','/assembly?supply='+supply);
  assert.equal(Object.keys(refreshed.done).length,6);
  const delivered=await call('lead','/assembly/deliver',{supply});assert.equal(delivered.delivered,true);
  await f.server.closeDb();
  await call('lead','/assembly/deliver',{supply},400);
  assert.equal(f.state.events.filter(e=>e.path.endsWith('/deliver')&&e.method==='PATCH').length,1);
  assert.equal(f.state.unexpected.length,0);
});
