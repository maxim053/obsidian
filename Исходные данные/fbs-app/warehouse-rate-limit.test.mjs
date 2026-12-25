import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {warehouseCycleFixture} from './test-support/warehouse-cycle-fixture.mjs';

const mode=process.env.FBS_WAREHOUSE_LIMIT_CASE;
const cases=['create','append','enter','repeated-429','partial','concurrent','changed-after-rejection','retry-response-lost','retry-before-write','unknown-500'];
if(!mode)for(const name of cases)test('Раскладка после лимита МойСклада: '+name,()=>{
  const env={...process.env,FBS_WAREHOUSE_LIMIT_CASE:name};delete env.NODE_TEST_CONTEXT;
  const child=spawnSync(process.execPath,['--test',import.meta.filename],{env,encoding:'utf8',timeout:45000});
  assert.equal(child.status,0,child.stdout+child.stderr);
});
else test(mode,async t=>{
  const f=await warehouseCycleFixture();t.after(()=>f.close());
  const lead=await f.login('lead'),picker=await f.login('picker');
  const call=(path,body,cookie=lead)=>f.request(path,body,cookie);
  const ok=r=>{assert.equal(r.status,200,JSON.stringify(r.body));return r.body;};
  const src=mode==='enter'?'B-222':'A-111',dst=mode==='enter'?'C-333':'B-222';
  const scan=(account='1',enter=false)=>call('/spread/scan',{src,dst,acc:account,code:'1234567890123',enter},picker);
  const move=()=>call('/spread/move',{src});
  const documents=()=>[...f.documents.values()];
  const rows=()=>f.db.prepare('select acc,qty,sent,docId from spread order by acc,id').all();
  const attempts=()=>{
    const d=new DatabaseSync(join(f.dir,'state','warehouse.sqlite'),{readOnly:true});
    try{return d.prepare('select key,payload,status,response_status from operation order by rowid').all();}finally{d.close();}
  };
  const stock=(account,slot)=>f.stock(f.stores[account-1]).find(r=>r.assortmentId==='bag'&&r.slotId===`slot-${account-1}-${slot}`)?.stock??0;
  let path='/api/remap/1.2/entity/'+(mode==='enter'?'enter':'move');
  if(mode==='append'){
    ok(await scan());ok(await move());
    assert.equal(stock(1,'a'),19);path+='/'+documents()[0].id+'/positions';
  }
  ok(await scan('1',mode==='enter'));
  if(mode==='partial')ok(await scan('2'));
  const fault={path,method:'POST',mode:'status',status:mode==='unknown-500'?500:429,remaining:mode==='repeated-429'?2:1};
  if(mode==='partial'){
    const upstream=globalThis.fetch;
    globalThis.fetch=async(url,options={})=>{
      if(new URL(url).pathname===path&&options.method==='POST'&&JSON.parse(options.body).sourceStore.meta.href.endsWith('/'+f.stores[1])&&fault.remaining>0)
        f.state.faults.push(fault);
      return upstream(url,options);
    };
  }else f.state.faults.push(fault);
  const refused=await move();assert.equal(refused.status,502,JSON.stringify(refused));
  if(mode==='partial'){
    assert.deepEqual(rows().map(r=>[r.acc,r.sent]),[['1',1],['2',0]]);
    assert.equal(stock(1,'a'),19);assert.equal(stock(2,'a'),20);
  }else assert.equal(rows().reduce((n,r)=>n+r.sent,0),mode==='append'?1:0);
  const previous=attempts();
  assert.equal(previous.at(-1).status,mode==='unknown-500'?'attempted':'rejected');
  if(mode!=='unknown-500')assert.equal(previous.at(-1).response_status,429);
  await f.server.closeDb();
  t.mock.timers.enable({apis:['Date'],now:Date.now()+60_000});
  if(mode==='repeated-429'){
    assert.equal((await move()).status,502);await f.server.closeDb();
    assert.deepEqual(attempts().map(r=>r.status),['rejected','rejected']);
  }
  if(mode==='changed-after-rejection')ok(await scan());
  if(mode.startsWith('retry-'))f.state.faults.push({path,method:'POST',mode:mode==='retry-response-lost'?'after':'before',remaining:1});
  if(mode==='concurrent')f.state.faults.push({path,method:'POST',delay:80,remaining:1});
  let resumed;
  if(mode==='concurrent'){
    const replies=await Promise.all([move(),move()]);
    assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);resumed=replies.find(r=>r.status===200);
  }else resumed=await move();
  if(mode==='unknown-500'||mode==='retry-before-write'){
    assert.notEqual(resumed.status,200);await f.server.closeDb();
    assert.notEqual((await move()).status,200);
    assert.equal(documents().length,0);assert.equal(rows()[0].sent,0);
    assert.equal(f.state.events.filter(e=>e.method==='POST'&&e.path===path).length,mode==='unknown-500'?1:2);
    assert.equal(attempts().at(-1).status,'attempted');
  }else{
    if(mode==='retry-response-lost'){
      assert.equal(resumed.status,502);assert.equal(documents().length,1);
      await f.server.closeDb();resumed=await move();
    }
    ok(resumed);
    const qty=mode==='append'||mode==='changed-after-rejection'?2:1;
    const expectedDocs=mode==='partial'?2:1;
    assert.equal(documents().length,expectedDocs);
    assert.equal(documents()[0].positions.reduce((n,p)=>n+p.quantity,0),qty);
    assert.ok(rows().every(r=>r.qty===r.sent&&r.docId));
    if(mode==='enter'){
      assert.equal(documents()[0].applicable,false);assert.equal(stock(1,'a'),20);assert.equal(stock(1,'b'),0);assert.equal(stock(1,'c'),0);
    }else{assert.equal(stock(1,'a'),20-qty);assert.equal(stock(1,'b'),qty);}
    if(mode==='partial'){assert.equal(stock(2,'a'),19);assert.equal(stock(2,'b'),1);}
    const final=JSON.stringify({documents:documents(),rows:rows(),stock:f.stores.map(f.stock)});
    const postCount=f.state.events.filter(e=>e.method==='POST'&&e.path===path).length;
    await f.server.closeDb();assert.equal((await move()).status,400);
    assert.equal(JSON.stringify({documents:documents(),rows:rows(),stock:f.stores.map(f.stock)}),final);
    assert.equal(f.state.events.filter(e=>e.method==='POST'&&e.path===path).length,postCount);
    const history=attempts();
    assert.equal(history.filter(r=>r.status==='rejected').length,mode==='repeated-429'?2:1);
    for(const row of previous)assert.deepEqual(history.find(r=>r.key===row.key),row,'Прежние попытки сохранены');
    if(!['changed-after-rejection','partial'].includes(mode)){
      const sent=f.state.events.filter(e=>e.method==='POST'&&e.path===path);
      assert.deepEqual(sent[0].body,sent[1].body,'Повтор сохраняет исходное тело, включая имя и время');
    }
    if(mode==='append'){
      ok(await scan());ok(await move());assert.equal(documents().length,1);
      assert.equal(documents()[0].positions.reduce((n,p)=>n+p.quantity,0),3,'Следующая допустимая добавка не блокируется историей 429');
    }
  }
  assert.equal(f.state.unexpected.length,0);
});
