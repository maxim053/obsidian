import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NEW_ORDER_ACTIONS,setNewOrderResolver,withNewOrders,newOrderTransport,closeNewOrderLedger,
  setNewOrderWriteVerifier,newOrdersEnabled,assertNewOrderIds,bindNewResource,newOrderBackgroundAllowed,isNewOrderRead } from './new-order-runtime.mjs';

test('список Ozon v4 относится к чтению, сборка отправления остаётся записью', () => {
  assert.equal(isNewOrderRead({kind:'oz',path:'/v4/posting/fbs/unfulfilled/list',method:'POST'}),true);
  assert.equal(isNewOrderRead({kind:'oz',path:'/v4/posting/fbs/unfulfilled/list',method:'PUT'}),false);
  assert.equal(isNewOrderRead({kind:'oz',path:'/v4/posting/fbs/ship',method:'POST'}),false);
});

test('automatic new-order admission: frozen generation and durable exactly-once attempts',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'fbs-new-generation-')); const state=join(dir,'ledger'); mkdirSync(state,{mode:0o700});
  const policy=join(dir,'activation.json'); const baseline=join(dir,'old-ozon.json'); const saved={...process.env};
  const now=Date.now(); const cutoff=new Date(now-60000).toISOString(); let sent=0; let lastFacts;
  const a={version:2,enabled:true,activationId:'synthetic-generation',notBefore:cutoff,
    accounts:[{id:'1',platform:'wb'},{id:'2',platform:'wb'},{id:'oz',platform:'oz'}],actions:[...NEW_ORDER_ACTIONS],
    ozonNewnessBasis:'in_process_at',knownOldOzonFile:baseline};
  const old={version:1,completeAtActivation:true,notBefore:cutoff,observedAt:cutoff,
    orderIds:['old-root'],orderNumbers:['old-number'],postings:['old-posting']};
  const save=()=>writeFileSync(policy,JSON.stringify(a),{mode:0o600}); save(); writeFileSync(baseline,JSON.stringify(old),{mode:0o600});
  Object.assign(process.env,{FBS_ACTIVATION_FILE:policy,FBS_ADMISSION_STATE_DIR:state,FBS_NEW_ORDER_NOT_BEFORE:cutoff,
    WB_WRITE:'1',OZON_WRITE:'1',MS_WRITE:'1',FBS_WORKERS_ENABLED:'0'});
  let patches={};
  setNewOrderResolver(async ({platform,account,ids})=>{
    lastFacts=ids.map(id=>({id,platform,account,createdAt:new Date(now-30000).toISOString(),observedAt:new Date().toISOString(),
      creationSource:platform==='oz'?'provider_in_process_at':'provider_original_created_at',source:'synthetic-provider',
      identityVerified:true,complete:true,cancelled:false,returned:false,split:false,
      rootOrderId:`root-${id}`,rootOrderNumber:`number-${id}`,parentPosting:'',providerStatus:platform==='oz'?'awaiting_packaging':'new',
      ...(typeof patches==='function'?patches(id):patches)})); return lastFacts;
  });
  const scoped=(id,fn,account='1',platform='wb')=>withNewOrders({account,platform,ids:[id]},fn);
  const marking=id=>({kind:'wb',method:'PUT',path:`/api/v3/orders/${id}/meta/sgtin`,body:{sgtins:['synthetic-only']},account:'1'});
  const confirmed=new Set();
  setNewOrderWriteVerifier(async({request,spec,reconcile})=>{
    if(spec.action==='wb.order.marking' && reconcile && !confirmed.has(request.path)) throw new Error('FBS: запись не подтверждена; операция заблокирована');
    return {applied:true};
  });
  const send=()=>{sent++;confirmed.add('/api/v3/orders/101/meta/sgtin');return Promise.resolve(new Response(null,{status:204}));};
  t.after(()=>{closeNewOrderLedger();for(const key of Object.keys(process.env)) if(!(key in saved)) delete process.env[key];Object.assign(process.env,saved);rmSync(dir,{recursive:true,force:true});});

  await t.test('disabled, missing and malformed manifests do not enable work',()=>{
    a.enabled=false;save();assert.equal(newOrdersEnabled(),false);a.enabled=true;save();assert.equal(newOrdersEnabled(),true);
    writeFileSync(policy,'{');assert.equal(newOrdersEnabled(),false);save();assert.equal(newOrderBackgroundAllowed(),false);
  });
  await t.test('old, unknown, cancelled, returned, incomplete and split provider facts are denied',async()=>{
    for(const p of [{createdAt:new Date(now-120000).toISOString()},{createdAt:undefined},{cancelled:true},{returned:true},
      {split:true},{complete:false},{identityVerified:false},{creationSource:'first_seen'},{observedAt:new Date(now-120000).toISOString()}]) {
      patches=p;await assert.rejects(scoped('100',()=>true),/заблокирована/);
    }patches={};assert.equal(sent,0);
  });
  await t.test('known old Ozon root and all its posting aliases remain denied',async()=>{
    patches={rootOrderId:'old-root'};await assert.rejects(scoped('new-posting',()=>true,'oz','oz'),/заблокирована/);
    patches={rootOrderNumber:'old-number'};await assert.rejects(scoped('new-posting',()=>true,'oz','oz'),/заблокирована/);
    patches={parentPosting:'old-posting',split:true};await assert.rejects(scoped('new-child',()=>true,'oz','oz'),/заблокирована/);
    patches={parentPosting:undefined};await assert.rejects(scoped('new-posting',()=>true,'oz','oz'),/заблокирована/);patches={};
  });
  await t.test('one acknowledged operation can be replayed locally, never sent twice',async()=>{
    await scoped('101',()=>newOrderTransport(marking('101'),send));
    await scoped('101',()=>newOrderTransport(marking('101'),send));assert.equal(sent,1);
    closeNewOrderLedger(); await scoped('101',()=>newOrderTransport(marking('101'),send));assert.equal(sent,1);
  });
  await t.test('timeout and process restart leave a durable block, including changed payload',async()=>{
    await assert.rejects(scoped('102',()=>newOrderTransport(marking('102'),async()=>{sent++;throw new Error('lost response');})),/lost response/);
    closeNewOrderLedger();const before=sent;
    await assert.rejects(scoped('102',()=>newOrderTransport({...marking('102'),body:{sgtins:['different']}},send)),/заблокирована/);assert.equal(sent,before);
  });
  await t.test('Подтверждённый 429 сохраняется отдельной попыткой; частичная ошибка не повторяется',async()=>{
    await scoped('103',()=>newOrderTransport(marking('103'),async()=>{sent++;return new Response('{}',{status:429});}));
    const before=sent;await scoped('103',()=>newOrderTransport(marking('103'),async()=>{confirmed.add(marking('103').path);return send();}));assert.equal(sent,before+1);
    await scoped('103',()=>newOrderTransport(marking('103'),send));assert.equal(sent,before+1);
    const journal=new DatabaseSync(join(state,'new-orders.sqlite'),{readOnly:true});
    try {const rows=journal.prepare("SELECT status,response_status FROM operation WHERE orders_json='[\"103\"]' ORDER BY rowid").all();
      assert.deepEqual(rows.map(r=>[r.status,r.response_status]),[['rejected',429],['acknowledged',204]]);
    }finally{journal.close();}
    await assert.rejects(scoped('104',()=>newOrderTransport(marking('104'),async()=>new Response('{"errors":[{}]}',{status:200}))),/заблокирована/);
    await assert.rejects(scoped('104',()=>newOrderTransport(marking('104'),send)),/заблокирована/);assert.equal(sent,before+1);
  });
  await t.test('same numeric ID in another account is an independent identity, mismatch is rejected',async()=>{
    await scoped('101',()=>newOrderTransport({...marking('101'),account:'2'},send),'2');
    await assert.rejects(scoped('105',()=>newOrderTransport({...marking('105'),account:'2'},send)),/заблокирована/);
  });
  await t.test('concurrent requests cannot both claim one action',async()=>{
    const before=sent;
    const result=await Promise.allSettled([1,2].map(()=>scoped('106',()=>newOrderTransport(marking('106'),async()=>{sent++;await new Promise(r=>setTimeout(r,20));return new Response(null,{status:204});}))));
    assert.equal(sent-before,1);assert.equal(result.filter(x=>x.status==='fulfilled').length,1);
  });
  await t.test('fresh cancellation after route preparation blocks transport',async()=>{
    await scoped('107',async()=>{patches={cancelled:true};await assert.rejects(newOrderTransport(marking('107'),send),/заблокирована/);});patches={};
  });
  await t.test('manifest revocation is rechecked before sending',async()=>{
    await scoped('108',async()=>{a.enabled=false;save();await assert.rejects(newOrderTransport(marking('108'),send),/заблокирована/);});a.enabled=true;save();
  });
  await t.test('revocation during the provider readback is checked again before durable claim',async()=>{
    await scoped('1081',async()=>{
      patches=()=>{a.enabled=false;save();return {};};
      const before=sent;await assert.rejects(newOrderTransport(marking('1081'),send),/заблокирована/);assert.equal(sent,before);
    });patches={};a.enabled=true;save();
  });
  await t.test('cutoff cannot move backwards even after restart',async()=>{
    closeNewOrderLedger();a.notBefore=new Date(now-120000).toISOString();process.env.FBS_NEW_ORDER_NOT_BEFORE=a.notBefore;save();
    await assert.rejects(scoped('109',()=>true),/заблокирована/);a.notBefore=cutoff;process.env.FBS_NEW_ORDER_NOT_BEFORE=cutoff;save();
  });
  await t.test('mixed old/new aggregate is rejected before any callback',async()=>{
    let called=false;patches={createdAt:new Date(now-120000).toISOString()};
    await assert.rejects(withNewOrders({account:'1',platform:'wb',ids:['110','111']},()=>{called=true;}),/заблокирована/);assert.equal(called,false);patches={};
  });
  await t.test('unknown resource, endpoint, order and write flag are denied',async()=>{
    await scoped('112',async()=>{
      assert.throws(()=>assertNewOrderIds(['old-id']),/заблокирована/);
      await assert.rejects(newOrderTransport({kind:'ms',method:'POST',path:'/entity/demand/old/positions',body:[],account:'1'},send),/заблокирована/);
      await assert.rejects(newOrderTransport({kind:'wb',method:'POST',path:'/api/v3/warehouses/1/stocks',body:{},account:'1'},send),/заблокирована/);
      process.env.WB_WRITE='0';await assert.rejects(newOrderTransport(marking('112'),send),/заблокирована/);process.env.WB_WRITE='1';
    });
  });
  await t.test('new supply ownership and complete aggregate delivery',async()=>{
    await scoped('113',async()=>{
      await newOrderTransport({kind:'wb',method:'POST',path:'/api/v3/supplies',body:{name:'synthetic'},account:'1'},async()=>new Response('{"id":"supply-new"}',{status:201}));
      await newOrderTransport({kind:'wb',method:'PATCH',path:'/api/marketplace/v3/supplies/supply-new/orders',body:{orders:[113]},account:'1'},send);
      await newOrderTransport({kind:'wb',method:'PATCH',path:'/api/v3/supplies/supply-new/deliver',account:'1'},send);
    });
  });
  await t.test('new MoySklad demand and verified customer-order release',async()=>{
    await scoped('114',async()=>{
      await newOrderTransport({kind:'ms',method:'POST',path:'/entity/demand',body:{name:'synthetic',positions:[]},account:'1'},async()=>new Response('{"id":"demand-new"}',{status:200}));
      bindNewResource('ms.customerorder','co-new',['114']);
      const request={kind:'ms',method:'POST',path:'/entity/customerorder',body:[{meta:{href:'https://api.moysklad.ru/api/remap/1.2/entity/customerorder/co-new'},applicable:false}],account:'1'};
      await newOrderTransport(request,async()=>new Response('[{"id":"co-new","applicable":false}]',{status:200}));
    });
  });
  await t.test('контекст исключения отменённых разрешает только создание вывода партии', async () => {
    const before = sent;
    await withNewOrders({account:'oz',platform:'oz',ids:['retire-scope'],aggregate:{kind:'oz.batch',id:'retire-scope-batch',
      account:'oz',activationId:a.activationId,ids:['retire-scope'],batchIds:['retire-scope','excluded'],retireOnly:true}}, async () => {
      await assert.rejects(newOrderTransport({kind:'ms',method:'POST',path:'/entity/demand',account:'oz',
        body:{name:'synthetic',positions:[]}},send), /только вывод кодов партии/);
      await assert.rejects(newOrderTransport({kind:'oz',method:'POST',path:'/v4/posting/fbs/ship',account:'oz',
        body:{posting_number:'retire-scope'}},send), /только вывод кодов партии/);
    });
    assert.equal(sent,before);
  });
  await t.test('Ozon processing-date admission supports exemplar and ship; split result is quarantined',async()=>{
    await scoped('new-posting',async()=>{
      await newOrderTransport({kind:'oz',method:'POST',path:'/v6/fbs/posting/product/exemplar/create-or-get',body:{posting_number:'new-posting'},account:'oz'},async()=>new Response('{"result":{"products":[]}}',{status:200}));
      await newOrderTransport({kind:'oz',method:'POST',path:'/v6/fbs/posting/product/exemplar/set',body:{posting_number:'new-posting',products:[]},account:'oz'},async()=>new Response('{}',{status:200}));
      await newOrderTransport({kind:'oz',method:'POST',path:'/v4/posting/fbs/ship',body:{posting_number:'new-posting'},account:'oz'},async()=>new Response('{"result":["new-posting"]}',{status:200}));
    },'oz','oz');
    await assert.rejects(scoped('split-posting',()=>newOrderTransport({kind:'oz',method:'POST',path:'/v4/posting/fbs/ship',body:{posting_number:'split-posting'},account:'oz'},async()=>new Response('{"result":["child-1","child-2"]}',{status:200})),'oz','oz'),/заблокирована/);
  });
  await t.test('operation evidence survives ledger reopening',()=>{
    closeNewOrderLedger();const d=new DatabaseSync(join(state,'new-orders.sqlite'),{readOnly:true});
    assert.ok(d.prepare("SELECT count(*) n FROM operation WHERE status='attempted'").get().n>=3);
    assert.ok(d.prepare("SELECT count(*) n FROM operation WHERE status='acknowledged'").get().n>=8);d.close();
  });
  await t.test('complete new Ozon split is verified, children inherit the new root after restart',async()=>{
    patches=id=>({rootOrderId:'verified-new-root',rootOrderNumber:'verified-new-number',parentPosting:id==='parent-new'?'':'parent-new',
      split:id!=='parent-new',products:[{product_id:42,quantity:id==='parent-new'?2:1}],providerStatus:id==='parent-new'?'awaiting_packaging':'awaiting_deliver'});
    await scoped('parent-new',()=>newOrderTransport({kind:'oz',method:'POST',path:'/v4/posting/fbs/ship',account:'oz',
      body:{posting_number:'parent-new',packages:[{products:[{product_id:42,quantity:2}]}]}},
      async()=>new Response('{"result":["child-a","child-b"]}',{status:200})),'oz','oz');
    closeNewOrderLedger();assert.equal(await scoped('child-a',()=>true,'oz','oz'),true);
    await assert.rejects(scoped('child-a',()=>newOrderTransport({kind:'oz',method:'POST',path:'/v4/posting/fbs/ship',account:'oz',body:{posting_number:'child-a'}},send),'oz','oz'),/заблокирована/);
    patches={};
  });
});
