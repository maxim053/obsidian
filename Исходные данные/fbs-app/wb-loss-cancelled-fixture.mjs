process.env.FBS_TEST_LOSS='1';
const scenarioName=process.env.FBS_TEST_CANCELLED_CASE;
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Readable} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';
import {NEW_ORDER_ACTIONS} from './new-order-runtime.mjs';

test('Изолированный цикл списания ненайденных WB',async t=>{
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
  let historyPage=null, cancelled=false, removed=true, responseLost=false, deliveryRead=null;
  const scenario=scenarioName;
  const cancelledIds=new Set();
  let lossCalls=0;
  const movedIds=new Set();
  const orders=()=>[newOrder,...[990002,990003].map(id=>({...newOrder,id}))];

  const newOrder={id:990001,createdAt:new Date(now-(pendingMode?172800000:30000)).toISOString(),skus:['1234567890123'],article:'synthetic-item'};
  const oldOrder={id:880001,createdAt:new Date(now-86400000).toISOString(),skus:['1234567890123']};
  const origin='https://api.moysklad.ru/api/remap/1.2/entity/';
  const meta=(type,id)=>({meta:{href:origin+type+'/'+id,type}});
  globalThis.fetch=async (url,options={})=>{
    const u=new URL(url);const method=options.method??'GET';const body=options.body?JSON.parse(options.body):null;
    const p=u.pathname.replace('/api/remap/1.2','');const reply=(value,status=200)=>new Response(value===null?null:JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
    if(u.hostname.includes('wildberries')) {
      if(deliveryRead) {
        const value=deliveryRead(p,method,body);
        if(value!==undefined) return reply(value);
      }
      if(p==='/api/v3/orders/new') return reply({orders:assigned?[oldOrder]:[oldOrder,...orders()]});
      if(p==='/api/v3/orders') {
        if(historyPage) {
          const page=historyPage(u.searchParams.get('next'));
          return typeof page==='string'?new Response(page,{status:200}):reply(page);
        }
        if(pendingMode) assert.ok(Number(u.searchParams.get('dateFrom'))<=Math.floor(Date.parse(newOrder.createdAt)/1000));
        return reply({orders:supply?orders().map(o=>({...o,supplyId:scenario==='foreign-history' && cancelled?'FOREIGN':cancelled && removed && cancelledIds.has(o.id)?'':movedIds.has(o.id)?cancellation.id:supply.id})):[],next:0});
      }
      if(p==='/api/v3/orders/status') return reply({orders:malformedStatus?[]:body.orders.map(id=>({id,supplierStatus:cancelled && cancelledIds.has(id)?(scenario==='client'?'confirm':'cancel'):(assigned?'confirm':'new'),wbStatus:cancelled && cancelledIds.has(id)?(scenario==='seller-waiting'?'waiting':scenario==='client'?'canceled_by_client':scenario==='returned'?'declined_by_client':'canceled'):'waiting'}))});
      if(p==='/api/v3/supplies' && method==='GET') return reply({supplies:collision
        ?[{id:'OLD-CLOSED-SUPPLY',name:runtime.newSupplyName(),done:true}]:supply?[supply,...(cancellation?[cancellation]:[])]:[],next:null});
      if(p==='/api/v3/supplies' && method==='POST') {
        writes.push({p,method,body});
        if(body.name.endsWith(' (отмена)')) { cancellation={id:'WB-GI-CANCEL',name:body.name,createdAt:new Date(now).toISOString(),done:false}; return reply({id:cancellation.id},201); }
        supply={id:'WB-GI-SYNTH',name:body.name,createdAt:new Date(now).toISOString(),done:false};return reply({id:supply.id},201);
      }
      if(p==='/api/marketplace/v3/supplies/WB-GI-CANCEL/orders') {writes.push({p,method,body});movedLost=true;for(const id of body.orders)movedIds.add(id);return reply(null,204);}
      if(p==='/api/marketplace/v3/supplies/WB-GI-CANCEL/order-ids') return reply({orderIds:[...movedIds]});
      if(p==='/api/marketplace/v3/supplies/WB-GI-SYNTH/orders') {writes.push({p,method,body});assert.deepEqual(body.orders,[990001,990002,990003]);assigned=true;return reply(null,204);}
      if(p==='/api/marketplace/v3/supplies/WB-GI-SYNTH/order-ids') return reply({orderIds:assigned?orders().filter(o=>!movedIds.has(o.id) && !(cancelled && removed && cancelledIds.has(o.id))).map(o=>o.id).concat(cancelled && scenario==='foreign-member'?[770001]:[]):[]});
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
      if(p==='/entity/demand/demand-1/positions/position-0' && method==='PUT') { writes.push({p,method,body}); demand.positions[0].quantity=body.quantity; if(scenario==='lost-put' && !responseLost){responseLost=true;throw new Error('Учебная потеря ответа уменьшения');} return reply(demand.positions[0]); }
      if(p==='/entity/demand/demand-1/positions/position-0' && method==='DELETE') {writes.push({p,method}); if(failCut){failCut=false;if(lostMode){demand.positions=[];throw new Error('Учебная потеря ответа уменьшения');}return reply({errors:[{error:'Учебный временный отказ уменьшения отгрузки'}]},503);} demand.positions=[];return reply(null,204);}
      if(p.startsWith('/entity/customentity/')) return reply({rows:[meta('customentity','employee')]});
      if(p==='/context/employee') return failOwner
        ?reply({errors:[{error:'Учебный отказ подготовки владельца списания'}]},400):reply({id:'employee'});
      if(p==='/entity/loss' && method==='GET') return reply({rows:loss?(scenario==='duplicate-document'?[loss,{...loss,id:'loss-other'}]:[loss]):[]});
      if(p==='/entity/loss' && method==='POST') {writes.push({p,method,body});lossCalls++;loss={id:'loss-1',...body}; if(responseLost) throw new Error('Учебная потеря ответа создания'); return reply(loss);}
      if(p==='/entity/loss/loss-1') return reply(loss);
      if(p==='/entity/loss/loss-1/positions' && method==='POST') { writes.push({p,method,body}); loss.positions.push(...body); return reply(body); }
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
  const prepared=await request('/assembly/take',{count:3});
  assert.equal(prepared.status,200,JSON.stringify(prepared.body));assert.ok(supply && demand);

  if(scenario?.startsWith('delivery-')) {
    for(let i=0;i<100 && reserved;i++) await new Promise(r=>setTimeout(r,10));assert.equal(reserved,false);
    const mode=scenario.slice('delivery-'.length);let statusReads=0,memberReads=0,historyReads=0;
    const db=new DatabaseSync(join(dir,'data','fbs.db'));
    const ledger=new DatabaseSync(join(state,'new-orders.sqlite'));
    const original=ledger.prepare("SELECT orders_json FROM resource WHERE kind='wb.supply' AND id=?").get(supply.id).orders_json;
    if(mode==='unadmitted')ledger.prepare("DELETE FROM admitted_order WHERE id='990001'").run();
    deliveryRead=(p,method,body)=>{
      if(p==='/api/v3/orders') {
        historyReads++;
        return {orders:orders().filter(o=>mode!=='no-history' || o.id!==990001).map(o=>({...o,
          createdAt:mode==='identity' && o.id===990001?new Date(now-20000).toISOString():o.createdAt,
          supplyId:o.id===990001?(mode==='foreign-history'?'FOREIGN':mode==='retained'?supply.id:''):supply.id})),next:0};
      }
      if(p==='/api/v3/orders/status') {
        statusReads++;
        const values=body.orders.map(id=>({id,
          supplierStatus:id===990001 && mode==='seller'?'cancel':'confirm',
          wbStatus:id===990001 && !['ordinary','active','subset'].includes(mode)
            && !(mode==='revoked' && statusReads>1)?(mode==='seller'?'waiting':mode==='returned'?'declined_by_client':'canceled_by_client'):'waiting'}));
        return {orders:mode==='no-status'?values.filter(s=>s.id!==990001):mode==='duplicate-status'?[...values,values[0]]:values};
      }
      if(p==='/api/marketplace/v3/supplies/WB-GI-SYNTH/order-ids') {
        memberReads++;
        const ids=['retained','ordinary'].includes(mode)?[990001,990002,990003]:[990002,990003];
        return {orderIds:mode==='foreign' || (mode==='changed' && memberReads>1)?[...ids,770001]:mode==='duplicate'?[...ids,990002]:ids};
      }
      if(p==='/api/v3/supplies/WB-GI-SYNTH/trbx') {
        if(method==='GET') return mode==='malformed-boxes'?{}:{trbxes:[]};
        writes.push({p,method,body});return {trbxIds:['box-1']};
      }
      if(p==='/api/v3/supplies/WB-GI-SYNTH/trbx/stickers') return {stickers:[]};
    };
    t.mock.timers.tick(60001);
    const before=writes.length;
    try {
      if(mode==='restricted') {
        const {withNewOrders,newOrderTransport}=await import('./new-order-runtime.mjs');
        await withNewOrders({account:'1',platform:'wb',ids:['990001','990002','990003'],
          aggregate:{kind:'wb.deliver',id:supply.id,ids:['990001','990002','990003']}},async()=>{
          for(const request of [
            {kind:'wb',method:'PUT',path:'/api/v3/orders/990001/meta/sgtin',body:{sgtins:['test']}},
            {kind:'wb',method:'POST',path:'/api/v3/supplies',body:{name:'wrong'}},
            {kind:'ms',method:'POST',path:'/entity/demand',body:{}},
            {kind:'ms',method:'POST',path:'/entity/retireorder',body:{}},
            {kind:'wb',method:'PATCH',path:'/api/v3/supplies/OTHER/deliver'},
          ]) await assert.rejects(newOrderTransport({...request,account:'1'},()=>{throw new Error('Недопустимая отправка');}),/заблокирована/);
        });
        assert.equal(writes.length,before);assert.equal(supply.done,false);return;
      }
      const result=await request('/assembly/deliver',{supply:supply.id,force:true,
        ...(['boxes','malformed-boxes'].includes(mode)?{boxes:1}:mode==='fractional-boxes'?{boxes:1.5}:{}),...(mode==='subset'?{orders:[990002]}:{})});
      const allowed=['removed','retained','seller','ordinary','boxes'].includes(mode);
      assert.equal(result.status,allowed?200:mode==='fractional-boxes'?400:['revoked','changed','malformed-boxes'].includes(mode)?502:423,JSON.stringify(result.body));
      assert.equal(supply.done,allowed);assert.equal(writes.filter(w=>w.p.endsWith('/deliver')).length,allowed?1:0);
      if(!allowed)assert.equal(writes.length,before);
      if(allowed) {
        assert.ok(statusReads>=2);assert.ok(historyReads>=2);assert.ok(memberReads>=2);
        assert.equal(result.body.delivered,true);
      }
      assert.equal(ledger.prepare("SELECT orders_json FROM resource WHERE kind='wb.supply' AND id=?").get(supply.id).orders_json,original);
      assert.equal(db.prepare('SELECT count(*) n FROM done WHERE supply=?').get(supply.id).n,0);
      assert.equal(db.prepare('SELECT count(*) n FROM mark WHERE supply=?').get(supply.id).n,0);
    } finally {db.close();ledger.close();}
    return;
  }

  if(scenario==='shelf-cancellation') {
    for(let i=0;i<100 && reserved;i++) await new Promise(r=>setTimeout(r,10));
    assert.equal(reserved,false);
    const local=new DatabaseSync(join(dir,'data','fbs.db'),{readOnly:true});
    try {
      const locks=()=>local.prepare('SELECT supply,grp,login FROM shelf_lock ORDER BY grp').all().map(r=>({...r}));
      const count=writes.length;
      cancelledIds.add(990001);cancelled=true;
      for(const excluded of [false,true]) {
        removed=excluded;t.mock.timers.tick(60001);
        const group=excluded?'A-2:товар':'A-1:товар';
        const take=await request('/assembly/lock',{supply:supply.id,group});
        assert.equal(take.status,200,JSON.stringify(take.body));
        assert.deepEqual(locks(),[{supply:supply.id,grp:group,login:'admin'}]);
        const picked=await request('/assembly/done',{supply:supply.id,orderId:990002,group});
        assert.equal(picked.status,200,JSON.stringify(picked.body));
        for(const path of ['/assembly/done','/assembly/ki','/assembly/sticker']) {
          const blocked=await request(path,{supply:supply.id,orderId:990001,group});
          assert.equal(blocked.status,423,JSON.stringify(blocked.body));
        }
        const release=await request('/assembly/unlock',{supply:supply.id,group});
        assert.equal(release.status,200,JSON.stringify(release.body));assert.deepEqual(locks(),[]);
      }
      const reads=globalThis.fetch;
      globalThis.fetch=async()=>{throw new Error('Замки полок не должны обращаться к внешним API');};
      try {
        const group='A-3:товар';
        assert.equal((await request('/assembly/lock',{supply:supply.id,group,orders:[880001]})).status,200);
        assert.equal((await request('/assembly/unlock',{supply:supply.id,group})).status,200);
        assert.deepEqual(locks(),[]);
      } finally {globalThis.fetch=reads;}
      for(const path of ['/assembly/lock','/assembly/unlock']) {
        const foreign=await request(path,{supply:'WB-GI-FOREIGN',group:'A-4:товар'});
        assert.equal(foreign.status,423,JSON.stringify(foreign.body));assert.deepEqual(locks(),[]);
      }
      const staff=await request('/users',{create:true,login:'picker',name:'Учебный сборщик',password:'synthetic-picker',role:'picker'});
      assert.equal(staff.status,200,JSON.stringify(staff.body));
      const adminCookie=cookie;
      const picker=await request('/login',{login:'picker',password:'synthetic-picker'});
      assert.equal(picker.status,204);cookie=picker.headers['set-cookie'].split(';')[0];
      const group='A-5:товар';
      assert.equal((await request('/assembly/lock',{supply:supply.id,group})).status,200);
      cookie=adminCookie;
      assert.equal((await request('/assembly/lock',{supply:supply.id,group})).status,409);
      assert.equal((await request('/assembly/unlock',{supply:supply.id,group})).status,409);
      assert.deepEqual(locks(),[{supply:supply.id,grp:group,login:'picker'}]);
      cookie=picker.headers['set-cookie'].split(';')[0];
      assert.equal((await request('/assembly/unlock',{supply:supply.id,group})).status,200);
      assert.deepEqual(locks(),[]);assert.equal(writes.length,count);
      assert.equal(local.prepare("SELECT count(*) n FROM done WHERE key='wb:990001'").get().n,0);
      assert.equal(local.prepare("SELECT count(*) n FROM done WHERE key='wb:990002'").get().n,1);
      assert.equal(local.prepare("SELECT count(*) n FROM mark WHERE orderId='990001'").get().n,0);
      a.enabled=false;writeFileSync(activation,JSON.stringify(a),{mode:0o600});
      for(const path of ['/assembly/lock','/assembly/unlock']) {
        assert.equal((await request(path,{supply:supply.id,group})).status,423);
      }
    } finally {local.close();}
    return;
  }

  if(scenario==='card-progress') {
    for(const id of [990001,990002,990003]) {
      assert.equal((await request('/assembly/done',{supply:supply.id,orderId:id,lost:id!==990003})).status,200);
      if(id!==990003) cancelledIds.add(id);
    }
    const read=async()=>{
      const r=await request('/assembly?supply='+supply.id);
      assert.equal(r.status,200,JSON.stringify(r));return r.body;
    };
    const start=await read();assert.equal(start.orders.length,3);assert.deepEqual(start.removedLost,[]);
    const count=writes.length;
    cancelled=true;removed=false;t.mock.timers.tick(60001);
    const retained=await read();assert.equal(retained.orders.length,3);assert.equal(retained.orders.filter(o=>o.cancel).length,2);assert.deepEqual(retained.removedLost,[]);
    removed=true;t.mock.timers.tick(60001);
    const excluded=await read();assert.equal(excluded.orders.length,1);assert.deepEqual(excluded.removedLost,['990001','990002']);
    const poll=await request('/assembly/done?supply='+supply.id+'&since='+Date.now());
    assert.equal(poll.status,200);assert.deepEqual(poll.body.done,{});assert.deepEqual(poll.body.removedLost,['990001','990002']);
    assert.equal((await request('/assembly/done',{supply:supply.id,orderId:990001,undo:true})).status,423);
    const local=new DatabaseSync(join(dir,'data','fbs.db'));
    local.prepare('INSERT INTO done(supply,key,who,at,lost) VALUES(?,?,?,?,?)').run(supply.id,'wb:777777','Учебная чужая отметка',Date.now(),1);
    local.prepare('INSERT INTO done(supply,key,who,at,lost) VALUES(?,?,?,?,?)').run(supply.id,'oz:990003','Другой источник',Date.now(),1);
    assert.deepEqual((await read()).removedLost,['990001','990002']);
    local.prepare('DELETE FROM done WHERE supply=? AND key=?').run(supply.id,'wb:990001');
    const unmarked=await request('/assembly/done?supply='+supply.id+'&since='+Date.now());
    assert.deepEqual(unmarked.body.removedLost,['990002']);
    local.close();
    const admission=new DatabaseSync(join(state,'new-orders.sqlite'));
    admission.prepare("UPDATE resource SET epoch='other-epoch' WHERE kind='wb.supply' AND id=?").run(supply.id);
    const foreignEpoch=await request('/assembly/done?supply='+supply.id);
    assert.equal(foreignEpoch.status,423);
    admission.prepare("UPDATE resource SET epoch=?,account='2' WHERE kind='wb.supply' AND id=?").run(a.activationId,supply.id);
    assert.equal((await request('/assembly/done?supply='+supply.id)).status,423);
    admission.close();
    assert.equal(writes.length,count);assert.equal(loss,null);assert.equal(movedLost,false);
    await runtime.closeDb();
    assert.equal((await request('/assembly/done?supply='+supply.id)).status,423);
    return;
  }

  const pendingCount=()=>{
    const db=new DatabaseSync(join(dir,'data','fbs.db'),{readOnly:true});
    try {return db.prepare('select count(*) as n from wb_loss_pending').get().n;}
    finally {db.close();}
  };
  const mark=async id=>{
    const r=await request('/assembly/done',{supply:supply.id,orderId:id,lost:true});
    assert.equal(r.status,200,JSON.stringify(r));cancelledIds.add(id);
  };
  failCut=false;
  await mark(990001);
  if(!['incremental','unknown-create','cancelled-found','missing-active','duplicate-document'].includes(scenario)) await mark(990002);
  cancelled=true;
  if(['retained','seller-waiting','client','returned'].includes(scenario)) removed=false;
  if(scenario==='cancelled-found') cancelledIds.add(990003);
  if(scenario==='missing-active') { cancelled=false; historyPage=()=>({orders:orders().map(o=>({...o,supplyId:supply.id})),next:0}); }
  if(scenario==='fully-reduced') demand.positions[0].quantity=1;
  if(scenario==='partly-reduced') demand.positions[0].quantity=2;
  if(scenario==='below-found') demand.positions=[];
  if(scenario==='extra-demand') demand.positions.push({...demand.positions[0],id:'foreign',assortment:meta('variant','foreign')});
  if(scenario==='unknown-create') responseLost=true;
  if(scenario==='mixed') cancelledIds.delete(990002);
  if(scenario==='active') cancelled=false;
  if(scenario==='role') {
    const d=new DatabaseSync(join(dir,'data','fbs.db'));
    d.prepare("UPDATE user SET role='picker' WHERE login='admin'").run();d.close();
  }
  if(scenario==='restricted-context') {
    const {withNewOrders,newOrderTransport}=await import('./new-order-runtime.mjs');
    await withNewOrders({account:'1',platform:'wb',ids:orders().map(o=>String(o.id)),
      aggregate:{kind:'wb.loss',id:supply.id,lossIds:[...cancelledIds].map(String).sort()}},async()=>{
      for(const r of [
        {kind:'wb',method:'PUT',path:'/api/v3/orders/990001/meta/sgtin',body:{sgtins:['forbidden']}},
        {kind:'wb',method:'PATCH',path:'/api/v3/supplies/WB-GI-SYNTH/deliver'},
        {kind:'ms',method:'POST',path:'/entity/demand',body:{positions:[]}},
      ]) await assert.rejects(newOrderTransport({...r,account:'1'},()=>{throw new Error('Недопустимая запись дошла до транспорта');}),/контекст ненайденных/);
    });
    return;
  }
  if(scenario==='missing-active') {
    const prior=globalThis.fetch;
    globalThis.fetch=(url,opt)=>String(url).includes('/supplies/WB-GI-SYNTH/order-ids')?Promise.resolve(new Response(JSON.stringify({orderIds:[990002,990003]}),{headers:{'content-type':'application/json'}})):prior(url,opt);
  }
  const beforeWrites=writes.length;
  const first=await request('/assembly/loss',{supply:supply.id});
  if(scenario==='role') {assert.equal(first.status,403);assert.equal(writes.length,beforeWrites);assert.equal(pendingCount(),0);return;}
  if(['below-found','extra-demand','foreign-history','foreign-member','missing-active','returned'].includes(scenario)) {
    assert.notEqual(first.status,200,JSON.stringify(first));
    assert.equal(writes.length,beforeWrites);assert.equal(loss,null);assert.equal(pendingCount(),0);
    return;
  }
  if(scenario==='cancelled-found') {
    assert.equal(first.status,200,JSON.stringify(first));assert.equal(first.body.pending,undefined);
    assert.equal(lossCalls,1);assert.equal(loss.positions.reduce((n,p)=>n+p.quantity,0),1);
    assert.equal(demand.positions.reduce((n,p)=>n+p.quantity,0),2,'Отмена найденного не уменьшает проведённую отгрузку');
    assert.equal(movedLost,false);assert.equal(pendingCount(),0);
    const n=writes.length;await runtime.closeDb();
    assert.equal((await request('/assembly/loss',{supply:supply.id})).status,200);
    assert.equal(writes.length,n);return;
  }
  if(scenario==='unknown-create') {
    assert.notEqual(first.status,200,JSON.stringify(first));assert.equal(lossCalls,1);assert.equal(pendingCount(),1);
    const n=writes.length;await runtime.closeDb();
    const retry=await request('/assembly/loss',{supply:supply.id});assert.equal(retry.status,200,JSON.stringify(retry));
    assert.equal(retry.body.pending,undefined);assert.equal(lossCalls,1);assert.equal(pendingCount(),0);
    assert.equal(demand.positions.reduce((total,p)=>total+p.quantity,0),2);
    assert.ok(writes.slice(n).every(w=>w.method==='PUT' && w.p.startsWith(`/entity/demand/${demand.id}/positions/`)));
    return;
  }
  if(['mixed','active'].includes(scenario)) {
    assert.equal(first.status,200,JSON.stringify(first));assert.equal(first.body.pending,undefined,JSON.stringify(first));
    assert.equal(lossCalls,1);assert.equal(loss.positions.reduce((n,p)=>n+p.quantity,0),2);
    assert.equal(demand.positions.reduce((n,p)=>n+p.quantity,0),1);
    const moves=writes.slice(beforeWrites).filter(w=>w.p==='/api/marketplace/v3/supplies/WB-GI-CANCEL/orders');
    assert.equal(moves.length,1);assert.deepEqual(moves[0].body.orders,scenario==='mixed'?[990002]:[990001,990002]);
    const n=writes.length;await runtime.closeDb();
    const repeat=await request('/assembly/loss',{supply:supply.id});assert.equal(repeat.status,200,JSON.stringify(repeat));assert.equal(writes.length,n);return;
  }
  if(scenario==='lost-put') {
    assert.equal(first.status,200,JSON.stringify(first));assert.equal(first.body.pending,true);assert.equal(lossCalls,1);
    assert.equal(demand.positions[0].quantity,1);assert.equal(pendingCount(),1);
    const n=writes.length;await runtime.closeDb();
    const retry=await request('/assembly/loss',{supply:supply.id});
    assert.equal(retry.status,200,JSON.stringify(retry));assert.equal(retry.body.pending,undefined);assert.equal(retry.body.added,0);
    assert.equal(writes.length,n);assert.equal(demand.positions[0].quantity,1);assert.equal(pendingCount(),0);return;
  }
  assert.equal(first.status,200,JSON.stringify(first));assert.equal(first.body.pending,undefined,JSON.stringify(first));
  assert.equal(lossCalls,1);assert.equal(pendingCount(),0);assert.equal(movedLost,false);
  assert.equal(demand.positions.reduce((n,p)=>n+p.quantity,0),3-cancelledIds.size);
  assert.equal(first.body.cut,scenario==='fully-reduced'?0:scenario==='partly-reduced'?1:cancelledIds.size);
  assert.equal(loss.positions.reduce((n,p)=>n+p.quantity,0),cancelledIds.size);
  const count=writes.length;await runtime.closeDb();
  const second=await request('/assembly/loss',{supply:supply.id});
  if(scenario==='duplicate-document') {assert.notEqual(second.status,200);assert.equal(writes.length,count);return;}
  assert.equal(second.status,200,JSON.stringify(second));assert.equal(writes.length,count);
  assert.equal(second.body.added,0);assert.equal(lossCalls,1);
  if(scenario==='incremental') {
    for(const id of [990002,990003]) {
      await mark(id);
      const r=await request('/assembly/loss',{supply:supply.id});assert.equal(r.status,200,JSON.stringify(r));
      assert.equal(r.body.pending,undefined,JSON.stringify(r));assert.equal(r.body.added,1);
    }
    assert.equal(lossCalls,1);assert.equal(loss.positions.reduce((n,p)=>n+p.quantity,0),3);
    assert.equal(demand.positions.length,0);
    const n=writes.length;assert.equal((await request('/assembly/loss',{supply:supply.id})).status,200);assert.equal(writes.length,n);
    assert.equal(writes.filter(w=>w.p==='/entity/loss/loss-1/positions' && w.method==='POST').length,2);
  }
  console.log('CANCELLED_FIX='+JSON.stringify({scenario,first:first.body,lossCalls,lossQuantity:loss.positions.reduce((n,p)=>n+p.quantity,0),remaining:demand.positions.reduce((n,p)=>n+p.quantity,0),wbWrites:writes.slice(beforeWrites).filter(w=>w.p.startsWith('/api/')).length}));
});
