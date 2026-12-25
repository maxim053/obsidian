import {test} from 'node:test';
import assert from 'node:assert/strict';
import {wbRecoveryFixture} from './wb-recovery-fixture.mjs';
import {withNewOrders,newOrderTransport} from '../new-order-runtime.mjs';
const mode=process.env.FBS_WB_CANCEL_CASE;
test('Подтверждённая отмена исходного заказа: '+mode,async t=>{
  const twoCancelled=['reserve-original','reserve-effective-two','reserve-intermediate'].includes(mode);
  const f=await wbRecoveryFixture(t,{count:twoCancelled?4:3});
  if(mode==='demand-create')f.control.failDemand=true;
  if(mode==='demand-unknown')f.control.failDemandPost=true;
  assert.equal((await f.request('/assembly/take',{count:twoCancelled?4:3})).status,200);
  f.control.failDemand=false;f.control.failDemandPost=false;f.cancelled.add(990001);f.control.removed=mode!=='resend-retained' && mode!=='qr-retained';
  if(twoCancelled)f.cancelled.add(990004);
  const d=f.db();try {for(const id of [990001,990002])d.prepare('INSERT INTO mark(src,orderId,supply,sku,ki,scan,at) VALUES(?,?,?,?,?,?,?)')
    .run('wb',String(id),f.supply.id,'1234567890123',`010123456789012321CODE${id}XXXXX`,`010123456789012321CODE${id}XXXXX91TAIL`,Date.now());
    if(mode==='foreign-mark')d.prepare('INSERT INTO mark(src,orderId,supply,sku,ki,scan,at) VALUES(?,?,?,?,?,?,?)')
      .run('wb','777777',f.supply.id,'1234567890123','010123456789012321FOREIGNXXXXXX','010123456789012321FOREIGNXXXXXX91TAIL',Date.now());
  }finally{d.close();}
  const before=f.writes.length;
  if(mode.startsWith('resend')) {
    const r=await f.request('/assembly/resend',{supply:f.supply.id});assert.equal(r.status,200,JSON.stringify(r));
    assert.equal(r.body.tried,1);assert.equal(r.body.sent,1);
    assert.deepEqual(f.writes.slice(before).map(w=>w.p),['/api/v3/orders/990002/meta/sgtin']);return;
  }
  if(mode.startsWith('qr')) {
    assert.equal((await f.request('/assembly/barcode?supply='+f.supply.id)).status,200);
    assert.equal((await f.request('/assembly/trbx?supply='+f.supply.id)).status,200);
    assert.equal(f.writes.length,before);return;
  }
  if(['demand-create','reserve-active','reserve-original','reserve-effective-two','background-reserve'].includes(mode)) {
    if(f.demand && mode!=='reserve-original')f.demand.positions[0].quantity=2;
    if(mode==='background-reserve') {
      await f.runtime.closeDb();process.env.FBS_WORKERS_ENABLED='1';await f.runtime.retryNewReserves();
      assert.equal(f.reserved,true,'Резерв отменённого заказа не снимается');
      // Отдельная активная строка должна пройти после перезапуска.
      const q=f.db();try {q.prepare("DELETE FROM reserve_pending_v2 WHERE name!='990002'").run();q.prepare("UPDATE reserve_pending_v2 SET retryAt=0").run();}finally{q.close();}
      // Модель заказа покупателя отражает активный исходный ID.
      const fetch=globalThis.fetch;globalThis.fetch=async(url,opt)=>{
        const r=await fetch(url,opt);if(String(url).includes('/entity/customerorder') && (opt?.method??'GET')==='GET') {
          const b=await r.json();if(b.rows)for(const row of b.rows)row.name='990002';else b.name='990002';return new Response(JSON.stringify(b),{status:200});
        }return r;
      };
      await f.runtime.retryNewReserves();assert.equal(f.reserved,false);return;
    }
    const r=await f.request('/assembly/demand',{supply:f.supply.id});assert.equal(r.status,200,JSON.stringify(r));
    assert.equal(f.demand.positions.reduce((n,p)=>n+p.quantity,0),mode==='reserve-original'?4:2);assert.equal(f.reserved,true);return;
  }
  if(mode==='cancelled-write') {
    const ids=f.orders.map(o=>String(o.id));
    await f.runtime.runAs('1',()=>withNewOrders({account:'1',platform:'wb',ids,aggregate:{kind:'wb.active',purpose:'resend',id:f.supply.id,ids}},async()=>{
      await assert.rejects(newOrderTransport({kind:'wb',account:'1',method:'PUT',path:'/api/v3/orders/990001/meta/sgtin',body:{sgtins:['forbidden']}},()=>{throw Error('Запись запрещена');}),/отмен|допуск/);
      await assert.rejects(newOrderTransport({kind:'ms',account:'1',method:'POST',path:'/entity/demand',body:{}},()=>{throw Error('Запись запрещена');}),/контекст/);
    }));assert.equal(f.writes.length,before);return;
  }
  if(['missingStatus','foreign','duplicate','returned'].includes(mode))f.control[mode]=true;
  if(mode==='missing-active') f.control.missingMember=true;
  if(mode==='changed-cancel') {let n=0;f.control.beforeStatus=()=>{if(++n>1)f.cancelled.add(990002);};}
  if(mode==='reserve-extra')f.demand.positions[0].quantity=4;
  if(mode==='reserve-intermediate')f.demand.positions[0].quantity=3;
  const route=['reserve-extra','reserve-intermediate','demand-unknown'].includes(mode)?'/assembly/demand':'/assembly/resend';
  const r=await f.request(route,{supply:f.supply.id});
  if(mode==='changed-cancel') {assert.equal(r.status,200,JSON.stringify(r));assert.equal(r.body.sent,0);}
  else if(mode==='foreign-mark')assert.equal(r.status,423,JSON.stringify(r));
  else assert.ok(r.status>=400,JSON.stringify(r));
  assert.equal(f.writes.length,before);assert.equal(f.reserved,true);
});
