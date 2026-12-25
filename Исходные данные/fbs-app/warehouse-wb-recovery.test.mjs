import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {wbRecoveryFixture} from './test-support/wb-recovery-fixture.mjs';

const mode=process.env.FBS_CYCLE_WB_CASE;
if(!mode) for(const name of ['resend-cancelled','partial-take','partial-inside','lost-last','cancel-unaccepted','unknown-membership','foreign-membership']) test('Восстановление WB: '+name,()=>{
  const env={...process.env,FBS_CYCLE_WB_CASE:name};delete env.NODE_TEST_CONTEXT;
  const child=spawnSync(process.execPath,['--test',import.meta.filename],{env,encoding:'utf8',timeout:60000});
  assert.equal(child.status,0,child.stdout+child.stderr);
});
else test('WB — '+mode,async t=>{
  const f=await wbRecoveryFixture(t,{count:mode==='resend-cancelled'?51:101});
  if(mode==='resend-cancelled') {
    assert.equal((await f.request('/assembly/take',{count:51})).status,200);
    const db=f.db();
    try {for(const [i,o] of f.orders.entries()) {
      if(i<50)f.cancelled.add(o.id);
      const ki='010123456789012321'+String(i+1).padStart(13,'0');
      db.prepare('INSERT INTO mark(src,orderId,supply,sku,ki,scan,at) VALUES(?,?,?,?,?,?,?)')
        .run('wb',String(o.id),f.supply.id,'1234567890123',ki,ki+'\x1d91TEST\x1d92SYNTHETIC',Date.now()+i);
    }}finally{db.close();}
    const r=await f.request('/assembly/resend',{supply:f.supply.id});
    assert.equal(r.status,200,JSON.stringify(r.body));
    assert.equal(r.body.sent,1);assert.equal(r.body.tried,1);assert.equal(r.body.left,0);
    assert.equal(f.writes.filter(w=>w.p.endsWith('/meta/sgtin')).length,1);
    const queue=await f.request('/assembly/new?supply='+f.supply.id);
    assert.equal(queue.status,200,JSON.stringify(queue.body));assert.equal(queue.body.wait,0,'Счётчик не требует досыла отменённых заказов');
  } else {
    if(mode==='partial-inside')f.control.partialOnce='lost';
    else if(mode==='lost-last')f.control.loseLast=true;
    else f.control.rejectLast=true;
    assert.notEqual((await f.request('/assembly/take',{count:101})).status,200);
    assert.equal(f.accepted.size,mode==='partial-inside'?99:mode==='lost-last'?101:100);
    f.control.rejectLast=false;f.control.loseLast=false;f.control.unknownMembership=false;await f.runtime.closeDb();
    if(mode==='cancel-unaccepted')f.cancelled.add(990101);
    if(['unknown-membership','foreign-membership'].includes(mode)) {
      const control=mode==='unknown-membership'?'unknownMembership':'foreign',count=f.writes.length;
      f.control[control]=true;
      assert.notEqual((await f.request('/assembly/take',{resumeName:f.supply.name})).status,200);
      assert.equal(f.writes.length,count,'Неизвестный или посторонний состав не допускает запись');
      f.control[control]=false;
    }
    assert.equal((await f.request('/assembly/take',{count:101})).status,409,'Обычная кнопка не продолжает чужой незавершённый запуск молча');
    const repeated=await f.request('/assembly/take',{resumeName:f.supply.name});
    assert.equal(repeated.status,200,JSON.stringify(repeated.body));
    assert.equal(f.accepted.size,mode==='cancel-unaccepted'?100:101);
    assert.equal(f.writes.filter(w=>w.p==='/api/v3/supplies'&&w.method==='POST').length,1,'Продолжается исходная поставка');
    assert.equal(f.demand.positions.reduce((sum,p)=>sum+p.quantity,0),mode==='cancel-unaccepted'?100:101);
    if(mode==='partial-inside')assert.deepEqual(f.writes.filter(w=>w.p.endsWith('/orders')).map(w=>w.body.orders.length),[100,2]);
    if(mode==='lost-last')assert.deepEqual(f.writes.filter(w=>w.p.endsWith('/orders')).map(w=>w.body.orders.length),[100,1]);
    assert.equal((await f.request('/assembly/take',{resumeName:f.supply.name})).status,409,'Старый экран не создаёт новую поставку после завершения');
  }
});
