import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {mkdirSync,writeFileSync} from 'node:fs';
import {batchFixture} from './test-support/ozon-batch-fixture.mjs';

test('Хранилище: занятая БД, отказ журнала до отправки и согласованный снимок',async t=>{
  const f=await batchFixture();t.after(()=>f.close());
  await f.add('STORAGE');
  const ok=r=>{assert.equal(r.status,200,JSON.stringify(r.body));return r.body;};
  const p=ok(await f.call('preview',{supply:'oz:2026-10-15'}));
  const b=ok(await f.call('confirm',{previewId:p.id}));
  await t.test('блокировка основной БД не сообщает успех и не оставляет частичную учётку',async()=>{
    f.db.exec('BEGIN IMMEDIATE');let response,error;
    try{response=await f.request('/users',{create:true,login:'busy-test',password:'test-pass',role:'picker'});}catch(e){error=e;}
    finally{f.db.exec('ROLLBACK');}
    assert.ok(error||response.status>=400);assert.equal(f.db.prepare('SELECT count(*) n FROM user WHERE login=?').get('busy-test').n,0);
    ok(await f.request('/users',{create:true,login:'busy-test',password:'test-pass',role:'picker'}));
  });
  await t.test('невозможность сохранить намерение в ledger запрещает внешний POST',async()=>{
    const ledger=new DatabaseSync(join(f.dir,'state','new-orders.sqlite'));
    ledger.exec("CREATE TRIGGER fail_audit_write BEFORE INSERT ON operation BEGIN SELECT RAISE(ABORT,'synthetic ledger storage failure'); END");
    try {
      const r=await f.call('demand',{batchId:b.id});assert.notEqual(r.status,200);assert.equal(f.writes.length,0);assert.equal(f.documents.size,0);
      assert.equal(ledger.prepare('SELECT count(*) n FROM operation').get().n,0);
    }finally{ledger.exec('DROP TRIGGER fail_audit_write');ledger.close();}
  });
  await t.test('снимок без активных операций сохраняет связи партии и все журналы',async()=>{
    await f.server.closeDb();
    const directory=join(f.dir,'backup');mkdirSync(directory);
    const counts={};
    for(const [name,source] of [['main',join(f.dir,'data','fbs.db')],['new-orders',join(f.dir,'state','new-orders.sqlite')]]) {
      const sourceDb=new DatabaseSync(source,{readOnly:true});const target=join(directory,name+'.sqlite');
      sourceDb.prepare('VACUUM INTO ?').run(target);sourceDb.close();
      const copy=new DatabaseSync(target,{readOnly:true});
      assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      assert.deepEqual(copy.prepare('PRAGMA foreign_key_check').all(),[]);
      counts[name]=name==='main'?{batches:copy.prepare('SELECT count(*) n FROM oz_batch').get().n,members:copy.prepare('SELECT count(*) n FROM oz_batch_member').get().n}: {admitted:copy.prepare('SELECT count(*) n FROM admitted_order').get().n};
      copy.close();
    }
    assert.equal(counts.main.batches,1);assert.equal(counts.main.members,1);assert.equal(counts['new-orders'].admitted,1);
    writeFileSync(join(process.env.AUDIT_ISOLATION_ROOT || f.dir,'backup-proof.json'),JSON.stringify({quiesced:true,counts,externalWrites:f.writes.length},null,2));
  });
});
