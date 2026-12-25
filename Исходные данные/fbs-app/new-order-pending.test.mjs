import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {NEW_ORDER_ACTIONS,setNewOrderResolver,withNewOrders,newOrderTransport,
  closeNewOrderLedger,newOrdersEnabled,admittedOrderCreatedAt,setNewOrderWriteVerifier} from './new-order-runtime.mjs';

test('explicit pending-any-age admission preserves durable operation safety',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'fbs-pending-'));mkdirSync(join(dir,'state'),{mode:0o700});
  const saved={...process.env},now=Date.now(),createdAt=new Date(now-86400000*90).toISOString();
  const file=join(dir,'activation.json');
  const a={version:2,enabled:true,orderAdmission:'pending-any-age',activationId:'pending-test-epoch',
    notBefore:new Date(now-60000).toISOString(),accounts:[{platform:'wb',id:'1'},{platform:'oz',id:'oz'}],
    actions:[...NEW_ORDER_ACTIONS],knownOldOzonFile:join(dir,'must-not-read.json')};
  writeFileSync(a.knownOldOzonFile,'invalid old baseline; must not be read');
  const save=()=>writeFileSync(file,JSON.stringify(a),{mode:0o600});save();
  Object.assign(process.env,{FBS_ACTIVATION_FILE:file,FBS_ADMISSION_STATE_DIR:join(dir,'state'),
    FBS_NEW_ORDER_NOT_BEFORE:a.notBefore,WB_WRITE:'1',OZON_WRITE:'1',MS_WRITE:'1'});
  let patches={},sent=0;
  setNewOrderWriteVerifier(async({spec,request,reconcile})=>{
    if(reconcile && spec.action==='wb.order.marking' && request.path.includes('/102/')) throw Error('FBS: код не подтверждён; операция заблокирована');
    return {applied:true};
  });
  setNewOrderResolver(async({account,platform,ids})=>ids.map(id=>({account,platform,id,createdAt,
    observedAt:new Date().toISOString(),creationSource:platform==='oz'?'provider_in_process_at':'provider_original_created_at',
    source:'synthetic',identityVerified:true,complete:true,cancelled:false,returned:false,split:false,
    rootOrderId:'previous-root',rootOrderNumber:'previous-number',parentPosting:'',
    providerStatus:platform==='oz'?'awaiting_packaging':'new',...(typeof patches==='function'?patches(id):patches)})));
  const scoped=(id,fn,platform='wb')=>withNewOrders({account:platform==='wb'?'1':'oz',platform,ids:[id]},fn);
  const mark=id=>({kind:'wb',account:'1',method:'PUT',path:`/api/v3/orders/${id}/meta/sgtin`,body:{sgtins:['synthetic']}});
  const send=async()=>{sent++;return new Response(null,{status:204});};
  t.after(()=>{closeNewOrderLedger();for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];Object.assign(process.env,saved);rmSync(dir,{recursive:true,force:true});});
  await t.test('old pending WB and Ozon, including a pending child, are admitted without baseline',async()=>{
    assert.equal(await scoped('101',()=>true),true);
    assert.equal(await scoped('old-posting',()=>true,'oz'),true);
    patches={split:true,parentPosting:'previous-parent'};
    assert.equal(await scoped('old-child',()=>true,'oz'),true);
    closeNewOrderLedger();patches={split:true,parentPosting:'previous-parent',providerStatus:'awaiting_deliver'};
    assert.equal(await scoped('old-child',()=>true,'oz'),true);patches={};
    assert.equal(admittedOrderCreatedAt('1','wb','101'),createdAt);
  });
  await t.test('previously completed orders, cancellation and unverified identity remain denied',async()=>{
    for(const platform of ['wb','oz']) {
      patches={providerStatus:platform==='wb'?'complete':'delivering'};
      await assert.rejects(scoped('not-pending',()=>true,platform),/заблокирована/);
    }
    for(const patch of [{cancelled:true},{returned:true},{identityVerified:false},{complete:false},{createdAt:undefined}]) {
      patches=patch;await assert.rejects(scoped('invalid',()=>true),/заблокирована/);
    }patches={};
  });
  await t.test('acknowledged old order is sent once across restart',async()=>{
    await scoped('101',()=>newOrderTransport(mark('101'),send));closeNewOrderLedger();
    await scoped('101',()=>newOrderTransport(mark('101'),send));assert.equal(sent,1);
  });
  await t.test('uncertain old-order result is never automatically sent again',async()=>{
    await assert.rejects(scoped('102',()=>newOrderTransport(mark('102'),async()=>{sent++;throw Error('lost');})),/lost/);
    closeNewOrderLedger();const before=sent;
    await assert.rejects(scoped('102',()=>newOrderTransport(mark('102'),send)),/заблокирована/);assert.equal(sent,before);
  });
  await t.test('own split retains lineage after reopening even with old root dates',async()=>{
    patches=id=>({split:id!=='parent',parentPosting:id==='parent'?'':'parent',products:[{product_id:42,quantity:id==='parent'?2:1}],
      providerStatus:id==='parent'?'awaiting_packaging':'awaiting_deliver'});
    await scoped('parent',()=>newOrderTransport({kind:'oz',account:'oz',method:'POST',path:'/v4/posting/fbs/ship',
      body:{posting_number:'parent',packages:[{products:[{product_id:42,quantity:2}]}]}},
      async()=>new Response('{"result":["child-a","child-b"]}',{status:200})),'oz');
    closeNewOrderLedger();assert.equal(await scoped('child-a',()=>true,'oz'),true);
    patches={split:true,parentPosting:'parent',rootOrderId:'wrong-root',providerStatus:'awaiting_deliver'};
    await assert.rejects(scoped('child-a',()=>true,'oz'),/заблокирована/);patches={};
  });
  await t.test('admission policy is frozen in epoch; disabled and unknown mode do not enable work',async()=>{
    a.orderAdmission='created-after-activation';save();await assert.rejects(scoped('101',()=>true),/заблокирована/);
    a.orderAdmission='typo';save();assert.equal(newOrdersEnabled(),false);
    a.orderAdmission='pending-any-age';a.enabled=false;save();assert.equal(newOrdersEnabled(),false);
  });
});
