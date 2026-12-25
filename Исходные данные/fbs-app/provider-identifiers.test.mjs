import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('ID площадок: большой корень Ozon сохраняет цифры, неподдерживаемый WB ID не округляется в работу', async t => {
  const f=await batchFixture();t.after(()=>f.close());
  const exact='9007199254740993', createdAt=new Date().toISOString();
  let unsafeProduct=false;
  process.env.WB_TOKEN_1='synthetic';f.manifest.accounts.push({id:'1',platform:'wb'});writeFileSync(f.activation,JSON.stringify(f.manifest));
  const upstream=globalThis.fetch;
  globalThis.fetch=async(url,options)=>{
    const path=new URL(url).pathname;
    if(path==='/v3/posting/fbs/get')return new Response('{"result":{"order_id":'+exact+',"posting_number":"00001-01-1"'+(unsafeProduct?',"products":[{"sku":'+exact+',"quantity":1}]':'')+'}}',{headers:{'content-type':'application/json'}});
    if(path==='/api/v3/orders/new')return new Response('{"orders":[{"id":'+exact+',"createdAt":'+JSON.stringify(createdAt)+',"skus":["1234567890123"]}]}',{headers:{'content-type':'application/json'}});
    return upstream(url,options);
  };
  const oz=await f.server.runAs('oz',()=>f.server.oz('/v3/posting/fbs/get',{posting_number:'00001-01-1'}));
  assert.equal(oz.order_id,exact);assert.equal(oz.posting_number,'00001-01-1');
  unsafeProduct=true;
  await assert.rejects(f.server.runAs('oz',()=>f.server.oz('/v3/posting/fbs/get',{posting_number:'00001-01-1'})),/идентификатор.*точн/i);
  const r=await f.request('/assembly/new',undefined,f.cookie.replace('fbs_acc=oz','fbs_acc=1'));
  assert.equal(r.status,502);assert.match(r.body.error,/идентификатор|точн|числ/i);
  assert.equal(f.writes.length,0);
});
