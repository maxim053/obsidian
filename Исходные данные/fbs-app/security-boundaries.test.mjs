import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {batchFixture} from './test-support/ozon-batch-fixture.mjs';

test('HTTP: чужой Origin не меняет учётки, свой Origin и штатный клиент работают',async t=>{
  const f=await batchFixture();t.after(()=>f.close());
  const request=async(origin,login,extra={})=>{
    const req=Readable.from([Buffer.from(JSON.stringify({create:true,login,password:'test-pass',role:'picker'}))]);
    Object.assign(req,{url:'/users',method:'POST',headers:{cookie:f.cookie,host:'app.example.test',...(origin===undefined?{}:{origin}),...extra},socket:{remoteAddress:'127.0.0.1',encrypted:true}});
    const r={};await f.server.handler(req,{writeHead(status){r.status=status;},end(value){r.body=value?JSON.parse(value):null;}});return r;
  };
  for(const origin of ['https://other.example.test','null','not a URL','http://app.example.test:9999','http://app.example.test']) {
    const r=await request(origin,'forbidden-origin');assert.equal(r.status,403,JSON.stringify(r));
    assert.equal(f.db.prepare('SELECT count(*) n FROM user WHERE login=?').get('forbidden-origin').n,0);
  }
  assert.equal((await request('https://app.example.test','same-origin')).status,200);
  assert.equal((await request(undefined,'native-client')).status,200);
});
