import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {warehouseCycleFixture} from './test-support/warehouse-cycle-fixture.mjs';

const mode=process.env.FBS_SHIP_LOCAL_FAILURE;
if(!mode)for(const name of ['normal','readback'])test('Ozon: прерывание локального сохранения после '+name,()=>{
  const env={...process.env,FBS_SHIP_LOCAL_FAILURE:name};delete env.NODE_TEST_CONTEXT;
  const r=spawnSync(process.execPath,['--test',import.meta.filename],{env,encoding:'utf8',timeout:30000});assert.equal(r.status,0,r.stdout+r.stderr);
});
else test(mode,async t=>{
  const f=await warehouseCycleFixture();t.after(()=>f.close());f.postings.delete('CYCLE-001');f.postings.delete('CYCLE-002');
  const cookie=await f.login('picker','oz'),call=(p,b)=>f.request(p,b,cookie),ok=r=>{assert.equal(r.status,200,JSON.stringify(r));return r.body;};
  const a=ok(await call('/assembly')),supply=a.supply.id;ok(await call('/assembly/done',{supply,orderId:'CYCLE-003'}));
  process.env.FBS_WORKERS_ENABLED='1';
  if(mode==='readback'){
    f.state.faults.push({path:'/v4/posting/fbs/ship',mode:'after',remaining:1});
    assert.equal((await call('/assembly/oz/complete',{supply,orderId:'CYCLE-003'})).status,409);
  }
  f.db.exec("CREATE TRIGGER audit_break_ship_save BEFORE UPDATE OF result ON oz_ship WHEN NEW.result IS NOT NULL BEGIN SELECT RAISE(ABORT,'Учебное прерывание сохранения'); END");
  assert.equal((await call('/assembly/oz/complete',{supply,orderId:'CYCLE-003'})).status,409);
  assert.equal(f.db.prepare("SELECT result FROM oz_ship WHERE posting='CYCLE-003'").get().result,null);
  f.db.exec('DROP TRIGGER audit_break_ship_save');await f.server.closeDb();
  ok(await call('/assembly/oz/complete',{supply,orderId:'CYCLE-003'}));
  assert.deepEqual(JSON.parse(f.db.prepare("SELECT result FROM oz_ship WHERE posting='CYCLE-003'").get().result),['CYCLE-003']);
  assert.equal(f.state.events.filter(e=>e.path==='/v4/posting/fbs/ship').length,1);
  assert.equal(f.state.unexpected.length,0);
});
