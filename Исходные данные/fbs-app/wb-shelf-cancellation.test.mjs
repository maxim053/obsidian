import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';

test('Отмена одного заказа WB не блокирует полки остальных заказов',()=>{
  const env={...process.env,FBS_TEST_CANCELLED_CASE:'shelf-cancellation'};
  delete env.NODE_TEST_CONTEXT;
  const child=spawnSync(process.execPath,['--test','wb-loss-cancelled-fixture.mjs'],{
    cwd:import.meta.dirname,env,encoding:'utf8',timeout:60000,
  });
  assert.equal(child.status,0,child.stdout+'\n'+child.stderr+(child.error??''));
  assert.match(child.stdout,/tests 1/);
});
