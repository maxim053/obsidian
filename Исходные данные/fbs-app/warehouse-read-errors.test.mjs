import {test} from 'node:test';import assert from 'node:assert/strict';
import {inventoryFixture} from './test-support/inventory-fixture.mjs';
test('Склад: неполный справочник ячеек и товара не подменяется пустым успехом',async t=>{
 const f=await inventoryFixture();t.after(()=>f.close());const cookie=(await f.request('/login',{login:'admin',password:'inventory-test-only'})).cookie;
 const upstream=globalThis.fetch;let bad='slots';
 globalThis.fetch=async(url,options)=>{const p=new URL(url).pathname;if(bad==='slots'&&p.includes('/slots'))return new Response('{}',{headers:{'content-type':'application/json'}});if(bad==='goods'&&p.endsWith('/entity/assortment'))return new Response('{}',{headers:{'content-type':'application/json'}});return upstream(url,options);};
 assert.notEqual((await f.request('/slots',undefined,cookie)).status,200);
 bad='goods';assert.notEqual((await f.request('/slot?name=A-111',undefined,cookie)).status,200);
 bad='';const normal=await f.request('/slot?name=A-111',undefined,cookie);assert.equal(normal.status,200);assert.equal(f.state.writes.length,0);
});
