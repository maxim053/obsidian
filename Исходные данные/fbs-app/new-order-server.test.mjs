import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Readable} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';
import {NEW_ORDER_ACTIONS} from './new-order-runtime.mjs';

test('new generation HTTP: WB supply, MoySklad demand/reserve, old-order rejection and closed defaults',async t=>{
  const pendingMode=process.env.FBS_TEST_PENDING_ANY_AGE==='1';
  const lossMode=process.env.FBS_TEST_LOSS==='1';
  const retireMode=process.env.FBS_TEST_RETIRE==='1';
  const dir=mkdtempSync(join(tmpdir(),'fbs-cycle-'));const state=join(dir,'state');mkdirSync(state,{mode:0o700});
  const now=Date.now();const cutoff=new Date(now-60000).toISOString();const activation=join(dir,'activation.json');
  t.mock.timers.enable({apis:['Date'],now});
  const a={version:2,enabled:true,activationId:'synthetic-http-cycle',notBefore:cutoff,
    accounts:[{id:'1',platform:'wb'}],actions:[...NEW_ORDER_ACTIONS],...(pendingMode?{orderAdmission:'pending-any-age'}:{}),...(lossMode?{warehouseEnabled:true}:{})};
  writeFileSync(activation,JSON.stringify(a),{mode:0o600});
  const before={...process.env};
  for(const key of Object.keys(process.env)) if(/^(FBS_|WB_|MS_|OZON_|DATA_DIR|APP_PIN|SESSION_SECRET)/.test(key)) delete process.env[key];
  Object.assign(process.env,{FBS_ACTIVATION_FILE:activation,FBS_ADMISSION_STATE_DIR:state,FBS_NEW_ORDER_NOT_BEFORE:cutoff,
    WB_TOKEN_1:'synthetic',WB_WRITE:'1',MS_TOKEN:'synthetic',MS_WRITE:'1',FBS_WORKERS_ENABLED:'1',
    DATA_DIR:join(dir,'data'),APP_PIN_LEAD:'synthetic-password',SESSION_SECRET:'synthetic-session'});
  const originalFetch=globalThis.fetch;const writes=[];let supply=null,demand=null,reserved=true,assigned=false;let malformedStatus=false,collision=false;
  let cancellation=null, loss=null, movedLost=false;
  let retirement=null;
  let historyPage=null;
  const newOrder={id:990001,createdAt:new Date(now-(pendingMode?172800000:30000)).toISOString(),skus:['1234567890123'],article:'synthetic-item'};
  const oldOrder={id:880001,createdAt:new Date(now-86400000).toISOString(),skus:['1234567890123']};
  const origin='https://api.moysklad.ru/api/remap/1.2/entity/';
  const meta=(type,id)=>({meta:{href:origin+type+'/'+id,type}});
  globalThis.fetch=async (url,options={})=>{
    const u=new URL(url);const method=options.method??'GET';const body=options.body?JSON.parse(options.body):null;
    const p=u.pathname.replace('/api/remap/1.2','');const reply=(value,status=200)=>new Response(value===null?null:JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
    if(u.hostname.includes('wildberries')) {
      if(p==='/api/v3/orders/new') return reply({orders:assigned?[oldOrder]:[oldOrder,newOrder]});
      if(p==='/api/v3/orders') {
        if(historyPage) {
          const page=historyPage(u.searchParams.get('next'));
          return typeof page==='string'?new Response(page,{status:200}):reply(page);
        }
        if(pendingMode) assert.ok(Number(u.searchParams.get('dateFrom'))<=Math.floor(Date.parse(newOrder.createdAt)/1000));
        return reply({orders:supply?[{...newOrder,supplyId:movedLost?cancellation.id:supply.id}]:[],next:0});
      }
      if(p==='/api/v3/orders/status') return reply({orders:malformedStatus?[]:body.orders.map(id=>({id,supplierStatus:assigned?'confirm':'new',wbStatus:'waiting'}))});
      if(p==='/api/v3/supplies' && method==='GET') return reply({supplies:collision
        ?[{id:'OLD-CLOSED-SUPPLY',name:runtime.newSupplyName(),done:true}]:supply?[supply,...(cancellation?[cancellation]:[])]:[],next:null});
      if(p==='/api/v3/supplies' && method==='POST') {
        writes.push({p,method,body});
        if(body.name.endsWith(' (отмена)')) { cancellation={id:'WB-GI-CANCEL',name:body.name,createdAt:new Date(now).toISOString(),done:false}; return reply({id:cancellation.id},201); }
        supply={id:'WB-GI-SYNTH',name:body.name,createdAt:new Date(now).toISOString(),done:false};return reply({id:supply.id},201);
      }
      if(p==='/api/marketplace/v3/supplies/WB-GI-CANCEL/orders') {writes.push({p,method,body});movedLost=true;return reply(null,204);}
      if(p==='/api/marketplace/v3/supplies/WB-GI-CANCEL/order-ids') return reply({orderIds:movedLost?[990001]:[]});
      if(p==='/api/marketplace/v3/supplies/WB-GI-SYNTH/orders') {writes.push({p,method,body});assert.deepEqual(body.orders,[990001]);assigned=true;return reply(null,204);}
      if(p==='/api/marketplace/v3/supplies/WB-GI-SYNTH/order-ids') return reply({orderIds:assigned?[990001]:[]});
      if(p==='/api/v3/supplies/WB-GI-SYNTH/deliver') {writes.push({p,method});supply.done=true;return reply(null,204);}
      if(p==='/api/v3/supplies/WB-GI-SYNTH/barcode') return reply({barcode:'synthetic'});
    }
    if(u.hostname==='api.moysklad.ru') {
      if(p==='/entity/assortment') return reply({rows:[{id:'good-1',meta:{type:'variant'},barcodes:[{ean13:'1234567890123'}],salePrices:[],product:{trackingType:'NOT_TRACKED'}}]});
      if(p==='/report/stock/byslot/current') return reply([{assortmentId:'good-1',stock:10,slotId:'slot-1'}]);
      if(p==='/entity/demand' && method==='GET') return reply({rows:demand?[demand]:[]});
      if(p==='/entity/demand' && method==='POST') {writes.push({p,method,body});demand={id:'demand-1',...body,positions:body.positions.map((p,i)=>({...p,id:`position-${i}`}))};return reply(demand);}
      if(p==='/entity/demand/demand-1') return reply(demand);
      if(p==='/entity/demand/demand-1/positions') return reply({rows:retireMode && u.searchParams.has('expand')
        ?demand.positions.map(row=>({...row,assortment:{...row.assortment,barcodes:[{ean13:'1234567890123'}],
          meta:{...row.assortment.meta,href:row.assortment.meta.href+'?expand=product'}}})):demand.positions});
      if(p==='/entity/retireorder' && method==='GET') return reply({rows:retirement?[retirement]:[]});
      if(p==='/entity/retireorder' && method==='POST') {
        writes.push({p,method,body});retirement={id:'retire-1',...body,positions:body.positions.map(row=>({...row,
          assortment:{...row.assortment,meta:{...row.assortment.meta,href:row.assortment.meta.href.split('?')[0]}}}))};return reply(retirement);
      }
      if(p==='/entity/retireorder/retire-1') return reply(retirement);
      if(p==='/entity/retireorder/retire-1/positions') return reply({rows:retirement.positions});
      if(p==='/entity/demand/demand-1/positions/position-0' && method==='DELETE') {writes.push({p,method});demand.positions=[];return reply(null,204);}
      if(p.startsWith('/entity/customentity/')) return reply({rows:[meta('customentity','employee')]});
      if(p==='/context/employee') return reply({id:'employee'});
      if(p==='/entity/loss' && method==='GET') return reply({rows:loss?[loss]:[]});
      if(p==='/entity/loss' && method==='POST') {writes.push({p,method,body});loss={id:'loss-1',...body};return reply(loss);}
      if(p==='/entity/loss/loss-1') return reply(loss);
      if(p==='/entity/loss/loss-1/positions') return reply({rows:loss.positions});
      if(p==='/entity/customerorder/customer-1') return reply({id:'customer-1',name:'990001',applicable:reserved});
      if(p==='/entity/customerorder' && method==='GET') return reply({meta:{size:1},rows:[{id:'customer-1',name:'990001',applicable:reserved,
        meta:{href:origin+'customerorder/customer-1'},organization:meta('organization','10000000-0000-4000-8000-000000000001'),
        agent:meta('counterparty','10000000-0000-4000-8000-000000000005')}]});
      if(p==='/entity/customerorder' && method==='POST') {writes.push({p,method,body});reserved=false;return reply(body.map(x=>({...x,id:'customer-1'})));}
    }
    throw new Error(`UNEXPECTED SYNTHETIC NETWORK ${method} ${u.hostname}${p}`);
  };
  const runtime=await import('./server.mjs');let cookie;
  async function request(path,body,method=body?'POST':'GET') {
    const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]);req.url=path;req.method=method;
    req.headers={cookie,host:'localhost'};req.socket={remoteAddress:'127.0.0.1'};
    const result={status:null,headers:{},body:null};const res={headersSent:false,writeHead(status,headers={}){this.headersSent=true;result.status=status;result.headers=headers;},end(body){result.body=body?JSON.parse(body):null;}};
    await runtime.handler(req,res);return result;
  }
  t.after(async()=>{await runtime.closeDb();globalThis.fetch=originalFetch;for(const k of Object.keys(process.env)) if(!(k in before)) delete process.env[k];Object.assign(process.env,before);rmSync(dir,{recursive:true,force:true});});
  const login=await request('/login',{login:'admin',password:'synthetic-password'});assert.equal(login.status,204);cookie=login.headers['set-cookie'].split(';')[0];
  await t.test(pendingMode?'both pending orders before activation are available':'old order is excluded from the new queue',async()=>{
    const r=await request('/assembly/new');assert.equal(r.status,200);assert.equal(r.body.count,pendingMode?2:1);assert.equal(r.body.orders[0].id,990001);
    assert.equal(r.body.supplyName,runtime.newSupplyName(new Date(now)));
  });
  await t.test('same-second name collision with a closed supply is rejected before any writes',async()=>{
    collision=true;
    try {const r=await request('/assembly/take',{count:1,name:'manual'});assert.equal(r.status,409);assert.equal(writes.length,0);}
    finally {collision=false;}
  });
  await t.test('new WB order creates one supply, one demand and releases its matching reserve',async()=>{
    const r=await request('/assembly/take',{count:1,name:'synthetic'});assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.added,1);assert.equal(r.body.demand.id,'demand-1');
    for(let i=0;i<100 && reserved;i++) await new Promise(r=>setTimeout(r,10));assert.equal(reserved,false);
    assert.equal(writes.filter(x=>x.p==='/api/v3/supplies').length,1);assert.equal(writes.filter(x=>x.p==='/entity/demand').length,1);
    assert.equal(writes.filter(x=>x.p==='/entity/customerorder').length,1);
    assert.equal(supply.name,runtime.newSupplyName(new Date(now)));
    assert.equal(demand.name,supply.name);assert.equal(r.body.supplyName,supply.name);
    assert.ok(!supply.name.includes('synthetic'),'client-supplied name and internal epoch must not enter the supply name');
  });
  await t.test('demand recovery finds the original document by the automatic supply name',async()=>{
    const r=await request('/assembly/demand',{supply:supply.id});assert.equal(r.status,200,JSON.stringify(r.body));
    assert.equal(r.body.demand.id,demand.id);assert.equal(r.body.demand.existed,true);
    assert.equal(writes.filter(x=>x.p==='/entity/demand').length,1);
  });
  await t.test('accepted WB order remains resolvable from history after the new-queue cache expires',async()=>{
    const clock=Date.now;Date.now=()=>now+31000;
    try {const r=await request('/assembly/done',{supply:supply.id,orderId:990001});assert.equal(r.status,200,JSON.stringify(r.body));}
    finally {Date.now=clock;}
  });
  await t.test('сборка читает конечную полную страницу и продолжение короткой страницы WB',async()=>{
    t.mock.timers.tick(31000);
    const filler=Array.from({length:999},(_,i)=>({...oldOrder,id:700000+i}));
    try {
      for(const pages of [
        [{orders:[...filler,{...newOrder,supplyId:supply.id}],next:0}],
        [{orders:[oldOrder],next:42},{orders:[{...newOrder,supplyId:supply.id}],next:0}],
      ]) {
        t.mock.timers.tick(31000);
        const cursors=[];
        historyPage=cursor=>{cursors.push(cursor);return pages[cursors.length-1];};
        const r=await request('/assembly/done',{supply:supply.id,orderId:990001});
        assert.equal(r.status,200,JSON.stringify(r.body));
        assert.deepEqual(cursors,pages.length===1?['0']:['0','42']);
      }
      t.mock.timers.tick(31000);
      const exactCursor='1792470482084400001', cursors=[];
      historyPage=cursor=>{
        cursors.push(cursor);
        return cursors.length===1?'{"orders":'+JSON.stringify(filler)+',"next":'+exactCursor+'}'
          :{orders:[{...newOrder,supplyId:supply.id}],next:0};
      };
      const exact=await request('/assembly/done',{supply:supply.id,orderId:990001});
      assert.equal(exact.status,200,JSON.stringify(exact.body));assert.deepEqual(cursors,['0',exactCursor]);
      for(const cursor of [undefined,-1,1.5,'bad','1e3']) {
        t.mock.timers.tick(31000);
        historyPage=()=>({orders:[...filler,newOrder],next:cursor});
        const r=await request('/assembly/done',{supply:supply.id,orderId:990001});
        assert.equal(r.status,423,JSON.stringify(r.body));
      }
      let calls=0;
      t.mock.timers.tick(31000);
      historyPage=()=>{calls++;return {orders:[...filler,newOrder],next:42};};
      const denied=await request('/assembly/done',{supply:supply.id,orderId:990001});
      assert.equal(denied.status,423,JSON.stringify(denied.body));assert.equal(calls,2);
    } finally {historyPage=null;}
  });
  await t.test('new local assembly works; old order cannot write a local completion',async()=>{
    const r=await request('/assembly/done',{supply:supply.id,orderId:990001});assert.equal(r.status,200,JSON.stringify(r.body));
    const old=await request('/assembly/done',{supply:supply.id,orderId:880001});assert.equal(old.status,423);
    const d=new DatabaseSync(join(dir,'data','fbs.db'),{readOnly:true});assert.equal(d.prepare("SELECT count(*) n FROM done WHERE key LIKE '%880001'").get().n,0);d.close();
  });
  if(retireMode) {
    await t.test('retirement readback accepts normalized metadata links and repeat does not create another document',async()=>{
      const d=new DatabaseSync(join(dir,'data','fbs.db'));
      d.prepare('INSERT INTO mark (src,orderId,supply,ki,sku,at) VALUES(?,?,?,?,?,?)')
        .run('wb','990001',supply.id,'010123456789012321ABCDEFGHIJKLM','1234567890123',now);d.close();
      const first=await request('/assembly/retire',{supply:supply.id});assert.equal(first.status,200,JSON.stringify(first.body));
      assert.equal(first.body.added,1);assert.equal(retirement.positions.length,1);
      assert.ok(writes.find(x=>x.p==='/entity/retireorder').body.positions[0].assortment.meta.href.includes('?expand=product'));
      const count=writes.length, repeat=await request('/assembly/retire',{supply:supply.id});
      assert.equal(repeat.status,200,JSON.stringify(repeat.body));assert.equal(repeat.body.added,0);assert.equal(writes.length,count);
    });
    return;
  }
  if(lossMode) {
    await t.test('loss workflow creates a draft, cuts the admitted demand and moves lost WB orders, without repeats',async()=>{
      const marked=await request('/assembly/done',{supply:supply.id,orderId:990001,lost:true});assert.equal(marked.status,200,JSON.stringify(marked.body));
      const result=await request('/assembly/loss',{supply:supply.id});assert.equal(result.status,200,JSON.stringify(result.body));
      assert.equal(result.body.added,1);assert.equal(result.body.cut,1);assert.equal(result.body.moved,1);
      assert.equal(loss.applicable,false);assert.equal(demand.positions.length,0);assert.equal(movedLost,true);
      const count=writes.length;const repeat=await request('/assembly/loss',{supply:supply.id});
      assert.equal(repeat.status,200,JSON.stringify(repeat.body));assert.equal(repeat.body.added,0);assert.equal(writes.length,count);
    });
    return;
  }
  await t.test('unsupported shortage transfer is rejected before any document or stock write',async()=>{
    const count=writes.length;const r=await request('/assembly/loss',{supply:supply.id});assert.equal(r.status,423);
    assert.match(r.body.error,/Документы и остатки не изменены/);assert.equal(writes.length,count);
  });
  await t.test('missing cancellation coverage blocks delivery; complete readback allows it',async()=>{
    malformedStatus=true;const denied=await request('/assembly/deliver',{supply:supply.id,force:true});assert.equal(denied.status,423);assert.equal(supply.done,false);
    malformedStatus=false;const ok=await request('/assembly/deliver',{supply:supply.id,force:true});assert.equal(ok.status,200,JSON.stringify(ok.body));assert.equal(supply.done,true);
  });
  await t.test('turning manifest off blocks routes and worker startup immediately',async()=>{
    a.enabled=false;writeFileSync(activation,JSON.stringify(a),{mode:0o600});const r=await request('/assembly/done',{supply:supply.id,orderId:990001});assert.equal(r.status,423);
    assert.equal(runtime.startBackgroundProcessing(),false);
  });
});
