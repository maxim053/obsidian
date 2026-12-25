import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const cases=['resend-retained','resend-removed','qr-retained','qr-removed','demand-create','demand-unknown','reserve-active','reserve-original','reserve-effective-two','reserve-intermediate','reserve-extra',
  'missingStatus','foreign','duplicate','returned','missing-active','changed-cancel','cancelled-write','foreign-mark','background-reserve'];
for(const mode of cases) test('WB: отмена не блокирует активные заказы — '+mode,()=>{
  const env={...process.env,FBS_WB_CANCEL_CASE:mode};delete env.NODE_TEST_CONTEXT;
  const r=spawnSync(process.execPath,['--test',fileURLToPath(new URL('./test-support/wb-active-cancellation-cases.mjs',import.meta.url))],{encoding:'utf8',timeout:30000,env});
  assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/tests 1\b/);
});
