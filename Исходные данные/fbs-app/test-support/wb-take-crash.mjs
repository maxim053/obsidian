import {test} from 'node:test';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {wbRecoveryFixture} from './wb-recovery-fixture.mjs';
test('Аварийное завершение после принятой пачки',async t=>{
  const directory=process.argv.at(-1),f=await wbRecoveryFixture(t,{count:101,directory});
  f.control.afterAssign=()=>{
    writeFileSync(join(directory,'provider-after-crash.json'),JSON.stringify(f.snapshot()));
    process.exit(85);
  };
  await f.request('/assembly/take',{count:101});
});
