import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {warehouseCycleFixture} from './test-support/warehouse-cycle-fixture.mjs';

const mode=process.env.FBS_CYCLE_ERROR_CASE;
const cases=['wb-create-lost','wb-mark-401','wb-mark-429','wb-demand-lost','wb-retire-lost','wb-retire-append-lost','wb-loss-lost','wb-loss-append-lost','oz-exemplar-empty','oz-set-lost','oz-ship-lost'];
if(!mode) for(const name of cases) test('Восстановление интеграции: '+name,()=>{
  const env={...process.env,FBS_CYCLE_ERROR_CASE:name};delete env.NODE_TEST_CONTEXT;
  const r=spawnSync(process.execPath,['--test',import.meta.filename],{env,encoding:'utf8',timeout:60000});
  assert.equal(r.status,0,r.stdout+r.stderr);
});
else test(mode,async t=>{
  const f=await warehouseCycleFixture();t.after(()=>f.close());
  const lead=await f.login('lead',mode.startsWith('oz')?'oz':'1');
  const call=(path,body)=>f.request(path,body,lead);
  const ok=r=>{assert.equal(r.status,200,JSON.stringify(r));return r.body;};
  const code='0104620458610871210000000000001\x1d91TEST\x1d92SYNTHETIC';
  if(mode.startsWith('wb')) {
    if(mode==='wb-create-lost')f.state.faults.push({path:'/api/v3/supplies',method:'POST',mode:'after',remaining:1});
    if(mode==='wb-demand-lost')f.state.faults.push({path:'/api/remap/1.2/entity/demand',method:'POST',mode:'after',remaining:1});
    const take=await call('/assembly/take',{count:6});
    if(mode==='wb-create-lost') {
      assert.notEqual(take.status,200);assert.equal(f.state.supplies.length,1);await f.server.closeDb();
      ok(await call('/assembly/take',{resumeName:f.state.supplies[0].name}));assert.equal(f.state.supplies.length,1);
    } else {
      ok(take);const supply=f.state.supplies[0].id;
      if(mode==='wb-demand-lost') {
        assert.ok(take.body.demand.error);await f.server.closeDb();
        ok(await call('/assembly/demand',{supply}));
        assert.equal([...f.documents.values()].filter(d=>d.kind==='demand').length,1);
      } else if(mode.startsWith('wb-loss')) {
        ok(await call('/assembly?supply='+supply));
        const lost=id=>call('/assembly/done',{supply,orderId:id,lost:true});
        const cancel=id=>{const o=f.state.orders.find(o=>o.id===id);o.wbStatus='canceled_by_client';o.removed=true;};
        ok(await lost(910001));cancel(910001);
        let path='/api/remap/1.2/entity/loss';
        if(mode==='wb-loss-append-lost') {
          const first=ok(await call('/assembly/loss',{supply}));path+='/'+first.id+'/positions';
          ok(await lost(910002));cancel(910002);
        }
        f.state.faults.push({path,method:'POST',mode:'after',remaining:1});
        assert.notEqual((await call('/assembly/loss',{supply})).status,200);
        await f.server.closeDb();const recovered=ok(await call('/assembly/loss',{supply}));
        assert.equal(recovered.pending,undefined,JSON.stringify(recovered));
        const loss=[...f.documents.values()].filter(d=>d.kind==='loss');assert.equal(loss.length,1);
        const qty=mode==='wb-loss-lost'?1:2;
        assert.equal(loss[0].positions.reduce((n,p)=>n+p.quantity,0),qty);
        assert.equal([...f.documents.values()].find(d=>d.kind==='demand').positions.reduce((n,p)=>n+p.quantity,0),6-qty);
        assert.equal(f.state.events.filter(e=>e.path===path&&e.method==='POST').length,1);
        if(mode==='wb-loss-append-lost') {
          ok(await lost(910003));cancel(910003);
          const next=ok(await call('/assembly/loss',{supply}));assert.equal(next.pending,undefined,JSON.stringify(next));
          assert.equal(loss[0].positions.reduce((n,p)=>n+p.quantity,0),3,'Восстановление не блокирует следующую допустимую недостачу');
        }
      } else {
        ok(await call('/assembly?supply='+supply));
        if(mode.startsWith('wb-mark'))f.state.faults.push({path:'/api/v3/orders/910003/meta/sgtin',mode:'status',status:Number(mode.slice(-3)),remaining:1});
        ok(await call('/assembly/ki',{supply,orderId:910003,sku:'2048073564799',ki:code}));
        if(mode.startsWith('wb-mark')) {
          assert.equal(f.db.prepare("SELECT wbAt FROM mark WHERE orderId='910003'").get().wbAt,null);
          await f.server.closeDb();const resent=ok(await call('/assembly/resend',{supply}));
          assert.equal(resent.sent,1,JSON.stringify(resent));assert.ok(f.db.prepare("SELECT wbAt FROM mark WHERE orderId='910003'").get().wbAt);
        } else {
          let path='/api/remap/1.2/entity/retireorder';
          if(mode==='wb-retire-append-lost') {
            const first=ok(await call('/assembly/retire',{supply}));path+='/'+first.id+'/positions';
            ok(await call('/assembly/ki',{supply,orderId:910004,sku:'2048073564799',ki:code.replace('0000000000001','0000000000002')}));
          }
          f.state.faults.push({path,method:'POST',mode:'after',remaining:1});
          assert.notEqual((await call('/assembly/retire',{supply})).status,200);await f.server.closeDb();
          ok(await call('/assembly/retire',{supply}));assert.equal([...f.documents.values()].filter(d=>d.kind==='retireorder').length,1);
          if(mode==='wb-retire-append-lost') {
            assert.equal(f.state.events.filter(e=>e.path===path&&e.method==='POST').length,1);
            assert.equal([...f.documents.values()].find(d=>d.kind==='retireorder').positions.flatMap(p=>p.trackingCodes).length,2);
          }
        }
      }
    }
  } else {
    f.postings.delete('CYCLE-001');f.postings.delete('CYCLE-003');
    const assembly=ok(await call('/assembly')),supply=assembly.supply.id;
    for(const [i,o] of assembly.orders.entries())ok(await call('/assembly/ki',{supply,orderId:o.id,sku:o.skus[0],ki:code.replace('0000000000001',String(i+1).padStart(13,'0'))}));
    process.env.FBS_WORKERS_ENABLED='1';
    f.state.faults.push(mode==='oz-exemplar-empty'
      ?{path:'/v6/fbs/posting/product/exemplar/create-or-get',mode:'empty',remaining:1}
      :{path:mode==='oz-set-lost'?'/v6/fbs/posting/product/exemplar/set':'/v4/posting/fbs/ship',mode:'after',remaining:1});
    assert.equal((await call('/assembly/oz/complete',{supply,orderId:'CYCLE-002'})).status,409);
    await f.server.closeDb();ok(await call('/assembly/oz/complete',{supply,orderId:'CYCLE-002'}));
    assert.equal(f.state.events.filter(e=>e.path==='/v4/posting/fbs/ship').length,1);
    assert.equal(f.db.prepare("SELECT err FROM oz_ship WHERE posting='CYCLE-002'").get().err,null);
    assert.equal(f.state.events.filter(e=>e.path==='/v6/fbs/posting/product/exemplar/set').length,1);
  }
  assert.equal(f.state.unexpected.length,0);
});
