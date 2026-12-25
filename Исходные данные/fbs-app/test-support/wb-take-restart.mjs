import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {wbRecoveryFixture} from './wb-recovery-fixture.mjs';
const [directory,phase,mode]=process.argv.slice(2);
test('WB: сохранённый запуск в новом процессе',async t=>{
  const file=join(directory,'provider.json');
  const restored=phase==='resume'?JSON.parse(readFileSync(file,'utf8')):undefined;
  const count=mode?.startsWith('within-')?100:101;
  const f=await wbRecoveryFixture(t,{count,directory,restored});
  f.control.rejectLast=phase==='prepare' && count===101;
  if(phase==='prepare' && count===100)f.control.partialOnce=mode==='within-lost'?'lost':'409';
  const r=await f.request('/assembly/take',phase==='prepare'?{count}:{resumeSupply:f.supply.id});
  if(phase==='prepare') {
    assert.equal(r.status,502,JSON.stringify(r));
    assert.equal(f.accepted.size,count-1);
    const pending=(await f.request('/assembly/new')).body.pendingTakes[0];
    assert.equal(pending.confirmed,count===101?100:mode==='within-lost'?0:99);
    assert.equal(pending.unknown,mode==='within-lost');
  } else {
    assert.equal(r.status,200,JSON.stringify(r));
    assert.equal(r.body.added,count,JSON.stringify(r.body));
    assert.equal(f.accepted.size,count);
    assert.equal(f.writes.filter(w=>w.p==='/api/v3/supplies').length,1);
    assert.equal(f.writes.filter(w=>w.p.endsWith('/orders') && w.body.orders.length===100).length,1);
    assert.equal(f.demand.positions.reduce((n,p)=>n+p.quantity,0),count);
    if(count===100) {
      const ledger=f.ledger();
      try {
        const ops=ledger.prepare("SELECT orders_json,status FROM operation WHERE action='wb.supply.add'").all();
        assert.deepEqual(ops.map(op=>JSON.parse(op.orders_json).length).sort((a,b)=>a-b),[1,100]);
        assert.ok(ops.every(op=>op.status==='acknowledged'));
        assert.deepEqual(JSON.parse(ops.find(op=>JSON.parse(op.orders_json).length===100).orders_json),f.orders.map(o=>String(o.id)));
        const plan=ledger.prepare('SELECT planned_json,confirmed_json,status FROM wb_take_plan').get();
        assert.equal(JSON.parse(plan.planned_json).length,100);assert.equal(JSON.parse(plan.confirmed_json).length,100);assert.equal(plan.status,'complete');
      } finally {ledger.close();}
    }
  }
  await f.runtime.closeDb();writeFileSync(file,JSON.stringify(f.snapshot()));
});
