import {test} from 'node:test';import assert from 'node:assert/strict';import {inventoryFixture} from './test-support/inventory-fixture.mjs';
test('HTTP: лимит тела, повреждённая cookie, SQL-ввод и готовность после отказов',async t=>{
 const f=await inventoryFixture();t.after(()=>f.close());const auth=(await f.request('/login',{login:'admin',password:'inventory-test-only'})).cookie;
 const nativeFetch=globalThis.fetch;
 const invalid=await f.request('/me',undefined,'fbs_auth=%E0%A4%A');assert.equal(invalid.status,401);
 assert.notEqual((await f.request('/login',{login:"admin' OR 1=1--",password:'invalid'})).status,204);
 const traversal=await nativeFetch(f.base+'/%2f../.env',{headers:{cookie:auth}});assert.equal(traversal.status,403);assert.ok(!(await traversal.text()).includes('SESSION_SECRET'));
 await assert.rejects(nativeFetch(f.base+'/login',{method:'POST',body:'x'.repeat((1<<20)+1024)}));
 const ready=await nativeFetch(f.base+'/health/ready');assert.equal(ready.status,200);assert.equal((await ready.json()).ready,true);
 assert.equal((await f.request('/me',undefined,auth)).status,200);assert.equal(f.state.writes.length,0);
});
