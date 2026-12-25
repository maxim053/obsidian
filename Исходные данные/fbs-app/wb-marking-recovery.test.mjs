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
  let retirement=null; let remoteSgtin=null; let loseMarkingResponse=false; let metaUnavailable=false;
  let historyPage=null; let extraOrders=[];
  const newOrder={id:990001,createdAt:new Date(now-(pendingMode?172800000:30000)).toISOString(),skus:['1234567890123'],article:'synthetic-item'};
  const oldOrder={id:880001,createdAt:new Date(now-86400000).toISOString(),skus:['1234567890123']};
  const origin='https://api.moysklad.ru/api/remap/1.2/entity/';
  const meta=(type,id)=>({meta:{href:origin+type+'/'+id,type}});
  globalThis.fetch=async (url,options={})=>{
    const u=new URL(url);const method=options.method??'GET';const body=options.body?JSON.parse(options.body):null;
    const p=u.pathname.replace('/api/remap/1.2','');const reply=(value,status=200)=>new Response(value===null?null:JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
    if(u.hostname.includes('wildberries')) {
      if(/^\/api\/v3\/orders\/\d+\/meta\/sgtin$/.test(p) && method==='PUT') {writes.push({p,method,body});remoteSgtin=body.sgtins[0];if(loseMarkingResponse){loseMarkingResponse=false;throw new Error('Учебная потеря ответа');}return reply(null,204);}
      if(p==='/api/marketplace/v3/orders/meta') return metaUnavailable?reply({error:'Учебная недоступность'},503):reply({orders:body.orders.map(id=>({id,meta:{sgtin:{value:remoteSgtin?[remoteSgtin]:[]}}}))});
      if(p==='/api/v3/orders/new') return reply({orders:assigned?[oldOrder]:[oldOrder,newOrder]});
      if(p==='/api/v3/orders') {
        if(historyPage) {
          const page=historyPage(u.searchParams.get('next'));
          return typeof page==='string'?new Response(page,{status:200}):reply(page);
        }
        if(pendingMode) assert.ok(Number(u.searchParams.get('dateFrom'))<=Math.floor(Date.parse(newOrder.createdAt)/1000));
        return reply({orders:supply?[{...newOrder,supplyId:movedLost?cancellation.id:supply.id},...extraOrders.map(o=>({...o,supplyId:supply.id}))]:[],next:0});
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
      if(p==='/api/marketplace/v3/supplies/WB-GI-SYNTH/order-ids') return reply({orderIds:assigned?[990001,...extraOrders.map(o=>o.id)]:[]});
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
  const prepared=await request('/assembly/take',{count:1});
  assert.equal(prepared.status,200,JSON.stringify(prepared.body));assert.ok(supply && demand);
  await t.test('Маркировка: замены A → B → A подтверждаются в WB, история сохраняется',async()=>{
    const one='010123456789012321ABCDEFGHIJKLM'+String.fromCharCode(29)+'91AAAA'+String.fromCharCode(29)+'92FIRST';
    const two='010123456789012321NOPQRSTUVWXYZ'+String.fromCharCode(29)+'91BBBB'+String.fromCharCode(29)+'92SECOND';
    const d=new DatabaseSync(join(dir,'data','fbs.db'));
    const row=()=>d.prepare("SELECT * FROM mark WHERE src='wb' AND orderId='990001'").get();
    const mark=async(code,extra={})=>{
      await request('/assembly/done',{supply:supply.id,orderId:990001,undo:true});
      return request('/assembly/ki',{supply:supply.id,orderId:990001,sku:'1234567890123',ki:code,...extra});
    };
    const wait=async()=>{for(let i=0;i<200 && !row()?.wbAt;i++) await new Promise(r=>setTimeout(r,10));assert.ok(row()?.wbAt);};
    try {
      assert.equal((await mark(one)).status,200);await wait();assert.equal(remoteSgtin,one);
      const unconfirmed=await mark(two);assert.equal(unconfirmed.status,409);assert.ok(unconfirmed.body.clash);assert.equal(row().scan,one);
      assert.equal((await mark(two,{replace:true})).status,200);await wait();assert.equal(remoteSgtin,two);
      assert.equal((await mark(one,{replace:true})).status,200);await wait();assert.equal(remoteSgtin,one);
      assert.equal(writes.filter(x=>x.p.endsWith('/meta/sgtin')).length,3);
      const history=d.prepare('SELECT * FROM mark_history ORDER BY id').all();
      assert.deepEqual(history.map(x=>x.scan),[one,two]);assert.ok(history.every(x=>x.wbAt && x.who && x.at));
      remoteSgtin=two;
      const mismatch=await mark(two,{replace:true});assert.equal(mismatch.status,502);assert.equal(row().scan,one);
      remoteSgtin=one;
      loseMarkingResponse=true;
      assert.equal((await mark(two,{replace:true})).status,200);
      for(let i=0;i<200 && loseMarkingResponse;i++) await new Promise(r=>setTimeout(r,10));
      assert.equal(loseMarkingResponse,false);await new Promise(r=>setTimeout(r,20));assert.equal(row().wbAt,null);assert.equal(remoteSgtin,two);
      const count=writes.length;
      const resend=await request('/assembly/resend',{supply:supply.id});assert.equal(resend.status,200);assert.equal(resend.body.sent,1);
      assert.equal(writes.length,count);assert.ok(row().wbAt);
      await runtime.closeDb();
      const again=await request('/assembly/resend',{supply:supply.id});assert.equal(again.status,200);assert.equal(again.body.sent,0);assert.equal(writes.length,count);
      await request('/assembly/done',{supply:supply.id,orderId:990001,undo:true});
      const invalid=await request('/assembly/ki',{supply:supply.id,orderId:990001,sku:'1234567890123',ki:'010123456789012321',replace:true});
      assert.equal(invalid.status,400);assert.equal(row().scan,two);
    } finally {d.close();}
  });
  await t.test('Досыл: 50 коротких кодов не блокируют полный код после них',async()=>{
    await runtime.closeDb();
    extraOrders=Array.from({length:50},(_,i)=>({id:700000+i,createdAt:newOrder.createdAt,skus:['1234567890123'],article:'synthetic-item'}));
    const ledger=new DatabaseSync(join(state,'new-orders.sqlite'));
    try {
      const admit=ledger.prepare('INSERT OR IGNORE INTO admitted_order VALUES(?,?,?,?,?,?,?)');
      for(const o of extraOrders) admit.run('wb','1',String(o.id),a.activationId,o.createdAt,'wb.orders.new',new Date(now).toISOString());
      const allIds=['990001',...extraOrders.map(o=>String(o.id))].sort();
      ledger.prepare("UPDATE resource SET orders_json=? WHERE kind='wb.supply' AND account='1' AND id=?")
        .run(JSON.stringify(allIds),supply.id);
      ledger.prepare("UPDATE wb_take_plan SET planned_json=?,confirmed_json=? WHERE account='1' AND epoch=? AND supply=?")
        .run(JSON.stringify(allIds),JSON.stringify(allIds),a.activationId,supply.id);
    } finally {ledger.close();}
    const d=new DatabaseSync(join(dir,'data','fbs.db'));
    try {
      d.prepare("DELETE FROM mark WHERE src='wb' AND orderId='990001'").run();
      const insert=d.prepare('INSERT INTO mark (src,orderId,supply,sku,gtin,ki,scan,at) VALUES(?,?,?,?,?,?,?,?)');
      for(let i=0;i<50;i++){
        const ki='010123456789012321'+String(i).padStart(13,'0');
        insert.run('wb',String(700000+i),supply.id,'1234567890123','01234567890123',ki,ki,now);
      }
      const ki='010123456789012321NOPQRSTUVWXYZ';
      const scan=ki+String.fromCharCode(29)+'91BBBB'+String.fromCharCode(29)+'92SECOND';
      insert.run('wb','990001',supply.id,'1234567890123','01234567890123',ki,scan,now+1);
      const count=writes.length;
      const first=await request('/assembly/resend',{supply:supply.id});
      assert.equal(first.status,200);assert.equal(first.body.tried,1);assert.equal(first.body.sent,1);
      assert.equal(first.body.noTail,50);assert.equal(first.body.left,50);assert.equal(writes.length,count);
      const repeat=await request('/assembly/resend',{supply:supply.id});assert.equal(repeat.body.tried,0);assert.equal(repeat.body.noTail,50);
    } finally {d.close();}
  });
});
