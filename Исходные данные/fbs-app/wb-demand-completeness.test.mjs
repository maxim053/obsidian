import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('WB: частичный каталог не создаёт неполную отгрузку и не освобождает резервы всего состава', async t => {
  const f = await batchFixture(); t.after(() => f.close());
  Object.assign(process.env,{WB_TOKEN_1:'synthetic-wb',WB_WRITE:'1'});
  f.manifest.accounts.push({id:'1',platform:'wb'}); writeFileSync(f.activation,JSON.stringify(f.manifest));
  const cookie=f.cookie.replace('fbs_acc=oz','fbs_acc=1'), createdAt=new Date().toISOString();
  const orders=[{id:999101,createdAt,skus:['1234567890123']},{id:999102,createdAt,skus:['2048073564799']}];
  let supply=null, assigned=false, demand=null, writes=0, ambiguous=false;
  const downstream=globalThis.fetch;
  globalThis.fetch=async(url,options={})=>{
    const u=new URL(url), path=u.pathname.replace('/api/remap/1.2',''), method=options.method??'GET';
    const body=options.body?JSON.parse(options.body):null;
    const reply=(value,status=200)=>new Response(value===null?null:JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
    if(u.hostname==='marketplace-api.wildberries.ru') {
      if(path==='/api/v3/orders/new')return reply({orders:assigned?[]:orders});
      if(path==='/api/v3/orders')return reply({orders:orders.map(o=>({...o,supplyId:assigned?supply?.id:''})),next:0});
      if(path==='/api/v3/orders/status')return reply({orders:body.orders.map(id=>({id,supplierStatus:assigned?'confirm':'new',wbStatus:'waiting'}))});
      if(path==='/api/v3/supplies' && method==='GET')return reply({supplies:supply?[supply]:[],next:0});
      if(path==='/api/v3/supplies' && method==='POST'){supply={id:'WB-PARTIAL-CATALOG',name:body.name,createdAt,done:false};return reply({id:supply.id},201);}
      if(path==='/api/marketplace/v3/supplies/WB-PARTIAL-CATALOG/orders'){assigned=true;return reply(null,204);}
      if(path==='/api/marketplace/v3/supplies/WB-PARTIAL-CATALOG/order-ids')return reply({orderIds:assigned?orders.map(o=>o.id):[]});
    }
    if(u.hostname==='api.moysklad.ru'){
      if(path==='/entity/assortment')return reply({rows:[{id:'one-good',meta:{type:'variant'},barcodes:[{ean13:'1234567890123'}],trackingType:'NOT_TRACKED'},
        ...(ambiguous?[{id:'other-good',meta:{type:'variant'},barcodes:[{ean13:'01234567890123'}],trackingType:'NOT_TRACKED'},
          {id:'shirt',meta:{type:'variant'},barcodes:[{ean13:'2048073564799'}],trackingType:'LP_CLOTHES'}]:[])]});
      if(path==='/report/stock/byslot/current')return reply([]);
      if(path==='/entity/demand' && method==='GET')return reply({rows:demand?[demand]:[]});
      if(path==='/entity/demand' && method==='POST'){writes++;demand={id:'partial-demand',...body};return reply(demand);}
      if(path==='/entity/demand/partial-demand')return reply(demand);
      if(path==='/entity/demand/partial-demand/positions')return reply({rows:demand.positions});
      if(path==='/entity/customerorder')return reply({rows:[]});
    }
    return downstream(url,options);
  };
  const result=await f.request('/assembly/take',{count:2},cookie);
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(result.body.added,2,'успешная запись WB не скрывается');
  assert.match(result.body.demand?.error,/МойСклад|товар|состав/);
  assert.equal(writes,0,'неполная отгрузка не создаётся');
  assert.equal(result.body.unposting,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM reserve_pending_v2').get().n,0);
  ambiguous=true;
  const retry=await f.request('/assembly/demand',{supply:supply.id},cookie);
  assert.ok(retry.status>=400,JSON.stringify(retry.body));
  assert.match(retry.body.error,/Неоднозначн.*1234567890123/);
  assert.equal(writes,0,'неоднозначность не подменяется произвольным товаром при восстановлении отгрузки WB');
  assert.equal(f.db.prepare('SELECT count(*) n FROM reserve_pending_v2').get().n,0);
});
