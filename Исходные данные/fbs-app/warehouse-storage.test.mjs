import {test} from 'node:test';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';import {join} from 'node:path';import {mkdirSync,writeFileSync} from 'node:fs';import {spawnSync} from 'node:child_process';import {inventoryFixture} from './test-support/inventory-fixture.mjs';
test('Склад: согласованная копия трёх SQLite после подтверждённого перемещения',async t=>{
 const f=await inventoryFixture();t.after(()=>f.close());const cookie=(await f.request('/login',{login:'admin',password:'inventory-test-only'})).cookie;
 assert.equal((await f.request('/health/ready')).status,200);
 const result=await f.request('/slot/move',{from:'A-111',to:'B-222',items:[{id:'good-1',acc:'1',qty:1}]},cookie);assert.equal(result.status,200,JSON.stringify(result));assert.equal(f.state.writes.length,1);
 await(await import('./server.mjs')).closeDb();const target=join(f.dir,'backup');mkdirSync(target);
 for(const [name,path] of [['main',join(f.dir,'fbs.db')],['new-orders',join(f.dir,'admission','new-orders.sqlite')],['warehouse',join(f.dir,'admission','warehouse.sqlite')]]) {
  const original=new DatabaseSync(path,{readOnly:true});original.prepare('VACUUM INTO ?').run(join(target,name+'.sqlite'));original.close();
 }
 const child=spawnSync(process.execPath,['--input-type=module','-e',`import{DatabaseSync}from'node:sqlite';import{join}from'node:path';const root=process.argv[1];for(const name of ['main','new-orders','warehouse']){const d=new DatabaseSync(join(root,name+'.sqlite'),{readOnly:true});if(d.prepare('PRAGMA integrity_check').get().integrity_check!=='ok'||d.prepare('PRAGMA foreign_key_check').all().length)throw Error(name);if(name==='warehouse'){const rows=d.prepare('SELECT status FROM operation').all();if(rows.length!==1||rows[0].status!=='acknowledged')throw Error('Намерение потеряно');}d.close();}console.log('3 SQLite: целостность и подтверждённое намерение сохранены');`,target],{encoding:'utf8',timeout:15000});
 assert.equal(child.status,0,child.stdout+child.stderr);
 writeFileSync(join(process.env.AUDIT_ISOLATION_ROOT || f.dir,'warehouse-backup-proof.json'),JSON.stringify({quiesced:true,databases:3,externalWrites:f.state.writes.length,quantity:f.state.docs[0].positions.reduce((n,p)=>n+p.quantity,0),newProcess:child.stdout.trim()},null,2));
});
