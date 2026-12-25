import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { NEW_ORDER_ACTIONS } from './new-order-runtime.mjs';

const ACCOUNT_A = {
  orgLoss: '10000000-0000-4000-8000-000000000009',
  projectLoss: '10000000-0000-4000-8000-000000000008',
  store1: '10000000-0000-4000-8000-000000000002',
  org1: '10000000-0000-4000-8000-000000000001',
  moveAttr: '10000000-0000-4000-8000-000000000012',
  moveDict: '10000000-0000-4000-8000-000000000013',
  lossAttr: '10000000-0000-4000-8000-000000000010',
  lossDict: '10000000-0000-4000-8000-000000000011',
  enterAttr: '10000000-0000-4000-8000-000000000014',
};

const ACCOUNT_B = {
  org: '20000000-0000-4000-8000-000000000001',
  store: '20000000-0000-4000-8000-000000000002',
  agentWb: '20000000-0000-4000-8000-000000000003',
  agentOz: '20000000-0000-4000-8000-000000000004',
  project: '20000000-0000-4000-8000-000000000005',
  projectLoss: '20000000-0000-4000-8000-000000000006',
};

test('два аккаунта МойСклада (account_a + account_b): токены, реквизиты, разные goodId и отсутствие доп. поля сотрудника в account_b', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fbs-multi-ms-'));
  const state = join(dir, 'state');
  mkdirSync(state, { mode: 0o700 });
  const now = Date.now();
  const cutoff = new Date(now - 60_000).toISOString();
  const baselineWb = join(dir, 'baseline-wb.json');
  writeFileSync(baselineWb, JSON.stringify({
    version: 1,
    completeAtActivation: true,
    notBefore: cutoff,
    observedAt: cutoff,
    orderIds: [],
    supplyIds: [],
  }), { mode: 0o600 });
  const activation = join(dir, 'activation.json');
  writeFileSync(activation, JSON.stringify({
    version: 2,
    enabled: true,
    warehouseEnabled: true,
    activationId: 'multi-ms-test',
    notBefore: cutoff,
    accounts: [{ id: '1', platform: 'wb', knownOldWbFile: baselineWb }, { id: '2', platform: 'wb', knownOldWbFile: baselineWb }],
    actions: [...NEW_ORDER_ACTIONS],
  }), { mode: 0o600 });

  const before = { ...process.env };
  for (const k of Object.keys(process.env)) {
    if (/^(FBS_|WB_|OZON_|MS_|DATA_DIR|APP_PIN|SESSION_SECRET)/.test(k)) delete process.env[k];
  }
  Object.assign(process.env, {
    FBS_NO_DOTENV: '1',
    FBS_ACTIVATION_FILE: activation,
    FBS_ADMISSION_STATE_DIR: state,
    FBS_NEW_ORDER_NOT_BEFORE: cutoff,
    DATA_DIR: join(dir, 'data'),
    APP_PIN_LEAD: 'lead-pass',
    SESSION_SECRET: 'test-secret',
    WB_NAME_1: 'Альфа',
    WB_TOKEN_1: 'wb-1',
    WB_NAME_2: 'Бета',
    WB_TOKEN_2: 'wb-2',
    OZON_CLIENT_ID: 'oz-cid',
    OZON_API_KEY: 'oz-key',
    MS_TOKEN_1: 'token-account_a',
    MS_TOKEN_2: 'token-account_b',
    WB_WRITE: '1',
    MS_WRITE: '1',
    WAREHOUSE_WRITE: '1',
  });

  const base = 'https://api.moysklad.ru/api/remap/1.2/entity/';
  const createdDocs = { account_a: [], account_b: [] };
  const byslotFilters = [];
  let wbSupCreated = '';
  let nextDocSeq = 1;
  const realFetch = globalThis.fetch;

  const goodsCatalog = {
    account_a: {
      'good-fb-1': {
        id: 'good-fb-1',
        name: 'Свитер Тест',
        article: 'ART-1',
        meta: { type: 'variant', href: `${base}variant/good-fb-1` },
        barcodes: [{ ean13: '4600000000011' }],
        salePrices: [{ value: 150000, priceType: { name: 'Цена продажи' } }],
        buyPrice: { value: 50000 },
        product: { trackingType: 'NOT_TRACKED', attributes: [] },
      },
      'good-fb-c128': {
        id: 'good-fb-c128',
        name: 'Рюкзак мягкий (Черный)',
        article: 'ozrukmagkiy',
        meta: { type: 'variant', href: `${base}variant/good-fb-c128` },
        barcodes: [{ code128: '2046170290054' }],
        salePrices: [{ value: 200000, priceType: { name: 'Цена продажи' } }],
        buyPrice: { value: 70000 },
        product: { trackingType: 'NOT_TRACKED', attributes: [] },
      },
      'good-fb-dup1': {
        id: 'good-fb-dup1',
        name: 'Дубль Тест 1',
        article: 'DUP-1',
        meta: { type: 'variant', href: `${base}variant/good-fb-dup1` },
        barcodes: [{ code128: '2046170299999' }],
        salePrices: [],
        buyPrice: { value: 0 },
        product: { trackingType: 'NOT_TRACKED', attributes: [] },
      },
      'good-fb-dup2': {
        id: 'good-fb-dup2',
        name: 'Дубль Тест 2',
        article: 'DUP-2',
        meta: { type: 'variant', href: `${base}variant/good-fb-dup2` },
        barcodes: [{ code128: '2046170299999' }],
        salePrices: [],
        buyPrice: { value: 0 },
        product: { trackingType: 'NOT_TRACKED', attributes: [] },
      },
    },
    account_b: {
      'good-rz-2': {
        id: 'good-rz-2',
        name: 'Свитер Тест',
        article: 'ART-1',
        meta: { type: 'variant', href: `${base}variant/good-rz-2` },
        barcodes: [{ ean13: '4600000000011' }],
        salePrices: [{ value: 160000, priceType: { name: 'Цена продажи' } }],
        buyPrice: { value: 52000 },
        product: { trackingType: 'NOT_TRACKED', attributes: [] },
      },
      'good-rz-c128': {
        id: 'good-rz-c128',
        name: 'Рюкзак мягкий (Черный)',
        article: 'ozrukmagkiy',
        meta: { type: 'variant', href: `${base}variant/good-rz-c128` },
        barcodes: [{ code128: '2046170290054' }],
        salePrices: [{ value: 210000, priceType: { name: 'Цена продажи' } }],
        buyPrice: { value: 72000 },
        product: { trackingType: 'NOT_TRACKED', attributes: [] },
      },
    },
  };

  const stockState = {
    account_a: [
      { slotId: 'slot-fb-src', assortmentId: 'good-fb-1', stock: 5 },
      { slotId: 'slot-fb-sec', assortmentId: 'good-fb-1', stock: 3 },
    ],
    account_b: [
      { slotId: 'slot-rz-src', assortmentId: 'good-rz-2', stock: 7 },
      { slotId: 'slot-rz-sec', assortmentId: 'good-rz-2', stock: 4 },
      { slotId: 'slot-rz-dst', assortmentId: 'good-rz-c128', stock: 40 },
    ],
  };

  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    const method = options.method ?? 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    const reply = (x, status = 200) => new Response(JSON.stringify(x), {
      status,
      headers: { 'content-type': 'application/json' },
    });

    if (u.hostname === 'marketplace-api.wildberries.ru') {
      const p = u.pathname;
      const wbOrder = {
        id: 770001,
        article: 'ART-1',
        skus: ['4600000000011'],
        createdAt: new Date(now - 5000).toISOString(),
        supplyId: wbSupCreated ? 'WB-GI-RZ-1' : '',
        supplierStatus: wbSupCreated ? 'confirm' : 'new',
        wbStatus: 'waiting',
      };
      if (p === '/api/v3/orders/new') return reply({ orders: wbSupCreated ? [] : [wbOrder] });
      if (p === '/api/v3/orders') return reply({ orders: [wbOrder], next: 0 });
      if (p === '/api/v3/orders/status') return reply({ orders: [{ id: 770001, supplierStatus: wbOrder.supplierStatus, wbStatus: wbOrder.wbStatus }] });
      if (p === '/api/v3/supplies' && method === 'GET') {
        return reply({ supplies: wbSupCreated ? [{ id: 'WB-GI-RZ-1', name: wbSupCreated, done: false }] : [], next: 0 });
      }
      if (p === '/api/v3/supplies' && method === 'POST') {
        wbSupCreated = body.name;
        return reply({ id: 'WB-GI-RZ-1' });
      }
      if (p === '/api/marketplace/v3/supplies/WB-GI-RZ-1/orders' && method === 'POST') return new Response(null, { status: 204 });
      if (p === '/api/marketplace/v3/supplies/WB-GI-RZ-1/order-ids') return reply({ orderIds: [770001] });
      throw new Error(`Неожиданный WB ${method} ${p}`);
    }
    if (u.hostname === 'api.moysklad.ru') {
      const auth = options.headers?.Authorization ?? options.headers?.authorization ?? '';
      const profile = auth === 'Bearer token-account_a' ? 'account_a'
        : auth === 'Bearer token-account_b' ? 'account_b'
          : null;
      assert.ok(profile, `Неожиданный Authorization заголовок: ${auth}`);
      const p = u.pathname.replace('/api/remap/1.2', '');
      const filter = u.searchParams.get('filter') ?? '';

      if (p === '/context/employee') {
        return reply({ id: profile === 'account_a' ? 'emp-fb' : 'emp-rz', fullName: 'Старший Тест' });
      }
      if (p.startsWith('/entity/customentity/')) {
        if (profile === 'account_b') assert.ok(p.includes('20000000-0000-4000-8000-000000000008'));
        return reply({ rows: [{ id: `who-${profile}`, name: 'Старший Тест', meta: { href: `${base}customentity/dict/who-${profile}` } }] });
      }
      if (p === `/entity/store/${ACCOUNT_A.store1}/slots`) {
        assert.equal(profile, 'account_a');
        return reply({ meta: { size: 3 }, rows: [
          { id: 'slot-fb-src', name: 'D-321' },
          { id: 'slot-fb-dst', name: 'D-322' },
          { id: 'slot-fb-sec', name: 'Сектор Б' },
        ] });
      }
      if (p === `/entity/store/${ACCOUNT_B.store}/slots`) {
        assert.equal(profile, 'account_b');
        return reply({ meta: { size: 3 }, rows: [
          { id: 'slot-rz-src', name: 'D-321' },
          { id: 'slot-rz-dst', name: 'D-322' },
          { id: 'slot-rz-sec', name: 'Сектор Б' },
        ] });
      }
      if (p.startsWith('/entity/store/')) {
        throw new Error(`Запрос чужого склада ${p} в профиле ${profile}`);
      }
      if (p === '/report/stock/byslot/current') {
        byslotFilters.push({ profile, filter });
        const terms = Object.fromEntries(filter.split(';').filter(Boolean).map((part) => {
          const idx = part.indexOf('=');
          return [part.slice(0, idx), part.slice(idx + 1)];
        }));
        if (profile === 'account_a') assert.equal(terms.storeId, ACCOUNT_A.store1);
        if (profile === 'account_b') assert.equal(terms.storeId, ACCOUNT_B.store);
        const rows = terms.assortmentId
          ? stockState[profile].filter((r) => r.assortmentId === terms.assortmentId)
          : stockState[profile];
        return reply(rows);
      }
      if (p === '/entity/assortment') {
        const all = Object.values(goodsCatalog[profile]);
        let rows = all;
        if (filter.includes('id=')) {
          const ids = new Set(filter.split(';').map((s) => s.replace(/^id=/, '')));
          rows = all.filter((g) => ids.has(g.id));
        } else if (filter.includes('barcode=')) {
          const codes = new Set(filter.split(';').filter((s) => s.startsWith('barcode=')).map((s) => s.slice('barcode='.length)));
          rows = all.filter((g) => (g.barcodes ?? []).some((b) => codes.has(String(Object.values(b)[0] ?? ''))));
        } else if (filter.includes('name~')) {
          const term = filter.slice('name~'.length).toLowerCase();
          rows = all.filter((g) => g.name.toLowerCase().includes(term));
        }
        return reply({ meta: { size: rows.length }, rows });
      }
      const createMatch = p.match(/^\/entity\/(move|enter|loss|demand)$/);
      if (createMatch) {
        const docType = createMatch[1];
        if (method === 'GET') {
          if (filter.startsWith('externalCode=')) {
            const code = filter.slice('externalCode='.length);
            const found = createdDocs[profile].filter((d) => d.type === docType && d.externalCode === code);
            return reply({ meta: { size: found.length }, rows: found });
          }
          if (filter.startsWith('name=')) {
            const name = filter.slice('name='.length);
            const found = createdDocs[profile].filter((d) => d.type === docType && d.name === name);
            return reply({ meta: { size: found.length }, rows: found });
          }
          if (filter.startsWith('id=')) {
            const id = filter.slice('id='.length);
            const found = createdDocs[profile].filter((d) => d.type === docType && d.id === id);
            return reply({ meta: { size: found.length }, rows: found });
          }
          return reply({ meta: { size: 0 }, rows: [] });
        }
        if (method === 'POST') {
          const doc = {
            id: `${profile}-${docType}-${nextDocSeq++}`,
            type: docType,
            ...body,
            meta: { href: `${base}${docType}/doc`, type: docType },
          };
          createdDocs[profile].push(doc);
          return reply(doc);
        }
      }
      const posMatch = p.match(/^\/entity\/(move|enter|loss|demand)\/([^/]+)\/positions$/);
      if (posMatch && method === 'GET') {
        const doc = createdDocs[profile].find((d) => d.id === posMatch[2]);
        return reply({ meta: { size: doc?.positions?.length ?? 0 }, rows: doc?.positions ?? [] });
      }
      if (p === '/entity/customerorder') {
        if (method === 'POST') return reply(body.map((x) => ({ ...x, id: 'co-rz-1' })));
        return reply({ meta: { size: 0 }, rows: [] });
      }
      const singleMatch = p.match(/^\/entity\/(move|enter|loss|demand)\/([^/]+)$/);
      if (singleMatch && method === 'GET') {
        const doc = createdDocs[profile].find((d) => d.id === singleMatch[2]);
        return reply(doc ?? {});
      }
      throw new Error(`Неожиданный запрос МС ${method} ${p} (${profile})`);
    }
    throw new Error(`Неожиданный внешний запрос ${method} ${u.hostname}${u.pathname}`);
  };

  const runtime = await import(`./server.mjs?multi=${Date.now()}`);
  let cookie = '';
  async function request(path, body = null, method = body ? 'POST' : 'GET', extraHeaders = {}) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    Object.assign(req, {
      url: path,
      method,
      headers: { cookie, ...extraHeaders },
      socket: { remoteAddress: '127.0.0.1' },
    });
    const r = {};
    await runtime.handler(req, {
      writeHead(status, headers = {}) { r.status = status; r.headers = headers; },
      end(value) { r.body = value ? JSON.parse(value.toString()) : null; },
    });
    if (r.headers?.['set-cookie']) {
      cookie = r.headers['set-cookie'].split(';')[0];
    }
    return r;
  }

  t.after(async () => {
    await runtime.closeDb();
    globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    Object.assign(process.env, before);
    rmSync(dir, { recursive: true, force: true });
  });

  const login = await request('/login', { login: 'admin', password: 'lead-pass' });
  assert.equal(login.status, 204);

  await t.test('чтение ячейки D-321, поиск этикеток и поиск где лежит с разными goodId', async () => {
    const stockRes = await request('/slot?name=D-321');
    assert.equal(stockRes.status, 200, JSON.stringify(stockRes.body));
    assert.equal(stockRes.body.items.length, 2);
    assert.equal(stockRes.body.items.find((x) => x.acc === '1')?.id, 'good-fb-1');
    assert.equal(stockRes.body.items.find((x) => x.acc === '2')?.id, 'good-rz-2');

    const lblRes = await request('/label/search?q=4600000000011');
    assert.equal(lblRes.status, 200);
    assert.equal(lblRes.body.items.length, 1, 'одинаковые позиции из двух МС дедуплицированы');
    assert.equal(lblRes.body.items[0].idsByAcc?.['1'], 'good-fb-1');
    assert.equal(lblRes.body.items[0].idsByAcc?.['2'], 'good-rz-2');

    const whereRes = await request('/slot/where?id=good-fb-1');
    assert.equal(whereRes.status, 200);
    assert.equal(whereRes.body.places.length, 4, 'нашёл товар в обоих складах по сопоставлению ШК');
    assert.ok(whereRes.body.places.some((p) => p.accName === 'Альфа' && p.slot === 'D-321' && p.stock === 5));
    assert.ok(whereRes.body.places.some((p) => p.accName === 'Бета' && p.slot === 'D-321' && p.stock === 7));
  });

  await t.test('перемещение /slot/move в account_b без attributes и со своими org/store/goodId', async () => {
    const res = await request('/slot/move', {
      from: 'D-321',
      to: 'D-322',
      items: [{ acc: '2', id: 'good-rz-2', qty: 2 }],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(createdDocs.account_b.length, 1);
    const doc = createdDocs.account_b[0];
    assert.equal(doc.type, 'move');
    assert.equal(doc.attributes?.length, 1);
    assert.ok(doc.attributes[0].meta.href.endsWith('entity/move/metadata/attributes/20000000-0000-4000-8000-000000000009'));
    assert.ok(doc.organization.meta.href.endsWith(`organization/${ACCOUNT_B.org}`));
    assert.ok(doc.sourceStore.meta.href.endsWith(`store/${ACCOUNT_B.store}`));
    assert.ok(doc.positions[0].assortment.meta.href.endsWith('variant/good-rz-2'));
    assert.equal(doc.positions[0].quantity, 2);
  });

  await t.test('пересчёт /slot/count сразу по обоим складам формирует разные реквизиты и attributes', async () => {
    const res = await request('/slot/count', {
      slot: 'D-321',
      items: [
        { acc: '1', id: 'good-fb-1', stock: 5, counted: 4 }, // недостача 1 на account_a
        { acc: '2', id: 'good-rz-2', stock: 7, counted: 9 }, // излишек 2 на account_b
      ],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.docs.length, 2);

    const fbLoss = createdDocs.account_a.find((d) => d.type === 'loss');
    assert.ok(fbLoss);
    assert.ok(fbLoss.organization.meta.href.endsWith(`organization/${ACCOUNT_A.orgLoss}`));
    assert.ok(fbLoss.project.meta.href.endsWith(`project/${ACCOUNT_A.projectLoss}`));
    assert.equal(fbLoss.attributes?.length, 1);

    const rzEnter = createdDocs.account_b.find((d) => d.type === 'enter');
    assert.ok(rzEnter);
    assert.ok(rzEnter.organization.meta.href.endsWith(`organization/${ACCOUNT_B.org}`));
    assert.ok(rzEnter.project.meta.href.endsWith(`project/${ACCOUNT_B.projectLoss}`));
    assert.equal(rzEnter.attributes?.length, 1);
    assert.ok(rzEnter.attributes[0].meta.href.endsWith('entity/enter/metadata/attributes/20000000-0000-4000-8000-000000000010'));
    assert.ok(rzEnter.positions[0].assortment.meta.href.endsWith('variant/good-rz-2'));
  });

  await t.test('инвентаризация товара с разными goodId в двух складах', async () => {
    const opened = await request('/slot/check/open', { goodId: 'good-fb-1' });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const rzPlace = opened.body.places.find((p) => p.acc === '2' && p.slot === 'D-321');
    assert.ok(rzPlace);
    assert.equal(rzPlace.goodId, 'good-rz-2');

    const targetCount = (p) => (p.key === rzPlace.key ? 6 : p.stock);
    for (const p of opened.body.places) {
      const target = targetCount(p);
      for (let i = 0; i < target; i++) {
        const scanned = await request('/slot/check/edit', {
          id: opened.body.id,
          place: p.key,
          action: 'scan',
          requestId: `req-${p.key.replace(/[^a-zA-Z0-9_-]/g, '_')}-${i}-${Date.now()}`,
          code: '4600000000011',
        });
        assert.equal(scanned.status, 200, JSON.stringify(scanned.body));
      }
      const confirmed = await request('/slot/check/edit', {
        id: opened.body.id,
        place: p.key,
        action: 'confirm',
        counted: target,
      });
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    }
    const finished = await request('/slot/check/edit', { id: opened.body.id, action: 'finish' });
    assert.equal(finished.status, 200, JSON.stringify(finished.body));

    const corrected = await request('/slot/check/correct', { id: opened.body.id });
    assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
    assert.equal(corrected.body.docs.length, 1);
    const invLoss = createdDocs.account_b.find((d) => d.type === 'loss' && d.externalCode?.startsWith('inventory:'));
    assert.ok(invLoss);
    assert.equal(invLoss.attributes?.length, 1);
    assert.ok(invLoss.attributes[0].meta.href.endsWith('entity/loss/metadata/attributes/20000000-0000-4000-8000-000000000007'));
    assert.ok(invLoss.organization.meta.href.endsWith(`organization/${ACCOUNT_B.org}`));
    assert.ok(invLoss.project.meta.href.endsWith(`project/${ACCOUNT_B.projectLoss}`));
    assert.ok(invLoss.positions[0].assortment.meta.href.endsWith('variant/good-rz-2'));
    assert.equal(invLoss.positions[0].quantity, 1);
  });

  await t.test('раскладка сектора и задание на перемещение с разными goodId', async () => {
    const openSpread = await request('/spread/open', { src: 'Сектор Б' });
    assert.equal(openSpread.status, 200, JSON.stringify(openSpread.body));
    assert.equal(openSpread.body.unnamed, undefined, 'сотрудник найден в account_a, а account_b не требует');

    const scan1 = await request('/spread/scan', { src: 'Сектор Б', dst: 'D-322', code: '4600000000011' });
    assert.equal(scan1.status, 409);
    assert.equal(scan1.body.need, 'store');
    assert.equal(scan1.body.options.length, 2);

    const scan2 = await request('/spread/scan', { src: 'Сектор Б', dst: 'D-322', code: '4600000000011', acc: '2' });
    assert.equal(scan2.status, 200, JSON.stringify(scan2.body));
    assert.equal(scan2.body.acc, '2');

    const moveSpread = await request('/spread/move', { src: 'Сектор Б' });
    assert.equal(moveSpread.status, 200, JSON.stringify(moveSpread.body));
    const spreadMoveDoc = createdDocs.account_b.find((d) => d.type === 'move' && d.externalCode?.includes('spread:'));
    assert.ok(spreadMoveDoc);
    assert.equal(spreadMoveDoc.attributes?.length, 1);
    assert.ok(spreadMoveDoc.positions[0].assortment.meta.href.endsWith('variant/good-rz-2'));

    const createdTask = await request('/task', { goodId: 'good-fb-1', dst: 'D-322', qty: 3 });
    assert.equal(createdTask.status, 200, JSON.stringify(createdTask.body));
    assert.ok(createdTask.body.cells.some((c) => c.acc === '1' && c.slot === 'D-321'));
    assert.ok(createdTask.body.cells.some((c) => c.acc === '2' && c.slot === 'D-321'));

    const tScan = await request('/task/scan', {
      id: createdTask.body.task.id,
      src: 'D-321',
      acc: '2',
      code: '4600000000011',
      qty: 1,
    });
    assert.equal(tScan.status, 200, JSON.stringify(tScan.body));

    const tMove = await request('/task/move', { id: createdTask.body.task.id });
    assert.equal(tMove.status, 200, JSON.stringify(tMove.body));
    const taskMoveDoc = createdDocs.account_b.find((d) => d.type === 'move' && d.externalCode?.includes(`task:${createdTask.body.task.id}`));
    assert.ok(taskMoveDoc);
    assert.equal(taskMoveDoc.attributes?.length, 1);
    assert.ok(taskMoveDoc.positions[0].assortment.meta.href.endsWith('variant/good-rz-2'));
  });

  await t.test('отгрузка WB Беты (acc=2) создаёт demand в account_b с его реквизитами, агентом и товаром', async () => {
    const take = await request('/assembly/take', { count: 1 }, 'POST', { cookie: `${cookie}; fbs_acc=2` });
    assert.equal(take.status, 200, JSON.stringify(take.body));
    const rzDemand = createdDocs.account_b.find((d) => d.type === 'demand');
    assert.ok(rzDemand, 'отгрузка должна создаться именно в профиле account_b');
    assert.ok(rzDemand.organization.meta.href.endsWith(`organization/${ACCOUNT_B.org}`));
    assert.ok(rzDemand.store.meta.href.endsWith(`store/${ACCOUNT_B.store}`));
    assert.ok(rzDemand.agent.meta.href.endsWith(`counterparty/${ACCOUNT_B.agentWb}`));
    assert.ok(rzDemand.project.meta.href.endsWith(`project/${ACCOUNT_B.project}`));
    assert.ok(rzDemand.positions[0].assortment.meta.href.endsWith('variant/good-rz-2'));
  });

  await t.test('оприходование и перемещение Беты (acc=2) с goodId из account_a (good-fb-1) сопоставляются на good-rz-2', async () => {
    const crossEnter = await request('/slot/count', {
      slot: 'D-322',
      items: [{ acc: '2', id: 'good-fb-1', stock: 0, counted: 1 }],
    });
    assert.equal(crossEnter.status, 200, JSON.stringify(crossEnter.body));
    assert.equal(crossEnter.body.docs.length, 1);
    const crossDoc = createdDocs.account_b.find((d) => d.id === crossEnter.body.docs[0].id);
    assert.ok(crossDoc?.positions[0].assortment.meta.href.endsWith('variant/good-rz-2'));
  });

  await t.test('поиск /label/search склеивает code128 между профилями, отдаёт stockByAcc и не сливает дубли внутри одного профиля', async () => {
    const beforeByslot = byslotFilters.length;
    const c128Res = await request('/label/search?q=2046170290054&stock=1');
    assert.equal(c128Res.status, 200, JSON.stringify(c128Res.body));
    assert.equal(c128Res.body.items.length, 1);
    assert.equal(c128Res.body.items[0].barcode, '');
    assert.equal(c128Res.body.items[0].idsByAcc?.['1'], 'good-fb-c128');
    assert.equal(c128Res.body.items[0].idsByAcc?.['2'], 'good-rz-c128');
    assert.equal(c128Res.body.items[0].idsByAcc?.['oz'], 'good-rz-c128');
    assert.deepEqual(c128Res.body.items[0].stockByAcc, { '1': 0, '2': 40 });
    const addedByslot = byslotFilters.slice(beforeByslot);
    assert.ok(addedByslot.some((x) => x.profile === 'account_a' && x.filter.includes('assortmentId=good-fb-c128')));
    assert.ok(addedByslot.some((x) => x.profile === 'account_b' && x.filter.includes('assortmentId=good-rz-c128')));

    const bothRes = await request('/label/search?q=4600000000011&stock=1');
    assert.equal(bothRes.status, 200, JSON.stringify(bothRes.body));
    assert.equal(bothRes.body.items.length, 1);
    assert.deepEqual(bothRes.body.items[0].stockByAcc, { '1': 8, '2': 11 });

    const dupRes = await request('/label/search?q=2046170299999&stock=1');
    assert.equal(dupRes.status, 200, JSON.stringify(dupRes.body));
    assert.equal(dupRes.body.items.length, 2, 'реальный дубль внутри одного профиля МС не должен склеиваться');
  });
});
