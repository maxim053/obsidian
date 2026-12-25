import {test} from 'node:test';import assert from 'node:assert/strict';import {batchFixture} from './test-support/ozon-batch-fixture.mjs';
test('МойСклад: HTTP 200 без списка не разрешает считать поиск пустым',async t=>{
 const f=await batchFixture();t.after(()=>f.close());let answer={};const upstream=globalThis.fetch;
 globalThis.fetch=async(url,opts)=>new URL(url).pathname.endsWith('/entity/assortment')?new Response(JSON.stringify(answer),{headers:{'content-type':'application/json'}}):upstream(url,opts);
 const read=()=>f.request('/label/search?q=synthetic');
 for(const bad of [{},null,{error:'temporary error'},{rows:[],errors:[{error:'partial failure'}]}]){answer=bad;const r=await read();assert.equal(r.status,502,JSON.stringify(r));assert.match(r.body.error,/МойСклад|ответ|спис/i);}
 answer={rows:[]};const r=await read();assert.equal(r.status,200);assert.deepEqual(r.body.items,[]);
});
