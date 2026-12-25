import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';

test('авария после снятия резерва: новый процесс сверяет МойСклад и закрывает очередь без повторной записи',t=>{
  const dir=mkdtempSync(join(tmpdir(),'fbs-reserve-crash-'));mkdirSync(join(dir,'state'),{mode:0o700});
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,'activation.json'),JSON.stringify({version:2,enabled:true,activationId:'synthetic-reserve-crash',notBefore:new Date(Date.now()-30000).toISOString(),accounts:[{id:'1',platform:'wb'}],actions:['ms.reserve.release']}),{mode:0o600});
  writeFileSync(join(dir,'provider.json'),JSON.stringify({applicable:true,writes:0}));
  const helper=fileURLToPath(new URL('./test-support/reserve-crash.mjs',import.meta.url));
  const crash=spawnSync(process.execPath,[helper,dir,'crash'],{encoding:'utf8',timeout:15000});
  assert.equal(crash.status,23,crash.stdout+crash.stderr);
  const ledger=new DatabaseSync(join(dir,'state','new-orders.sqlite'),{readOnly:true});
  assert.equal(ledger.prepare('SELECT status FROM operation').get().status,'attempted');ledger.close();
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'provider.json'),'utf8')),{applicable:false,writes:1});
  const recover=spawnSync(process.execPath,[helper,dir,'recover'],{encoding:'utf8',timeout:15000});
  assert.equal(recover.status,0,recover.stdout+recover.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'recovered.json'),'utf8')),{queue:0,status:'acknowledged',reconciliations:1,provider:{applicable:false,writes:1}});
});
