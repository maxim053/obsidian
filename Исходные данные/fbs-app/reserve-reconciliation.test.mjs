import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setNewOrderResolver,setNewOrderWriteVerifier,withNewOrders,bindNewResource,newOrderTransport,
  reconcileNewReserveQueue,closeNewOrderLedger} from './new-order-runtime.mjs';

test('сверка резервов: только чтение, точная принадлежность и отзыв допуска',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'fbs-reserve-guards-'));mkdirSync(join(dir,'state'),{mode:0o700});
  const before={...process.env};const file=join(dir,'activation.json');
  const a={version:2,enabled:true,activationId:'synthetic-readback-guards',notBefore:new Date(Date.now()-60000).toISOString(),
    accounts:[{id:'1',platform:'wb'}],actions:['ms.reserve.release']};
  const save=()=>writeFileSync(file,JSON.stringify(a),{mode:0o600});save();
  Object.assign(process.env,{FBS_ACTIVATION_FILE:file,FBS_ADMISSION_STATE_DIR:join(dir,'state'),FBS_NEW_ORDER_NOT_BEFORE:a.notBefore,MS_WRITE:'1'});
  setNewOrderResolver(async({ids,account,platform})=>ids.map(id=>({id,account,platform,createdAt:a.notBefore,
    creationSource:'provider_original_created_at',observedAt:new Date().toISOString(),source:'synthetic',identityVerified:true,complete:true,cancelled:false,returned:false,split:false,providerStatus:'new'})));
  const body=id=>[{meta:{href:`https://api.moysklad.ru/api/remap/1.2/entity/customerorder/co-${id}`},applicable:false}];
  const request=id=>({kind:'ms',account:'1',method:'POST',path:'/entity/customerorder',body:body(id)});
  let change=null,writeAttempts=0;
  setNewOrderWriteVerifier(async({request:read,spec,ids})=>{
    assert.equal(spec.action,'ms.reserve.readback');
    await assert.rejects(newOrderTransport(request(ids[0]),async()=>{writeAttempts++;return new Response('[]');}),/запись вне проверенного контекста/);
    if(change==='revoke'){a.enabled=false;save();}
    return ids.map((id,i)=>({id:read.body[i].meta.href.split('/').at(-1),name:change==='wrong-name'?'other':id,applicable:false}));
  });
  const attempt=async id=>withNewOrders({account:'1',platform:'wb',ids:[id]},async()=>{
    bindNewResource('ms.customerorder',`co-${id}`,[id]);
    const r=await newOrderTransport(request(id),async()=>new Response('{"errors":[{"error":"synthetic temporary failure"}]}',{status:503}));
    assert.equal(r.status,503);
  });
  const read=id=>reconcileNewReserveQueue({account:'1',platform:'wb',ids:[id]});
  t.after(()=>{closeNewOrderLedger();for(const k of Object.keys(process.env))if(!(k in before))delete process.env[k];Object.assign(process.env,before);rmSync(dir,{recursive:true,force:true});});
  await t.test('другой кабинет не получает контекст сверки',async()=>{
    assert.throws(()=>reconcileNewReserveQueue({account:'2',platform:'wb',ids:['one']}),/нет допуска/);
    assert.equal(writeAttempts,0);
  });
  await t.test('подтверждение чтением сохраняет исходный HTTP-ответ и запрещает запись из контекста сверки',async()=>{
    await attempt('one');const r=await read('one');assert.deepEqual(r,{confirmed:['one'],blocked:{}});assert.equal(writeAttempts,0);
    closeNewOrderLedger();const d=new DatabaseSync(join(dir,'state','new-orders.sqlite'),{readOnly:true});
    assert.equal(d.prepare('SELECT status FROM operation').get().status,'acknowledged');
    const saved=JSON.parse(d.prepare('SELECT prior_response_json FROM reserve_reconciliation').get().prior_response_json);
    assert.equal(saved.status,503);assert.match(saved.body,/temporary failure/);d.close();
  });
  await t.test('несовпадение имени не закрывает попытку',async()=>{
    await attempt('two');change='wrong-name';const r=await read('two');assert.deepEqual(r.confirmed,[]);assert.ok(r.blocked.two);
    change=null;assert.deepEqual((await read('two')).confirmed,['two']);
  });
  await t.test('отзыв допуска во время чтения не закрывает журнал и не разрешает повтор',async()=>{
    await attempt('three');change='revoke';const r=await read('three');assert.deepEqual(r.confirmed,[]);assert.ok(r.blocked.three);
    closeNewOrderLedger();const d=new DatabaseSync(join(dir,'state','new-orders.sqlite'),{readOnly:true});
    assert.equal(d.prepare("SELECT status FROM operation WHERE orders_json='[\"three\"]'").get().status,'attempted');d.close();
    change=null;a.enabled=true;save();assert.deepEqual((await read('three')).confirmed,['three']);assert.equal(writeAttempts,0);
  });
});
