import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { wbRecoveryFixture } from './test-support/wb-recovery-fixture.mjs';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';
import { NEW_ORDER_ACTIONS, newOrderTransport, ownedNewResource, withNewOrders } from './new-order-runtime.mjs';

const CASES = [
  'wb-closed-partial-take',
  'wb-reserves-503-412-cancelled-backoff',
  'oz-batch-cancelled-reserve-and-429',
  'wb-ms-503-reconcile-and-deliver-retry',
  'warehouse-legacy-reconcile-and-enter-drafts',
];

const selected = process.env.FBS_PROD_INCIDENT_CASE;

if (!selected) {
  for (const name of CASES) {
    test(`Боевые регрессии: ${name}`, () => {
      const env = { ...process.env, FBS_PROD_INCIDENT_CASE: name };
      delete env.NODE_TEST_CONTEXT;
      const r = spawnSync(process.execPath, ['--test', fileURLToPath(import.meta.url)], {
        encoding: 'utf8',
        timeout: 45_000,
        env,
      });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /pass 1\b/, r.stdout + r.stderr);
    });
  }
}

if (selected === 'wb-closed-partial-take') {
  test('WB: закрытая частичная поставка финализирует план и освобождает непринятый заказ для новой поставки', async (t) => {
    const f = await wbRecoveryFixture(t, { count: 101 });
    let supplySeq = 0;
    const suppliesById = new Map();
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, options = {}) => {
      const u = new URL(url);
      const p = u.pathname.replace('/api/remap/1.2', '');
      const method = options.method ?? 'GET';
      const body = options.body ? JSON.parse(options.body) : null;
      const reply = (val, status = 200) => new Response(val === null ? null : JSON.stringify(val), {
        status,
        headers: { 'content-type': 'application/json' },
      });
      if (u.hostname === 'marketplace-api.wildberries.ru') {
        if (p === '/api/v3/supplies' && method === 'POST') {
          supplySeq += 1;
          if (supplySeq === 1) {
            const r = await baseFetch(url, options);
            suppliesById.set(f.supply.id, { supply: f.supply, members: () => [...f.accepted] });
            return r;
          }
          const sup2 = { id: 'WB-RECOVERY-2', name: body.name, createdAt: new Date(Date.now()).toISOString(), done: false };
          suppliesById.set(sup2.id, { supply: sup2, accepted: new Set() });
          f.writes.push({ p, method, body });
          return reply({ id: sup2.id }, 201);
        }
        if (p === '/api/v3/supplies' && method === 'GET') {
          const all = [...suppliesById.values()].map((x) => x.supply);
          return reply({ supplies: all, next: 0 });
        }
        if (p === '/api/marketplace/v3/supplies/WB-RECOVERY-2/order-ids') {
          return reply({ orderIds: [...suppliesById.get('WB-RECOVERY-2').accepted] });
        }
        if (p === '/api/marketplace/v3/supplies/WB-RECOVERY-2/orders' && method === 'PATCH') {
          f.writes.push({ p, method, body });
          const target = suppliesById.get('WB-RECOVERY-2').accepted;
          for (const id of body.orders) target.add(id);
          return reply(null, 204);
        }
        if (p === '/api/v3/orders/new' && method === 'GET') {
          const inSup2 = suppliesById.get('WB-RECOVERY-2')?.accepted ?? new Set();
          return reply({ orders: f.orders.filter((o) => !f.accepted.has(o.id) && !inSup2.has(o.id)) });
        }
        if (p === '/api/v3/orders' && method === 'GET') {
          const inSup2 = suppliesById.get('WB-RECOVERY-2')?.accepted ?? new Set();
          return reply({
            orders: f.orders.map((o) => ({
              ...o,
              supplyId: f.accepted.has(o.id) ? f.supply.id : inSup2.has(o.id) ? 'WB-RECOVERY-2' : '',
            })),
            next: 0,
          });
        }
        if (p === '/api/v3/orders/status' && method === 'POST') {
          const inSup2 = suppliesById.get('WB-RECOVERY-2')?.accepted ?? new Set();
          return reply({
            orders: body.orders.map((id) => ({
              id,
              supplierStatus: f.accepted.has(id) || inSup2.has(id) ? 'confirm' : 'new',
              wbStatus: 'waiting',
            })),
          });
        }
        if (p === '/api/marketplace/v3/supplies/WB-RECOVERY/orders' && method === 'PATCH' && f.accepted.size >= 100) {
          f.writes.push({ p, method, body });
          return reply({ error: 'Too Many Requests' }, 429);
        }
      }
      if (u.hostname === 'api.moysklad.ru') {
        if (p === '/entity/demand' && method === 'GET') {
          const filter = u.searchParams.get('filter') ?? '';
          const wanted = filter.startsWith('name=') ? filter.slice(5) : '';
          const docs = (globalThis.__demands ?? []).filter((d) => !wanted || d.name === wanted);
          return reply({ rows: docs, meta: { size: docs.length } });
        }
        if (p === '/entity/demand' && method === 'POST') {
          const list = (globalThis.__demands ??= []);
          const doc = { ...body, id: `demand-${list.length + 1}`, externalCode: `auto-ext-${list.length + 1}` };
          list.push(doc);
          f.writes.push({ p, method, body });
          return reply(doc);
        }
        const dm = /^\/entity\/demand\/(demand-\d+)(\/positions)?$/.exec(p);
        if (dm) {
          const doc = (globalThis.__demands ?? []).find((d) => d.id === dm[1]);
          if (!doc) return reply({}, 404);
          if (dm[2] && method === 'POST') {
            doc.positions.push(...body);
            f.writes.push({ p, method, body });
            return reply(body);
          }
          if (dm[2]) return reply({ rows: doc.positions });
          return reply(doc);
        }
      }
      return baseFetch(url, options);
    };

    f.control.rejectLast = true;
    const first = await f.request('/assembly/take', { count: 101 });
    assert.equal(first.status, 502);
    assert.equal(f.accepted.size, 100);

    // Имитируем реальное закрытие поставки на стороне WB до досылки 101-го заказа.
    f.supply.done = true;

    const list = await f.request('/assembly/new');
    assert.equal(list.status, 200, JSON.stringify(list));
    assert.deepEqual(list.body.pendingTakes, []);
    assert.equal(ownedNewResource('wb.supply', f.supply.id, '1').length, 100);

    // Оформляем отгрузку для закрытой поставки на фактические 100 заказов и проверяем защиту от дубля.
    const remade = await f.request('/assembly/demand', { supply: f.supply.id });
    assert.equal(remade.status, 200, JSON.stringify(remade));
    assert.equal((globalThis.__demands ?? []).length, 1);
    assert.equal(globalThis.__demands[0].positions.reduce((n, pos) => n + pos.quantity, 0), 100);

    const remadeAgain = await f.request('/assembly/demand', { supply: f.supply.id });
    assert.equal(remadeAgain.status, 200);
    assert.equal(globalThis.__demands[0].positions.reduce((n, pos) => n + pos.quantity, 0), 100);

    // Сдвигаем часы на 5 секунд, чтобы имя новой поставки отличалось, и запускаем оставшийся 101-й заказ.
    t.mock.timers.setTime(Date.now() + 5_000);
    const second = await f.request('/assembly/take', { count: 1 });
    assert.equal(second.status, 200, JSON.stringify(second));
    assert.equal(second.body.supplyId, 'WB-RECOVERY-2');
    assert.equal(second.body.added, 1);
    assert.equal((globalThis.__demands ?? []).length, 2);
    assert.equal(globalThis.__demands[1].positions.reduce((n, pos) => n + pos.quantity, 0), 1);
  });
}

if (selected === 'wb-reserves-503-412-cancelled-backoff') {
  test('Резервы WB: восстановление после 503 и 412(1065), закрытие отменённого с applicable=false и экспоненциальный backoff', async (t) => {
    const f = await wbRecoveryFixture(t, { count: 4 });
    const base = 'https://api.moysklad.ru/api/remap/1.2/entity/';
    const meta = (type, id) => ({ meta: { href: `${base}${type}/${id}`, type } });
    const coDocs = new Map([
      ['990001', { id: 'co-1', name: '990001', applicable: true }],
      ['990002', { id: 'co-2', name: '990002', applicable: true }],
      ['990003', { id: 'co-3', name: '990003', applicable: false }],
    ]);
    let fail503Once = true;
    let fail1065Once = true;
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, options = {}) => {
      const u = new URL(url);
      const p = u.pathname.replace('/api/remap/1.2', '');
      const method = options.method ?? 'GET';
      const body = options.body ? JSON.parse(options.body) : null;
      const reply = (val, status = 200) => new Response(JSON.stringify(val), {
        status,
        headers: { 'content-type': 'application/json' },
      });
      if (u.hostname === 'api.moysklad.ru') {
        if (p === '/entity/customerorder' && method === 'GET') {
          const filter = u.searchParams.get('filter') ?? '';
          const names = filter.split(';').filter((x) => x.startsWith('name=')).map((x) => x.slice(5));
          const rows = names.flatMap((n) => {
            const d = coDocs.get(n);
            return d ? [{
              ...d,
              meta: meta('customerorder', d.id).meta,
              organization: meta('organization', '10000000-0000-4000-8000-000000000001'),
              agent: meta('counterparty', '10000000-0000-4000-8000-000000000005'),
            }] : [];
          });
          return reply({ rows, meta: { size: rows.length } });
        }
        const cm = /^\/entity\/customerorder\/(co-\d+)$/.exec(p);
        if (cm && method === 'GET') {
          const d = [...coDocs.values()].find((x) => x.id === cm[1]);
          return reply({
            ...d,
            meta: meta('customerorder', d.id).meta,
            organization: meta('organization', '10000000-0000-4000-8000-000000000001'),
            agent: meta('counterparty', '10000000-0000-4000-8000-000000000005'),
          });
        }
        if (p === '/entity/customerorder' && method === 'POST') {
          const targetId = body[0].meta.href.split('/').at(-1);
          f.writes.push({ p, method, body });
          if (targetId === 'co-1' && fail503Once) {
            fail503Once = false;
            return reply({ errors: [{ error: 'temporary overload' }] }, 503);
          }
          if (targetId === 'co-2' && fail1065Once) {
            fail1065Once = false;
            return reply({ errors: [{ code: 1065, error: 'Параллельное редактирование документа' }] }, 412);
          }
          const d = [...coDocs.values()].find((x) => x.id === targetId);
          d.applicable = false;
          return reply([{ ...d, applicable: false }]);
        }
      }
      return baseFetch(url, options);
    };

    process.env.FBS_WORKERS_ENABLED = '1';
    const taken = await f.request('/assembly/take', { count: 4 });
    assert.equal(taken.status, 200, JSON.stringify(taken));
    // Ждём завершения фонового processReserve после ответа /assembly/take.
    for (let i = 0; i < 50; i++) {
      const db = f.db();
      const tries = db.prepare("SELECT tries FROM reserve_pending_v2 WHERE name='990004'").get()?.tries ?? 0;
      db.close();
      if (tries >= 1) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    // 990003 отменяем покупателем (при этом в МС у него уже applicable=false).
    f.cancelled.add(990003);

    const db1 = f.db();
    db1.prepare('UPDATE reserve_pending_v2 SET retryAt=0').run();
    db1.close();

    await f.runtime.retryNewReserves();

    assert.equal(coDocs.get('990001').applicable, false, '503 успешно сверен и снят повтором');
    assert.equal(coDocs.get('990002').applicable, false, '412(1065) успешно снят повтором');

    const db2 = f.db();
    const left = db2.prepare('SELECT name, tries, retryAt FROM reserve_pending_v2 ORDER BY name').all();
    assert.deepEqual(left.map((r) => r.name), ['990004'], '990001, 990002 и отменённый 990003 ушли из очереди');
    assert.equal(left[0].tries, 2);
    const delay1 = left[0].retryAt - Date.now();
    assert.equal(delay1, 10 * 60_000, 'после tries=1 задержка выросла до 10 минут');

    db2.prepare("UPDATE reserve_pending_v2 SET tries=9, retryAt=0 WHERE name='990004'").run();
    db2.close();
    await f.runtime.retryNewReserves();

    const db3 = f.db();
    const capped = db3.prepare("SELECT tries, retryAt FROM reserve_pending_v2 WHERE name='990004'").get();
    db3.close();
    assert.equal(capped.tries, 10);
    assert.equal(capped.retryAt - Date.now(), 360 * 60_000, 'потолок экспоненциального backoff — 6 часов');

    const ledger = f.ledger();
    const rec = ledger.prepare('SELECT count(*) n FROM reserve_reconciliation').get().n;
    ledger.close();
    assert.ok(rec >= 1, 'история 503 сохранена в reserve_reconciliation');
  });
}

if (selected === 'oz-batch-cancelled-reserve-and-429') {
  test('Ozon: снятие резерва подтверждённой партии после отмены отправления + OZ_READ exemplar/status + retry 429', async (t) => {
    const f = await batchFixture();
    t.after(() => f.close());

    const base = 'https://api.moysklad.ru/api/remap/1.2/entity/';
    const meta = (type, id) => ({ meta: { href: `${base}${type}/${id}`, type } });
    const coDoc = {
      id: 'oz-co-1',
      name: '0109659196-0056-2',
      applicable: true,
      meta: meta('customerorder', 'oz-co-1').meta,
      organization: meta('organization', '10000000-0000-4000-8000-000000000003'),
      agent: meta('counterparty', '10000000-0000-4000-8000-000000000006'),
    };

    let exemplarSet429 = 1;
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, options = {}) => {
      const u = new URL(url);
      const path = u.pathname.replace('/api/remap/1.2', '');
      const method = options.method ?? 'GET';
      const body = options.body ? JSON.parse(options.body) : null;
      const reply = (val, status = 200) => new Response(JSON.stringify(val), {
        status,
        headers: { 'content-type': 'application/json' },
      });
      if (u.hostname === 'api.moysklad.ru') {
        if (path === '/entity/customerorder' && method === 'GET') {
          const filter = u.searchParams.get('filter') ?? '';
          const match = filter.includes('name=0109659196-0056-2');
          return reply({ rows: match ? [coDoc] : [], meta: { size: match ? 1 : 0 } });
        }
        if (path === '/entity/customerorder/oz-co-1' && method === 'GET') {
          return reply(coDoc);
        }
        if (path === '/entity/customerorder' && method === 'POST') {
          coDoc.applicable = false;
          return reply([{ ...coDoc, applicable: false }]);
        }
      }
      if (u.hostname === 'api-seller.ozon.ru') {
        if (path === '/v5/fbs/posting/product/exemplar/status') {
          return reply({ posting_number: body.posting_number, status: 'ship_available', products: [] });
        }
        if (path === '/v6/fbs/posting/product/exemplar/set') {
          if (exemplarSet429 > 0) {
            exemplarSet429 -= 1;
            return reply({ code: 8, message: 'You have reached request rate limit per second' }, 429);
          }
          return reply({ result: true });
        }
      }
      return baseFetch(url, options);
    };

    // 1. Проверяем OZ_READ для exemplar/status при выключенном OZON_WRITE
    process.env.OZON_WRITE = '0';
    assert.equal(f.server.ozAllowed('/v5/fbs/posting/product/exemplar/status'), true);
    const stRes = await f.server.runAs('oz', () => f.server.oz('/v5/fbs/posting/product/exemplar/status', { posting_number: 'probe' }));
    assert.equal(stRes.status, 'ship_available');
    process.env.OZON_WRITE = '1';

    // 2. Создаём и проводим партию Ozon (в момент создания customerorder ещё не виден интеграции -> остаётся в очереди)
    let hideCo = true;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, options = {}) => {
      const u = new URL(url);
      if (hideCo && u.hostname === 'api.moysklad.ru' && u.pathname.endsWith('/entity/customerorder') && (options.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify({ rows: [], meta: { size: 0 } }), { headers: { 'content-type': 'application/json' } });
      }
      return prevFetch(url, options);
    };

    await f.add('0109659196-0056-2', { marked: false });
    const prev = (await f.call('preview', { supply: 'oz:2026-10-15' })).body;
    const confirmed = (await f.call('confirm', { previewId: prev.id })).body;
    const executed = await f.call('demand', { batchId: confirmed.id });
    assert.equal(executed.status, 200, JSON.stringify(executed.body));
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(f.db.prepare('SELECT count(*) n FROM reserve_pending_v2').get().n, 1);

    // Покупатель отменяет отправление ПОСЛЕ проведённой отгрузки партии, а заказ появился в МС проведённым
    f.postings.get('0109659196-0056-2').status = 'cancelled';
    f.postings.get('0109659196-0056-2').cancellation = { cancel_reason: 'Покупатель отменил заказ' };
    hideCo = false;

    process.env.FBS_WORKERS_ENABLED = '1';
    f.db.prepare('UPDATE reserve_pending_v2 SET retryAt=0').run();
    await f.server.retryNewReserves();

    assert.equal(coDoc.applicable, false, 'резерв отменённого после отгрузки партии отправления Ozon снят');
    assert.equal(f.db.prepare('SELECT count(*) n FROM reserve_pending_v2').get().n, 0);

    // 3. Проверяем автоматический retry 429 на exemplar/set под допуском
    await f.add('oz-429-posting', { marked: false, status: 'awaiting_packaging' });
    f.postings.get('oz-429-posting').status = 'awaiting_packaging';
    const setRes = await f.server.runAs('oz', () => withNewOrders({ account: 'oz', platform: 'oz', ids: ['oz-429-posting'] }, () =>
      f.server.oz('/v6/fbs/posting/product/exemplar/set', { posting_number: 'oz-429-posting', products: [] })));
    assert.equal(setRes, true);
    assert.equal(exemplarSet429, 0);
  });
}

if (selected === 'wb-ms-503-reconcile-and-deliver-retry') {
  test('WB: сверка отсутствия отгрузки после 503 и повтор deliver после 409 / потерянного ответа', async (t) => {
    const f = await wbRecoveryFixture(t, { count: 2 });
    let failDemand503 = true;
    let failDeliver409 = true;
    let loseDeliver204 = false;
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, options = {}) => {
      const u = new URL(url);
      const p = u.pathname.replace('/api/remap/1.2', '');
      const method = options.method ?? 'GET';
      const body = options.body ? JSON.parse(options.body) : null;
      const reply = (val, status = 200) => new Response(val === null ? null : JSON.stringify(val), {
        status,
        headers: { 'content-type': 'application/json' },
      });
      if (u.hostname === 'api.moysklad.ru' && p === '/entity/demand' && method === 'POST') {
        if (failDemand503) {
          failDemand503 = false;
          return reply({ errors: [{ error: 'Service Temporarily Unavailable' }] }, 503);
        }
        const res = await baseFetch(url, options);
        f.demand.externalCode = 'auto-ms-external-code';
        return reply(f.demand);
      }
      if (u.hostname === 'api.moysklad.ru' && p === '/entity/demand' && method === 'GET') {
        const rows = f.demand ? [f.demand] : [];
        return reply({ rows, meta: { size: rows.length } });
      }
      if (u.hostname === 'marketplace-api.wildberries.ru' && p.endsWith('/deliver') && method === 'PATCH') {
        if (failDeliver409) {
          failDeliver409 = false;
          f.writes.push({ p, method, body });
          return reply({ code: 'SupplyNotReady', message: 'Temporary conflict' }, 409);
        }
        if (loseDeliver204) {
          loseDeliver204 = false;
          f.writes.push({ p, method, body });
          f.supply.done = true;
          throw new Error('потеря ответа после закрытия поставки');
        }
      }
      return baseFetch(url, options);
    };

    const taken = await f.request('/assembly/take', { count: 2 });
    assert.equal(taken.status, 200, JSON.stringify(taken));
    assert.ok(taken.body.demand?.error, 'первая отгрузка во время запуска упала с 503');
    assert.equal(f.demand, null);

    // Повторное нажатие «Создать отгрузку» сверяет 503 -> confirmedAbsent -> rejected и создаёт документ.
    const remade = await f.request('/assembly/demand', { supply: f.supply.id });
    assert.equal(remade.status, 200, JSON.stringify(remade));
    assert.ok(f.demand?.id);
    assert.equal(f.demand.externalCode, 'auto-ms-external-code');

    // Первая передача в доставку получает 409 при открытой поставке.
    const del1 = await f.request('/assembly/deliver', { supply: f.supply.id, force: true });
    assert.equal(del1.status, 502);
    assert.equal(f.supply.done, false);

    // Вторая передача сверяет done=false, повторяет PATCH (который закрывает поставку, но теряет ответ).
    loseDeliver204 = true;
    const del2 = await f.request('/assembly/deliver', { supply: f.supply.id, force: true });
    assert.equal(del2.status, 502);
    assert.equal(f.supply.done, true);
    const deliverWritesAfter2 = f.writes.filter((w) => w.p.endsWith('/deliver')).length;
    assert.equal(deliverWritesAfter2, 2);

    // Сверка через newOrderTransport подтверждает уже закрытую поставку чтением без третьего PATCH.
    const reconciledResp = await f.runtime.runAs('1', () => withNewOrders({
      account: '1',
      platform: 'wb',
      ids: f.orders.map((o) => String(o.id)),
      aggregate: { kind: 'wb.deliver', id: f.supply.id, ids: f.orders.map((o) => String(o.id)) },
    }, () => newOrderTransport(
      { kind: 'wb', account: '1', method: 'PATCH', path: `/api/v3/supplies/${f.supply.id}/deliver` },
      () => { throw new Error('повторный PATCH не должен отправляться после закрытия поставки'); },
    )));
    assert.equal(reconciledResp.status, 204);
    assert.equal(f.writes.filter((w) => w.p.endsWith('/deliver')).length, 2);
    const ledger = f.ledger();
    const delOp = ledger.prepare("SELECT status FROM operation WHERE action='wb.supply.deliver' ORDER BY rowid DESC LIMIT 1").get();
    ledger.close();
    assert.equal(delOp.status, 'acknowledged');
  });
}

if (selected === 'warehouse-legacy-reconcile-and-enter-drafts') {
  test('Склад: сиротский attempted без документа в МС становится confirmed_absent, а проведённый/удалённый черновик enter не блокирует сектор', async (t) => {
    const f = await inventoryFixture();
    t.after(() => f.close());
    f.state.stocks = [10, 1];
    const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
    const call = (path, body) => f.request(path, body, cookie);
    const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };

    // 1. Вставляем сиротскую attempted-запись (response_status IS NULL) без документа в МойСкладе
    ok(await call('/slot/move', { from: 'A-111', to: 'B-222', items: [{ id: 'good-1', acc: '1', qty: 1 }] }));
    const ledger = new DatabaseSync(join(f.dir, 'admission', 'warehouse.sqlite'));
    const rec = ledger.prepare("SELECT * FROM operation WHERE path='/entity/move'").get();
    const orphanBody = JSON.parse(rec.payload);
    orphanBody.externalCode = 'spread:a-111:1:2020-01-02';
    f.state.docs.length = 0;
    f.state.writes.length = 0;
    ledger.prepare("UPDATE operation SET payload=?, status='attempted', response=NULL, response_status=NULL, at=? WHERE key=?")
      .run(JSON.stringify(orphanBody), new Date(Date.now() - 24 * 3600_000).toISOString(), rec.key);

    const scan = (n, extra = false) => call('/spread/scan', {
      src: 'A-111',
      dst: 'B-222',
      acc: '1',
      ...(extra && { asEnter: true }),
      code: '010462045861087121' + String(n).padStart(13, '0'),
    });
    ok(await scan(1));
    ok(await call('/spread/move', { src: 'A-111' }));
    assert.equal(ledger.prepare('SELECT status FROM operation WHERE key=?').get(rec.key).status, 'confirmed_absent');
    assert.equal(f.state.writes.length, 1);

    // 2. Создаём легаси черновик enter (до warehouse:v2), зачтённый на 2 штуки
    const enterCode = 'spread:enter:a-111:1:2020-01-03';
    const enterBody = {
      name: 'старый приход',
      externalCode: enterCode,
      applicable: false,
      organization: { meta: { href: 'https://api.moysklad.ru/api/remap/1.2/entity/organization/10000000-0000-4000-8000-000000000001', type: 'organization' } },
      store: { meta: { href: 'https://api.moysklad.ru/api/remap/1.2/entity/store/10000000-0000-4000-8000-000000000002', type: 'store' } },
      positions: [{
        assortment: { meta: { href: 'https://api.moysklad.ru/api/remap/1.2/entity/variant/good-1', type: 'variant' } },
        quantity: 2,
        price: 50000,
        slot: { meta: { href: 'https://api.moysklad.ru/api/remap/1.2/entity/store/10000000-0000-4000-8000-000000000002/slots/extra-0', type: 'slot' } },
      }],
    };
    const enterDoc = { ...structuredClone(enterBody), id: 'doc-legacy-enter', type: 'enter' };
    f.state.docs.push(enterDoc);
    ledger.prepare('INSERT INTO operation VALUES(?,?,?,?,?,?,?,?,?,?)').run(
      'legacy-enter-key',
      rec.epoch,
      '/entity/enter',
      JSON.stringify(enterBody),
      'null',
      'acknowledged',
      JSON.stringify({ id: enterDoc.id }),
      200,
      new Date().toISOString(),
      'admin',
    );
    const db = new DatabaseSync(join(f.dir, 'fbs.db'));
    db.prepare(`INSERT INTO spread(src,dst,acc,store,goodId,goodType,sku,name,marked,qty,sent,extra,login,who,at,docId,docAt)
      VALUES('A-111','B-222','1','10000000-0000-4000-8000-000000000002','good-1','variant','2048073564799','Рубашка',0,2,2,1,'admin','admin',?,?,?)`)
      .run(Date.now(), enterDoc.id, Date.now());

    // 2a. Если в старом черновике enter оказалось БОЛЬШЕ штук (3 > 2 зачтённых) — блокируется 409
    enterDoc.positions[0].quantity = 3;
    db.prepare(`INSERT INTO spread(src,dst,acc,store,goodId,goodType,sku,name,marked,qty,sent,extra,login,who,at)
      VALUES('A-111','B-222','1','10000000-0000-4000-8000-000000000002','good-1','variant','2048073564799','Рубашка',0,1,0,1,'admin','admin',?)`)
      .run(Date.now());
    const overCredited = await call('/spread/move', { src: 'A-111' });
    assert.equal(overCredited.status, 409);

    // 2b. Сотрудник уменьшил количество до 1 и провёл черновик (applicable: true) — проходит!
    enterDoc.positions[0].quantity = 1;
    enterDoc.applicable = true;
    ok(await call('/spread/move', { src: 'A-111' }));

    // 2c. Сотрудник удалил старый черновик enter целиком — следующий приход тоже проходит!
    const idx = f.state.docs.findIndex((d) => d.id === enterDoc.id);
    f.state.docs.splice(idx, 1);
    db.prepare(`INSERT INTO spread(src,dst,acc,store,goodId,goodType,sku,name,marked,qty,sent,extra,login,who,at)
      VALUES('A-111','B-222','1','10000000-0000-4000-8000-000000000002','good-1','variant','2048073564799','Рубашка',0,1,0,1,'admin','admin',?)`)
      .run(Date.now() + 1000);
    // Сбрасываем кэш проверенных документов через перезапуск соединения или смену зачтённого
    enterDoc.applicable = false;
    db.prepare("UPDATE spread SET sent=3 WHERE docId='doc-legacy-enter'").run();
    ok(await call('/spread/move', { src: 'A-111' }));

    db.close();
    ledger.close();
  });
}
