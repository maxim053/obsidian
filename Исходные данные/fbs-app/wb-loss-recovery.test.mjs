process.env.FBS_TEST_LOSS='1';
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
  const lossMode=process.env.FBS_TEST_LOSS==='1';const lostMode=process.env.FBS_TEST_LOSS_OUTCOME==='lost';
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
  let retirement=null; let failCut=true, failOwner=false;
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
      if(p==='/entity/demand/demand-1/positions/position-0' && method==='DELETE') {writes.push({p,method}); if(failCut){failCut=false;if(lostMode){demand.positions=[];throw new Error('Учебная потеря ответа уменьшения');}return reply({errors:[{error:'Учебный временный отказ уменьшения отгрузки'}]},503);} demand.positions=[];return reply(null,204);}
      if(p.startsWith('/entity/customentity/')) return reply({rows:[meta('customentity','employee')]});
      if(p==='/context/employee') return failOwner
        ?reply({errors:[{error:'Учебный отказ подготовки владельца списания'}]},400):reply({id:'employee'});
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
  if(lossMode) {
    // Фоновое снятие первоначального резерва не относится к проверяемому отказу списания.
    const reserves=new DatabaseSync(join(dir,'data','fbs.db'),{readOnly:true});
    try {
      const pending=()=>reserves.prepare('SELECT count(*) n FROM reserve_pending_v2').get().n;
      for(let i=0;i<500 && (reserved || pending());i++) await new Promise(resolve=>setTimeout(resolve,10));
      assert.equal(reserved,false,'Первоначальный резерв должен быть снят до проверки списания');
      assert.equal(pending(),0,'Фоновая операция должна завершиться и закрыть очередь');
    } finally {reserves.close();}
    const pendingCount=()=>{
      const db=new DatabaseSync(join(dir,'data','fbs.db'),{readOnly:true});
      try {return db.prepare('select count(*) as n from wb_loss_pending').get().n;}
      finally {db.close();}
    };
    await t.test('Списание: отсутствие допуска не оставляет план неизвестной записи',async()=>{
      const marked=await request('/assembly/done',{supply:supply.id,orderId:990001,lost:true});assert.equal(marked.status,200);
      writeFileSync(activation,JSON.stringify({...a,actions:a.actions.filter(x=>!x.startsWith('ms.loss.'))}));
      try {
        const count=writes.length;
        const result=await request('/assembly/loss',{supply:supply.id});
        assert.equal(result.status,502,JSON.stringify(result.body));
        assert.match(result.body.error,/операция заблокирована/);
        assert.equal(writes.length,count);assert.equal(loss,null);assert.equal(movedLost,false);
        assert.equal(demand.positions.length,1);assert.equal(pendingCount(),0);
      } finally {writeFileSync(activation,JSON.stringify(a));}
    });
    await t.test('Списание: ошибка подготовки документа не запирает повтор',async()=>{
      failOwner=true;
      try {
        const count=writes.length;
        const result=await request('/assembly/loss',{supply:supply.id});
        assert.equal(result.status,502,JSON.stringify(result.body));
        assert.match(result.body.error,/Учебный отказ подготовки владельца/);
        assert.equal(writes.length,count);assert.equal(loss,null);assert.equal(movedLost,false);
        assert.equal(demand.positions.length,1);assert.equal(pendingCount(),0);
      } finally {failOwner=false;}
    });
    await t.test('Списание: повтор после отказа и открытия БД завершает уменьшение без второго документа',async()=>{
      const marked=await request('/assembly/done',{supply:supply.id,orderId:990001,lost:true});assert.equal(marked.status,200);
      const first=await request('/assembly/loss',{supply:supply.id});
      assert.equal(first.status,200);assert.equal(first.body.added,1);assert.equal(first.body.cut,0);
      assert.equal(first.body.left,1);assert.equal(first.body.moved,0);assert.equal(first.body.pending,true);assert.equal(movedLost,false);assert.equal(demand.positions.length,lostMode?0:1);
      const count=writes.length;await runtime.closeDb();
      const second=await request('/assembly/loss',{supply:supply.id});
      assert.equal(second.status,200);assert.equal(second.body.added,0);assert.equal(demand.positions.length,0);
      assert.equal(second.body.cut,1);assert.equal(second.body.left,0);assert.equal(second.body.moved,1);assert.equal(movedLost,true);
      assert.equal(writes.filter(x=>x.p==='/entity/loss').length,1);
      const after=writes.length;const third=await request('/assembly/loss',{supply:supply.id});assert.equal(third.status,200);assert.equal(writes.length,after);
      console.log('AUDIT_LOSS='+JSON.stringify({first:first.body,repeat:second.body,remainingDemandQuantity:demand.positions.reduce((n,p)=>n+p.quantity,0),writesAfterRepeat:writes.length-count}));
    });
    return;
  }
});
