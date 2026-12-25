import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const names=['частичный запуск 100/101','потерянный ответ PATCH','чужой состав','дубли состава','отмена в составе','исчезнувшая отмена','непроведённая отгрузка','неполная отгрузка','лишние позиции','чужая организация','чужой склад','конкурентное продолжение','нет статуса при выводе','чужой состав при выводе','дубли состава при выводе','неизвестная попытка остатка'];
for(const [index,name] of names.entries()) test('WB восстановление: '+name,()=>{
  const env={...process.env,FBS_WB_CASE:String(index)};delete env.NODE_TEST_CONTEXT;
  const r=spawnSync(process.execPath,['--test',fileURLToPath(new URL('./test-support/wb-recovery-cases.mjs',import.meta.url))],{encoding:'utf8',timeout:30000,env});
  assert.equal(r.status,0,r.stdout+r.stderr);
  assert.match(r.stdout,/tests 1\b/,r.stdout+r.stderr);
});
for(const mode of ['between','within-409','within-lost'])test('WB восстановление: продолжение в новом процессе после перезапуска '+mode,t=>{
  const directory=mkdtempSync(join(tmpdir(),'fbs-wb-take-restart-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  for(const phase of ['prepare','resume']) {
    const env={...process.env};delete env.NODE_TEST_CONTEXT;
    const r=spawnSync(process.execPath,[fileURLToPath(new URL('./test-support/wb-take-restart.mjs',import.meta.url)),directory,phase,mode],{encoding:'utf8',timeout:30000,env});
    assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/tests 1\b/);
  }
});
