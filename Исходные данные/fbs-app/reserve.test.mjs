import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { withNewOrders, bindNewResource, newOrderTransport } from './new-order-runtime.mjs';

test('снятие резерва: действующий допуск, полный readback и изоляция ошибок', async t => {
  // Проверяем восстановление записей при едином времени наблюдения и допуска.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const dir = mkdtempSync(join(tmpdir(), 'fbs-reserve-test-'));
  const state = join(dir, 'state'); mkdirSync(state, { mode: 0o700 });
  const before = { ...process.env }, realFetch = globalThis.fetch;
  const now = Date.now(), createdAt = new Date(now - 30000).toISOString();
  const activation = join(dir, 'activation.json');
  const manifest = { version: 2, enabled: true, activationId: 'synthetic-reserve-tests',
    notBefore: new Date(now - 60000).toISOString(), accounts: [{ id: '1', platform: 'wb' }], actions: ['ms.reserve.release'] };
  writeFileSync(activation, JSON.stringify(manifest), { mode: 0o600 });
  for (const k of Object.keys(process.env)) if (/^(FBS_|WB_|OZON_|MS_|DATA_DIR|APP_PIN|SESSION_SECRET)/.test(k)) delete process.env[k];
  Object.assign(process.env, { DATA_DIR: join(dir, 'data'), WB_TOKEN_1: 'synthetic', MS_TOKEN: 'synthetic', MS_WRITE: '1',
    FBS_WORKERS_ENABLED: '0', FBS_ACTIVATION_FILE: activation, FBS_ADMISSION_STATE_DIR: state, FBS_NEW_ORDER_NOT_BEFORE: manifest.notBefore });
  const base = 'https://api.moysklad.ru/api/remap/1.2/entity/';
  const docs = new Map(), calls = [], writes = [], readback = new Set();
  let active = 0, peak = 0, reject = null, distractor = null, statusTimeShift = 0;
  const modes=new Map(), unreadable=new Set(), cancelled=new Set();
  const rows = Array.from({ length: 300 }, (_, i) => i + 1).concat(Array.from({ length: 51 }, (_, i) => 501 + i), [901, 902],Array.from({length:18},(_,i)=>1001+i));
  const orders = rows.map(id => ({ id, createdAt, skus: ['1234567890123'] }));
  const reserveSupplyIds=['1011','1012','1013','1014'];
  const reserveDemand={id:'reserve-demand',name:'Учебная поставка резервов',applicable:true,
    organization:{meta:{href:base+'organization/10000000-0000-4000-8000-000000000001'}},
    store:{meta:{href:base+'store/10000000-0000-4000-8000-000000000002'}},
    agent:{meta:{href:base+'counterparty/10000000-0000-4000-8000-000000000005'}},
    positions:[{assortment:{meta:{href:base+'variant/reserve-good'}},quantity:reserveSupplyIds.length}]};
  const addDoc = name => {
    const id = `customer-${name}`;
    const doc = { id, name: String(name), applicable: true, meta: { href: base + `customerorder/${id}` },
      organization: { meta: { href: base + 'organization/10000000-0000-4000-8000-000000000001' } },
      agent: { meta: { href: base + 'counterparty/10000000-0000-4000-8000-000000000005' } } };
    docs.set(id, doc); return doc;
  };
  for (const id of rows.filter(id => id !== 902)) addDoc(id);
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url), p = u.pathname.replace('/api/remap/1.2', ''), method = options.method ?? 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    const reply = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { 'content-type': 'application/json' } });
    calls.push([u.hostname, p, method]);
    if (u.hostname === 'marketplace-api.wildberries.ru') {
      if(p==='/api/v3/supplies') return reply({supplies:[{id:'synthetic-supply',name:reserveDemand.name,createdAt}],next:0});
      if(p==='/api/marketplace/v3/supplies/synthetic-supply/order-ids') return reply({orderIds:reserveSupplyIds.map(Number)});
      if (p === '/api/v3/orders/new' && method === 'GET') return reply({ orders });
      if (p === '/api/v3/orders/status' && method === 'POST') {
        if (statusTimeShift) { t.mock.timers.setTime(Date.now() + statusTimeShift); statusTimeShift = 0; }
        return reply({ orders: body.orders.map(id => ({ id, supplierStatus: 'new', wbStatus: cancelled.has(String(id))?'canceled':'waiting' })) });
      }
    }
    if (u.hostname !== 'api.moysklad.ru') throw new Error(`Unexpected network blocked: ${u.hostname}${p}`);
    active++; peak = Math.max(peak, active);
    try {
      await new Promise(resolve => setTimeout(resolve, 3));
      if(p==='/entity/demand') return reply({rows:[reserveDemand]});
      if(p==='/entity/demand/reserve-demand') return reply(reserveDemand);
      if(p==='/entity/demand/reserve-demand/positions') return reply({rows:reserveDemand.positions});
      if(p==='/entity/assortment') return reply({rows:[{id:'reserve-good',meta:{type:'variant'},barcodes:[{ean13:'1234567890123'}]}]});
      if (p === '/entity/customerorder' && method === 'GET') {
        const names = u.searchParams.get('filter').split(';').filter(x => x.startsWith('name=')).map(x => x.slice(5));
        const found = [...docs.values()].filter(d => names.includes(d.name));
        if (distractor) found.push(distractor);
        return reply({ rows: found, meta: { size: found.length } });
      }
      if (p.startsWith('/entity/customerorder/') && method === 'GET') {
        const id = p.split('/').at(-1); readback.add(id);
        if(unreadable.has(id)) return reply({errors:[{error:'synthetic readback unavailable'}]},412);
        return reply(docs.get(id));
      }
      if (p === '/entity/customerorder' && method === 'POST') {
        writes.push(structuredClone(body));
        if (reject?.(body)) return reply({ errors: [{ error: 'synthetic rejected batch' }] }, 412);
        const mode=modes.get(body[0].meta.href.split('/').at(-1));
        if(mode==='lost-before') throw new Error('synthetic connection lost before commit');
        const result = body.map(item => {
          const doc = docs.get(item.meta.href.split('/').at(-1));
          assert.ok(doc); assert.equal(item.applicable, false); doc.applicable = false; return doc;
        });
        if(mode==='lost-after') throw new Error('synthetic connection lost after commit');
        if(mode==='broken-json') return new Response('{',{status:200,headers:{'content-type':'application/json'}});
        if(mode==='mixed-result') return reply([...result,{errors:[{error:'partial reply'}]}]);
        return reply(result);
      }
      throw new Error(`Unexpected network blocked: ${method} ${p}`);
    } finally { active--; }
  };
  const server = await import('./server.mjs');
  t.after(async () => {
    await server.closeDb(); globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    Object.assign(process.env, before); rmSync(dir, { recursive: true, force: true });
  });
  const release = ids => server.runAs('1', () => withNewOrders({ account: '1', platform: 'wb', ids: ids.map(String) },
    () => server.unpostOrders(ids.map(id => ({ id, createdAt })))));

  await t.test('без контекста и с заказом вне точного состава нет даже сетевого запроса', async () => {
    const n = calls.length;
    await assert.rejects(server.runAs('1', () => server.unpostOrders([{ id: 1, createdAt }])), { code: 'FBS_ADMISSION_DENIED' });
    assert.equal(calls.length, n);
    await server.runAs('1', () => withNewOrders({ account: '1', platform: 'wb', ids: ['1'] }, async () => {
      const before = calls.length;
      await assert.rejects(server.unpostOrders([{ id: 2, createdAt }]), { code: 'FBS_ADMISSION_DENIED' });
      assert.equal(calls.length, before);
    }));
    assert.equal(writes.length, 0);
  });
  await t.test('к МойСкладу идёт не больше трёх запросов разом', async () => {
    const result = await release(rows.slice(0, 300));
    assert.equal(result.done, 300); assert.equal(result.failed, 0);
    assert.ok(peak <= 3, `одновременных запросов: ${peak}`); assert.ok(peak > 1, 'проверена реальная конкуренция');
    assert.equal(readback.size, 300); assert.ok([...docs.values()].filter(d => Number(d.name) <= 300).every(d => !d.applicable));
  });
  await t.test('повторно проведённый интеграцией заказ не считается снятым по старому успешному ответу',async()=>{
    const doc=docs.get('customer-1');doc.applicable=true;const n=writes.length;
    const result=await release([1]);assert.deepEqual(result.unresolved,['1']);assert.equal(result.done,0);assert.equal(writes.length,n);
    assert.equal(doc.applicable,true);doc.applicable=false;
  });
  await t.test('три одновременных проверки прежнего успеха не удерживают все слоты МойСклада',{timeout:3000},async()=>{
    const n=writes.length;for(const id of [1,2,3])docs.get(`customer-${id}`).applicable=true;
    const results=await Promise.all([1,2,3].map(id=>release([id])));
    for(let i=0;i<3;i++)assert.deepEqual(results[i].unresolved,[String(i+1)]);
    assert.equal(writes.length,n);for(const id of [1,2,3])docs.get(`customer-${id}`).applicable=false;
  });
  await t.test('отказ одного заказа сохраняет неопределённость только для него и не блокирует соседей', async () => {
    reject = body => body.some(d => d.meta.href.endsWith('/customer-503'));
    const ids = rows.slice(300, 351), before = writes.length;
    const result = await release(ids);
    assert.equal(result.done, 50); assert.equal(result.failed, 1); assert.deepEqual(result.unresolved,['503']);
    assert.match(result.why, /исход.*сверк/); assert.equal(writes.length - before, 51);
    assert.equal(docs.get('customer-551').applicable, false);
    assert.equal(docs.get('customer-503').applicable,true);
    const ledger = new DatabaseSync(join(state, 'new-orders.sqlite'));
    try { assert.equal(ledger.prepare("SELECT count(*) n FROM operation WHERE status='attempted'").get().n, 1); }
    finally { ledger.close(); }
    reject = null;
    const repeated = await release(ids);
    assert.equal(repeated.done, 0); assert.equal(repeated.failed, 1);
    assert.equal(writes.length - before, 51, 'неизвестный результат не отправляется повторно');
    const ledger2=new DatabaseSync(join(state,'new-orders.sqlite'),{readOnly:true});
    const failed=ledger2.prepare("SELECT response_status,response_body FROM operation WHERE status='attempted'").get();
    assert.equal(failed.response_status,412);assert.match(failed.response_body,/synthetic rejected batch/);ledger2.close();
  });
  await t.test('посторонний заказ не меняется, ненайденный остаётся для сверки', async () => {
    distractor = addDoc('999'); const before = writes.length;
    const result = await release([901, 902]);
    assert.equal(result.done, 1); assert.equal(result.missed, 1); assert.deepEqual(result.unresolved, ['902']);
    assert.deepEqual(writes.slice(before).flat().map(x => x.meta.href), [base + 'customerorder/customer-901']);
    assert.equal(distractor.applicable, true);
  });
  await t.test('потерянный или битый ответ после записи подтверждается чтением без повторного POST',async()=>{
    distractor=null;
    for(const [id,mode] of [[1001,'lost-after'],[1002,'broken-json'],[1003,'mixed-result']]) {
      modes.set(`customer-${id}`,mode);const n=writes.length;
      const result=await release([id]);assert.equal(result.done,1);assert.deepEqual(result.unresolved,[]);
      assert.equal(writes.length,n+1);assert.equal(docs.get(`customer-${id}`).applicable,false);
      const again=await release([id]);assert.deepEqual(again.unresolved,[]);assert.equal(writes.length,n+1);
    }
    const ledger=new DatabaseSync(join(state,'new-orders.sqlite'),{readOnly:true});
    const rows=ledger.prepare('SELECT prior_response_json FROM reserve_reconciliation').all();
    assert.ok(rows.some(r=>r.prior_response_json.includes('transportError')));
    assert.ok(rows.some(r=>JSON.parse(r.prior_response_json).body==='{'));
    assert.ok(rows.some(r=>r.prior_response_json.includes('partial reply')));ledger.close();
  });
  await t.test('сверка после открытия журнала закрывает выполненную запись, даже когда поиск уже показывает false',async()=>{
    unreadable.add('customer-1004');const n=writes.length;
    const first=await release([1004]);assert.deepEqual(first.unresolved,['1004']);assert.equal(writes.length,n+1);
    assert.equal(docs.get('customer-1004').applicable,false);
    await server.closeDb();unreadable.delete('customer-1004');
    const second=await release([1004]);assert.deepEqual(second.unresolved,[]);assert.equal(writes.length,n+1);
    const ledger=new DatabaseSync(join(state,'new-orders.sqlite'),{readOnly:true});
    assert.equal(ledger.prepare("SELECT status FROM operation WHERE orders_json='[\"1004\"]'").get().status,'acknowledged');ledger.close();
  });
  await t.test('неизвестная запись, которая не выполнилась, не повторяется и не блокирует новый заказ',async()=>{
    modes.set('customer-1005','lost-before');const n=writes.length;
    const first=await release([1005]);assert.deepEqual(first.unresolved,['1005']);
    const next=await release([1005,1006]);assert.deepEqual(next.unresolved,['1005']);assert.equal(next.done,1);
    assert.equal(writes.length,n+2);assert.equal(docs.get('customer-1005').applicable,true);assert.equal(docs.get('customer-1006').applicable,false);
  });
  await t.test('старый частично выполненный массовый запрос сверяется целиком, а соседний заказ проходит отдельно',async()=>{
    const batch=[1007,1008];
    await assert.rejects(server.runAs('1',()=>withNewOrders({account:'1',platform:'wb',ids:batch.map(String)},async()=>{
      for(const id of batch)bindNewResource('ms.customerorder',`customer-${id}`,[String(id)]);
      await newOrderTransport({kind:'ms',account:'1',method:'POST',path:'/entity/customerorder',body:batch.map(id=>({meta:docs.get(`customer-${id}`).meta,applicable:false}))},async()=>{
        docs.get('customer-1007').applicable=false;throw Error('legacy partial commit');
      });
    })),/legacy partial/);
    await server.closeDb();const n=writes.length;
    const partial=await release([1007,1008,1009]);assert.deepEqual(partial.unresolved,['1008']);assert.equal(writes.length,n+1);assert.equal(docs.get('customer-1009').applicable,false);
    const ledger=new DatabaseSync(join(state,'new-orders.sqlite'),{readOnly:true});assert.equal(ledger.prepare("SELECT status FROM operation WHERE orders_json='[\"1007\",\"1008\"]'").get().status,'attempted');ledger.close();
    docs.get('customer-1008').applicable=false;
    await release([1008]);assert.equal(writes.length,n+1);
    const checked=new DatabaseSync(join(state,'new-orders.sqlite'),{readOnly:true});assert.equal(checked.prepare("SELECT status FROM operation WHERE orders_json='[\"1007\",\"1008\"]'").get().status,'acknowledged');checked.close();
  });
  await t.test('будущий и просроченный факт не допускают операцию даже при корректных статусах WB',async()=>{
    const now = Date.now(), before = writes.length;
    let entered = 0;
    for (const shift of [-1, 60001]) {
      try {
        statusTimeShift = shift;
        await assert.rejects(server.runAs('1', () => withNewOrders({account:'1',platform:'wb',ids:['1017']}, async()=>{ entered++; })),
          { code: 'FBS_ADMISSION_DENIED' });
      } finally { statusTimeShift = 0; t.mock.timers.setTime(now); }
    }
    assert.equal(entered, 0); assert.equal(writes.length, before);
    const ledger = new DatabaseSync(join(state,'new-orders.sqlite'),{readOnly:true});
    try {
      assert.equal(ledger.prepare("SELECT count(*) n FROM admitted_order WHERE id='1017'").get().n, 0);
      assert.equal(ledger.prepare(`SELECT count(*) n FROM operation WHERE orders_json='["1017"]'`).get().n, 0);
    } finally { ledger.close(); }
  });
  await t.test('чужое имя при чтении не подтверждает старую попытку',async()=>{
    modes.set('customer-1010','lost-after');unreadable.add('customer-1010');await release([1010]);unreadable.delete('customer-1010');
    const doc=docs.get('customer-1010');doc.name='renamed-other';const n=writes.length;
    const r=await release([1010]);assert.deepEqual(r.unresolved,['1010']);assert.equal(writes.length,n);
    doc.name='1010';assert.deepEqual((await release([1010])).unresolved,[]);assert.equal(writes.length,n);
  });
  await t.test('фоновая очередь не задерживает соседей из-за отмены или неизвестного исхода и хранит причину каждого заказа',async()=>{
    process.env.FBS_WORKERS_ENABLED='1';server.startBackgroundProcessing();
    for(let i=0;i<100;i++){try{const probe=new DatabaseSync(join(dir,'data','fbs.db'),{readOnly:true});probe.close();break;}catch{await new Promise(r=>setTimeout(r,5));}}
    server.stopBackgroundProcessing();await new Promise(r=>setTimeout(r,20));
    modes.set('customer-1011','lost-before');await release([1011]);cancelled.add('1012');
    modes.set('customer-1014','lost-after');unreadable.add('customer-1014');await release([1014]);
    unreadable.delete('customer-1014');cancelled.add('1014');
    cancelled.delete('1012');cancelled.delete('1014');
    await server.runAs('1',()=>withNewOrders({account:'1',platform:'wb',ids:reserveSupplyIds},async()=>{
      bindNewResource('wb.supply','synthetic-supply');bindNewResource('ms.demand','reserve-demand');
    }));
    cancelled.add('1012');cancelled.add('1014');
    const db=new DatabaseSync(join(dir,'data','fbs.db'));const put=db.prepare('INSERT INTO reserve_pending_v2(epoch,account,src,name,supply,createdAt,retryAt) VALUES(?,?,?,?,?,?,?)');
    for(const id of [1011,1012,1013,1014])put.run(manifest.activationId,'1','wb',String(id),'synthetic-supply',createdAt,0);
    const n=writes.length;await server.retryNewReserves();
    const pending=db.prepare('SELECT name,lastError FROM reserve_pending_v2 ORDER BY name').all();
    assert.deepEqual(pending.map(r=>r.name),['1011','1012']);assert.match(pending[0].lastError,/неизвестный исход/);assert.match(pending[1].lastError,/FBS:/);
    assert.equal(docs.get('customer-1013').applicable,false);assert.equal(writes.length,n+1);
    // External completion of the ambiguous order and restored provider eligibility
    // are picked up by the next real queue pass, without repeating the old write.
    docs.get('customer-1011').applicable=false;cancelled.delete('1012');db.prepare('UPDATE reserve_pending_v2 SET retryAt=0').run();
    await server.retryNewReserves();assert.equal(db.prepare('SELECT count(*) n FROM reserve_pending_v2').get().n,0);assert.equal(writes.length,n+2);db.close();
    process.env.FBS_WORKERS_ENABLED='0';
  });
});
