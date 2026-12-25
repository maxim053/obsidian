import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { NEW_ORDER_ACTIONS } from './new-order-runtime.mjs';

test('Регрессии аудита: резервы WB со списанием недостачи, изоляция итогов WB/Ozon, экранирование LIKE, МСК, куки, статика и пагинация retireorder', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fbs-audit-reg-'));
  const state = join(dir, 'state');
  mkdirSync(state, { mode: 0o700 });
  const now = Date.parse('2026-11-12T10:30:00+03:00');
  const cutoff = new Date(now - 60_000).toISOString();
  const activation = join(dir, 'activation.json');
  const oldOzon = join(dir, 'old-ozon.json');
  t.mock.timers.enable({ apis: ['Date'], now });

  writeFileSync(oldOzon, JSON.stringify({
    version: 1, completeAtActivation: true, notBefore: cutoff, observedAt: new Date(now).toISOString(),
    orderIds: [], orderNumbers: [], postings: [],
  }), { mode: 0o600 });
  writeFileSync(activation, JSON.stringify({
    version: 2, enabled: true, activationId: 'audit-reg-epoch', notBefore: cutoff,
    ozonNewnessBasis: 'in_process_at', knownOldOzonFile: oldOzon, warehouseEnabled: true,
    accounts: [{ id: '1', platform: 'wb' }, { id: 'oz', platform: 'oz' }],
    actions: [...NEW_ORDER_ACTIONS],
  }), { mode: 0o600 });

  const before = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(FBS_|WB_|MS_|OZON_|DATA_DIR|APP_PIN|SESSION_SECRET)/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    FBS_ACTIVATION_FILE: activation,
    FBS_ADMISSION_STATE_DIR: state,
    FBS_NEW_ORDER_NOT_BEFORE: cutoff,
    WB_TOKEN_1: 'synthetic-wb',
    WB_WRITE: '1',
    OZON_CLIENT_ID: 'synthetic-oz-id',
    OZON_API_KEY: 'synthetic-oz-key',
    OZON_WRITE: '1',
    MS_TOKEN: 'synthetic-ms',
    MS_WRITE: '1',
    FBS_WORKERS_ENABLED: '0',
    DATA_DIR: join(dir, 'data'),
    APP_PIN_LEAD: 'synthetic-password',
    SESSION_SECRET: 'synthetic-session',
  });

  const origin = 'https://api.moysklad.ru/api/remap/1.2/entity/';
  const meta = (type, id) => ({ meta: { href: origin + type + '/' + id, type, mediaType: 'application/json' } });

  const orders = [
    { id: 990001, createdAt: new Date(now - 30_000).toISOString(), skus: ['1234567890123'], article: 'item-1' },
    { id: 990002, createdAt: new Date(now - 25_000).toISOString(), skus: ['1234567890123'], article: 'item-1' },
  ];
  let assigned = false;
  let supply = null;
  let cancellation = null;
  let movedLost = false;
  let demand = null;
  let loss = null;
  let retirement = null;
  const reserved = new Map([['990001', true], ['990002', true]]);
  let wbApiCallsInOzStats = 0;
  let countingOzStats = false;
  let retireAppendCalls = 0;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    const method = options.method ?? 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    const p = u.pathname.replace('/api/remap/1.2', '');
    const reply = (value, status = 200) => new Response(value === null ? null : JSON.stringify(value), {
      status, headers: { 'content-type': 'application/json' },
    });

    if (u.hostname.includes('wildberries')) {
      if (countingOzStats) wbApiCallsInOzStats++;
      if (p === '/api/v3/orders/new') return reply({ orders: assigned ? [] : orders });
      if (p === '/api/v3/orders') {
        return reply({
          orders: supply ? orders.map(o => ({
            ...o,
            supplyId: o.id === 990002 && movedLost ? cancellation.id : supply.id,
          })) : [],
          next: 0,
        });
      }
      if (p === '/api/v3/orders/status') {
        return reply({
          orders: body.orders.map(id => ({ id, supplierStatus: assigned ? 'confirm' : 'new', wbStatus: 'waiting' })),
        });
      }
      if (p === '/api/v3/supplies' && method === 'GET') {
        return reply({ supplies: supply ? [supply, ...(cancellation ? [cancellation] : [])] : [], next: null });
      }
      if (p === '/api/v3/supplies' && method === 'POST') {
        if (body.name.endsWith(' (отмена)')) {
          cancellation = { id: 'WB-GI-CANCEL', name: body.name, createdAt: new Date(now).toISOString(), done: false };
          return reply({ id: cancellation.id }, 201);
        }
        supply = { id: 'WB-GI-AUDIT', name: body.name, createdAt: new Date(now).toISOString(), done: false };
        return reply({ id: supply.id }, 201);
      }
      if (p === '/api/marketplace/v3/supplies/WB-GI-AUDIT/orders' && method === 'PATCH') {
        assigned = true;
        return reply(null, 204);
      }
      if (p === '/api/marketplace/v3/supplies/WB-GI-AUDIT/order-ids') {
        return reply({ orderIds: assigned ? (movedLost ? [990001] : [990001, 990002]) : [] });
      }
      if (p === '/api/marketplace/v3/supplies/WB-GI-CANCEL/orders' && method === 'PATCH') {
        movedLost = true;
        return reply(null, 204);
      }
      if (p === '/api/marketplace/v3/supplies/WB-GI-CANCEL/order-ids') {
        return reply({ orderIds: movedLost ? [990002] : [] });
      }
    }

    if (u.hostname === 'api.moysklad.ru') {
      if (p === '/entity/assortment') {
        const flt = u.searchParams.get('filter') ?? '';
        const item = {
          id: 'good-1', name: 'Тестовая куртка', meta: { href: origin + 'variant/good-1', type: 'variant' },
          barcodes: [{ ean13: '1234567890123' }],
          salePrices: [{ priceType: { name: 'Цена продажи' }, value: 1000 }],
          buyPrice: { value: 500 },
          product: { pathName: 'Одежда/Куртки', trackingType: 'LP_CLOTHES' },
        };
        if (flt.startsWith('name~')) {
          const needle = flt.slice(5).toLowerCase();
          return reply({ rows: item.name.toLowerCase().includes(needle) ? [item] : [] });
        }
        return reply({ rows: [item] });
      }
      if (p === '/report/stock/byslot/current') return reply([{ assortmentId: 'good-1', stock: 10, slotId: 'slot-1' }]);
      if (p.startsWith('/entity/customentity/')) return reply({ rows: [meta('customentity', 'employee')] });
      if (p === '/context/employee') return reply({ id: 'employee', meta: meta('employee', 'employee').meta });
      if (p === '/entity/demand' && method === 'GET') return reply({ meta: { size: demand ? 1 : 0 }, rows: demand ? [demand] : [] });
      if (p === '/entity/demand' && method === 'POST') {
        demand = {
          id: 'demand-1', ...body,
          positions: body.positions.map((pos, i) => ({ ...pos, id: `pos-${i}` })),
        };
        return reply(demand);
      }
      if (p === '/entity/demand/demand-1') return reply(demand);
      if (p === '/entity/demand/demand-1/positions') {
        const rows = u.searchParams.has('expand')
          ? demand.positions.map(r => ({
            ...r,
            assortment: { ...r.assortment, name: 'Тестовая куртка', barcodes: [{ ean13: '1234567890123' }], product: { trackingType: 'LP_CLOTHES' } },
          }))
          : demand.positions;
        return reply({ meta: { size: rows.length }, rows });
      }
      if (p === '/entity/demand/demand-1/positions/pos-0' && method === 'PUT') {
        demand.positions[0].quantity = body.quantity;
        return reply(demand.positions[0]);
      }
      if (p === '/entity/loss' && method === 'GET') return reply({ meta: { size: loss ? 1 : 0 }, rows: loss ? [loss] : [] });
      if (p === '/entity/loss' && method === 'POST') {
        loss = { id: 'loss-1', ...body };
        return reply(loss);
      }
      if (p === '/entity/loss/loss-1') return reply(loss);
      if (p === '/entity/loss/loss-1/positions') return reply({ meta: { size: loss.positions.length }, rows: loss.positions });
      if (p === '/entity/customerorder' && method === 'GET') {
        const filter = u.searchParams.get('filter') ?? '';
        const matched = [...reserved.entries()]
          .filter(([name]) => filter.includes(`name=${name}`))
          .map(([name, app]) => ({
            id: `co-${name}`, name, applicable: app,
            meta: meta('customerorder', `co-${name}`).meta,
            organization: meta('organization', '10000000-0000-4000-8000-000000000001'),
            agent: meta('counterparty', '10000000-0000-4000-8000-000000000005'),
          }));
        return reply({ meta: { size: matched.length }, rows: matched });
      }
      if (p.startsWith('/entity/customerorder/co-')) {
        const name = p.slice('/entity/customerorder/co-'.length);
        return reply({
          id: `co-${name}`, name, applicable: reserved.get(name),
          meta: meta('customerorder', `co-${name}`).meta,
          organization: meta('organization', '10000000-0000-4000-8000-000000000001'),
          agent: meta('counterparty', '10000000-0000-4000-8000-000000000005'),
        });
      }
      if (p === '/entity/customerorder' && method === 'POST') {
        const out = body.map(item => {
          const name = item.meta.href.split('/co-')[1];
          reserved.set(name, false);
          return { ...item, id: `co-${name}`, name, applicable: false };
        });
        return reply(out);
      }
      if (p === '/entity/retireorder' && method === 'GET') {
        return reply({ meta: { size: retirement ? 1 : 0 }, rows: retirement ? [retirement] : [] });
      }
      if (p === '/entity/retireorder/retire-1') return reply(retirement);
      if (p === '/entity/retireorder/retire-1/positions' && method === 'GET') {
        const offset = Number(u.searchParams.get('offset') ?? 0);
        const limit = Number(u.searchParams.get('limit') ?? 1000);
        return reply({
          meta: { size: retirement.positions.length, limit, offset },
          rows: retirement.positions.slice(offset, offset + limit),
        });
      }
      if (p === '/entity/retireorder/retire-1/positions' && method === 'POST') {
        retireAppendCalls++;
        retirement.positions.push(...body);
        return reply(body);
      }
    }
    throw new Error(`UNEXPECTED ${method} ${u.hostname}${p}`);
  };

  const runtime = await import('./server.mjs');
  t.after(async () => {
    await runtime.closeDb();
    globalThis.fetch = originalFetch;
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    Object.assign(process.env, before);
    rmSync(dir, { recursive: true, force: true });
  });

  let cookie = '';
  async function request(path, body, { method = body ? 'POST' : 'GET', headers = {}, acc = '1' } = {}) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.url = path;
    req.method = method;
    req.headers = {
      cookie: [cookie, acc ? `fbs_acc=${acc}` : ''].filter(Boolean).join('; '),
      host: 'localhost',
      ...headers,
    };
    req.socket = { remoteAddress: '127.0.0.1' };
    const result = { status: null, headers: {}, raw: null, body: null };
    const res = {
      headersSent: false,
      writeHead(status, h = {}) { this.headersSent = true; result.status = status; result.headers = h; },
      end(payload) {
        result.raw = payload ? String(payload) : '';
        try { result.body = payload ? JSON.parse(payload) : null; } catch { result.body = result.raw; }
      },
    };
    await runtime.handler(req, res);
    return result;
  }

  const login = await request('/login', { login: 'admin', password: 'synthetic-password' });
  assert.equal(login.status, 204);
  cookie = login.headers['set-cookie'].split(';')[0];

  // 1. Статика скрытых файлов закрыта (403)
  for (const hidden of ['/.env', '/.git/config', '/.DS_Store', '/sub/.secret']) {
    const res = await request(hidden, null, { method: 'GET' });
    assert.equal(res.status, 403, `скрытый путь ${hidden} должен отклоняться`);
  }

  // 2. Запуск поставки из 2 заданий (резерв отложен, так как FBS_WORKERS_ENABLED='0')
  const taken = await request('/assembly/take', { count: 2 });
  assert.equal(taken.status, 200, JSON.stringify(taken.body));
  assert.equal(demand.positions[0].quantity, 2);
  assert.equal(reserved.get('990001'), true);
  assert.equal(reserved.get('990002'), true);

  // Произвольное уменьшение отгрузки без документа списания блокирует снятие резерва
  demand.positions[0].quantity = 1;
  process.env.FBS_WORKERS_ENABLED = '1';
  await runtime.retryNewReserves();
  assert.equal(reserved.get('990001'), true, 'без документа списания резерв не снимается');
  demand.positions[0].quantity = 2;

  // 3. Помечаем 990002 ненайденным и проводим штатное списание недостачи (/assembly/loss)
  assert.equal((await request('/assembly/done', { supply: supply.id, orderId: 990001 })).status, 200);
  assert.equal((await request('/assembly/done', { supply: supply.id, orderId: 990002, lost: true })).status, 200);
  const writtenOff = await request('/assembly/loss', { supply: supply.id });
  assert.equal(writtenOff.status, 200, JSON.stringify(writtenOff.body));
  assert.equal(demand.positions[0].quantity, 1, 'отгрузка уменьшена на 1 ненайденную вещь');
  assert.ok(loss, 'документ списания создан');

  // Сбрасываем retryAt и запускаем снятие резервов: с найденного 990001 резерв снимается, с ненайденного 990002 — сохраняется
  await runtime.closeDb();
  {
    const d = new DatabaseSync(join(dir, 'data', 'fbs.db'));
    try { d.prepare('UPDATE reserve_pending_v2 SET retryAt = 0').run(); } finally { d.close(); }
  }
  await runtime.retryNewReserves();
  assert.equal(reserved.get('990001'), false, 'резерв с найденного заказа снят после подтверждённого списания недостачи');
  assert.equal(reserved.get('990002'), true, 'резерв с самого ненайденного заказа не снимается');

  // 4. Пагинация > 1000 позиций в retireorder: код на 1005-й позиции распознаётся как уже выведенный
  const kiTarget = '010123456789012321TARGETCODE001';
  await runtime.closeDb();
  {
    const d = new DatabaseSync(join(dir, 'data', 'fbs.db'));
    const ledger = new DatabaseSync(join(state, 'new-orders.sqlite'));
    try {
      d.prepare('INSERT INTO mark (src, orderId, supply, sku, ki, scan, who, at, wbAt) VALUES (?,?,?,?,?,?,?,?,?)')
        .run('wb', '990001', supply.id, '1234567890123', kiTarget, kiTarget + '\x1d91AA\x1d92BB', 'Админ', now, now);
      ledger.prepare('INSERT OR REPLACE INTO resource VALUES (?,?,?,?,?,?,?)')
        .run('ms.retireorder', '1', 'retire-1', 'audit-reg-epoch', JSON.stringify(['990001', '990002']), supply.id, null);
    } finally {
      d.close();
      ledger.close();
    }
  }
  retirement = {
    id: 'retire-1', name: supply.name,
    organization: meta('organization', '10000000-0000-4000-8000-000000000001'),
    positions: [
      ...Array.from({ length: 1004 }, (_, i) => ({
        id: `rp-${i}`, assortment: meta('variant', 'good-1'), quantity: 1,
        trackingCodes: [{ cis: `010123456789012321OTHER${String(i).padStart(8, '0')}`, type: 'trackingcode' }],
      })),
      {
        id: 'rp-1004', assortment: meta('variant', 'good-1'), quantity: 1,
        trackingCodes: [{ cis: kiTarget, type: 'trackingcode' }],
      },
    ],
  };
  const retired = await request('/assembly/retire', { supply: supply.id });
  assert.equal(retired.status, 200, JSON.stringify(retired.body));
  assert.equal(retired.body.added, 0, 'код со второй страницы retireorder (>1000) не дублируется');
  assert.equal(retired.body.already, 1005);
  assert.equal(retireAppendCalls, 0);

  // 5. Изоляция /assembly/stats между WB и Ozon + границы МСК + экранирование LIKE в /assembly/marks
  await runtime.closeDb();
  {
    const d = new DatabaseSync(join(dir, 'data', 'fbs.db'));
    try {
      d.prepare('INSERT INTO done (supply, key, who, at, lost, bulk) VALUES (?,?,?,?,?,?)')
        .run('oz:2026-11-12', 'oz:POST-1#1', 'Озонщик', now, null, null);
      d.prepare('INSERT INTO mark (src, orderId, supply, sku, ki, scan, who, at, wbAt) VALUES (?,?,?,?,?,?,?,?,?)')
        .run('oz', 'POST-1#1', 'oz:2026-11-12', '1234567890123', '010123456789012321OZONCODE00001', '010123456789012321OZONCODE00001', 'Озонщик', now, now);
      d.prepare('INSERT INTO mark (src, orderId, supply, sku, ki, scan, who, at, wbAt) VALUES (?,?,?,?,?,?,?,?,?)')
        .run('wb', 'LIKE_LITERAL', supply.id, '100%cotton_1', null, null, 'Админ', now, null);
    } finally { d.close(); }
  }

  const wbStats = await request('/assembly/stats?from=2026-11-12&to=2026-11-12', null, { acc: '1' });
  assert.equal(wbStats.status, 200);
  assert.equal(wbStats.body.from, Date.parse('2026-11-12T00:00:00+03:00'), 'начало суток считается по Москве');
  assert.equal(wbStats.body.people.some(p => p.who === 'Озонщик'), false, 'данные Ozon не попадают в итоги WB');
  assert.equal(wbStats.body.total.done, 1);
  assert.equal(wbStats.body.total.lost, 1);

  countingOzStats = true;
  const ozStats = await request('/assembly/stats?from=2026-11-12&to=2026-11-12', null, { acc: 'oz' });
  countingOzStats = false;
  assert.equal(ozStats.status, 200);
  assert.equal(wbApiCallsInOzStats, 0, 'итоги Ozon не обращаются к WB API');
  assert.deepEqual(ozStats.body.people.map(p => p.who), ['Озонщик']);
  assert.equal(ozStats.body.total.done, 1);
  assert.equal(ozStats.body.total.lost, 0);

  const wildcardPct = await request('/assembly/marks?q=%25', null, { acc: '1' });
  assert.equal(wildcardPct.status, 200);
  assert.deepEqual(wildcardPct.body.rows.map(r => r.orderId), ['LIKE_LITERAL'], '% ищет буквальный знак процента, а не все строки');

  const wildcardUnd = await request('/assembly/marks?q=cotton_1', null, { acc: '1' });
  assert.equal(wildcardUnd.status, 200);
  assert.deepEqual(wildcardUnd.body.rows.map(r => r.orderId), ['LIKE_LITERAL']);
  const wildcardNoMatch = await request('/assembly/marks?q=cottonX1', null, { acc: '1' });
  assert.equal(wildcardNoMatch.body.total, 0);

  // 6. POST /logout по HTTPS выставляет флаг Secure
  const logout = await request('/logout', {}, { headers: { 'x-forwarded-proto': 'https', origin: 'https://localhost' } });
  assert.equal(logout.status, 204);
  assert.match(logout.headers['set-cookie'], /;\s*Secure\b/);
});
