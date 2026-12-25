import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { createContext, runInContext } from 'node:vm';
import {
  parseReceivingSheetCsv, buildWaybillReconciliation,
  shortWorkerName, mergeWorkerCount, computeSheetStatus,
  isMsNotFoundError, chunkEmissionItems, appendEmissionLinks, mergeMoveDescription, computeEmissionPending,
} from './receiving.mjs';
import { NEW_ORDER_ACTIONS, isNewOrderRead } from './new-order-runtime.mjs';

const ACCOUNT_A = {
  ordersStore: '10000000-0000-4000-8000-000000000015',
  store: '10000000-0000-4000-8000-000000000002',
  orgLoss: '10000000-0000-4000-8000-000000000009',
  poWbAttr: '10000000-0000-4000-8000-000000000016',
  mvRecAttr: '10000000-0000-4000-8000-000000000017',
  mvWbAttr: '10000000-0000-4000-8000-000000000018',
  projDiff: '10000000-0000-4000-8000-000000000019',
};

const ACCOUNT_B = {
  ordersStore: '20000000-0000-4000-8000-000000000011',
  store: '20000000-0000-4000-8000-000000000002',
  orgLoss: '20000000-0000-4000-8000-000000000001',
  poWbAttr: '20000000-0000-4000-8000-000000000012',
  mvRecAttr: '20000000-0000-4000-8000-000000000013',
  mvWbAttr: '20000000-0000-4000-8000-000000000014',
  projDiff: '20000000-0000-4000-8000-000000000015',
};

const SAMPLE_CSV = [
  ' , , ,,,,,,,,,,,,,,,,,,Аналитик,Заполняет склад!!!,,,,,,',
  'ТТН,Срочность забора груза с ТК Демоа,Способ доставки,Прибыло в Москву,Дата прибытия на склад,номер накладной,Сколько мест,Что находится,,,,,,,,,,,,,Приоритет разбора,Статус разбора,КОЛИЧЕСТВО РАЗОБРАННЫХ МЕСТ,ФИ сотрудника разбора,СТИКЕР!!! ДЛЯ СКЛАДА,Переклейка От Закупщика,Вес,Менеджер',
  // Старая строка 2025 года — должна отсекаться при includeDone=false
  '111,,ТК Демо,26.07.2025,28.07.2025,DEMO1-250710-7,7,,,,,,,,,,,,,,1,Приступили к разбору,3,Старый,,,,,',
  // Разобранная строка 2026 — скрыта по умолчанию, видна при includeDone=true
  '222,,ТК Демо,07.12.2026,14.12.2026,DEMO1-261112-2,2,,,,,,,,,,,,,,4,Полностью разобрано,2,Мария Н(2),,,,,',
  // Актуальная Альфа (приоритет 3)
  '222,,ТК Демо,06.12.2026,14.12.2026,DEMO1-261113-4,4,,с начесом,,,,,,,,,,,,3,Приступили к разбору,2,Мария Н(2),,,,,',
  // Актуальная Альфа (приоритет 1 — должна быть первой!) + многострочная заметка
  '222,СРОЧНО,ТК Демо,06.12.2026,14.12.2026,DEMO1-261117-2,2,,,"Образец в мешке 98кг\nОТПРАВИТЬ В ОФИС",,,,,,,,,,,1,,,,,,,',
  // Актуальная Бета (DEMO2)
  '333,,ТК Демо,07.12.2026,09.12.2026,DEMO2-261113-2,2,,в вакуумных пакетах,,,,,,,,,,,,2,,,,,,,',
  // Чужой склад Карпухина (H5116) — не попадает ни в DEMO1, ни в DEMO2
  '444,,ТК Демо,08.12.2026,10.12.2026,H5116-261115-3,3,,,,,,,,,,,,,,1,,,,,,,',
].join('\n');

test('parseReceivingSheetCsv: фильтрация префиксов, сортировка приоритетов, заметки и скрытие разобранных', () => {
  const now = Date.UTC(2026, 11, 15);
  const fb = parseReceivingSheetCsv(SAMPLE_CSV, { prefix: 'DEMO1', includeDone: false, now });
  assert.equal(fb.length, 2);
  assert.equal(fb[0].waybill, 'DEMO1-261117-2');
  assert.equal(fb[0].priorityNum, 1);
  assert.equal(fb[0].placesTotal, 2);
  assert.match(fb[0].note, /Образец в мешке 98кг OTP|Образец в мешке 98кг ОТПРАВИТЬ В ОФИС/);
  assert.equal(fb[1].waybill, 'DEMO1-261113-4');
  assert.equal(fb[1].placesDone, 2);
  assert.equal(fb[1].note, 'с начесом');

  const fbAll = parseReceivingSheetCsv(SAMPLE_CSV, { prefix: 'DEMO1', includeDone: true, now });
  assert.equal(fbAll.length, 4);

  const rz = parseReceivingSheetCsv(SAMPLE_CSV, { prefix: 'DEMO2', includeDone: false, now });
  assert.equal(rz.length, 1);
  assert.equal(rz[0].waybill, 'DEMO2-261113-2');
  assert.equal(rz[0].note, 'в вакуумных пакетах');
});

test('buildWaybillReconciliation: многотюковая сверка плана, МС и локальных сканов', () => {
  const recon = buildWaybillReconciliation({
    planByGood: new Map([['g1', 100], ['g2', 50]]),
    msMovesByGood: new Map([['g1', 70], ['g2', 55]]),
    localUnsentByGood: new Map([['g1', 20], ['g3', 4]]),
    zakazyStock: new Map([['g1', 30], ['g2', 0], ['g3', 4]]),
    metaByGood: new Map([
      ['g1', { id: 'g1', type: 'variant', name: 'Брюки (M)' }],
      ['g2', { id: 'g2', type: 'variant', name: 'Брюки (L)' }],
      ['g3', { id: 'g3', type: 'variant', name: 'Пересорт (XL)' }],
    ]),
  });
  const byId = new Map(recon.rows.map((r) => [r.goodId, r]));
  assert.equal(byId.get('g1').factQty, 90);
  assert.equal(byId.get('g1').delta, -10);
  assert.equal(byId.get('g2').delta, 5);
  assert.equal(byId.get('g3').delta, 4);
  assert.equal(recon.totals.shortageTotal, 10);
  assert.equal(recon.totals.surplusTotal, 9);
});

test('HTTP-сценарий приёмки (оба МС account_a + account_b): очередь, RAM-кэш скана, чужой склад, черновики move/loss/enter и идемпотентность', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fbs-receiving-'));
  const state = join(dir, 'state');
  mkdirSync(state, { mode: 0o700 });
  const now = Date.now();
  const cutoff = new Date(now - 60_000).toISOString();
  const baselineWb = join(dir, 'baseline-wb.json');
  writeFileSync(baselineWb, JSON.stringify({
    version: 1, completeAtActivation: true, notBefore: cutoff, observedAt: cutoff, orderIds: [], supplyIds: [],
  }), { mode: 0o600 });
  const activation = join(dir, 'activation.json');
  writeFileSync(activation, JSON.stringify({
    version: 2, enabled: true, warehouseEnabled: true, activationId: 'receiving-test', notBefore: cutoff,
    accounts: [{ id: '1', platform: 'wb', knownOldWbFile: baselineWb }, { id: '2', platform: 'wb', knownOldWbFile: baselineWb }],
    actions: [...NEW_ORDER_ACTIONS],
  }), { mode: 0o600 });

  const before = { ...process.env };
  for (const k of Object.keys(process.env)) {
    if (/^(FBS_|WB_|OZON_|MS_|DATA_DIR|APP_PIN|SESSION_SECRET|RECEIVING_)/.test(k)) delete process.env[k];
  }
  Object.assign(process.env, {
    FBS_NO_DOTENV: '1',
    FBS_ACTIVATION_FILE: activation,
    FBS_ADMISSION_STATE_DIR: state,
    FBS_NEW_ORDER_NOT_BEFORE: cutoff,
    DATA_DIR: join(dir, 'data'),
    APP_PIN_LEAD: 'lead-pass',
    SESSION_SECRET: 'test-secret',
    WB_TOKEN_1: 'wb-1',
    WB_TOKEN_2: 'wb-2',
    MS_TOKEN_1: 'token-account_a',
    MS_TOKEN_2: 'token-account_b',
    MS_WRITE: '1',
    RECEIVING_SHEET_CSV_URL: 'https://sheet.mock/priorities.csv',
    RECEIVING_SHEET_WEBHOOK_URL: 'https://script.mock/receiving-sheet',
    RECEIVING_SHEET_WEBHOOK_TOKEN: 'sheet-secret-123',
  });

  const sheetState = new Map([
    ['DEMO1-261117-2', { rowNum: 3, placesTotal: 2, placesDone: 0, status: '', workers: '' }],
    ['DEMO2-261113-2', { rowNum: 6, placesTotal: 2, placesDone: 0, status: '', workers: '' }],
  ]);
  const sheetWebhookCalls = [];

  const base = 'https://api.moysklad.ru/api/remap/1.2/entity/';
  const createdDocs = { account_a: [], account_b: [] };
  let assortmentHits = { account_a: 0, account_b: 0 };
  let nextSeq = 1;
  const realFetch = globalThis.fetch;

  const catalog = {
    account_a: {
      'fb-g1': {
        id: 'fb-g1', name: 'Брюки с защипами (M, Черный)', article: 'fbbrukizaship',
        meta: { type: 'variant', href: `${base}variant/fb-g1` },
        barcodes: [{ ean13: '2046189030061' }],
        salePrices: [{ value: 329000, priceType: { name: 'Цена продажи' } }],
        buyPrice: { value: 95000 },
        characteristics: [{ name: 'Размер', value: 'M' }, { name: 'Цвет', value: 'Черный' }],
        product: {
          name: 'Брюки с защипами', article: 'fbbrukizaship', trackingType: 'LP_CLOTHES',
          country: { name: 'Россия' },
          attributes: [
            { name: 'Кол-во едениц в короб', value: 40 },
            { name: 'Состав', value: '60% хлопок, 40% полиэстер' },
            { name: 'Бренд', value: 'ACCOUNT_A' },
          ],
        },
      },
      'fb-g2': {
        id: 'fb-g2', name: 'Брюки с защипами (L, Черный)', article: 'fbbrukizaship',
        meta: { type: 'variant', href: `${base}variant/fb-g2` },
        barcodes: [{ ean13: '2046189030078' }],
        salePrices: [{ value: 329000, priceType: { name: 'Цена продажи' } }],
        buyPrice: { value: 95000 },
        product: { name: 'Брюки с защипами', article: 'fbbrukizaship', trackingType: 'LP_CLOTHES', attributes: [] },
      },
    },
    account_b: {
      'rz-only': {
        id: 'rz-only', name: 'Худи мир (M, Серый)', article: 'rzhudiplace',
        meta: { type: 'variant', href: `${base}variant/rz-only` },
        barcodes: [{ ean13: '2047147100956' }],
        salePrices: [{ value: 399000, priceType: { name: 'Цена продажи' } }],
        buyPrice: { value: 110000 },
        product: {
          name: 'Худи мир', article: 'rzhudiplace', trackingType: 'LP_CLOTHES',
          attributes: [{ name: 'Кол-во едениц в короб', value: 20 }],
        },
      },
    },
  };

  // Предсуществующий заказ поставщику по накладной DEMO1-261117-2 (план: fb-g1 = 50, fb-g2 = 10)
  // и уже проведённый прошлый тюк-перемещение на 5 шт. fb-g1 (итого по плану останется 45 и 10).
  const poData = {
    account_a: [{
      id: 'po-fb-1', name: '05.11 ЗАКАЗ ACCOUNT_A: Брюки', moment: '2026-11-05 10:00:00.000',
      waybill: 'DEMO1-261117-2',
      positions: [
        { quantity: 50, assortment: catalog.account_a['fb-g1'] },
        { quantity: 10, assortment: catalog.account_a['fb-g2'] },
      ],
    }],
    account_b: [{
      id: 'po-rz-1', name: '10.11 ЗАКАЗ ACCOUNT_B: Худи мир', moment: '2026-11-10 10:00:00.000',
      waybill: 'DEMO2-261113-2',
      positions: [{ quantity: 20, assortment: catalog.account_b['rz-only'] }],
    }],
  };

  // Прошлый тюк по накладной DEMO1-261117-2 (5 шт fb-g1 уже переехали ранее)
  createdDocs.account_a.push({
    id: 'fb-prev-move-1',
    type: 'move',
    name: '14.12.26 приемка ПрошлыйТюк',
    moment: '2026-12-14 10:00:00.000',
    applicable: true,
    sourceStore: { meta: { href: `${base}store/${ACCOUNT_A.ordersStore}` } },
    targetStore: { meta: { href: `${base}store/${ACCOUNT_A.store}` } },
    attributes: [
      { id: ACCOUNT_A.mvRecAttr, name: 'Приемка', value: true },
      { id: ACCOUNT_A.mvWbAttr, name: 'Номер накладной', value: 'DEMO1-261117-2' },
      { name: 'Сотрудник создания', value: { name: 'Мария Новикова' } },
    ],
    positions: [
      { quantity: 5, price: 329000, assortment: catalog.account_a['fb-g1'] },
    ],
  });

  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    const method = options.method ?? 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    const reply = (x, status = 200) => new Response(JSON.stringify(x), {
      status, headers: { 'content-type': 'application/json' },
    });

    if (u.href === 'https://sheet.mock/priorities.csv') {
      assert.equal(method, 'GET', 'Google Таблица должна читаться строго через GET');
      return new Response(SAMPLE_CSV, { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8' } });
    }
    if (u.href === 'https://script.mock/receiving-sheet') {
      assert.equal(method, 'POST');
      assert.equal(body.token, 'sheet-secret-123');
      sheetWebhookCalls.push(body);
      const row = sheetState.get(body.waybill);
      if (!row) return reply({ ok: false, error: `Накладная ${body.waybill} не найдена` });
      if (body.action === 'start') {
        if (row.placesDone === 0 && !row.status) row.status = 'Приступили к разбору';
      } else if (body.action === 'place') {
        const delta = Number(body.delta) || 1;
        row.placesDone += delta;
        row.status = computeSheetStatus(row.placesDone, row.placesTotal, row.status);
        row.workers = mergeWorkerCount(row.workers, body.worker, delta);
      }
      return reply({ ok: true, waybill: body.waybill, ...row });
    }

    if (u.hostname === 'print-prod.moysklad.ru') {
      const auth = options.headers?.Authorization ?? options.headers?.authorization ?? '';
      assert.equal(auth, '', 'На подписанный URL print-prod нельзя отправлять Authorization');
      return new Response(Buffer.from(`%PDF-1.4\n% ${u.pathname}\n%%EOF`), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });
    }

    if (u.hostname === 'api.moysklad.ru') {
      const auth = options.headers?.Authorization ?? options.headers?.authorization ?? '';
      const profile = auth === 'Bearer token-account_a' ? 'account_a' : auth === 'Bearer token-account_b' ? 'account_b' : null;
      assert.ok(profile, `Неверный токен МС: ${auth}`);
      const p = u.pathname.replace('/api/remap/1.2', '');
      const filter = u.searchParams.get('filter') ?? '';

      if (p === '/entity/assortment/metadata/customtemplate') {
        return reply({
          rows: [
            { id: `tpl-lamoda-${profile}`, type: 'mxtemplate', name: 'Этикетка Ламода 100х50', meta: { href: `${base}assortment/metadata/customtemplate/tpl-lamoda-${profile}`, type: 'customtemplate', mediaType: 'application/json' } },
            { id: `tpl-item-${profile}`, type: 'mxtemplate', name: 'Этикетки', meta: { href: `${base}assortment/metadata/customtemplate/tpl-item-${profile}`, type: 'customtemplate', mediaType: 'application/json' } },
            { id: `tpl-box-${profile}`, type: 'mxtemplate', name: 'На коробку 60_40_40', meta: { href: `${base}assortment/metadata/customtemplate/tpl-box-${profile}`, type: 'customtemplate', mediaType: 'application/json' } },
          ],
        });
      }
      if (p === '/context/companysettings/pricetype') {
        return reply([
          { id: `pt-${profile}-1`, name: 'Цена продажи', meta: { href: `${base}context/companysettings/pricetype/pt-${profile}-1`, type: 'pricetype', mediaType: 'application/json' } },
        ]);
      }
      const expMatch = p.match(/^\/entity\/(product|variant)\/([^/]+)\/export\/$/);
      if (expMatch && method === 'POST') {
        assert.equal(body.extension, 'pdf');
        assert.ok(body.salePrice?.priceType?.id, 'Для экспорта этикетки обязателен salePrice.priceType');
        const tplId = body.template?.meta?.href?.split('/').at(-1);
        return new Response(null, {
          status: 303,
          headers: { location: `https://print-prod.moysklad.ru/${profile}/${expMatch[1]}/${expMatch[2]}/${tplId}/n${body.count}.pdf` },
        });
      }
      if (p.startsWith('/entity/customentity/')) {
        return reply({
          rows: [
            { id: `who-${profile}-p`, name: 'Мария Новикова', meta: { href: `${base}customentity/dict/who-${profile}-p` } },
            { id: `who-${profile}-a`, name: 'Админ', meta: { href: `${base}customentity/dict/who-${profile}-a` } },
          ],
        });
      }
      if (p === `/entity/store/${ACCOUNT_A.store}/slots`) {
        return reply({ meta: { size: 2 }, rows: [{ id: 'sl-fb-rec', name: 'приемка' }, { id: 'sl-fb-def', name: 'для Брака' }] });
      }
      if (p === `/entity/store/${ACCOUNT_B.store}/slots`) {
        return reply({ meta: { size: 2 }, rows: [{ id: 'sl-rz-rec', name: 'приемка' }, { id: 'sl-rz-def', name: 'для Брака' }] });
      }
      if (p === '/report/stock/bystore/current') {
        if (profile === 'account_a') return reply([{ assortmentId: 'fb-g1', stock: 45 }, { assortmentId: 'fb-g2', stock: 10 }]);
        return reply([{ assortmentId: 'rz-only', stock: 20 }]);
      }
      if (p === '/entity/country') {
        return reply({ meta: { size: 1 }, rows: [{ id: 'ru', name: 'Россия', meta: { href: `${base}country/ru` } }] });
      }
      if (p === '/entity/product') {
        assortmentHits[profile]++;
        const seen = new Map();
        for (const g of Object.values(catalog[profile])) {
          if (g.meta?.type === 'product') seen.set(g.id, g);
          else if (g.product) {
            const pid = `prod-${g.id}`;
            seen.set(pid, { ...g.product, id: pid, meta: { type: 'product', href: `${base}product/${pid}` }, country: { meta: { href: `${base}country/ru` } } });
          }
        }
        const rows = [...seen.values()];
        return reply({ meta: { size: rows.length }, rows });
      }
      if (p === '/entity/variant') {
        const rows = Object.values(catalog[profile])
          .filter((g) => g.meta?.type === 'variant')
          .map((g) => ({ ...g, product: { meta: { href: `${base}product/prod-${g.id}` } } }));
        return reply({ meta: { size: rows.length }, rows });
      }
      if (p === '/entity/assortment') {
        assortmentHits[profile]++;
        const all = Object.values(catalog[profile]);
        let rows = all;
        const search = u.searchParams.get('search') ?? '';
        if (search) {
          const s = search.toLowerCase();
          rows = all.filter((g) => g.name.toLowerCase().includes(s) || (g.article ?? '').toLowerCase().includes(s));
        } else if (filter.includes('barcode=')) {
          const codes = new Set(filter.split(';').filter((s) => s.startsWith('barcode=')).map((s) => s.slice('barcode='.length)));
          rows = all.filter((g) => g.barcodes.some((b) => codes.has(String(Object.values(b)[0]))));
        } else if (filter.includes('id=')) {
          const ids = new Set(filter.split(';').map((s) => s.replace(/^id=/, '')));
          rows = all.filter((g) => ids.has(g.id));
        }
        return reply({ meta: { size: rows.length }, rows });
      }
      if (p === '/entity/purchaseorder') {
        const rows = poData[profile].filter((po) => !filter || filter.includes(po.waybill));
        return reply({ meta: { size: rows.length }, rows });
      }
      const poPos = p.match(/^\/entity\/purchaseorder\/([^/]+)\/positions$/);
      if (poPos) {
        const po = poData[profile].find((x) => x.id === poPos[1]);
        return reply({ meta: { size: po?.positions.length ?? 0 }, rows: po?.positions ?? [] });
      }

      const entMatch = p.match(/^\/entity\/(move|loss|enter|emissionorder)$/);
      if (entMatch) {
        const type = entMatch[1];
        if (method === 'GET') {
          let rows = createdDocs[profile].filter((d) => d.type === type);
          if (filter.startsWith('externalCode=')) {
            const code = filter.slice('externalCode='.length);
            rows = rows.filter((d) => d.externalCode === code);
          } else if (filter.includes('attributes/')) {
            const wb = filter.split('=').at(-1);
            rows = rows.filter((d) => (d.attributes ?? []).some((a) => String(a.value) === wb));
          }
          return reply({ meta: { size: rows.length }, rows });
        }
        if (method === 'POST') {
          const doc = {
            id: `${profile}-${type}-${nextSeq++}`,
            type,
            ...body,
            positions: (body.positions ?? []).map((pos) => ({
              ...pos,
              assortment: catalog[profile][pos.assortment.meta.href.split('/').at(-1)] ?? pos.assortment,
            })),
          };
          createdDocs[profile].push(doc);
          return reply(doc);
        }
      }

      const posMatch = p.match(/^\/entity\/(move|loss|enter|emissionorder)\/([^/]+)\/positions$/);
      if (posMatch) {
        const [, type, id] = posMatch;
        const doc = createdDocs[profile].find((d) => d.type === type && d.id === id);
        if (method === 'GET') return reply({ meta: { size: doc?.positions?.length ?? 0 }, rows: doc?.positions ?? [] });
        if (method === 'POST') {
          const added = body.map((pos) => ({
            ...pos,
            assortment: catalog[profile][pos.assortment.meta.href.split('/').at(-1)] ?? pos.assortment,
          }));
          doc.positions.push(...added);
          return reply(added);
        }
      }

      const singleMatch = p.match(/^\/entity\/(move|loss|enter|emissionorder)\/([^/]+)$/);
      if (singleMatch && method === 'GET') {
        const doc = createdDocs[profile].find((d) => d.type === singleMatch[1] && d.id === singleMatch[2]);
        return reply(doc ?? {}, doc ? 200 : 404);
      }
      if (singleMatch && singleMatch[1] === 'move' && method === 'PUT') {
        const doc = createdDocs[profile].find((d) => d.type === 'move' && d.id === singleMatch[2]);
        if (!doc) return reply({}, 404);
        Object.assign(doc, body);
        return reply(doc);
      }

      throw new Error(`Неожиданный запрос МС ${method} ${p} (${profile})`);
    }
    throw new Error(`Неожиданный внешний URL ${url}`);
  };

  const srv = await import(`./server.mjs?recv-test=${Date.now()}`);
  t.after(async () => {
    try { await srv.closeDb(); } catch {}
    globalThis.fetch = realFetch;
    try {
      const wr = await import('./warehouse-runtime.mjs');
      wr.closeWarehouseLedger();
    } catch {}
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    Object.assign(process.env, before);
    rmSync(dir, { recursive: true, force: true });
  });

  const call = (method, url, body, cookie = '') => new Promise((resolve, reject) => {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const req = Readable.from(raw ? [Buffer.from(raw)] : []);
    req.method = method;
    req.url = url;
    req.headers = {
      ...(cookie && { cookie }),
      ...(raw && { 'content-type': 'application/json' }),
    };
    req.socket = { remoteAddress: '127.0.0.1' };
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(code, h = {}) { this.statusCode = code; for (const [k, v] of Object.entries(h)) this.headers[k.toLowerCase()] = v; },
      end(c) {
        if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
        const text = Buffer.concat(chunks).toString('utf8');
        let jsonBody = null;
        try { jsonBody = JSON.parse(text); } catch {}
        resolve({ status: this.statusCode, headers: this.headers, text, json: jsonBody });
      },
    };
    srv.handler(req, res).catch(reject);
  });

  // 0. Без авторизации — строго JSON 401
  const unauth = await call('GET', '/receiving/queue?acc=1');
  assert.equal(unauth.status, 401);
  assert.ok(unauth.json?.error);

  // Логин админом, заводим приёмщика (роль picker, имя «Мария Новикова») и входим под ним
  const loginAdmin = await call('POST', '/login', { login: 'admin', password: 'lead-pass' });
  assert.equal(loginAdmin.status, 204);
  const adminCookie = String(loginAdmin.headers['set-cookie']).split(';')[0];

  const addPicker = await call('POST', '/users', { create: true, login: 'masha', name: 'Мария Новикова', password: 'masha-pass', role: 'picker' }, adminCookie);
  assert.ok([200, 201, 204].includes(addPicker.status), `addPicker status=${addPicker.status}`);
  const loginMasha = await call('POST', '/login', { login: 'masha', password: 'masha-pass' });
  assert.equal(loginMasha.status, 204);
  const pickerCookie = String(loginMasha.headers['set-cookie']).split(';')[0];

  // 1. Очередь Альфы (acc=1) и Беты (acc=2) из Google Таблицы
  const q1 = await call('GET', '/receiving/queue?acc=1', undefined, pickerCookie);
  assert.equal(q1.status, 200);
  assert.equal(q1.json.prefix, 'DEMO1');
  assert.equal(q1.json.queue.length, 2);
  assert.equal(q1.json.queue[0].waybill, 'DEMO1-261117-2');
  assert.equal(q1.json.unnamed, undefined);

  const q2 = await call('GET', '/receiving/queue?acc=2', undefined, pickerCookie);
  assert.equal(q2.status, 200);
  assert.equal(q2.json.prefix, 'DEMO2');
  assert.equal(q2.json.queue.length, 1);

  // 2. Открываем тюк по накладной DEMO1-261117-2 (прогрев RAM-кэша = 1 запрос и автостатус «Приступили к разбору»)
  const opened = await call('POST', '/receiving/open', {
    acc: '1', waybill: 'DEMO1-261117-2', rowNum: 3, placesTotal: 2, priority: '1', sheetNote: 'Образец в мешке 98кг',
  }, pickerCookie);
  assert.equal(opened.status, 200);
  assert.equal(opened.json.sheetWriteEnabled, true);
  assert.equal(opened.json.session.sheetStatus, 'Приступили к разбору');
  assert.equal(sheetState.get('DEMO1-261117-2').status, 'Приступили к разбору');
  const recId = opened.json.session.id;
  assert.equal(opened.json.session.targetSlot, 'приемка');
  const hitsAfterOpen = assortmentHits.account_a;
  assert.equal(hitsAfterOpen, 1);

  // 3. Потоковый скан из RAM-кэша (0 новых запросов к /entity/assortment!)
  const sc1 = await call('POST', '/receiving/scan', { id: recId, code: '2046189030061', qty: 1 }, pickerCookie);
  assert.equal(sc1.status, 200);
  assert.equal(sc1.json.last.qty, 1);
  assert.equal(sc1.json.last.boxQty, 40);
  assert.equal(assortmentHits.account_a, hitsAfterOpen, 'Штатный скан должен идти из RAM-кэша без запроса к МС');

  // +Короб (+40) через /receiving/qty и правка setQty до 47 (итого с прошлым тюком 5+47=52 при плане 50 -> излишек +2)
  const qBox = await call('POST', '/receiving/qty', { id: recId, goodId: 'fb-g1', defect: false, delta: 40 }, pickerCookie);
  assert.equal(qBox.status, 200);
  assert.equal(qBox.json.last.qty, 41);

  const qSet = await call('POST', '/receiving/qty', { id: recId, goodId: 'fb-g1', defect: false, setQty: 47, chzDone: true }, pickerCookie);
  assert.equal(qSet.status, 200);
  assert.equal(qSet.json.last.qty, 47);
  assert.equal(qSet.json.last.chzDone, true);

  // Сканирование товара, который есть ТОЛЬКО у Беты (account_b) -> 409 wrongStore
  const wrong = await call('POST', '/receiving/scan', { id: recId, code: '2047147100956' }, pickerCookie);
  assert.equal(wrong.status, 409);
  assert.equal(wrong.json.wrongStore, '2');
  assert.match(wrong.json.error, /Бета/);

  // Ручной подбор (без ШК) + 1 шт. брака fb-g2 (итого 6 шт fb-g2 при плане 10 -> недостача -4), плюс 1 ошибочный скан + undo
  const scManual = await call('POST', '/receiving/scan', { id: recId, goodId: 'fb-g2', qty: 5, manual: true }, pickerCookie);
  assert.equal(scManual.status, 200);
  const scDef = await call('POST', '/receiving/scan', { id: recId, goodId: 'fb-g2', qty: 1, defect: true }, pickerCookie);
  assert.equal(scDef.status, 200);
  const scErr = await call('POST', '/receiving/scan', { id: recId, goodId: 'fb-g2', qty: 3 }, pickerCookie);
  assert.equal(scErr.status, 200);
  const undone = await call('POST', '/receiving/undo', { id: recId }, pickerCookie);
  assert.equal(undone.status, 200);
  assert.equal(undone.json.undone.qty, 3);

  // До отправки перемещения /receiving/diffs должен блокироваться 409 (есть неотправленные сканы!)
  const earlyDiff = await call('POST', '/receiving/diffs', { acc: '1', waybill: 'DEMO1-261117-2' }, pickerCookie);
  assert.equal(earlyDiff.status, 409);

  // 4. Создаём ЧЕРНОВИК перемещения в МС (роль picker!)
  const mv1 = await call('POST', '/receiving/move', { id: recId }, pickerCookie);
  assert.equal(mv1.status, 200);
  assert.ok(mv1.json.docId);
  assert.equal(mv1.json.addedQty, 53); // 47 + 5 + 1
  const createdMove = createdDocs.account_a.find((d) => d.id === mv1.json.docId);
  assert.equal(createdMove.applicable, false, 'Перемещение приёмки обязано быть черновиком');
  assert.equal(createdMove.sourceStore.meta.href, `${base}store/${ACCOUNT_A.ordersStore}`);
  assert.equal(createdMove.targetStore.meta.href, `${base}store/${ACCOUNT_A.store}`);
  assert.equal(createdMove.organization.meta.href, `${base}organization/${ACCOUNT_A.orgLoss}`);
  assert.equal(createdMove.attributes.find((a) => a.id === ACCOUNT_A.mvRecAttr)?.value, true);
  assert.equal(createdMove.attributes.find((a) => a.id === ACCOUNT_A.mvWbAttr)?.value, 'DEMO1-261117-2');
  assert.equal(createdMove.attributes.some((a) => a.id === '90000000-0000-4000-8000-000000000001'), false, 'Постороннее поле не должна ставиться');
  // Проверяем ячейки: обычные в приемка (sl-fb-rec), брак в для Брака (sl-fb-def)
  assert.equal(createdMove.positions.filter((p) => p.targetSlot?.meta?.href.endsWith('/sl-fb-rec')).length, 2);
  assert.equal(createdMove.positions.filter((p) => p.targetSlot?.meta?.href.endsWith('/sl-fb-def')).length, 1);

  // Повторный вызов без новых сканов — идемпотентно, дубля не создаётся
  const mvCountBefore = createdDocs.account_a.filter((d) => d.type === 'move').length;
  const mvDup = await call('POST', '/receiving/move', { id: recId }, pickerCookie);
  assert.equal(mvDup.status, 200);
  assert.equal(mvDup.json.alreadySent, true);
  assert.equal(createdDocs.account_a.filter((d) => d.type === 'move').length, mvCountBefore);

  // Нельзя уменьшить ниже уже отправленного в МС
  const badShrink = await call('POST', '/receiving/qty', { id: recId, goodId: 'fb-g1', defect: false, setQty: 40 }, pickerCookie);
  assert.equal(badShrink.status, 409);

  // Досканируем +2 шт. fb-g2 -> дозапись дельты в ТОТ ЖЕ черновик (итого fb-g2 = 8 из 10 -> недостача -2)
  const scExtra = await call('POST', '/receiving/scan', { id: recId, code: '2046189030078', qty: 2 }, pickerCookie);
  assert.equal(scExtra.status, 200);
  const mvAppend = await call('POST', '/receiving/move', { id: recId }, pickerCookie);
  assert.equal(mvAppend.status, 200);
  assert.equal(mvAppend.json.docId, mv1.json.docId);
  assert.equal(mvAppend.json.addedQty, 2);
  assert.equal(createdDocs.account_a.filter((d) => d.type === 'move').length, mvCountBefore);

  // 5. Многотюковая сводка по накладной DEMO1-261117-2 и черновики расхождений (loss -2 и enter +2)
  const wbSummary = await call('GET', '/receiving/waybill?acc=1&num=DEMO1-261117-2&fresh=1', undefined, pickerCookie);
  assert.equal(wbSummary.status, 200);
  assert.equal(wbSummary.json.totals.planTotal, 60);
  assert.equal(wbSummary.json.totals.msTotal, 60); // 5 (прошлый) + 53 + 2 = 60, но fb-g1 = 52 (+2), fb-g2 = 8 (-2)!
  assert.equal(wbSummary.json.totals.shortageTotal, 2);
  assert.equal(wbSummary.json.totals.surplusTotal, 2);
  assert.ok(wbSummary.json.accName);
  assert.equal(wbSummary.json.defectTotal, 1);
  assert.equal(wbSummary.json.defects.length, 1);
  assert.equal(wbSummary.json.defects[0].goodId, 'fb-g2');
  assert.equal(wbSummary.json.defects[0].qty, 1);
  assert.equal(wbSummary.json.defects[0].acceptedQty, 8);
  assert.equal(wbSummary.json.defects[0].defectPct, 12.5);
  assert.ok(wbSummary.json.defects[0].workers.includes('Мария Новикова'));
  assert.equal(wbSummary.json.defects[0].sessions.length, 1);

  const diffs = await call('POST', '/receiving/diffs', { acc: '1', waybill: 'DEMO1-261117-2' }, pickerCookie);
  assert.equal(diffs.status, 200);
  assert.equal(diffs.json.created.length, 2);
  const lossDoc = createdDocs.account_a.find((d) => d.type === 'loss');
  const enterDoc = createdDocs.account_a.find((d) => d.type === 'enter');
  assert.ok(lossDoc && enterDoc);
  assert.equal(lossDoc.applicable, false);
  assert.equal(enterDoc.applicable, false);
  assert.equal(lossDoc.store.meta.href, `${base}store/${ACCOUNT_A.ordersStore}`);
  assert.equal(enterDoc.store.meta.href, `${base}store/${ACCOUNT_A.ordersStore}`);
  assert.equal(lossDoc.project.meta.href, `${base}project/${ACCOUNT_A.projDiff}`);
  assert.equal(enterDoc.project.meta.href, `${base}project/${ACCOUNT_A.projDiff}`);
  assert.equal(lossDoc.positions[0].quantity, 2);
  assert.equal(enterDoc.positions[0].quantity, 2);

  // Повторный вызов /receiving/diffs с тем же составом — не плодит второй документ (warehouse.sqlite возвращает сохранённый)
  const diffs2 = await call('POST', '/receiving/diffs', { acc: '1', waybill: 'DEMO1-261117-2' }, pickerCookie);
  assert.equal(diffs2.status, 200);
  assert.equal(createdDocs.account_a.filter((d) => d.type === 'loss').length, 1);
  assert.equal(createdDocs.account_a.filter((d) => d.type === 'enter').length, 1);

  // 6. Второй склад (Бета / account_b, acc=2, накладная DEMO2-261113-2)
  const openRz = await call('POST', '/receiving/open', { acc: '2', waybill: 'DEMO2-261113-2' }, pickerCookie);
  assert.equal(openRz.status, 200);
  const rzRecId = openRz.json.session.id;
  const scRz = await call('POST', '/receiving/scan', { id: rzRecId, code: '2047147100956', qty: 20 }, pickerCookie);
  assert.equal(scRz.status, 200);
  const mvRz = await call('POST', '/receiving/move', { id: rzRecId }, pickerCookie);
  assert.equal(mvRz.status, 200);
  const rzMoveDoc = createdDocs.account_b.find((d) => d.id === mvRz.json.docId);
  assert.equal(rzMoveDoc.applicable, false);
  assert.equal(rzMoveDoc.sourceStore.meta.href, `${base}store/${ACCOUNT_B.ordersStore}`);
  assert.equal(rzMoveDoc.targetStore.meta.href, `${base}store/${ACCOUNT_B.store}`);
  assert.equal(rzMoveDoc.organization.meta.href, `${base}organization/${ACCOUNT_B.orgLoss}`);
  assert.equal(rzMoveDoc.attributes.find((a) => a.id === ACCOUNT_B.mvRecAttr)?.value, true);
  assert.equal(rzMoveDoc.attributes.find((a) => a.id === ACCOUNT_B.mvWbAttr)?.value, 'DEMO2-261113-2');

  // 7. Отметка разобранных тюков в Google Таблице: +1 -> Часть разобрана, ещё +1 -> Полностью разобрано
  const sp1 = await call('POST', '/receiving/sheet-place', { id: recId, delta: 1 }, pickerCookie);
  assert.equal(sp1.status, 200);
  assert.equal(sp1.json.sheet.placesDone, 1);
  assert.equal(sp1.json.sheet.status, 'Часть разобрана');
  assert.equal(sp1.json.sheet.workers, 'Мария Н(1)');
  assert.equal(sp1.json.session.sheetPlacesMarked, 1);

  const sp2 = await call('POST', '/receiving/sheet-place', { id: recId, delta: 1 }, pickerCookie);
  assert.equal(sp2.status, 200);
  assert.equal(sp2.json.sheet.placesDone, 2);
  assert.equal(sp2.json.sheet.status, 'Полностью разобрано');
  assert.equal(sp2.json.sheet.workers, 'Мария Н(2)');
  assert.equal(sp2.json.session.sheetPlacesMarked, 2);
  assert.ok(sheetWebhookCalls.some((c) => c.action === 'place' && c.requestId === `receiving:place:${recId}:1`));
  assert.ok(sheetWebhookCalls.some((c) => c.action === 'place' && c.requestId === `receiving:place:${recId}:2`));

  // 8. Фаза 2: заказы кодов ЧЗ (entity/emissionorder) на Бете (account_b) — fb-g1 у account_a отмечен ЧЗ+, а fb-g2 (8 шт.) без ЧЗ+
  const emFb = await call('POST', '/receiving/emission', { id: recId }, pickerCookie);
  assert.equal(emFb.status, 200);
  assert.equal(emFb.json.created.length, 1);
  assert.equal(emFb.json.created[0].positionsCount, 1); // fb-g2 (7 годных шт.; 1 брак и fb-g1 ЧЗ+ исключены)
  assert.equal(emFb.json.created[0].totalQty, 7);
  assert.ok(emFb.json.created[0].docName.endsWith(' - 1'));
  const emDocFb = createdDocs.account_a.find((d) => d.type === 'emissionorder' && d.id === emFb.json.created[0].docId);
  assert.equal(emDocFb.emissionType, 'LOCAL');
  assert.equal(emDocFb.trackingType, 'LP_CLOTHES');
  assert.equal(emDocFb.applicable, undefined);
  assert.equal(emDocFb.organization.meta.href, `${base}organization/10000000-0000-4000-8000-000000000001`);
  // Ссылка на заказ ЧЗ автоматически дописана в description перемещения move
  const curMoveFb = createdDocs.account_a.find((d) => d.id === mv1.json.docId);
  assert.ok(curMoveFb.description.includes(`#emissionorder/edit?id=${emDocFb.id}`));

  // Повторный /receiving/emission — ничего лишнего не создаёт
  const emFbDup = await call('POST', '/receiving/emission', { id: recId }, pickerCookie);
  assert.equal(emFbDup.status, 200);
  assert.equal(emFbDup.json.alreadyOrdered, true);

  // Симулируем смену статуса ЧЗ -> SUZ_COMPLETED + EMISSION_PRINTED_FULLY и проверяем обновление при GET /receiving?fresh=1
  emDocFb.documentState = 'SUZ_COMPLETED';
  emDocFb.positions[0].status = 'EMISSION_PRINTED_FULLY';
  const ref1 = await call('GET', `/receiving?id=${recId}&fresh=1`, undefined, pickerCookie);
  assert.equal(ref1.status, 200);
  assert.equal(ref1.json.emissions[0].documentState, 'SUZ_COMPLETED');
  assert.equal(ref1.json.emissions[0].printedFully, true);

  // В SAMPLE_CSV строка DEMO1-261117-2 пустая (0 мест, без статуса) -> после fresh=1 сбросились 2/2 -> 0/2 и sheetPlacesMarked -> 0
  assert.equal(ref1.json.session.sheetPlacesDone, 0);
  assert.equal(ref1.json.session.sheetStatus, '');
  assert.equal(ref1.json.session.sheetPlacesMarked, 0);

  // 9. Проверка /assembly/stats (вкладки «Приёмка» и «Сводка KPI» под админом; сборщику — 403)
  const stDenied = await call('GET', '/assembly/stats', undefined, pickerCookie);
  assert.equal(stDenied.status, 403);
  const stOk = await call('GET', '/assembly/stats', undefined, adminCookie);
  assert.equal(stOk.status, 200);
  assert.equal(stOk.json.receiving.total.people, 1);
  assert.equal(stOk.json.receiving.total.qty, 75); // account_a 55 + account_b 20
  assert.equal(stOk.json.receiving.total.emissions, 1);
  assert.equal(stOk.json.receiving.total.emissionQty, 7);
  const mashaRec = stOk.json.receiving.people.find((p) => p.who === 'Мария Новикова');
  assert.ok(mashaRec && mashaRec.sessions === 2 && mashaRec.defect === 1);
  const mashaSum = stOk.json.summary.people.find((p) => p.who === 'Мария Новикова');
  assert.ok(mashaSum && mashaSum.recQty === 75 && mashaSum.wbDone === 0 && mashaSum.ozDone === 0 && mashaSum.recEmissions === 1);
  assert.equal('totalUnits' in mashaSum, false, 'сводка не складывает разные виды работ в totalUnits');

  // Проверка серверной CSV-выгрузки и RBAC на /assembly/stats.csv
  const csvDenied = await call('GET', '/assembly/stats.csv?tab=summary', undefined, pickerCookie);
  assert.equal(csvDenied.status, 403);
  const csvOk = await call('GET', '/assembly/stats.csv?tab=rec_people', undefined, adminCookie);
  assert.equal(csvOk.status, 200);
  assert.ok(String(csvOk.headers['content-type'] ?? '').includes('text/csv'));
  assert.ok(csvOk.text.startsWith('\uFEFF'), 'CSV содержит UTF-8 BOM');
  assert.ok(csvOk.text.includes('Мария Новикова'), 'CSV содержит строку сотрудника');

  // 10. Поиск по сохранённым тюкам (в т.ч. кириллица в нижнем регистре)
  const listByWho = await call('GET', `/receiving/list?acc=1&q=${encodeURIComponent('мария')}`, undefined, pickerCookie);
  assert.equal(listByWho.status, 200);
  assert.ok(listByWho.json.sessions.some((s) => s.id === recId));
  const listEmpty = await call('GET', '/receiving/list?acc=1&q=NONEXISTENT-999', undefined, pickerCookie);
  assert.equal(listEmpty.status, 200);
  assert.equal(listEmpty.json.sessions.length, 0);

  // 11. Дозаказ ЧЗ без изменения сканов/move (extra=true, «- доп 1») и с addToSession=true («- доп 2»)
  const ex1 = await call('POST', '/receiving/emission', {
    id: recId, items: [{ goodId: 'fb-g2', qty: 1 }], addToSession: false,
  }, pickerCookie);
  assert.equal(ex1.status, 200);
  assert.equal(ex1.json.extra, true);
  assert.equal(ex1.json.addedToSession, false);
  assert.equal(ex1.json.created.length, 1);
  assert.ok(ex1.json.created[0].docName.endsWith(' - доп 1'));
  assert.equal(ex1.json.totals.totalQty, 55, 'Дозаказ без addToSession не меняет принятое количество');
  assert.equal(ex1.json.totals.waitQty, 0);
  assert.equal(ex1.json.emissionPending.qty, 0);
  const ex1DocId = ex1.json.created[0].docId;
  assert.ok(createdDocs.account_a.find((d) => d.id === mv1.json.docId).description.includes(`#emissionorder/edit?id=${ex1DocId}`));

  const ex2 = await call('POST', '/receiving/emission', {
    id: recId, items: [{ goodId: 'fb-g2', qty: 1 }], addToSession: true,
  }, pickerCookie);
  assert.equal(ex2.status, 200);
  assert.equal(ex2.json.addedToSession, true);
  assert.ok(ex2.json.created[0].docName.endsWith(' - доп 2'));
  assert.equal(ex2.json.totals.totalQty, 56, 'С addToSession тюк увеличился на +1 шт.');
  assert.equal(ex2.json.totals.waitQty, 1);
  assert.equal(ex2.json.emissionPending.qty, 0);
  const ex2DocId = ex2.json.created[0].docId;

  // 12. Блокировка дозаписи в проведённое перемещение (applicable: true -> 409)
  createdDocs.account_a.find((d) => d.id === mv1.json.docId).applicable = true;
  const mvBlocked = await call('POST', '/receiving/move', { id: recId }, pickerCookie);
  assert.equal(mvBlocked.status, 409);
  assert.equal(mvBlocked.json.moveApplicable, true);
  const afterBlocked = await call('GET', `/receiving?id=${recId}`, undefined, pickerCookie);
  assert.equal(afterBlocked.json.session.moveApplicable, true);
  createdDocs.account_a.find((d) => d.id === mv1.json.docId).applicable = false;

  // Удаление тюка с живым move в МС -> 409
  const delBlocked1 = await call('POST', '/receiving/delete', { id: recId }, pickerCookie);
  assert.equal(delBlocked1.status, 409);

  // Удаляем move в МС (404) -> GET /receiving?fresh=1 сбрасывает moveDocId и sent=0, выставляет moveDeleted=true
  const mvIdx = createdDocs.account_a.findIndex((d) => d.id === mv1.json.docId);
  createdDocs.account_a.splice(mvIdx, 1);
  const afterDelMv = await call('GET', `/receiving?id=${recId}&fresh=1`, undefined, pickerCookie);
  assert.equal(afterDelMv.status, 200);
  assert.equal(afterDelMv.json.moveDeleted, true);
  assert.equal(afterDelMv.json.session.moveDocId, null);
  assert.equal(afterDelMv.json.totals.sentQty, 0);
  assert.equal(afterDelMv.json.totals.waitQty, afterDelMv.json.totals.totalQty);

  // Всё ещё нельзя удалить тюк, пока жив emissionorder
  const delBlocked2 = await call('POST', '/receiving/delete', { id: recId }, pickerCookie);
  assert.equal(delBlocked2.status, 409);

  // Пересоздаём черновик move после удаления (:v2 externalCode) и проверяем, что ссылка на живой ЧЗ сразу попала в description
  const mvRecreate = await call('POST', '/receiving/move', { id: recId }, pickerCookie);
  assert.equal(mvRecreate.status, 200);
  assert.notEqual(mvRecreate.json.docId, mv1.json.docId);
  const newMvDoc = createdDocs.account_a.find((d) => d.id === mvRecreate.json.docId);
  assert.ok(newMvDoc.externalCode.endsWith(':v2'));
  assert.ok(newMvDoc.description.includes(`#emissionorder/edit?id=${emDocFb.id}`));

  // 13. Обновление комментария (#rcDocNote) через /receiving/meta синхронизирует move.description, не затирая ссылки ЧЗ
  const meta1 = await call('POST', '/receiving/meta', { id: recId, note: '2 короба ВГХ' }, pickerCookie);
  assert.equal(meta1.status, 200);
  assert.equal(meta1.json.noteSynced, true);
  assert.ok(newMvDoc.description.startsWith('2 короба ВГХ\n'));
  assert.ok(newMvDoc.description.includes(`#emissionorder/edit?id=${emDocFb.id}`));

  const meta2 = await call('POST', '/receiving/meta', { id: recId, note: '3 короба ВГХ' }, pickerCookie);
  assert.equal(meta2.status, 200);
  assert.equal(meta2.json.noteSynced, true);
  assert.ok(newMvDoc.description.startsWith('3 короба ВГХ\n'));
  assert.equal(newMvDoc.description.includes('2 короба ВГХ'), false);
  assert.ok(newMvDoc.description.includes(`#emissionorder/edit?id=${emDocFb.id}`));

  // 14. Экспорт родных этикеток МС (Этикетки / На коробку 60_40_40) через /receiving/label-pdf (303 без Authorization)
  const sampleUuid = '11111111-1111-1111-1111-111111111111';
  const pdfItem = await call('GET', `/receiving/label-pdf?acc=1&type=variant&id=${sampleUuid}&kind=item&count=3`, undefined, pickerCookie);
  assert.equal(pdfItem.status, 200);
  assert.equal(pdfItem.headers['content-type'], 'application/pdf');
  assert.ok(pdfItem.text.startsWith('%PDF-1.4'));
  assert.ok(pdfItem.text.includes(`/account_a/variant/${sampleUuid}/tpl-item-account_a/n3.pdf`));

  const pdfBox = await call('GET', `/receiving/label-pdf?acc=2&type=product&id=${sampleUuid}&kind=box&count=1`, undefined, pickerCookie);
  assert.equal(pdfBox.status, 200);
  assert.ok(pdfBox.text.includes(`/account_b/product/${sampleUuid}/tpl-box-account_b/n1.pdf`));

  const pdfBad = await call('GET', '/receiving/label-pdf?acc=1&type=variant&id=..%2Fbad&kind=item', undefined, pickerCookie);
  assert.equal(pdfBad.status, 400);

  // Удаляем и move, и все emissionorder в МС -> теперь /receiving/delete проходит успешно
  createdDocs.account_a.splice(createdDocs.account_a.findIndex((d) => d.id === mvRecreate.json.docId), 1);
  for (const eid of [emDocFb.id, ex1DocId, ex2DocId]) {
    createdDocs.account_a.splice(createdDocs.account_a.findIndex((d) => d.id === eid), 1);
  }
  const delOk = await call('POST', '/receiving/delete', { id: recId }, pickerCookie);
  assert.equal(delOk.status, 200);
  assert.equal(delOk.json.ok, true);
  const gone = await call('GET', `/receiving?id=${recId}`, undefined, pickerCookie);
  assert.equal(gone.status, 404);
});

test('chunkEmissionItems, appendEmissionLinks, computeEmissionPending и isMsNotFoundError', () => {
  const many = Array.from({ length: 23 }, (_, i) => ({ goodId: `g${i}`, qty: i + 1 }));
  assert.deepEqual(chunkEmissionItems(many, 10).map((c) => c.length), [10, 10, 3]);
  assert.equal(appendEmissionLinks('', ['https://a/1', 'https://a/2']), 'https://a/1\nhttps://a/2');
  assert.equal(appendEmissionLinks('коммент\nhttps://a/1', ['https://a/1', 'https://a/2']), 'коммент\nhttps://a/1\nhttps://a/2');

  assert.equal(mergeMoveDescription('', { nextNote: 'ВГХ' }), 'ВГХ');
  assert.equal(mergeMoveDescription('https://a/1', { nextNote: 'ВГХ', emissionUrls: ['https://a/1'] }), 'ВГХ\nhttps://a/1');
  assert.equal(mergeMoveDescription('старый\nручная\nhttps://a/1', { prevNote: 'старый', nextNote: 'новый', emissionUrls: ['https://a/1'] }), 'новый\nручная\nhttps://a/1');
  assert.equal(mergeMoveDescription('старый\nhttps://a/1', { prevNote: 'старый', nextNote: '', emissionUrls: ['https://a/1'] }), 'https://a/1');
  assert.equal(isNewOrderRead({ kind: 'ms', path: '/entity/variant/abc-1/export/', method: 'POST' }), true);
  assert.equal(isNewOrderRead({ kind: 'ms', path: '/entity/move/abc-1/export/', method: 'POST' }), false);

  const items = [
    { goodId: 'a', goodType: 'variant', name: 'Брюки', marked: true, defect: false, qty: 10, chzDoneQty: 0 },
    { goodId: 'b', goodType: 'variant', name: 'Худи', marked: true, defect: false, qty: 5, chzDoneQty: 5 },
    { goodId: 'c', goodType: 'variant', name: 'Брак', marked: true, defect: true, qty: 3, chzDoneQty: 0 },
    { goodId: 'd', goodType: 'variant', name: 'Пакет', marked: false, defect: false, qty: 100, chzDoneQty: 0 },
  ];
  const pending1 = computeEmissionPending(items, []);
  assert.deepEqual(pending1.map((x) => [x.goodId, x.qty]), [['a', 10]]);
  const pending2 = computeEmissionPending(items, [{ items: [{ goodId: 'a', qty: 6 }] }]);
  assert.deepEqual(pending2.map((x) => [x.goodId, x.qty]), [['a', 4]]);

  assert.equal(isMsNotFoundError(new Error('МойСклад 404: Объект не найден')), true);
  assert.equal(isMsNotFoundError({ status: 410 }), true);
  assert.equal(isMsNotFoundError(new Error('МойСклад 500: Ошибка')), false);
});

test('shortWorkerName, mergeWorkerCount и computeSheetStatus соблюдают формат таблицы', () => {
  assert.equal(shortWorkerName('Мария Новикова'), 'Мария Н');
  assert.equal(shortWorkerName('Админ'), 'Админ');
  assert.equal(shortWorkerName('без имени'), '');

  assert.equal(mergeWorkerCount('', 'Мария Новикова', 1), 'Мария Н(1)');
  assert.equal(mergeWorkerCount('Мария Н(1)', 'Мария Новикова', 1), 'Мария Н(2)');
  assert.equal(mergeWorkerCount('Роман П. (2) Мария Н(2)', 'Мария Новикова', 1), 'Роман П. (2) Мария Н(3)');
  assert.equal(mergeWorkerCount('Таня(5)Настя(3)', 'Настя', 1), 'Таня(5)Настя(4)');
  assert.equal(mergeWorkerCount('Таня(5)', 'Иван Новиков', 1), 'Таня(5) Иван Н(1)');

  assert.equal(computeSheetStatus(0, 4, ''), 'Приступили к разбору');
  assert.equal(computeSheetStatus(1, 4, 'Приступили к разбору'), 'Часть разобрана');
  assert.equal(computeSheetStatus(4, 4, 'Часть разобрана'), 'Полностью разобрано');
  assert.equal(computeSheetStatus(5, 4, 'Часть разобрана'), 'Полностью разобрано');
  assert.equal(computeSheetStatus(1, 0, ''), 'Часть разобрана');
});

test('UI: drawItemBarcodeLabel рендерит товарную этикетку 58x40 с EAC, штрихкодом и таблицей реквизитов', () => {
  const html = readFileSync(new URL('./static/index.html', import.meta.url), 'utf8');
  const m = html.match(/function drawItemBarcodeLabel\([^]*?\n\}/);
  assert.ok(m, 'Функция drawItemBarcodeLabel не найдена в static/index.html');
  const drawnTexts = [];
  let drawnBars = 0;
  let canvasSize = null;
  const ctx = createContext({
    LABEL_MM: 58,
    LABEL_H_MM: 40,
    DPMM: 8,
    eanOk: (c) => /^\d{13}$/.test(c),
    eanBits: () => '10101',
    c128Bits: () => '11001',
    fitText: (_c, text) => ({ lines: [text], px: 20 }),
    drawBars: () => { drawnBars++; },
    document: {
      createElement: () => {
        const cv = {
          width: 0, height: 0,
          getContext: () => ({
            fillRect() {}, strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
            fillText(t) { drawnTexts.push(String(t)); },
          }),
          toDataURL() { canvasSize = [cv.width, cv.height]; return 'data:image/png;base64,QUFB'; },
        };
        return cv;
      },
    },
  });
  runInContext(`${m[0]}; globalThis.res = drawItemBarcodeLabel({
    name: 'Свитшот гонки (Белый, S)', code: '2047147100956', article: 'fbsvitgonki',
    country: 'Россия', brand: 'ACCOUNT_B', composition: '60% хлопок, 40% полиэстер',
  });`, ctx);
  assert.equal(ctx.res, 'QUFB');
  assert.deepEqual(canvasSize, [58 * 8, 40 * 8]);
  assert.equal(drawnBars, 1);
  assert.ok(drawnTexts.includes('EAC'));
  assert.ok(drawnTexts.includes('2 047147 100956'));
  assert.ok(drawnTexts.includes('fbsvitgonki'));
  assert.ok(drawnTexts.includes('60% хлопок, 40% полиэстер'));
  assert.equal(html.includes('id="rcLastBox"'), false, 'Кнопка +Короб должна быть удалена');
  assert.equal(html.includes('rcAddBoxLast'), false, 'Обработчик rcAddBoxLast должен быть удалён');
  assert.equal(html.includes('id="rcSaveMeta"'), false, 'Кнопка «Сохранить шапку» должна быть удалена');
  assert.equal(html.includes('id="rcChzMode"'), false, 'Галочка ЧЗ+ должна быть удалена');
  assert.equal(html.includes('id="rcLastChz"'), false, 'Кнопка ЧЗ+ в карточке должна быть удалена');
  assert.equal(html.includes('data-a="chz"'), false, 'Кнопка ЧЗ+ в таблице должна быть удалена');
  assert.ok(html.includes('id="rcSheetPlaceBtn"'), 'Кнопка отметки тюка в таблице должна присутствовать');
  assert.ok(html.includes('id="rcEmCreateBtn"'), 'Кнопка создания заказов ЧЗ должна присутствовать');
  assert.ok(html.includes('id="rcEmExtraBtn"'), 'Кнопка дозаказа ЧЗ должна присутствовать');
  assert.ok(html.includes('id="rcExtraEmDlg"'), 'Диалог дозаказа ЧЗ должен присутствовать');
  assert.ok(html.includes('id="rcSessQ"'), 'Поиск по сохранённым тюкам должен присутствовать');
  assert.ok(html.includes('id="rcDeleteBtn"'), 'Кнопка удаления тюка должна присутствовать');
  assert.ok(html.includes('data-st="receiving"'), 'Вкладка «Приёмка» в Итогах должна присутствовать');
  assert.ok(html.includes('data-st="summary"'), 'Вкладка «Сводка (KPI)» в Итогах должна присутствовать');
  assert.ok(html.includes('id="stCsvBtn"'), 'Кнопка CSV-выгрузки в Итогах должна присутствовать');
  assert.ok(html.includes('color-scheme: light !important'), 'В @media print должна сбрасываться тёмная схема для полей страницы');
  assert.ok(html.includes('max-height: calc(100vh - 0.5mm)'), 'В @media print должно быть ограничение высоты этикетки');
  assert.ok(html.includes('id="rcDefectPdfBtn"'), 'Кнопка PDF-отчёта по браку в тюке должна присутствовать');
  assert.ok(html.includes('id="rcWbDefectPdfBtn"'), 'Кнопка PDF-отчёта по браку в сводке должна присутствовать');
  assert.ok(html.includes('function rcPrintDefectReport('), 'Функция rcPrintDefectReport должна присутствовать');
  assert.ok(html.includes('function rcPrintMsLabel('), 'Функция rcPrintMsLabel должна присутствовать');
  assert.ok(html.includes('/receiving/label-pdf'), 'Маршрут /receiving/label-pdf должен использоваться');

  const dm = html.match(/function rcBuildDefectReportHtml\([^]*?\n\}/);
  assert.ok(dm, 'Функция rcBuildDefectReportHtml не найдена в static/index.html');
  const dCtx = createContext({
    esc: (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c])),
  });
  const fixedAt = new Date(2026, 11, 16, 13, 30).getTime();
  runInContext(`${dm[0]};
    globalThis.repSess = rcBuildDefectReportHtml({
      accName: 'Альфа', waybill: 'DEMO1-261117-2', sessionName: 'Тюк 1',
      note: 'Пятно <script>x</script>', createdAt: ${fixedAt}, scope: 'session',
      summary: { acceptedTotal: 100, goodTotal: 98, positionsTotal: 5, sessionsCount: 1 },
      rows: [
        { name: 'Худи "Овер" & Co', article: 'fb-01', sku: '2046189030078', qty: 2, acceptedQty: 16, workers: ['Мария Новикова'] },
        { name: 'Ноль', qty: 0 },
      ],
    });
    globalThis.repWb = rcBuildDefectReportHtml({
      accName: 'Альфа', waybill: 'DEMO1-261117-2', createdAt: ${fixedAt}, scope: 'waybill',
      summary: { planTotal: 2500, acceptedTotal: 2480, goodTotal: 2476, positionsTotal: 12, sessionsCount: 3, shortageTotal: 20, surplusTotal: 0 },
      rows: [
        { name: 'Худи', article: 'fb-01', sku: '2046189030078', qty: 3, acceptedQty: 15, workers: ['Мария Новикова'], sessions: ['Тюк 1', 'Тюк 2'] },
        { name: 'Мелкий', article: 'fb-02', sku: '2046189030079', qty: 1, acceptedQty: 2000, workers: ['Мария Новикова'] },
      ],
    });`, dCtx);
  assert.ok(dCtx.repSess.includes('Отчёт по браку — DEMO1-261117-2 (16.12.2026)'));
  assert.ok(dCtx.repSess.includes('Пятно &lt;script&gt;x&lt;/script&gt;'));
  assert.ok(dCtx.repSess.includes('Худи &quot;Овер&quot; &amp; Co'));
  assert.ok(dCtx.repSess.includes('Всего принято') && dCtx.repSess.includes('100 шт.') && dCtx.repSess.includes('98 шт.') && dCtx.repSess.includes('Общий % брака') && dCtx.repSess.includes('>2%<'));
  assert.ok(dCtx.repSess.includes('>16<') && dCtx.repSess.includes('>12,5%<'));
  assert.ok(dCtx.repSess.includes('Итого по бракованным позициям (1 поз.):') && dCtx.repSess.includes('Всего по тюку (5 поз.):'));
  assert.equal(dCtx.repSess.includes('Ноль'), false);
  assert.ok(dCtx.repWb.includes('Сводка по всей накладной'));
  assert.ok(dCtx.repWb.includes('Всего по плану') && dCtx.repWb.includes('2500 шт.') && dCtx.repWb.includes('2480 шт.') && dCtx.repWb.includes('2476 шт.'));
  assert.ok(dCtx.repWb.includes('−20 недост.') && dCtx.repWb.includes('3 тюк. · 12 поз.'));
  assert.ok(dCtx.repWb.includes('Всего по накладной (12 поз.):') && dCtx.repWb.includes('>0,2%<'));
  assert.ok(dCtx.repWb.includes('Выявил / Тюк'));
  assert.ok(dCtx.repWb.includes('>20%<') && dCtx.repWb.includes('>&lt;0,1%<'));
  assert.ok(dCtx.repWb.includes('Тюк: Тюк 1, Тюк 2'));
});
