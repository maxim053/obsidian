// Explicit warehouse admission, separate from marketplace order provenance.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { newOrderActivation, isNewOrderRead, isMsConcurrentReject } from './new-order-runtime.mjs';
import { readPagedRows } from './paged-rows.mjs';

const context = new AsyncLocalStorage();
const fail = message => Object.assign(new Error(message), { status: 423, code: 'FBS_ADMISSION_DENIED' });
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const routes = new Map([
  ['/slots', ['GET']], ['/slot', ['GET']], ['/slot/where', ['GET']],
  ['/slot/move', ['POST']], ['/slot/loss', ['POST']], ['/slot/count', ['POST']],
  ['/slot/check/list', ['GET']], ['/slot/check/slots', ['GET']], ['/slot/check', ['GET']],
  ['/slot/check/open', ['POST']], ['/slot/check/edit', ['POST']],
  ['/slot/check/add', ['POST']], ['/slot/check/correct', ['POST']],
  ['/spread/sectors', ['GET']], ['/spread', ['GET']], ['/spread/open', ['POST']],
  ['/spread/target', ['POST']], ['/spread/scan', ['POST']], ['/spread/undo', ['POST']],
  ['/spread/move', ['POST']], ['/spread/enter', ['POST']],
  ['/task/list', ['GET']], ['/task', ['GET', 'POST']], ['/task/scan', ['POST']],
  ['/task/undo', ['POST']], ['/task/move', ['POST']], ['/task/close', ['POST']],
  ['/receiving/queue', ['GET']], ['/receiving/waybill', ['GET']], ['/receiving/list', ['GET']],
  ['/receiving/catalog', ['GET']], ['/receiving/label-pdf', ['GET']], ['/receiving', ['GET']], ['/receiving/open', ['POST']],
  ['/receiving/scan', ['POST']], ['/receiving/qty', ['POST']], ['/receiving/undo', ['POST']],
  ['/receiving/meta', ['POST']], ['/receiving/move', ['POST']], ['/receiving/diffs', ['POST']],
  ['/receiving/sheet-place', ['POST']], ['/receiving/delete', ['POST']], ['/receiving/emission', ['POST']],
  ['/returns/meta', ['GET', 'POST']], ['/returns/list', ['GET']], ['/returns/search', ['GET']],
  ['/returns/photo', ['GET', 'POST']], ['/returns/export-cis', ['GET']], ['/returns/report', ['GET']], ['/returns/report-csv', ['GET']], ['/returns', ['GET']],
  ['/returns/open', ['POST']], ['/returns/delete', ['POST']],
  ['/returns/scan', ['POST']], ['/returns/item-delete', ['POST']], ['/returns/verdict', ['POST']],
  ['/returns/photo-delete', ['POST']], ['/returns/photo-retry', ['POST']],
  ['/returns/enter', ['POST']], ['/returns/move', ['POST']], ['/returns/emission', ['POST']],
  ['/returns/mark-enrolled', ['POST']],
]);
export function warehouseEnabled() {
  try { return newOrderActivation().warehouseEnabled === true; } catch { return false; }
}
export const warehouseRouteAllowed = (path, method = 'GET') => warehouseEnabled() && routes.get(path)?.includes(method) === true;
export const currentWarehouseContext = () => context.getStore();
export function withWarehouseWriteIntent(id, fn) {
  const ctx = context.getStore();
  if (!ctx || typeof id !== 'string' || !id) throw fail('Нет сохранённого складского намерения');
  return context.run({ ...ctx, writeIntent: id }, fn);
}
export function withWarehouseAccount(account, fn) {
  const ctx = context.getStore();
  return ctx ? context.run({ ...ctx, account }, fn) : fn();
}
export function withWarehouseRequest({ path, method, account, login }, fn) {
  if (!login || !warehouseRouteAllowed(path, method)) throw fail('Нет допуска складской операции');
  return context.run({ path, method, account, login, epoch: newOrderActivation().activationId }, fn);
}

let database, databasePath, read;
export function setWarehouseReadClient(fn) { read = fn; }
function ledger() {
  const dir = process.env.FBS_ADMISSION_STATE_DIR;
  if (!dir || !isAbsolute(dir)) throw fail('Не задан постоянный журнал складских операций');
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || (process.platform !== 'win32' && (st.mode & 0o077))) throw fail('Небезопасный журнал складских операций');
  const path = join(dir, 'warehouse.sqlite');
  if (database && path !== databasePath) throw fail('Путь журнала изменился');
  if (!database) {
    database = new DatabaseSync(path); databasePath = path;
    database.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS operation (key TEXT PRIMARY KEY, epoch TEXT NOT NULL,
      path TEXT NOT NULL, payload TEXT NOT NULL, before_json TEXT, status TEXT NOT NULL,
      response TEXT, response_status INTEGER, at TEXT NOT NULL, login TEXT NOT NULL);`);
  }
  return database;
}
export function closeWarehouseLedger() { database?.close(); database = null; databasePath = null; }
export function checkWarehouseStorage() { ledger().prepare('SELECT key FROM operation LIMIT 1').get(); }
// Read-only выборка подтверждённых складских операций по ячейкам для раздела «Итоги» (fallback для старых записей без slot_work.at).
export function listSlotWarehouseOps(fromMs, toMs) {
  if (!warehouseEnabled()) return [];
  try {
    const dir = process.env.FBS_ADMISSION_STATE_DIR;
    if (!dir || !isAbsolute(dir) || !existsSync(join(dir, 'warehouse.sqlite'))) return [];
    const rows = ledger().prepare(
      "SELECT key, path, payload, at, login FROM operation WHERE status = 'acknowledged' AND path IN ('/entity/move', '/entity/loss', '/entity/enter')",
    ).all();
    const out = [];
    for (const r of rows) {
      const ts = Date.parse(r.at);
      if (!Number.isFinite(ts) || ts < fromMs || ts > toMs) continue;
      let body;
      try { body = JSON.parse(r.payload); } catch { continue; }
      const ext = String(body?.externalCode ?? '');
      const m = /^slot:(move|loss|enter):/.exec(ext);
      if (!m) continue;
      const workMatch = /:work:([\w-]+)$/.exec(ext);
      const positions = Array.isArray(body?.positions) ? body.positions : [];
      const qty = positions.reduce((s, p) => s + (Number(p?.quantity) || 0), 0);
      const storeHref = String(body?.store?.meta?.href ?? body?.sourceStore?.meta?.href ?? '');
      const storeId = storeHref.split('/').pop() || '';
      out.push({
        key: r.key,
        kind: m[1],
        externalCode: ext,
        workId: workMatch ? workMatch[1] : '',
        login: String(r.login ?? ''),
        at: ts,
        positions: positions.length,
        qty,
        storeId,
      });
    }
    return out;
  } catch {
    return [];
  }
}
export function isWarehouseIntentRejected(path, id) {
  if (!warehouseEnabled() || typeof id !== 'string' || !id) return false;
  const d = ledger(), epoch = newOrderActivation().activationId;
  let key = hash([epoch, path, id]), sawRejected = false;
  for (;;) {
    const row = d.prepare('SELECT status,response_status FROM operation WHERE key=?').get(key);
    if (!row) return sawRejected;
    if (row.status === 'rejected' || row.status === 'confirmed_absent') {
      sawRejected = true; key = hash([key, 'retry']); continue;
    }
    return false;
  }
}
export function isWarehouseWorkRejected(workId) {
  if (!warehouseEnabled() || typeof workId !== 'string' || !workId) return false;
  const suffix = `:work:${workId}`;
  const rows = ledger().prepare(`SELECT status FROM operation WHERE epoch=? AND path IN ('/entity/move','/entity/enter','/entity/loss')
    AND substr(json_extract(payload,'$.externalCode'), -?) = ?`).all(newOrderActivation().activationId, suffix.length, suffix);
  return rows.length > 0 && rows.every(r => r.status === 'rejected' || r.status === 'confirmed_absent');
}
export function assertWarehouseSendAllowed(request) {
  if (isNewOrderRead(request)) return;
  const ctx = context.getStore();
  if (!ctx || ctx.epoch !== newOrderActivation().activationId || ctx.account !== request.account
    || !warehouseRouteAllowed(ctx.path, ctx.method) || process.env.MS_WRITE !== '1') throw fail('Допуск отозван в сетевой очереди');
}

const href = x => x?.meta?.href ?? '';
const signature = p => JSON.stringify([href(p.assortment), href(p.slot), href(p.sourceSlot), href(p.targetSlot), Number(p.price ?? 0)]);
const totals = rows => {
  const out = new Map();
  for (const p of rows) out.set(signature(p), (out.get(signature(p)) ?? 0) + Number(p.quantity));
  return [...out].sort(([a], [b]) => a.localeCompare(b));
};
async function positions(type, id, body) {
  return readPagedRows(path => read(path, body), `/entity/${type}/${id}/positions`, { error: fail });
}
async function verify(type, id, body, before) {
  const doc = await read(`/entity/${type}/${id}`, body);
  if (doc?.id !== id) throw fail('Складской документ не подтверждён чтением');
  if (before === null) {
    for (const field of ['externalCode', 'applicable']) if (doc[field] !== body[field]) throw fail('Поля складского документа не подтвердились');
    for (const field of ['organization', 'store', 'sourceStore', 'targetStore']) {
      if (body[field] && href(doc[field]) !== href(body[field])) throw fail('Склад или организация документа не подтвердились');
    }
  }
  const expected = before === null ? body.positions : [...before, ...body];
  if (JSON.stringify(totals(await positions(type, id, body))) !== JSON.stringify(totals(expected))) throw fail('Состав складского документа не подтвердился');
  return doc;
}
export const verifyWarehouseDocument = (type, id, body) => verify(type, id, body, null);
export async function reconcileWarehouseCreation(type, id, body) {
  const doc = await verify(type, id, body, null);
  const d = ledger();
  const saved = d.prepare("SELECT * FROM operation WHERE epoch=? AND path=? AND json_extract(payload,'$.externalCode')=? AND status NOT IN ('rejected','confirmed_absent') ORDER BY rowid DESC LIMIT 1")
    .get(newOrderActivation().activationId, `/entity/${type}`, body.externalCode);
  if (saved && saved.status !== 'acknowledged') {
    await verify(type, id, { ...JSON.parse(saved.payload), applicable: body.applicable }, null);
    d.prepare("UPDATE operation SET status='acknowledged',response=?,response_status=200 WHERE key=?").run(JSON.stringify(doc), saved.key);
  }
  return doc;
}

const ORPHAN_RECONCILE_AGE_MS = 30_000;

export async function reconcileLegacyWarehouseOperations(prefix, { ownSuffix = '', ownCode = '', ownPrefix = '' } = {}) {
  if (!warehouseEnabled() || !read || typeof prefix !== 'string' || !prefix) return;
  const d = ledger(), now = Date.now();
  const canConfirmAbsent = (row) => {
    if (row.response_status != null && row.response_status >= 400 && row.response_status < 500 && row.response_status !== 429) return true;
    const at = Date.parse(row.at);
    return Number.isFinite(at) && now - at >= ORPHAN_RECONCILE_AGE_MS;
  };
  const creates = d.prepare(`SELECT * FROM operation WHERE path IN ('/entity/move','/entity/enter','/entity/loss')
    AND status='attempted' AND (response_status IS NULL OR response_status >= 400) AND substr(json_extract(payload,'$.externalCode'),1,?)=?`)
    .all(prefix.length, prefix);
  for (const row of creates) {
    if (row.response_status === null && !canConfirmAbsent(row)) continue;
    const type = row.path.split('/').at(-1);
    const saved = JSON.parse(row.payload), code = saved.externalCode;
    if (code === ownCode || (ownSuffix && code.endsWith(ownSuffix)) || (ownPrefix && code.startsWith(ownPrefix))) continue;
    const found = await read(`/entity/${type}?limit=2&filter=externalCode=${encodeURIComponent(code)}`, saved);
    if (Array.isArray(found?.rows) && found.rows.length === 0 && Number(found.meta?.size ?? 0) === 0) {
      d.prepare("UPDATE operation SET status='confirmed_absent' WHERE key=? AND status='attempted'").run(row.key);
    }
  }
  const acked = d.prepare(`SELECT * FROM operation WHERE path IN ('/entity/move','/entity/enter','/entity/loss')
    AND status='acknowledged' AND substr(json_extract(payload,'$.externalCode'),1,?)=?`)
    .all(prefix.length, prefix);
  for (const parent of acked) {
    const savedParent = JSON.parse(parent.payload), code = savedParent.externalCode;
    if (code === ownCode || (ownSuffix && code.endsWith(ownSuffix)) || (ownPrefix && code.startsWith(ownPrefix))) continue;
    const docId = parent.response && JSON.parse(parent.response)?.id;
    if (!docId) continue;
    const type = parent.path.split('/').at(-1);
    const appends = d.prepare(`SELECT * FROM operation WHERE path=? AND status='attempted' AND (response_status IS NULL OR response_status >= 400)`)
      .all(`${parent.path}/${docId}/positions`);
    for (const app of appends) {
      if (app.response_status === null && !canConfirmAbsent(app)) continue;
      const before = JSON.parse(app.before_json);
      const saved = JSON.parse(app.payload);
      if (!Array.isArray(before) || !Array.isArray(saved)) continue;
      const actual = await positions(type, docId, savedParent);
      const actualSig = JSON.stringify(totals(actual));
      if (actualSig === JSON.stringify(totals(before))) {
        d.prepare("UPDATE operation SET status='confirmed_absent' WHERE key=? AND status='attempted'").run(app.key);
      } else if (actualSig === JSON.stringify(totals([...before, ...saved]))) {
        d.prepare("UPDATE operation SET status='acknowledged',response=?,response_status=200 WHERE key=?").run(JSON.stringify(actual), app.key);
      }
    }
  }
}

// Старые документы нельзя молча оставить за новой датой или новым ключом работы.
export function legacyWarehouseDocuments(prefix, ownSuffix = '', ownCode = '') {
  const d = ledger();
  const creates = d.prepare(`SELECT * FROM operation WHERE path IN ('/entity/move','/entity/enter','/entity/loss')
    AND status NOT IN ('rejected','confirmed_absent') AND substr(json_extract(payload,'$.externalCode'),1,?)=?`).all(prefix.length, prefix)
    .filter(row => {
      const code = JSON.parse(row.payload).externalCode;
      return code !== ownCode && (!ownSuffix || !code.endsWith(ownSuffix));
    });
  const documents = creates.map(row => ({ ...row, body: JSON.parse(row.payload), result: row.response && JSON.parse(row.response) }));
  if (documents.some(row => row.status !== 'acknowledged' || !row.result?.id)
    || documents.some(row => d.prepare("SELECT 1 FROM operation WHERE path=? AND status NOT IN ('acknowledged','rejected','confirmed_absent') LIMIT 1").get(`${row.path}/${row.result.id}/positions`))) {
    throw fail('Есть несверенная прежняя складская запись — нужна сверка до новой работы');
  }
  return documents.map(row => ({ type: row.path.split('/').at(-1), id: row.result.id, body: row.body }));
}

export function inventoryWarehouseIntents(goodId, ownCheck) {
  return ledger().prepare(`SELECT * FROM operation WHERE path IN ('/entity/enter','/entity/loss')
    AND status NOT IN ('rejected','confirmed_absent') AND substr(json_extract(payload,'$.externalCode'),1,10)='inventory:'`).all()
    .flatMap(row => {
      const body = JSON.parse(row.payload);
      if (body.externalCode.startsWith(`inventory:${ownCheck}:`) || !body.positions.some(position =>
        href(position.assortment).split('?')[0].split('/').at(-1) === goodId)) return [];
      return [{ type: row.path.split('/').at(-1), code: body.externalCode, status: row.status,
        id: row.response && JSON.parse(row.response)?.id }];
    });
}

export async function warehouseTransport(request, send) {
  if (isNewOrderRead(request)) return send();
  const ctx = context.getStore(), activation = newOrderActivation();
  if (!ctx || ctx.epoch !== activation.activationId || !warehouseRouteAllowed(ctx.path, ctx.method)
    || ctx.account !== request.account || request.kind !== 'ms'
    || process.env.MS_WRITE !== '1' || !read) throw fail('Запись вне разрешённой складской операции');

  // Для «Приёмки» допускается точечный PUT /entity/move/{id} строго для поля description (комментарий и ссылки ЧЗ).
  if (request.method === 'PUT' && ['/receiving/emission', '/receiving/meta', '/receiving/move'].includes(ctx.path) && /^\/entity\/move\/[^/?]+$/.test(request.path)) {
    const b = request.body;
    const keys = b && !Array.isArray(b) && typeof b === 'object' ? Object.keys(b) : [];
    if (keys.length !== 1 || keys[0] !== 'description' || typeof b.description !== 'string') {
      throw fail('Для перемещения приёмки разрешено обновлять только комментарий');
    }
    return send(b);
  }

  if (request.method !== 'POST') throw fail('Запись вне разрешённой складской операции');
  const isEmissionCreate = (ctx.path === '/receiving/emission' || ctx.path === '/returns/emission')
    && request.path === '/entity/emissionorder';
  const match = isEmissionCreate
    ? ['/entity/emissionorder', 'emissionorder', undefined]
    : /^\/entity\/(move|enter|loss)(?:\/([^/?]+)\/(positions))?$/.exec(request.path);
  if (!match) throw fail('Складской раздел не может изменять этот внешний ресурс');
  const [, type, id] = match;
  let body = request.body;
  if (id ? !Array.isArray(body) || !body.length : !body || Array.isArray(body)
    || typeof body.externalCode !== 'string' || !body.externalCode || !Array.isArray(body.positions) || !body.positions.length) throw fail('Нет полного намерения складского документа');
  if (isEmissionCreate) {
    if (body.applicable !== undefined) throw fail('Заказ кодов ЧЗ не поддерживает проведение');
    if (body.emissionType !== 'LOCAL' || body.trackingType !== 'LP_CLOTHES') throw fail('Неверные параметры эмиссии ЧЗ');
    if (body.positions.length > 10) throw fail('В одном заказе ЧЗ допустимо не более 10 позиций');
  } else {
    // Для «Приёмки» и «Возвратов» перемещения создаются строго черновиком (applicable: false);
    // для всех остальных складских операций сохраняется прежний инвариант.
    const expectedApplicable = type === 'move' && ctx.path !== '/receiving/move' && ctx.path !== '/returns/move';
    if (!id && body.applicable !== expectedApplicable) throw fail('Неверное проведение складского документа');
  }
  const requested = id ? body : body.positions;
  if (requested.some(p => !Number.isFinite(p.quantity) || p.quantity <= 0 || !href(p.assortment))) throw fail('Неполная позиция складского документа');
  const d = ledger();
  const intentKey = ctx.writeIntent ? hash([ctx.epoch, request.path, ctx.writeIntent]) : null;
  let expectedKey = intentKey;
  if (expectedKey) {
    for (let previous = d.prepare('SELECT * FROM operation WHERE key=?').get(expectedKey);
      previous?.status === 'rejected';
      previous = d.prepare('SELECT * FROM operation WHERE key=?').get(expectedKey)) {
      expectedKey = hash([expectedKey, 'retry']);
    }
  }
  if (id) {
    const pending = d.prepare("SELECT * FROM operation WHERE path=? AND status NOT IN ('acknowledged','rejected','confirmed_absent')").get(request.path);
    if (pending && pending.key !== expectedKey) {
      const savedBefore = JSON.parse(pending.before_json);
      if ([502, 503, 504].includes(pending.response_status) && Array.isArray(savedBefore)) {
        const actual = await positions(type, id);
        if (JSON.stringify(totals(actual)) === JSON.stringify(totals(savedBefore))) {
          d.prepare("UPDATE operation SET status='rejected' WHERE key=? AND status='attempted'").run(pending.key);
        } else {
          await verify(type, id, JSON.parse(pending.payload), savedBefore);
          const raw = JSON.stringify(await positions(type, id));
          d.prepare("UPDATE operation SET status='acknowledged',response=?,response_status=200 WHERE key=?").run(raw, pending.key);
          throw fail('Прежняя запись сверена; обновите состав перед следующим изменением');
        }
      } else {
        await verify(type, id, JSON.parse(pending.payload), savedBefore);
        const raw = JSON.stringify(await positions(type, id));
        d.prepare("UPDATE operation SET status='acknowledged',response=?,response_status=200 WHERE key=?").run(raw, pending.key);
        throw fail('Прежняя запись сверена; обновите состав перед следующим изменением');
      }
    }
  }
  const before = id ? await positions(type, id) : null;
  // Creation key survives a changed timestamp/name; append keys include the full delta.
  let key = intentKey ?? hash([ctx.epoch, request.path, id ? [totals(before), totals(body)] : body.externalCode]);
  // Подтверждённый лимит не выполнил запись: следующая попытка получает отдельную строку.
  // Старые отказы сохраняем; неизвестная или уже подтверждённая попытка завершает цепочку.
  for (let previous = d.prepare('SELECT * FROM operation WHERE key=?').get(key);
    previous?.status === 'rejected';
    previous = d.prepare('SELECT * FROM operation WHERE key=?').get(key)) {
    const saved = JSON.parse(previous.payload);
    // Перерисовка и перезапуск меняют время, но не должны менять тот же документ.
    // После доказанного отказа сотрудник вправе исправить состав: он запишется новой попыткой.
    if (!id && JSON.stringify({ ...body, name: saved.name, moment: saved.moment }) === JSON.stringify(saved)) body = saved;
    key = hash([key, 'retry']);
  }
  let old = d.prepare('SELECT * FROM operation WHERE key=?').get(key);
  while (old && old.status === 'attempted' && [502, 503, 504].includes(old.response_status)) {
    let confirmedAbsent = false;
    if (!id) {
      const saved = JSON.parse(old.payload);
      const found = await read(`/entity/${type}?limit=2&filter=externalCode=${encodeURIComponent(saved.externalCode)}`);
      if (Array.isArray(found?.rows) && found.rows.length === 0 && Number(found.meta?.size ?? 0) === 0) {
        d.prepare("UPDATE operation SET status='rejected' WHERE key=? AND status='attempted'").run(key);
        if (JSON.stringify({ ...body, name: saved.name, moment: saved.moment }) === JSON.stringify(saved)) body = saved;
        confirmedAbsent = true;
      }
    } else {
      const savedBefore = JSON.parse(old.before_json);
      const actual = await positions(type, id);
      if (Array.isArray(savedBefore) && JSON.stringify(totals(actual)) === JSON.stringify(totals(savedBefore))) {
        d.prepare("UPDATE operation SET status='rejected' WHERE key=? AND status='attempted'").run(key);
        confirmedAbsent = true;
      }
    }
    if (!confirmedAbsent) break;
    key = hash([key, 'retry']);
    old = d.prepare('SELECT * FROM operation WHERE key=?').get(key);
    // На случай цепочки: пропускаем также уже помеченные rejected звенья.
    while (old?.status === 'rejected') {
      const saved = JSON.parse(old.payload);
      if (!id && JSON.stringify({ ...body, name: saved.name, moment: saved.moment }) === JSON.stringify(saved)) body = saved;
      key = hash([key, 'retry']);
      old = d.prepare('SELECT * FROM operation WHERE key=?').get(key);
    }
  }
  const payload = JSON.stringify(body);
  if (old?.status === 'acknowledged') {
    if (id ? JSON.stringify(totals(JSON.parse(old.payload))) !== JSON.stringify(totals(body))
      : JSON.stringify(totals(JSON.parse(old.payload).positions)) !== JSON.stringify(totals(body.positions))) throw fail('Изменился состав прежнего складского намерения');
    if (intentKey || !id) {
      const savedResult = JSON.parse(old.response);
      await verify(type, id ?? savedResult.id, JSON.parse(old.payload), JSON.parse(old.before_json));
    }
    return new Response(old.response, { status: old.response_status, headers: { 'content-type': 'application/json' } });
  }
  if (old) {
    // Reconcile only by reading an exact saved intent; never resend an unknown write.
    const saved = JSON.parse(old.payload), before = JSON.parse(old.before_json);
    const docs = id ? [{ id }] : (await read(`/entity/${type}?limit=2&filter=externalCode=${encodeURIComponent(saved.externalCode)}`)).rows;
    if (docs?.length !== 1) throw fail('Исход прежней записи неизвестен: требуется сверка документа');
    await verify(type, docs[0].id, saved, before);
    const result = id ? await positions(type, id) : await read(`/entity/${type}/${docs[0].id}`);
    const raw = JSON.stringify(result);
    d.prepare("UPDATE operation SET status='acknowledged',response=?,response_status=200 WHERE key=?").run(raw, key);
    // The caller may have changed its delta after readback; it must reload before proceeding.
    if (JSON.stringify(totals(requested)) !== JSON.stringify(totals(id ? saved : saved.positions))) throw fail('Прежняя запись сверена; обновите складской состав');
    return new Response(raw, { headers: { 'content-type': 'application/json' } });
  }
  // Recheck after the asynchronous baseline read: another request may have claimed it.
  if (id && d.prepare("SELECT 1 FROM operation WHERE path=? AND status NOT IN ('acknowledged','rejected','confirmed_absent')").get(request.path)) throw fail('Есть несверенная запись этого складского документа');
  if (!warehouseRouteAllowed(ctx.path, ctx.method) || newOrderActivation().activationId !== ctx.epoch || process.env.MS_WRITE !== '1') throw fail('Допуск отозван');
  d.prepare('INSERT INTO operation VALUES(?,?,?,?,?,?,?,?,?,?)').run(key, ctx.epoch, request.path, payload, JSON.stringify(before), 'attempted', null, null, new Date().toISOString(), ctx.login);
  const response = await send(body);
  if (!response.ok) {
    const raw = await response.clone().text().catch(() => null);
    if (response.status === 429 || isMsConcurrentReject(response.status, raw)) {
      d.prepare("UPDATE operation SET status='rejected',response=?,response_status=? WHERE key=?").run(raw, response.status, key);
    } else if ([502, 503, 504].includes(response.status)) {
      d.prepare("UPDATE operation SET response=?,response_status=? WHERE key=?").run(raw, response.status, key);
    }
    return response;
  }
  const raw = await response.clone().text();
  const result = JSON.parse(raw);
  if (result?.errors || result?.error || (Array.isArray(result) && result.some(p => p.errors))) throw fail('Частичный ответ складской записи требует сверки');
  const documentId = id ?? result?.id;
  if (!documentId) throw fail('Не получен идентификатор складского документа');
  await verify(type, documentId, body, before);
  d.prepare("UPDATE operation SET status='acknowledged',response=?,response_status=? WHERE key=?").run(raw, response.status, key);
  return response;
}
