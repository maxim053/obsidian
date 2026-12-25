import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
for(const scenario of ['malformed-boxes','fractional-boxes']) test(`Короба WB: ${scenario}`,()=>{
  const env={...process.env,FBS_TEST_CANCELLED_CASE:'delivery-'+scenario};delete env.NODE_TEST_CONTEXT;
  const child=spawnSync(process.execPath,['--test','wb-loss-cancelled-fixture.mjs'],{env,encoding:'utf8',timeout:60000});
  assert.equal(child.status,0,child.stdout+child.stderr);
});
