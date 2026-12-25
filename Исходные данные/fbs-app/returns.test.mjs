import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { NEW_ORDER_ACTIONS } from './new-order-runtime.mjs';
import {
  initReturns, createReturnsController, buildDriveFolderSegments,
  detectImageMime, normalizeReturnScan, monthKeyMsk,
} from './returns.mjs';
import { buildStats, buildStatsCsv } from './stats.mjs';
import { operationalRouteBlocked } from './admission.mjs';
import { fromRuLayout } from './static/scan-code.mjs';
import { initInventory } from './inventory.mjs';
import { initReceiving } from './receiving.mjs';

const TINY_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

const stripChz = (c) => {
  if (!/^01\d{14}21/.test(c)) return c;
  const gs = c.indexOf('\u001d');
  return gs !== -1 ? c.slice(0, gs) : c.slice(0, 31);
};
const gtinOf = (ki) => (/^01(\d{14})21/.exec(ki)?.[1] ?? null);
const readableKi = (ki) => /^[\x21-\x7e]+$/.test(ki);
const slotKey = (s) => String(s ?? '').trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
const msMeta = (p) => ({ meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/${p}`, type: p.split('/')[0] } });
const msTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 23);
const barcodeFilter = (c) => `barcode=${c}`;

function makeRes() {
  let status = 200;
  let headers = {};
  const chunks = [];
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead(s, h = {}) { status = s; headers = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v])); this.headersSent = true; },
    on() { return this; },
    once() { return this; },
    emit() { return true; },
    write(c) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); return true; },
    end(c) {
      if (c !== undefined) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      this.writableEnded = true;
      resolveDone();
    },
    get status() { return status; },
    get headers() { return headers; },
    buffer() { return Buffer.concat(chunks); },
    json() { return JSON.parse(this.buffer().toString('utf8')); },
    text() { return this.buffer().toString('utf8'); },
    done,
  };
  return res;
}

function makeHarness({ hasAccountBReturnSlot = false, diskFull = false, driveHook = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fbs-ret-test-'));
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE user (login TEXT PRIMARY KEY, name TEXT, role TEXT, disabled INTEGER DEFAULT 0, hash TEXT, sid TEXT);
    CREATE TABLE done (supply TEXT, key TEXT, who TEXT, at INTEGER, lost INTEGER DEFAULT 0, bulk INTEGER DEFAULT 0, acc TEXT, login TEXT, PRIMARY KEY (supply, key));
    CREATE TABLE mark (orderId TEXT, src TEXT, supply TEXT, sku TEXT, gtin TEXT, ki TEXT UNIQUE, scan TEXT, stickerA TEXT, stickerB TEXT, stickerBarcode TEXT, who TEXT, at INTEGER, wbAt INTEGER, acc TEXT, login TEXT, PRIMARY KEY (src, orderId));
    CREATE TABLE closed_supply (key TEXT PRIMARY KEY, at INTEGER);
    CREATE TABLE supply_meta (src TEXT NOT NULL, supply TEXT NOT NULL, acc TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', done INTEGER, updatedAt INTEGER NOT NULL, PRIMARY KEY (src, supply));
    CREATE TABLE mark_history (id INTEGER PRIMARY KEY, src TEXT, orderId TEXT, supply TEXT, ki TEXT, scan TEXT, who TEXT, at INTEGER, wbAt INTEGER, replacedAt INTEGER, replacedBy TEXT);
    CREATE TABLE spread (id INTEGER PRIMARY KEY, src TEXT, dst TEXT, acc TEXT, store TEXT, goodId TEXT, goodType TEXT, sku TEXT, name TEXT, marked INTEGER, ki TEXT, scan TEXT, qty INTEGER DEFAULT 1, sent INTEGER DEFAULT 0, extra INTEGER DEFAULT 0, srcSlot TEXT, login TEXT, who TEXT, at INTEGER, docId TEXT, docAt INTEGER, task INTEGER);
    CREATE TABLE mv_task (id INTEGER PRIMARY KEY, goodId TEXT, goodType TEXT, sku TEXT, name TEXT, marked INTEGER, dst TEXT, qty INTEGER, login TEXT, who TEXT, at INTEGER, closedAt INTEGER, goods_json TEXT);
    CREATE TABLE slot_work (key TEXT PRIMARY KEY, scope TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, at INTEGER);
    CREATE TABLE oz_ship (posting TEXT PRIMARY KEY, supply TEXT, at INTEGER, items TEXT, result TEXT, err TEXT, demandAt INTEGER, shipmentDate TEXT, printedAt INTEGER, printedBy TEXT);
    CREATE TABLE oz_batch_code (batchId TEXT, acc TEXT, posting TEXT, ki TEXT);
  `);
  initInventory(db);
  initReceiving(db);
  initReturns(db);
  db.prepare("INSERT INTO user (login, name, role) VALUES ('anna','Анна Петрова','picker'),('lead','Старший Демо','lead')").run();

  const refs = {
    1: {
      profile: '1',
      org: 'org-mast',
      orgLoss: 'org-demo',
      store: 'store-alpha',
      who: { enter: { attr: 'attr-e1', dict: 'd1' }, move: { attr: 'attr-m1', dict: 'd1' } },
      returns: {
        returnSlot: 'Для возвратов',
        defectSlot: 'для Брака',
        avitoStore: 'store-avito-1',
        projectReturn: 'proj-ret-1',
        projectDefect: 'proj-def-1',
        projectAvito: 'proj-av-1',
      },
    },
    2: {
      profile: '2',
      org: 'org-krys',
      orgLoss: 'org-krys',
      store: 'store-beta',
      who: { enter: { attr: 'attr-e2', dict: 'd2' }, move: { attr: 'attr-m2', dict: 'd2' } },
      returns: {
        returnSlot: 'Для возвратов',
        defectSlot: 'для Брака',
        avitoStore: 'store-avito-2',
        projectReturn: 'proj-ret-2',
        projectDefect: 'proj-def-2',
        projectAvito: 'proj-av-2',
      },
    },
  };

  const goods = {
    1: [
      { id: 'var-1', meta: { type: 'variant' }, name: 'Худи Чёрное (L)', article: 'HD-01', barcodes: [{ ean13: '4600000000017' }], trackingType: 'LP_CLOTHES', buyPrice: { value: 120000 }, attributes: [{ name: 'Бренд', value: 'ACCOUNT_A' }] },
      { id: 'var-2', meta: { type: 'variant' }, name: 'Футболка Белая (M)', article: 'TS-02', barcodes: [{ ean13: '4600000000024' }], trackingType: 'LP_CLOTHES', buyPrice: { value: 50000 }, product: { pathName: 'ACCOUNT_B/Футболки' } },
      { id: 'prod-3', meta: { type: 'product' }, name: 'Носки (без ЧЗ)', article: 'SK-03', barcodes: [{ ean13: '4600000000031' }], trackingType: 'NOT_TRACKED', buyPrice: { value: 10000 }, attributes: [{ name: 'Бренд', value: { name: 'ACCOUNT_A' } }] },
    ],
    2: [
      { id: 'var-k1', meta: { type: 'variant' }, name: 'Брюки AccountB (S)', article: 'RZ-01', barcodes: [{ ean13: '4600000000093' }], trackingType: 'LP_CLOTHES', buyPrice: { value: 90000 }, attributes: [{ name: 'Бренд', value: 'ACCOUNT_B' }] },
    ],
  };

  let curAcc = '1';
  let seq = 1;
  const msCalls = [];
  const createdDocs = new Map();
  let fakeNow = Date.parse('2026-12-16T14:00:00Z'); // 17:00 МСК

  const ms = async (path, body) => {
    msCalls.push({ acc: curAcc, path, body });
    if (body && (path === '/entity/enter' || path === '/entity/move' || path === '/entity/emissionorder')) {
      const id = `doc-${seq++}`;
      const doc = { id, name: body.name, documentState: path === '/entity/emissionorder' ? 'CREATED' : undefined, deleted: false };
      createdDocs.set(id, { path, body, doc });
      return doc;
    }
    const mGet = /^\/entity\/(enter|move|emissionorder)\/([^/?]+)$/.exec(path);
    if (mGet) {
      const rec = createdDocs.get(mGet[2]);
      if (!rec) throw Object.assign(new Error('Not found'), { status: 404 });
      return rec.doc;
    }
    if (path.startsWith('/entity/assortment')) {
      const sp = new URL(path, 'http://x').searchParams;
      const filter = sp.get('filter') || '';
      const search = (sp.get('search') || '').toLowerCase();
      const list = goods[curAcc] || [];
      if (filter.includes('barcode=')) {
        const codes = new Set(filter.split(';').filter((s) => s.startsWith('barcode=')).map((s) => s.slice(8)));
        return { rows: list.filter((g) => g.barcodes.some((b) => codes.has(String(Object.values(b)[0])))) };
      }
      if (search) return { rows: list.filter((g) => `${g.name} ${g.article}`.toLowerCase().includes(search)) };
      return { rows: list };
    }
    throw new Error(`Unexpected MS call: ${path}`);
  };

  let curMe = { login: 'anna', name: 'Анна Петрова', role: 'picker' };
  const ctrl = createReturnsController({
    getDb: async () => db,
    getDataDir: () => dir,
    ms,
    msRef: (a) => refs[a],
    msStores: () => [{ acc: '1', accName: 'Альфа', store: 'store-alpha' }, { acc: '2', accName: 'Бета', store: 'store-beta' }],
    runMsAcc: async (a, fn) => { const prev = curAcc; curAcc = a; try { return await fn(); } finally { curAcc = prev; } },
    docWhoFor: async (a, entity, who) => ({ required: true, attr: { meta: { id: refs[a].who[entity].attr }, value: { name: who } } }),
    storeSlots: async (storeId) => {
      if (storeId === 'store-alpha') return [{ id: 'sl-ret-1', name: 'Для возвратов' }, { id: 'sl-def-1', name: 'для Брака' }];
      if (storeId === 'store-beta') return hasAccountBReturnSlot ? [{ id: 'sl-ret-2', name: 'Для возвратов' }, { id: 'sl-def-2', name: 'для Брака' }] : [{ id: 'sl-def-2', name: 'для Брака' }];
      return [];
    },
    msMeta,
    msTime,
    withWarehouseWriteIntent: async (_ext, fn) => fn(),
    meName: () => curMe.name,
    isLead: (r) => r === 'lead' || r === 'admin',
    barcodeFilter,
    fromRuLayout,
    stripChz,
    gtinOf,
    readableKi,
    slotKey,
    readBody: async (req) => Buffer.from(req._body || ''),
    json: (res, status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); },
    postDriveWebhook: driveHook || (async () => ({ ok: true, fileId: 'df-1', fileUrl: 'https://drive/f/1', monthFolderId: 'mf-1', dayFolderId: 'dayf-1', cardFolderId: 'cf-1', cardFolderUrl: 'https://drive/d/1' })),
    checkDisk: () => { if (diskFull) throw Object.assign(new Error('На диске меньше 10%'), { status: 507 }); },
    nowFn: () => fakeNow,
  });

  async function call(method, url, body = null, user = curMe) {
    const prevMe = curMe;
    curMe = user;
    const u = new URL(url, 'http://x');
    const req = { method, url, _body: body ? JSON.stringify(body) : '', [Symbol.asyncIterator]: () => Readable.from([body ? JSON.stringify(body) : ''])[Symbol.asyncIterator]() };
    const res = makeRes();
    try {
      await ctrl.handle(req, res, u.pathname, u.searchParams, user, user.role);
    } catch (e) {
      res.writeHead(e.status ?? 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    } finally {
      curMe = prevMe;
    }
    return res;
  }

  return {
    dir, db, ctrl, msCalls, createdDocs, call,
    setNow: (v) => { fakeNow = v; },
    cleanup: () => { ctrl.stopWorker(); db.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('Возвраты: утилиты путей Google Диска (ММ-ГГГГ / дата / ШК), magic bytes и парсинг ЧЗ', () => {
  assert.equal(monthKeyMsk('2026-12-16'), '12-2026');
  const segs = buildDriveFolderSegments(
    { id: 42, verdict: 'defect', categoryName: 'Пятно / грязь', barcode: '4600000000017', article: 'HD:01', createdAt: Date.parse('2026-12-16T14:05:00Z') },
    { day: '2026-12-16' },
  );
  assert.equal(segs.month, '12-2026');
  assert.equal(segs.day, '2026-12-16');
  assert.equal(segs.card, '4600000000017');
  assert.equal(segs.cardPathKey, '12-2026/2026-12-16/4600000000017');

  assert.equal(detectImageMime(TINY_JPEG)?.mime, 'image/jpeg');
  assert.equal(detectImageMime(Buffer.from('<svg></svg>1234')), null);

  const dm = '0104600000000017215AbCdEf123456\u001d91EE06\u001d92abcdef';
  const parsed = normalizeReturnScan(dm, { fromRuLayout, stripChz, gtinOf, readableKi });
  assert.equal(parsed.kind, 'chz');
  assert.equal(parsed.cis, '0104600000000017215AbCdEf123456');
  assert.equal(parsed.rawCode, dm);
  assert.equal(parsed.gtin, '04600000000017');

  assert.equal(operationalRouteBlocked('/returns/list'), true);
  assert.equal(operationalRouteBlocked('/returns/photo'), true);
});

test('Возвраты: полный цикл МС (скан ЧЗ/ШК → enter → осмотр → фото → move брак/авито → emission → export КМ → Итоги)', async () => {
  const prevUrl = process.env.RETURNS_DRIVE_WEBHOOK_URL;
  process.env.RETURNS_DRIVE_WEBHOOK_URL = 'https://script.google.com/macros/s/test/exec';
  const uploads = [];
  const h = makeHarness({
    driveHook: async (_url, payload) => {
      uploads.push(payload);
      return {
        ok: true,
        fileId: `df-${uploads.length}`,
        fileUrl: `https://drive.google.com/file/d/df-${uploads.length}`,
        monthFolderId: 'mf-12-2026',
        dayFolderId: 'df-2026-12-16',
        cardFolderId: payload.cardFolderId || `cf-${payload.cardFolder}`,
        cardFolderUrl: `https://drive.google.com/drive/folders/cf-${uploads.length}`,
      };
    },
  });
  try {
    // 1. Подраздел АМБ пока закрыт, а старый справочник категорий отключён (404)
    assert.equal((await h.call('POST', '/returns/categories', { action: 'create', name: 'Тест' })).status, 404);
    assert.equal((await h.call('POST', '/returns/open', { section: 'amb', acc: '1', source: 'wb' })).status, 400);

    // 2. Создаём партию
    const opened = (await h.call('POST', '/returns/open', { section: 'mp', acc: '1', source: 'wb' })).json();
    const sid = opened.session.id;
    assert.equal(opened.session.name, '16.12 возврат WB');

    // 3. Сканируем 4 позиции: ЧЗ (годный), ШК маркированного (годный → без ЧЗ → emission), ШК (брак), ШК (уценка)
    const dm1 = '0104600000000017215AbCdEf123456\u001d91EE06\u001d92tail';
    const s1 = (await h.call('POST', '/returns/scan', { id: sid, code: dm1 })).json();
    assert.equal(s1.added.hasChz, true);
    assert.equal(s1.added.rawCode, dm1);
    assert.equal(s1.added.brand, 'ACCOUNT_A');
    // Дубль ЧЗ -> 409
    assert.equal((await h.call('POST', '/returns/scan', { id: sid, code: dm1 })).status, 409);

    // Чужой склад -> 409
    assert.equal((await h.call('POST', '/returns/scan', { id: sid, code: '4600000000093' })).status, 409);

    const s2 = (await h.call('POST', '/returns/scan', { id: sid, code: '4600000000024' })).json();
    assert.equal(s2.added.hasChz, false);
    assert.equal(s2.added.chzDamaged, true);
    assert.equal(s2.added.brand, 'ACCOUNT_B');

    const s3 = (await h.call('POST', '/returns/scan', { id: sid, code: '4600000000017' })).json();
    const s4 = (await h.call('POST', '/returns/scan', { id: sid, code: '4600000000031' })).json();
    assert.equal(s4.added.marked, false);

    // 4. Перемещение до оприходования запрещено (409); свободный текст причины сохраняется в categoryName
    const vDef = (await h.call('POST', '/returns/verdict', { id: sid, itemId: s3.added.id, verdict: 'defect', categoryName: '  Стрелка на ткани / дырка  ' })).json();
    assert.equal(vDef.items.find((x) => x.id === s3.added.id).categoryName, 'Стрелка на ткани / дырка');
    assert.equal((await h.call('POST', '/returns/move', { id: sid, kind: 'defect' })).status, 409);

    // 6. Оприходование (черновик applicable: false, ячейка «Для возвратов», orgLoss, проект «Возвраты»)
    const ent = (await h.call('POST', '/returns/enter', { id: sid })).json();
    assert.equal(ent.created.itemsCount, 4);
    const enterCall = h.msCalls.find((c) => c.path === '/entity/enter');
    assert.equal(enterCall.body.applicable, false);
    assert.match(enterCall.body.organization.meta.href, /org-demo$/);
    assert.match(enterCall.body.project.meta.href, /proj-ret-1$/);
    assert.ok(enterCall.body.positions.every((p) => p.slot.meta.href.endsWith('/sl-ret-1')));

    // 7. Перемещение брака без фото запрещено (400)
    assert.equal((await h.call('POST', '/returns/move', { id: sid, kind: 'defect' })).status, 400);

    // 8. Невалидный файл (SVG) отклоняется (400)
    const badPh = await h.call('POST', '/returns/photo', { id: sid, itemId: s3.added.id, data: Buffer.from('<svg xmlns="x"></svg>').toString('base64') });
    assert.equal(badPh.status, 400);

    // 9. Загружаем оба обязательных фото (main + detail) для брака (с идемпотентностью) и уценки
    const b64 = TINY_JPEG.toString('base64');
    const p1 = (await h.call('POST', '/returns/photo', { id: sid, itemId: s3.added.id, role: 'main', data: b64, thumb: b64, idempotencyKey: 'k-1' })).json();
    const p1Dup = (await h.call('POST', '/returns/photo', { id: sid, itemId: s3.added.id, role: 'main', data: b64, idempotencyKey: 'k-1' })).json();
    assert.equal(p1Dup.duplicate, true);
    assert.equal(p1Dup.photo.id, p1.photo.id);
    assert.equal(p1.photo.role, 'main');

    // С одним только main (без detail) перемещение всё ещё запрещено (400)
    const mvMissingDetail = await h.call('POST', '/returns/move', { id: sid, kind: 'defect' });
    assert.equal(mvMissingDetail.status, 400);
    assert.match(mvMissingDetail.json().error, /детали/i);

    const p1Det = (await h.call('POST', '/returns/photo', { id: sid, itemId: s3.added.id, role: 'detail', data: b64, thumb: b64 })).json();
    assert.equal(p1Det.photo.role, 'detail');

    // Отдача фото со стримом и заголовками безопасности
    const getPh = await h.call('GET', `/returns/photo?id=${p1.photo.id}`);
    await getPh.done;
    assert.equal(getPh.status, 200);
    assert.equal(getPh.headers['x-content-type-options'], 'nosniff');
    assert.equal(getPh.headers['content-type'], 'image/jpeg');

    // Прогон очереди Google Диска: папка строго по ШК + info_id<N>.txt
    await h.ctrl.drainDriveQueue();
    assert.equal(uploads.length, 2);
    assert.equal(uploads[0].monthFolder, '12-2026');
    assert.equal(uploads[0].dayFolder, '2026-12-16');
    assert.equal(uploads[0].cardFolder, '4600000000017');
    assert.equal(uploads[0].infoFileName, `info_id${s3.added.id}.txt`);
    assert.match(uploads[0].infoText, /Примечание \/ причина: Стрелка на ткани \/ дырка/);
    assert.match(uploads[0].infoText, /Бренд: ACCOUNT_A/);

    await h.call('POST', '/returns/verdict', { id: sid, itemId: s4.added.id, verdict: 'markdown', categoryName: 'помята коробка' });
    await h.call('POST', '/returns/photo', { id: sid, itemId: s4.added.id, role: 'main', data: b64, thumb: b64 });
    await h.call('POST', '/returns/photo', { id: sid, itemId: s4.added.id, role: 'detail', data: b64, thumb: b64 });

    // 10. Перемещения: брак -> для Брака, уценка -> Брак Авито (оба черновики, примечание в description!)
    const mvDef = (await h.call('POST', '/returns/move', { id: sid, kind: 'defect' })).json();
    assert.equal(mvDef.created.itemsCount, 1);
    const mvDefCall = h.msCalls.filter((c) => c.path === '/entity/move')[0];
    assert.equal(mvDefCall.body.applicable, false);
    assert.match(mvDefCall.body.targetStore.meta.href, /store-alpha$/);
    assert.match(mvDefCall.body.positions[0].sourceSlot.meta.href, /sl-ret-1$/);
    assert.match(mvDefCall.body.positions[0].targetSlot.meta.href, /sl-def-1$/);
    assert.match(mvDefCall.body.project.meta.href, /proj-def-1$/);
    assert.match(mvDefCall.body.description, /Стрелка на ткани \/ дырка/);
    assert.match(mvDefCall.body.description, /4600000000017/);
    assert.match(mvDefCall.body.description, /https:\/\/drive\.google\.com/);

    const mvMkd = (await h.call('POST', '/returns/move', { id: sid, kind: 'markdown' })).json();
    assert.equal(mvMkd.created.itemsCount, 1);
    const mvMkdCall = h.msCalls.filter((c) => c.path === '/entity/move')[1];
    assert.equal(mvMkdCall.body.applicable, false);
    assert.match(mvMkdCall.body.targetStore.meta.href, /store-avito-1$/);
    assert.equal(mvMkdCall.body.positions[0].targetSlot, undefined);
    assert.match(mvMkdCall.body.project.meta.href, /proj-av-1$/);
    assert.match(mvMkdCall.body.description, /помята коробка/);

    // 11. Годные: s1 (с ЧЗ) -> экспорт КМ с именем ИП + отметка; s2 (без ЧЗ) -> emissionorder; примечание у годного сохраняется
    await h.call('POST', '/returns/verdict', { id: sid, itemId: s1.added.id, verdict: 'ok', categoryName: 'проверено, всё ок' });
    await h.call('POST', '/returns/verdict', { id: sid, itemId: s2.added.id, verdict: 'ok' });

    const exp = await h.call('GET', `/returns/export-cis?id=${sid}&format=txt&mode=cis`);
    assert.equal(exp.text().trim(), '0104600000000017215AbCdEf123456');
    assert.match(exp.headers['content-disposition'], /returns-mastyugina-/);
    const expRaw = await h.call('GET', `/returns/export-cis?id=${sid}&format=txt&mode=raw`);
    assert.equal(expRaw.text().trim(), dm1);

    const marked = (await h.call('POST', '/returns/mark-enrolled', { id: sid })).json();
    assert.equal(marked.counts.enrollReady, 0);
    assert.equal(marked.counts.enrollDone, 1);

    const em = (await h.call('POST', '/returns/emission', { id: sid })).json();
    assert.equal(em.created.length, 1);
    const emCall = h.msCalls.find((c) => c.path === '/entity/emissionorder');
    assert.equal(emCall.body.applicable, undefined);
    assert.equal(emCall.body.emissionType, 'LOCAL');
    assert.equal(emCall.body.trackingType, 'LP_CLOTHES');
    assert.match(emCall.body.organization.meta.href, /org-mast$/);

    // 12. Удалить партию с живыми документами нельзя (409)
    assert.equal((await h.call('POST', '/returns/delete', { id: sid })).status, 409);

    // 13. Синхронизация удалённого в МС документа
    h.createdDocs.delete(em.created[0].id);
    const refreshed = (await h.call('GET', `/returns?id=${sid}&fresh=1`)).json();
    assert.equal(refreshed.counts.emissionPending, 1);

    // 14. Автоочистка оригинала через 15 дней (превью остаётся, оригинал -> 410)
    const phRow = h.db.prepare('SELECT relPath, thumbPath FROM return_photo WHERE id = ?').get(p1.photo.id);
    assert.equal(existsSync(join(h.dir, 'returns', phRow.relPath)), true);
    h.setNow(Date.parse('2026-12-31T14:00:00Z'));
    assert.equal(h.ctrl.runCleanup(h.db), 2);
    assert.equal(existsSync(join(h.dir, 'returns', phRow.relPath)), false);
    assert.equal(existsSync(join(h.dir, 'returns', phRow.thumbPath)), true);
    assert.equal((await h.call('GET', `/returns/photo?id=${p1.photo.id}`)).status, 410);
    const getThumb = await h.call('GET', `/returns/photo?id=${p1.photo.id}&thumb=1`);
    await getThumb.done;
    assert.equal(getThumb.status, 200);

    // 15. Отчёт и поиск фото (/returns/report и /returns/report-csv)
    const repAll = (await h.call('GET', '/returns/report?from=2026-12-16&to=2026-12-16&verdict=defects')).json();
    assert.equal(repAll.total.items, 2);
    assert.equal(repAll.total.photos, 4);
    assert.equal(repAll.brands.find((b) => b.brand === 'ACCOUNT_A').total, 2);
    assert.equal(repAll.goods.length, 2);
    const repFind = (await h.call('GET', '/returns/report?q=стрелка&verdict=all')).json();
    assert.equal(repFind.items.length, 1);
    assert.equal(repFind.items[0].barcode, '4600000000017');
    assert.equal(repFind.items[0].photos.length, 2);
    const repCsv = await h.call('GET', '/returns/report-csv?from=2026-12-16&to=2026-12-16&tab=items');
    assert.match(repCsv.text(), /Папка на Google Диске/);
    assert.match(repCsv.text(), /ACCOUNT_A/);
    const repBrandsCsv = await h.call('GET', '/returns/report-csv?from=2026-12-16&to=2026-12-16&tab=brands');
    assert.match(repBrandsCsv.text(), /"Бренд";"Всего";"Брак";"Уценка";"Годные";"Фото"/);

    // 16. Интеграция с «Итогами» (stats.mjs) и CSV (включая бренды и товары)
    const st = await buildStats(h.db, {
      from: Date.parse('2026-12-16T00:00:00+03:00'),
      to: Date.parse('2026-12-16T23:59:59+03:00'),
      fromDay: '2026-12-16',
      toDay: '2026-12-16',
    });
    assert.equal(st.returns.total.scanned, 4);
    assert.equal(st.returns.total.chz, 1);
    assert.equal(st.returns.total.noChz, 3);
    assert.equal(st.returns.total.chzDamaged, 2);
    assert.equal(st.returns.total.docs, 3);
    assert.equal(st.returns.total.ok, 2);
    assert.equal(st.returns.total.defect, 1);
    assert.equal(st.returns.total.markdown, 1);
    assert.equal(st.returns.total.photos, 4);
    assert.equal(st.returns.total.enrolled, 1);
    assert.equal(st.returns.categories.length, 2);
    assert.equal(st.returns.brands.length, 2);
    assert.equal(st.returns.goods.length, 3);
    assert.equal(st.summary.total.retScanned, 4);
    assert.equal(st.summary.people[0].retPhotos, 4);
    const csv = buildStatsCsv(st, { tab: 'ret_people' });
    assert.match(csv.content, /Анна Петрова/);
    const catCsv = buildStatsCsv(st, { tab: 'ret_cats' });
    assert.match(catCsv.content, /"Причина";"Всего";"Брак";"Уценка"/);
    assert.match(catCsv.content, /"Стрелка на ткани \/ дырка"/);
    const brCsv = buildStatsCsv(st, { tab: 'ret_brands' });
    assert.match(brCsv.content, /"ACCOUNT_A";"3";"1";"1";"1"/);
    const gdCsv = buildStatsCsv(st, { tab: 'ret_goods' });
    assert.match(gdCsv.content, /Худи Чёрное/);
    const sumCsv = buildStatsCsv(st, { tab: 'summary' });
    assert.match(sumCsv.content, /Возвраты скан/);
  } finally {
    if (prevUrl === undefined) delete process.env.RETURNS_DRIVE_WEBHOOK_URL;
    else process.env.RETURNS_DRIVE_WEBHOOK_URL = prevUrl;
    h.cleanup();
  }
});

test('Возвраты: понятный 409 если в account_b нет ячейки «Для возвратов» и 507 при нехватке диска', async () => {
  const h = makeHarness({ hasAccountBReturnSlot: false, diskFull: true });
  try {
    const opened = (await h.call('POST', '/returns/open', { section: 'mp', acc: '2', source: 'oz' })).json();
    const s = (await h.call('POST', '/returns/scan', { id: opened.session.id, code: '4600000000093' })).json();
    const ent = await h.call('POST', '/returns/enter', { id: opened.session.id });
    assert.equal(ent.status, 409);
    assert.match(ent.json().error, /Для возвратов/);

    const ph = await h.call('POST', '/returns/photo', { id: opened.session.id, itemId: s.added.id, data: TINY_JPEG.toString('base64') });
    assert.equal(ph.status, 507);
  } finally {
    h.cleanup();
  }
});

test('HTTP-сценарий возвратов через реальный server.mjs + warehouse-runtime.mjs (GET/POST meta, GTIN-14→EAN-13, лимит 1.5 МБ, 401 JSON, enter/move/emission, stats)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fbs-ret-http-'));
  const state = join(dir, 'state');
  mkdirSync(state, { mode: 0o700 });
  const cutoff = new Date(Date.now() - 60_000).toISOString();
  const baselineWb = join(dir, 'baseline-wb.json');
  writeFileSync(baselineWb, JSON.stringify({
    version: 1, completeAtActivation: true, notBefore: cutoff, observedAt: cutoff, orderIds: [], supplyIds: [],
  }), { mode: 0o600 });
  const activation = join(dir, 'activation.json');
  writeFileSync(activation, JSON.stringify({
    version: 2, enabled: true, warehouseEnabled: true, activationId: 'returns-http-test', notBefore: cutoff,
    accounts: [{ id: '1', platform: 'wb', knownOldWbFile: baselineWb }, { id: '2', platform: 'wb', knownOldWbFile: baselineWb }],
    actions: [...NEW_ORDER_ACTIONS],
  }), { mode: 0o600 });

  const before = { ...process.env };
  for (const k of Object.keys(process.env)) {
    if (/^(FBS_|WB_|OZON_|MS_|DATA_DIR|APP_PIN|SESSION_SECRET|RECEIVING_|RETURNS_)/.test(k)) delete process.env[k];
  }
  Object.assign(process.env, {
    FBS_NO_DOTENV: '1',
    FBS_ACTIVATION_FILE: activation,
    FBS_ADMISSION_STATE_DIR: state,
    FBS_NEW_ORDER_NOT_BEFORE: cutoff,
    DATA_DIR: join(dir, 'data'),
    APP_PIN_LEAD: 'lead-pass',
    SESSION_SECRET: 'ret-http-secret-32chars-minimum!',
    WB_TOKEN_1: 'wb-1',
    WB_TOKEN_2: 'wb-2',
    MS_TOKEN_1: 'tok-fb',
    MS_TOKEN_2: 'tok-rz',
    MS_WRITE: '1',
  });

  const base = 'https://api.moysklad.ru/api/remap/1.2/entity/';
  const ACCOUNT_A_STORE = '10000000-0000-4000-8000-000000000002';
  const goods = {
    'fb-1': { id: 'fb-1', name: 'Худи (L)', article: 'HD1', meta: { type: 'variant', href: `${base}variant/fb-1` }, barcodes: [{ ean13: '4600000000017' }], buyPrice: { value: 100000 }, product: { trackingType: 'LP_CLOTHES' } },
    'fb-2': { id: 'fb-2', name: 'Футболка (M)', article: 'TS2', meta: { type: 'variant', href: `${base}variant/fb-2` }, barcodes: [{ ean13: '4600000000024' }], buyPrice: { value: 50000 }, product: { trackingType: 'LP_CLOTHES' } },
  };
  const docs = [];
  let seq = 1;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    const method = options.method ?? 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    const reply = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { 'content-type': 'application/json' } });
    if (u.hostname !== 'api.moysklad.ru') { console.error('UNEXPECTED HOST', url); return reply({ error: `Unexpected ${url}` }, 400); }
    const p = u.pathname.replace('/api/remap/1.2', '');
    const filter = u.searchParams.get('filter') ?? '';
    if (p.startsWith('/entity/customentity/')) return reply({ rows: [{ id: 'w1', name: 'Админ', meta: { href: `${base}customentity/d/w1` } }] });
    if (p === `/entity/store/${ACCOUNT_A_STORE}/slots`) return reply({ meta: { size: 2 }, rows: [{ id: 's-ret', name: 'Для возвратов' }, { id: 's-def', name: 'для Брака' }] });
    if (p === '/entity/assortment') {
      const codes = new Set(filter.split(';').filter((s) => s.startsWith('barcode=')).map((s) => s.slice(8)));
      return reply({ rows: Object.values(goods).filter((g) => g.barcodes.some((b) => codes.has(String(Object.values(b)[0])))) });
    }
    const em = /^\/entity\/(move|enter|emissionorder)$/.exec(p);
    if (em) {
      if (method === 'GET') {
        const ec = filter.startsWith('externalCode=') ? filter.slice(13) : '';
        return reply({ rows: docs.filter((d) => d.type === em[1] && (!ec || d.externalCode === ec)) });
      }
      if (method === 'POST') {
        const doc = {
          id: `d-${seq++}`, type: em[1], ...body,
          ...(em[1] === 'emissionorder' ? { documentState: 'CREATED' } : {}),
          positions: (body.positions ?? []).map((pos) => ({ ...pos, assortment: goods[pos.assortment.meta.href.split('/').at(-1)] ?? pos.assortment })),
        };
        docs.push(doc);
        return reply(doc);
      }
    }
    const pm = /^\/entity\/(move|enter|emissionorder)\/([^/]+)\/positions$/.exec(p);
    if (pm && method === 'GET') return reply({ rows: docs.find((d) => d.id === pm[2])?.positions ?? [] });
    const sm = /^\/entity\/(move|enter|emissionorder)\/([^/]+)$/.exec(p);
    if (sm && method === 'GET') {
      const d = docs.find((x) => x.id === sm[2]);
      return reply(d ?? {}, d ? 200 : 404);
    }
    console.error('UNEXPECTED MS', method, p);
    return reply({ error: `Unexpected MS: ${method} ${p}` }, 400);
  };

  const srv = await import(`./server.mjs?ret-http=${Date.now()}`);
  t.after(async () => {
    srv.stopBackgroundProcessing();
    try { await srv.closeDb(); } catch {}
    globalThis.fetch = realFetch;
    try { (await import('./warehouse-runtime.mjs')).closeWarehouseLedger(); } catch {}
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    Object.assign(process.env, before);
    rmSync(dir, { recursive: true, force: true });
  });

  const httpCall = (method, url, body, cookie = '') => new Promise((resolve, reject) => {
    const raw = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = Readable.from(raw ? [Buffer.from(raw)] : []);
    req.method = method;
    req.url = url;
    req.headers = { ...(cookie && { cookie }), ...(raw && { 'content-type': 'application/json' }) };
    req.socket = { remoteAddress: '127.0.0.1' };
    const chunks = [];
    const res = {
      statusCode: 200, headers: {}, headersSent: false, writableEnded: false,
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(code, h = {}) { this.statusCode = code; this.headersSent = true; for (const [k, v] of Object.entries(h)) this.headers[k.toLowerCase()] = v; },
      on() { return this; }, once() { return this; }, emit() { return true; },
      write(c) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); return true; },
      end(c) {
        if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        this.writableEnded = true;
        const text = Buffer.concat(chunks).toString('utf8');
        let jsonBody = null; try { jsonBody = JSON.parse(text); } catch {}
        resolve({ status: this.statusCode, headers: this.headers, text, json: jsonBody });
      },
    };
    srv.handler(req, res).catch(reject);
  });

  // Без cookie -> JSON 401 (не HTML LOGIN_PAGE)
  const unauth1 = await httpCall('GET', '/returns/list');
  assert.equal(unauth1.status, 401);
  assert.match(unauth1.headers['content-type'], /application\/json/);
  const unauth2 = await httpCall('GET', '/returns/photo?id=1');
  assert.equal(unauth2.status, 401);

  // Вход admin + создание picker
  const loginRes = await httpCall('POST', '/login', { login: 'admin', password: 'lead-pass' });
  assert.equal(loginRes.status, 204);
  const setCookie = loginRes.headers['set-cookie'];
  const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0];

  // Регрессия: GET и POST /returns/meta оба разрешены в warehouse-runtime.mjs (не 423)
  const meta = await httpCall('GET', '/returns/meta', undefined, cookie);
  assert.equal(meta.status, 200);
  assert.ok(meta.json.stores.length >= 2);

  const opened = await httpCall('POST', '/returns/open', { section: 'mp', acc: '1', source: 'wb' }, cookie);
  assert.equal(opened.status, 200);
  const sid = opened.json.session.id;

  const upd = await httpCall('POST', '/returns/meta', { id: sid, note: 'заметка' }, cookie);
  assert.equal(upd.status, 200);
  assert.equal(upd.json.session.note, 'заметка');

  // Регрессия: GTIN-14 из ЧЗ находит EAN-13 в МойСкладе
  const dm = '0104600000000017215AbCdEf123456\u001d91EE06\u001d92tail';
  const sc1 = await httpCall('POST', '/returns/scan', { id: sid, code: dm }, cookie);
  assert.equal(sc1.status, 200);
  assert.equal(sc1.json.added.hasChz, true);
  assert.equal(sc1.json.added.goodId, 'fb-1');

  const sc2 = await httpCall('POST', '/returns/scan', { id: sid, code: '4600000000024' }, cookie);
  assert.equal(sc2.status, 200);

  // Лимит фото: > 1 МБ (1.1 МБ) проходит (role=main), > 1.5 МБ (1.6 МБ) -> 413; плюс detail
  const bigJpeg = Buffer.concat([TINY_JPEG, Buffer.alloc(820 * 1024, 0x00)]);
  const phBig = await httpCall('POST', '/returns/photo', { id: sid, itemId: sc1.json.added.id, role: 'main', data: bigJpeg.toString('base64') }, cookie);
  assert.equal(phBig.status, 200);
  const phDet = await httpCall('POST', '/returns/photo', { id: sid, itemId: sc1.json.added.id, role: 'detail', data: TINY_JPEG.toString('base64') }, cookie);
  assert.equal(phDet.status, 200);
  const tooBig = Buffer.concat([TINY_JPEG, Buffer.alloc(1300 * 1024, 0x00)]);
  const ph413 = await httpCall('POST', '/returns/photo', { id: sid, itemId: sc1.json.added.id, role: 'extra', data: tooBig.toString('base64') }, cookie);
  assert.equal(ph413.status, 413);

  // enter -> verdict (со свободным текстом причины) -> move (Авито, проверка setWarehouseReadClient и причины в description) -> emission
  const ent = await httpCall('POST', '/returns/enter', { id: sid }, cookie);
  assert.equal(ent.status, 200);
  const vMkd = await httpCall('POST', '/returns/verdict', { id: sid, itemId: sc1.json.added.id, verdict: 'markdown', categoryName: 'Нет бирки и помята упаковка' }, cookie);
  assert.equal(vMkd.status, 200);
  assert.equal(vMkd.json.items.find((x) => x.id === sc1.json.added.id).categoryName, 'Нет бирки и помята упаковка');
  await httpCall('POST', '/returns/verdict', { id: sid, itemId: sc2.json.added.id, verdict: 'ok' }, cookie);
  const mv = await httpCall('POST', '/returns/move', { id: sid, kind: 'markdown' }, cookie);
  assert.equal(mv.status, 200);
  assert.match(docs.find((d) => d.type === 'move').description, /Нет бирки и помята упаковка/);
  const em = await httpCall('POST', '/returns/emission', { id: sid }, cookie);
  assert.equal(em.status, 200);

  // Регрессия: GET /returns/report и /returns/report-csv разрешены в warehouse-runtime.mjs (не 423)
  const rep = await httpCall('GET', '/returns/report?verdict=defects', undefined, cookie);
  assert.equal(rep.status, 200);
  assert.equal(rep.json.items.length, 1);
  const repCsv = await httpCall('GET', '/returns/report-csv?tab=items', undefined, cookie);
  assert.equal(repCsv.status, 200);
  assert.match(repCsv.text, /Нет бирки и помята упаковка/);

  // Все move/enter строго черновики (applicable: false)
  assert.equal(docs.find((d) => d.type === 'enter').applicable, false);
  assert.equal(docs.find((d) => d.type === 'move').applicable, false);
  assert.equal(docs.find((d) => d.type === 'emissionorder').applicable, undefined);

  // Итоги: 200 для admin, 403 для picker
  const st = await httpCall('GET', '/assembly/stats?mode=v2', undefined, cookie);
  assert.equal(st.status, 200);
  assert.equal(st.json.returns.total.scanned, 2);
  assert.equal(st.json.summary.total.retScanned, 2);

  const addP = await httpCall('POST', '/users', { create: true, login: 'picker1', name: 'Сборщик Тест', password: 'picker1-pass', role: 'picker' }, cookie);
  assert.ok([200, 201, 204].includes(addP.status), `addP=${addP.status} ${addP.text}`);
  const pLogin = await httpCall('POST', '/login', { login: 'picker1', password: 'picker1-pass' });
  assert.equal(pLogin.status, 204);
  const pCookie = (Array.isArray(pLogin.headers['set-cookie']) ? pLogin.headers['set-cookie'][0] : pLogin.headers['set-cookie']).split(';')[0];
  assert.equal((await httpCall('GET', '/assembly/stats?mode=v2', undefined, pCookie)).status, 403);
  assert.equal((await httpCall('GET', '/returns/meta', undefined, pCookie)).status, 200);
});
