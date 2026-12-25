import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Readable} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';
import {NEW_ORDER_ACTIONS} from './new-order-runtime.mjs';

test('new Ozon HTTP cycle: processing date, automatic ship, label, batch demand and reserve',async t=>{
  const pendingMode=process.env.FBS_TEST_PENDING_ANY_AGE==='1';
  const dir=mkdtempSync(join(tmpdir(),'fbs-ozon-generation-'));const state=join(dir,'state');mkdirSync(state,{mode:0o700});
  const now=Date.now(),cutoff=new Date(now-60000).toISOString(),date=new Date(now).toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'});
  const activation=join(dir,'activation.json'),baseline=join(dir,'baseline.json');
  const a={version:2,enabled:true,activationId:'synthetic-ozon-cycle',notBefore:cutoff,accounts:[{id:'oz',platform:'oz'}],
    actions:[...NEW_ORDER_ACTIONS],...(pendingMode?{orderAdmission:'pending-any-age'}:{}),ozonNewnessBasis:'in_process_at',knownOldOzonFile:baseline};
  writeFileSync(activation,JSON.stringify(a),{mode:0o600});writeFileSync(baseline,JSON.stringify({version:1,completeAtActivation:true,
    notBefore:cutoff,observedAt:cutoff,orderIds:['old-root',...(pendingMode?['new-root']:[])],orderNumbers:['old-number'],postings:['old-posting',...(pendingMode?['new-posting','new-child-a']:[])]}),{mode:0o600});
  const before={...process.env};for(const k of Object.keys(process.env)) if(/^(FBS_|WB_|OZON_|MS_|DATA_DIR|APP_PIN|SESSION_SECRET)/.test(k)) delete process.env[k];
  Object.assign(process.env,{FBS_ACTIVATION_FILE:activation,FBS_ADMISSION_STATE_DIR:state,FBS_NEW_ORDER_NOT_BEFORE:cutoff,
    OZON_CLIENT_ID:'synthetic',OZON_API_KEY:'synthetic',OZON_WRITE:'1',MS_TOKEN:'synthetic',MS_WRITE:'1',FBS_WORKERS_ENABLED:'1',
    DATA_DIR:join(dir,'data'),APP_PIN_LEAD:'synthetic-password',SESSION_SECRET:'synthetic-session'});
  const realFetch=globalThis.fetch;let shipCalls=0,createCalls=0,reserveCalls=0,postingReads=0,doc=null;
  let listFault=null,listCalls=0;
  const p={posting_number:'new-posting',order_id:'new-root',order_number:'new-number',parent_posting_number:'',
    in_process_at:new Date(now-(pendingMode?172800000:30000)).toISOString(),shipment_date:new Date(now+3600000).toISOString(),status:'awaiting_packaging',
    products:[{sku:10,quantity:2,offer_id:'synthetic',name:'Synthetic item',price:'100'}],cancellation:{cancel_reason:0}};
  const old={...p,posting_number:'old-posting',order_id:'old-root',order_number:'old-number'};
  const base='https://api.moysklad.ru/api/remap/1.2/entity/';
  globalThis.fetch=async(url,options={})=>{
    const u=new URL(url),path=u.pathname.replace('/api/remap/1.2',''),method=options.method??'GET',body=options.body?JSON.parse(options.body):null;
    const reply=x=>new Response(JSON.stringify(x),{headers:{'content-type':'application/json'}});
    if(u.hostname==='documents-s3.ozon.ru') return new Response('synthetic-pdf',{headers:{'content-type':'application/pdf'}});
    if(u.hostname==='api-seller.ozon.ru') {
      if(path==='/v4/posting/fbs/unfulfilled/list') {
        listCalls++;
        assert.equal(body.sort_dir,'ASC');
        assert.equal(body.limit,100);
        assert.equal('offset' in body,false);
        assert.equal('dir' in body,false);
        if(listFault==='shape') return reply({postings:[]});
        if(listFault==='missing-cursor') return reply({postings:[old],has_next:true});
        if(listFault==='repeated-cursor') return reply({postings:[old],has_next:true,cursor:'same-page'});
        if(listFault==='rate-limit') {
          listFault=null;
          return new Response(JSON.stringify({message:'synthetic rate limit'}),{status:429});
        }
        if(shipCalls) return reply({postings:[old],has_next:false,cursor:''});
        if(!body.cursor) return reply({postings:[old],has_next:true,cursor:'synthetic-next-page'});
        assert.equal(body.cursor,'synthetic-next-page');
        return reply({postings:[p],has_next:false,cursor:''});
      }
      if(path==='/v3/posting/fbs/get') {
        postingReads++;
        if(body.posting_number==='cancelled-history') return reply({result:{...p,posting_number:'cancelled-history',status:'cancelled',cancellation:{cancel_reason:'buyer cancelled'}}});
        if(body.posting_number==='old-posting') return reply({result:old});
        if(['new-child-a','new-child-b'].includes(body.posting_number)) return reply({result:{...p,posting_number:body.posting_number,
          parent_posting_number:'new-posting',products:[{...p.products[0],quantity:1}]}});
        if(shipCalls) throw new Error('original parent is no longer returned after split');
        return reply({result:p});
      }
      if(path==='/v3/product/info/list') return reply({items:[{sku:10,barcodes:['1234567890123']}]});
      if(path==='/v4/posting/fbs/ship') {shipCalls++;p.status='awaiting_deliver';return reply({result:['new-child-a','new-child-b']});}
      if(path==='/v3/posting/fbs/package-label/create') return reply({result:{tasks:[{task_id:7001,task_type:'big_label'}]}});
      if(path==='/v2/posting/fbs/package-label/get') return reply({result:{status:'completed',file_url:'https://documents-s3.ozon.ru/synthetic-new-order.pdf',unprinted_postings:[]}});
      if(u.hostname==='documents-s3.ozon.ru') return new Response('synthetic-pdf',{headers:{'content-type':'application/pdf'}});
    }
    if(u.hostname==='api.moysklad.ru') {
      if(path==='/entity/assortment') return reply({rows:[{id:'good',name:'Synthetic item',meta:{type:'variant',href:base+'variant/good'},
        barcodes:[{ean13:'1234567890123'}],trackingType:'NOT_TRACKED',salePrices:[]}]});
      if(path==='/report/stock/byslot/current') return reply([{assortmentId:'good',stock:5,slotId:'slot'}]);
      if(/\/entity\/store\/[^/]+\/slots/.test(path)) return reply({rows:[{id:'slot',name:'A-01'}]});
      if(path==='/entity/retireorder') return reply({rows:[]});
      if(path==='/entity/demand') {
        if(method==='POST') {createCalls++;doc={id:'oz-demand',...body};return reply(doc);}
        return reply({rows:doc && u.searchParams.get('filter')===`externalCode=${doc.externalCode}`?[doc]:[]});
      }
      if(path==='/entity/demand/oz-demand/positions') return reply({rows:doc.positions});
      if(path==='/entity/demand/oz-demand') return reply(doc);
      if(path==='/entity/customerorder/oz-customer') return reply({id:'oz-customer',name:'new-posting',applicable:reserveCalls===0});
      if(path==='/entity/customerorder') {
        if(method==='POST'){reserveCalls++;return reply(body.map(x=>({...x,id:'oz-customer'})));}
        return reply({meta:{size:1},rows:[{id:'oz-customer',name:'new-posting',applicable:true,meta:{href:base+'customerorder/oz-customer'},
          organization:{meta:{href:base+'organization/10000000-0000-4000-8000-000000000003'}},
          agent:{meta:{href:base+'counterparty/10000000-0000-4000-8000-000000000006'}}}]});
      }
    }
    throw new Error(`Unexpected synthetic network ${method} ${u.hostname}${path}`);
  };
  const runtime=await import('./server.mjs');let cookie;
  async function request(path,body,method=body?'POST':'GET'){
    const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]);Object.assign(req,{url:path,method,headers:{cookie},socket:{remoteAddress:'127.0.0.1'}});
    const r={};await runtime.handler(req,{writeHead(status,headers={}){r.status=status;r.headers=headers;},end(value){r.body=value?JSON.parse(value):null;}});return r;
  }
  t.after(async()=>{await runtime.closeDb();globalThis.fetch=realFetch;for(const k of Object.keys(process.env)) if(!(k in before)) delete process.env[k];Object.assign(process.env,before);rmSync(dir,{recursive:true,force:true});});
  const login=await request('/login',{login:'admin',password:'synthetic-password'});cookie=login.headers['set-cookie'].split(';')[0];
  const supply=`oz:${date}`;
  await t.test('v4: повреждённая страница и потерянный либо повторный курсор дают ошибку вместо пустой сборки',async()=>{
    for(const [fault,message,calls] of [['shape','ответ',1],['missing-cursor','курсор',1],['repeated-cursor','курсор',2]]) {
      listFault=fault;
      const before=listCalls;
      const r=await request('/assembly');
      assert.equal(r.status,502);
      assert.match(r.body.error,new RegExp(message));
      assert.equal(listCalls-before,calls);
    }
    listFault='rate-limit';
  });
  await t.test(pendingMode?'old pending roots in baseline are admitted':'old root stays excluded even with a recent processing timestamp',async()=>{
    const before=listCalls;
    const r=await request('/assembly');assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.orders.length,pendingMode?4:2);assert.ok(r.body.orders.some(x=>x.id==='new-posting#10#1'));
    assert.equal(listCalls-before,3,'после 429 повторяется первая страница, затем загружается вторая, даже если первая короче limit');
  });
  await t.test('cancelled history in the same day cannot block shelf locks or polling',async()=>{
    const d=new DatabaseSync(join(dir,'data','fbs.db'));
    d.prepare('INSERT INTO oz_ship(posting,supply,at,result) VALUES(?,?,?,?)')
      .run('cancelled-history',supply,now,JSON.stringify(['cancelled-history']));
    try {
      const readsBefore=postingReads;
      const lock=await request('/assembly/lock',{supply,group:'A-01|1234567890123'});
      assert.equal(lock.status,200,JSON.stringify(lock.body));
      assert.equal(lock.body.locks['A-01|1234567890123'].by,'admin');
      const poll=await request(`/assembly/done?supply=${supply}`);
      assert.equal(poll.status,200,JSON.stringify(poll.body));
      assert.equal(poll.body.locks['A-01|1234567890123'].by,'admin');
      assert.equal((await request('/assembly/unlock',{supply,group:'A-01|1234567890123'})).status,200);
      assert.equal(postingReads,readsBefore,'local shelf operations must not read all day postings');
      const denied=await request('/assembly/done',{supply,orderId:'cancelled-history'});
      assert.equal(denied.status,423,JSON.stringify(denied.body));
      assert.equal(shipCalls,0);assert.equal(createCalls,0);assert.equal(reserveCalls,0);
    } finally {d.prepare('DELETE FROM oz_ship WHERE posting=?').run('cancelled-history');d.close();}
  });
  await t.test('local shelf operations retain account admission and require an Ozon day',async()=>{
    const badDay=await request('/assembly/lock',{supply:'WB-GI-FOREIGN',group:'A-01'});
    assert.equal(badDay.status,400,JSON.stringify(badDay.body));
    a.accounts=[{id:'1',platform:'wb'}];writeFileSync(activation,JSON.stringify(a));
    try {
      assert.equal((await request('/assembly/lock',{supply,group:'A-01'})).status,423);
      assert.equal((await request(`/assembly/done?supply=${supply}`)).status,423);
    } finally {a.accounts=[{id:'oz',platform:'oz'}];writeFileSync(activation,JSON.stringify(a));}
  });
  await t.test('last unit triggers one automatic ship and old labels never ship',async()=>{
    const old=await request(`/assembly/oz/label?id=old-posting&supply=${supply}`);assert.equal(old.status,409);assert.equal(shipCalls,0);
    const r=await request('/assembly/done',{supply,orderIds:['new-posting#10#1','new-posting#10#2']});assert.equal(r.status,200,JSON.stringify(r.body));
    for(let i=0;i<100 && !shipCalls;i++) await new Promise(r=>setTimeout(r,10));assert.equal(shipCalls,1);
    const d=new DatabaseSync(join(dir,'data','fbs.db'));for(let i=0;i<100 && !d.prepare('SELECT result FROM oz_ship WHERE posting=?').get('new-posting')?.result;i++) await new Promise(r=>setTimeout(r,10));
    assert.ok(d.prepare('SELECT result FROM oz_ship WHERE posting=?').get('new-posting').result);d.prepare('UPDATE oz_ship SET at=? WHERE posting=?').run(now-60000,'new-posting');d.close();
    await runtime.closeDb(); // both SQLite ledgers reopen; parent no longer exists in the provider API
    const label=await request(`/assembly/oz/label?id=new-posting&supply=${supply}`);assert.equal(label.status,200,JSON.stringify(label.body));assert.equal(shipCalls,1);
    const printed=await request('/assembly/oz/printed',{labels:[{posting:'new-posting',supply}]});assert.equal(printed.status,200,JSON.stringify(printed.body));
  });
  await t.test('batch document has the frozen epoch and only the new posting reserve is released',async()=>{
    const preview=await request('/assembly/oz/batches/preview',{supply});assert.equal(preview.status,200,JSON.stringify(preview.body));
    const batch=await request('/assembly/oz/batches/confirm',{previewId:preview.body.id});assert.equal(batch.status,200,JSON.stringify(batch.body));
    const r=await request('/assembly/oz/batches/demand',{batchId:batch.body.id});assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(createCalls,1);assert.match(doc.externalCode,/synthetic-ozon-cycle/);
    for(let i=0;i<100 && !reserveCalls;i++) await new Promise(r=>setTimeout(r,10));assert.equal(reserveCalls,1);
    assert.equal((await request('/assembly/oz/batches/demand',{batchId:batch.body.id})).status,200);assert.equal(createCalls,1);assert.equal(shipCalls,1);
  });
});
