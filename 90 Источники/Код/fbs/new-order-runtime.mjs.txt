// Automatic admission for a new, explicitly activated generation of FBS orders.
// Provider facts are supplied by server-only read clients, never by HTTP bodies.
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants, openSync, closeSync, fstatSync, readFileSync, lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const context = new AsyncLocalStorage();
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stamp = value => typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
export const pendingOrdersAllowed = a => a.orderAdmission === 'pending-any-age';
const fail = reason => Object.assign(new Error(`FBS: ${reason}; операция заблокирована`), { code: 'FBS_ADMISSION_DENIED', status: 423 });
export const NEW_ORDER_ACTIONS = Object.freeze(['wb.supply.create', 'wb.supply.add', 'wb.supply.boxes',
  'wb.supply.deliver', 'wb.order.marking', 'oz.exemplar.create', 'oz.exemplar.set', 'oz.ship',
  'ms.demand.create', 'ms.demand.append', 'ms.demand.adjust', 'ms.loss.create', 'ms.loss.append',
  'ms.retireorder.create', 'ms.retireorder.append', 'ms.reserve.release']);
let resolver;
let writeVerifier;
let database;
let databasePath;

export function setNewOrderResolver(fn) {
  if (resolver) throw fail('resolver уже установлен');
  resolver = fn;
}
export function setNewOrderWriteVerifier(fn) { if(writeVerifier) throw fail('verifier уже установлен'); writeVerifier=fn; }

function protectedJson(path) {
  if (!path || !isAbsolute(path) || lstatSync(path).isSymbolicLink()) throw fail('нет защищённого activation manifest');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 4*1024*1024 || (process.platform !== 'win32' && (st.mode & 0o027))) throw fail('небезопасный manifest');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}

export function newOrderActivation() {
  try {
    const a = protectedJson(process.env.FBS_ACTIVATION_FILE);
    const cutoff = stamp(a.notBefore);
    if (a.version !== 2 || a.enabled !== true || !/^[A-Za-z0-9_-]{8,80}$/.test(a.activationId)
      || !Number.isFinite(cutoff) || cutoff > Date.now() || cutoff !== stamp(process.env.FBS_NEW_ORDER_NOT_BEFORE)
      || ![undefined, 'created-after-activation', 'pending-any-age'].includes(a.orderAdmission)
      || !Array.isArray(a.accounts) || !a.accounts.length || !Array.isArray(a.actions)
      || a.actions.some(x => !NEW_ORDER_ACTIONS.includes(x))
      || a.accounts.some(x => !['wb:1', 'wb:2', 'oz:oz'].includes(`${x.platform}:${x.id}`))) throw fail('неактивный manifest');
    return a;
  } catch { throw fail('нет действующего допуска новой эпохи'); }
}
export function newOrdersEnabled() { try { newOrderActivation(); return true; } catch { return false; } }
export const currentNewOrderContext = () => context.getStore();

// IDs come from server-owned loss marks, after authentication and supply admission.
export function withNewOrderCancellation(ids, fn) {
  assertNewOrderIds(ids);
  const ctx = context.getStore();
  if (!ctx || ctx.platform !== 'wb' || !ids.length || newOrderActivation().warehouseEnabled !== true) throw fail('нет допуска переноса ненайденного');
  return context.run({ ...ctx, cancellationIds: ids.map(String) }, fn);
}

function db(a) {
  const dir = process.env.FBS_ADMISSION_STATE_DIR;
  if (!dir || !isAbsolute(dir)) throw fail('нет постоянного admission ledger');
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || (process.platform !== 'win32' && (st.mode & 0o077))) throw fail('небезопасный ledger');
  const path = join(dir, 'new-orders.sqlite');
  if (database && databasePath !== path) throw fail('путь ledger изменился');
  if (!database) {
    database = new DatabaseSync(path); databasePath = path;
    database.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS epoch (id TEXT PRIMARY KEY, cutoff TEXT NOT NULL, accounts TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS admitted_order (platform TEXT NOT NULL, account TEXT NOT NULL, id TEXT NOT NULL,
        epoch TEXT NOT NULL, created_at TEXT NOT NULL, source TEXT NOT NULL, first_verified TEXT NOT NULL,
        PRIMARY KEY(platform,account,id));
      CREATE TABLE IF NOT EXISTS operation (key TEXT PRIMARY KEY, epoch TEXT NOT NULL, platform TEXT NOT NULL,
        account TEXT NOT NULL, action TEXT NOT NULL, orders_json TEXT NOT NULL, payload_hash TEXT NOT NULL,
        status TEXT NOT NULL, at TEXT NOT NULL, response_status INTEGER, response_body TEXT, response_type TEXT);
      CREATE TABLE IF NOT EXISTS operation_order (platform TEXT NOT NULL, account TEXT NOT NULL, order_id TEXT NOT NULL,
        action TEXT NOT NULL, scope TEXT NOT NULL, operation_key TEXT NOT NULL,
        PRIMARY KEY(platform,account,order_id,action,scope));
      CREATE TABLE IF NOT EXISTS resource (kind TEXT NOT NULL, account TEXT NOT NULL, id TEXT NOT NULL,
        epoch TEXT NOT NULL, orders_json TEXT NOT NULL, scope TEXT, creator TEXT, PRIMARY KEY(kind,account,id));
      CREATE TABLE IF NOT EXISTS posting_lineage (account TEXT NOT NULL, child TEXT NOT NULL, parent TEXT NOT NULL,
        root_order TEXT NOT NULL, epoch TEXT NOT NULL, PRIMARY KEY(account,child));
      CREATE TABLE IF NOT EXISTS posting_split (account TEXT NOT NULL,parent TEXT NOT NULL,epoch TEXT NOT NULL,
        fact_json TEXT NOT NULL,children_json TEXT NOT NULL,products_json TEXT NOT NULL,creator TEXT NOT NULL,
        PRIMARY KEY(account,parent));
      CREATE TABLE IF NOT EXISTS reserve_reconciliation (operation_key TEXT PRIMARY KEY,
        at TEXT NOT NULL, evidence_json TEXT NOT NULL, prior_response_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operation_intent (operation_key TEXT PRIMARY KEY,
        request_json TEXT NOT NULL, facts_json TEXT NOT NULL, aggregate_json TEXT,
        evidence_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS wb_take_plan (account TEXT NOT NULL, epoch TEXT NOT NULL,
        name TEXT NOT NULL, supply TEXT, planned_json TEXT NOT NULL, orders_json TEXT NOT NULL,
        confirmed_json TEXT NOT NULL, status TEXT NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY(account,epoch,name), UNIQUE(account,supply));`);
  }
  let baselineHash=null;
  if(!pendingOrdersAllowed(a) && a.accounts.some(x=>x.platform==='oz')) {
    const baseline=protectedJson(a.knownOldOzonFile);
    if(a.ozonNewnessBasis!=='in_process_at' || baseline.version!==1 || baseline.completeAtActivation!==true
      || baseline.notBefore!==a.notBefore || !Number.isFinite(stamp(baseline.observedAt)) || stamp(baseline.observedAt)<stamp(a.notBefore)-60_000
      || stamp(baseline.observedAt)>Date.now() || !['orderIds','orderNumbers','postings'].every(k=>Array.isArray(baseline[k]))) throw fail('не зафиксирован полный старый Ozon baseline');
    baselineHash=sha(baseline);
  }
  const identity = JSON.stringify({accounts:[...a.accounts].sort((x,y) => `${x.platform}:${x.id}`.localeCompare(`${y.platform}:${y.id}`)),baselineHash,...(pendingOrdersAllowed(a)?{orderAdmission:a.orderAdmission}:{})});
  const old = database.prepare('SELECT * FROM epoch LIMIT 1').get();
  if (old && (old.id !== a.activationId || old.cutoff !== a.notBefore || old.accounts !== identity)) throw fail('граница/кабинеты уже зафиксированной эпохи изменились');
  database.prepare('INSERT OR IGNORE INTO epoch VALUES(?,?,?)').run(a.activationId,a.notBefore,identity);
  return database;
}

function validateFact(a, account, platform, id, fact) {
  if (!fact || fact.id !== id || fact.platform !== platform || fact.account !== account
    || !Number.isFinite(stamp(fact.createdAt)) || (!pendingOrdersAllowed(a) && stamp(fact.createdAt) < stamp(a.notBefore))
    || stamp(fact.createdAt) > Date.now() || fact.creationSource !== (platform==='oz'?'provider_in_process_at':'provider_original_created_at')
    || fact.cancelled !== false || fact.returned !== false
    || fact.identityVerified !== true || fact.complete !== true || !fact.source
    || !Number.isFinite(stamp(fact.observedAt)) || Date.now() - stamp(fact.observedAt) > 60_000
    || stamp(fact.observedAt) > Date.now()) throw fail('заказ не соответствует допуску, отменён или его происхождение не доказано');
  if(platform==='oz') {
    const old=pendingOrdersAllowed(a)?null:protectedJson(a.knownOldOzonFile);
    if(!fact.rootOrderId || !fact.rootOrderNumber || typeof fact.parentPosting!=='string'
      || old?.orderIds.includes(fact.rootOrderId) || old?.orderNumbers.includes(fact.rootOrderNumber)
      || old?.postings.includes(id) || old?.postings.includes(fact.parentPosting)) throw fail('старый корневой заказ Ozon или неизвестная родословная');
  }
  const d = db(a);
  const old = d.prepare('SELECT * FROM admitted_order WHERE platform=? AND account=? AND id=?').get(platform,account,id);
  const pending = fact.providerStatus === (platform==='oz'?'awaiting_packaging':'new');
  const lineage=platform==='oz' && d.prepare('SELECT * FROM posting_lineage WHERE account=? AND child=?').get(account,id);
  const confirmedChild=lineage && lineage.epoch===a.activationId && lineage.root_order===fact.rootOrderId
    && (!fact.parentPosting || lineage.parent===fact.parentPosting);
  if(pendingOrdersAllowed(a) && !old && !pending && !confirmedChild) throw fail('заказ уже обработан или не ожидает сборки');
  if(fact.split!==false && !(pendingOrdersAllowed(a) && !lineage && (pending || old))) {
    if(!lineage || lineage.epoch!==a.activationId || lineage.root_order!==fact.rootOrderId
      || (fact.parentPosting && lineage.parent!==fact.parentPosting)) throw fail('неподтверждённая родословная разделённого отправления');
  }
  if (old && (old.epoch !== a.activationId || stamp(old.created_at) !== stamp(fact.createdAt))) throw fail('исходная идентичность заказа изменилась');
  d.prepare('INSERT OR IGNORE INTO admitted_order VALUES(?,?,?,?,?,?,?)').run(platform,account,id,a.activationId,fact.createdAt,fact.source,new Date().toISOString());
  return fact;
}
export function admittedOrderCreatedAt(account,platform,id) {
  const a=newOrderActivation();
  return db(a).prepare('SELECT created_at FROM admitted_order WHERE platform=? AND account=? AND id=? AND epoch=?')
    .get(platform,account,String(id),a.activationId)?.created_at;
}
export function eligibleNewOrderFact(fact) {
  try { validateFact(newOrderActivation(),fact.account,fact.platform,fact.id,fact); return true; } catch { return false; }
}

export function isMsConcurrentReject(status, rawBody) {
  if (status !== 412 || typeof rawBody !== 'string' || !rawBody) return false;
  try {
    const parsed = JSON.parse(rawBody);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    return items.length > 0 && items.every(item => Array.isArray(item?.errors)
      && item.errors.length > 0 && item.errors.every(err => err?.code === 1065));
  } catch { return false; }
}
export function isTransientMsResponse(status, rawBody) {
  return [401, 403, 429, 502, 503, 504].includes(status) || isMsConcurrentReject(status, rawBody);
}

export const confirmedWbCancellation = fact => fact?.platform==='wb' && fact.cancelled===true && fact.complete===true
  && (['canceled','canceled_by_client'].includes(fact.wbStatus)
    || (fact.providerStatus==='cancel' && fact.wbStatus==='waiting'));

function validateLossFact(a, account, platform, id, fact, aggregate) {
  if (aggregate?.kind !== 'wb.loss' || fact?.cancelled !== true) return validateFact(a,account,platform,id,fact);
  // Отмена соседнего исходного заказа не мешает списанию ненайденных. Сам состав списания не расширяется.
  const old=db(a).prepare('SELECT * FROM admitted_order WHERE platform=? AND account=? AND id=?').get(platform,account,id);
  if(platform!=='wb' || !old || old.epoch!==a.activationId || !confirmedWbCancellation(fact)) throw fail('нет доказанной отмены исходного заказа');
  return validateFact(a,account,platform,id,{...fact,cancelled:false,returned:false});
}
function validateAggregateFact(a, account, platform, id, fact, aggregate) {
  if (aggregate?.kind === 'oz.reserve' && (fact?.cancelled === true || fact?.returned === true)) {
    const d = db(a);
    const old = d.prepare('SELECT * FROM admitted_order WHERE platform=? AND account=? AND id=?').get(platform, account, id);
    const lineage = d.prepare('SELECT * FROM posting_lineage WHERE account=? AND child=?').get(account, id);
    const known = (old && old.epoch === a.activationId)
      || (lineage && lineage.epoch === a.activationId && lineage.root_order === fact.rootOrderId);
    if (platform !== 'oz' || !known || fact.complete !== true || fact.identityVerified !== true) {
      throw fail('нет подтверждённого отправления Ozon для снятия резерва');
    }
    return validateFact(a, account, platform, id, { ...fact, cancelled: false, returned: false });
  }
  if (!['wb.deliver','wb.retire','wb.active','wb.take'].includes(aggregate?.kind) || fact?.cancelled!==true) return validateLossFact(a,account,platform,id,fact,aggregate);
  // Для закрытия исключается лишь доказанная отмена ранее допущенного исходного заказа.
  const old=db(a).prepare('SELECT * FROM admitted_order WHERE platform=? AND account=? AND id=?').get(platform,account,id);
  if(platform!=='wb' || !old || old.epoch!==a.activationId || !confirmedWbCancellation(fact)) throw fail('нет доказанной отмены исходного заказа');
  return validateFact(a,account,platform,id,{...fact,cancelled:false,returned:false});
}
export function verifiedNewSplit(account,parent,numbers) {
  try {
    const a=newOrderActivation(); const rows=db(a).prepare('SELECT child FROM posting_lineage WHERE account=? AND parent=? AND epoch=?').all(account,parent,a.activationId);
    return rows.length>0 && JSON.stringify(rows.map(r=>r.child).sort())===JSON.stringify([...numbers].sort());
  } catch{return false;}
}
export function newSplitEvidence(account,parent) {
  try {
    const a=newOrderActivation();const d=db(a);
    const row=d.prepare('SELECT * FROM posting_split WHERE account=? AND parent=? AND epoch=?').get(account,parent,a.activationId);
    if(row && d.prepare('SELECT status FROM operation WHERE key=?').get(row.creator)?.status==='acknowledged')
      return {fact:JSON.parse(row.fact_json),children:JSON.parse(row.children_json),products:JSON.parse(row.products_json)};
    const op=d.prepare(`SELECT o.*,i.request_json,i.facts_json FROM operation o JOIN operation_intent i ON i.operation_key=o.key
      WHERE o.epoch=? AND o.platform='oz' AND o.account=? AND o.action='oz.ship' AND o.status='attempted' AND o.orders_json=?`)
      .get(a.activationId,account,JSON.stringify([parent]));
    if(!op || op.response_status<200 || op.response_status>=300)return null;
    const response=JSON.parse(op.response_body),children=response?.result??response,request=JSON.parse(op.request_json);
    if(!Array.isArray(children) || !children.length || children.some(id=>typeof id!=='string'||id===parent)
      || new Set(children).size!==children.length || op.payload_hash!==sha([request.method,request.path,request.body??null]))return null;
    return {fact:JSON.parse(op.facts_json)[0],children,products:request.body.packages.flatMap(p=>p.products),pending:true};
  } catch{return null;}
}

function saveNewSplit(d,account,epoch,parent,root,numbers,products,children,key) {
  for(const child of children) {
    const old=d.prepare('SELECT * FROM posting_lineage WHERE account=? AND child=?').get(account,child.id);
    if(old && (old.parent!==parent || old.root_order!==root.rootOrderId || old.epoch!==epoch))throw fail('конфликт родословной отправления');
    d.prepare('INSERT OR IGNORE INTO posting_lineage VALUES(?,?,?,?,?)').run(account,child.id,parent,root.rootOrderId,epoch);
  }
  const old=d.prepare('SELECT * FROM posting_split WHERE account=? AND parent=? AND epoch=?').get(account,parent,epoch);
  if(old && (old.creator!==key || old.children_json!==JSON.stringify(numbers)))throw fail('конфликт исходного разделения');
  d.prepare('INSERT OR IGNORE INTO posting_split VALUES(?,?,?,?,?,?,?)').run(account,parent,epoch,JSON.stringify(root),JSON.stringify(numbers),JSON.stringify(products),key);
}

export async function withNewOrders({ account, platform, ids, aggregate = null }, fn) {
  const a = newOrderActivation();
  if (!resolver || !a.accounts.some(x => x.id === account && x.platform === platform)) throw fail('кабинет не разрешён');
  const list = [...new Set(ids.map(String))].sort();
  if (!list.length || list.some(id => !/^[A-Za-z0-9_-]{1,100}$/.test(id))) throw fail('неполный состав заказа');
  if(aggregate?.kind==='wb.take') {
    const plan=wbTakePlans(account).find(p=>p.name===aggregate.name);
    if(platform!=='wb' || !plan || plan.supply!==aggregate.id || JSON.stringify(plan.planned)!==JSON.stringify(list)) throw fail('нет сохранённого плана запуска');
  }
  if(aggregate?.kind==='wb.loss' && (platform!=='wb' || a.warehouseEnabled!==true
    || JSON.stringify([...(ownedNewResource('wb.supply',aggregate.id,account)??[])].sort())!==JSON.stringify(list)
    || !Array.isArray(aggregate.lossIds) || !aggregate.lossIds.length || aggregate.lossIds.some(id=>!list.includes(id)))) throw fail('нет исходного состава ненайденных');
  if(['wb.deliver','wb.retire','wb.active'].includes(aggregate?.kind) && (platform!=='wb'
    || JSON.stringify([...(ownedNewResource('wb.supply',aggregate.id,account)??[])].sort())!==JSON.stringify(list)
    || !Array.isArray(aggregate.ids) || JSON.stringify([...aggregate.ids].sort())!==JSON.stringify(list))) throw fail('нет исходного состава закрываемой поставки');
  if(aggregate?.kind==='wb.active' && !['read','resend','demand'].includes(aggregate.purpose)) throw fail('нет назначения контекста активных заказов');
  if (aggregate?.kind === 'oz.batch' && (platform !== 'oz' || aggregate.account !== account
    || aggregate.activationId !== a.activationId || !aggregate.id
    || JSON.stringify([...aggregate.ids].sort()) !== JSON.stringify(list))) throw fail('состав партии или её эпоха не совпали');
  if (aggregate?.kind === 'oz.reserve' && (platform !== 'oz' || !aggregate.id
    || !Array.isArray(aggregate.ids) || JSON.stringify([...aggregate.ids].sort()) !== JSON.stringify(list))) {
    throw fail('нет подтверждённой партии Ozon для снятия резерва');
  }
  const facts = await resolver({ account, platform, ids: list, aggregate });
  if (!Array.isArray(facts) || facts.length !== list.length) throw fail('неполный ответ источника');
  for (const id of list) validateAggregateFact(a,account,platform,id,facts.find(x => x.id === id),aggregate);
  if(aggregate?.kind==='wb.loss') aggregate.orderStamp=sha(facts.map(f=>[f.id,f.order?.skus]).sort());
  const current=newOrderActivation();
  if(current.activationId!==a.activationId || !current.accounts.some(x=>x.id===account && x.platform===platform)) throw fail('допуск отозван');
  db(current);
  return context.run({ account,platform,ids:list,aggregate,activationId:a.activationId,
    facts,unitIds:platform==='oz'?facts.flatMap(f=>f.unitIds??[]):list },fn);
}

export function assertNewOrderIds(ids) {
  const ctx = context.getStore();
  const a=newOrderActivation();
  if (!ctx || ctx.activationId!==a.activationId || ids.some(id => !ctx.ids.includes(String(id).split('#')[0]))) throw fail('заказ не входит в проверенный состав');
}
export function assertNewUnitIds(ids) {
  assertNewOrderIds(ids);const ctx=context.getStore();
  if(ids.some(id=>!ctx.unitIds.includes(String(id)))) throw fail('экземпляр отсутствует в полном составе отправления');
}
export function assertNewResource(kind,id,{ exact = false } = {}) {
  const ctx = context.getStore();
  if (!ctx) throw fail('нет контекста заказа');
  const a = newOrderActivation();
  const row = db(a).prepare('SELECT * FROM resource WHERE kind=? AND account=? AND id=?').get(kind,ctx.account,String(id));
  if (!row || row.epoch !== a.activationId) throw fail('документ или поставка созданы вне новой эпохи');
  if(row.creator && db(a).prepare('SELECT status FROM operation WHERE key=?').get(row.creator)?.status!=='acknowledged') throw fail('создание ресурса ещё не подтверждено');
  const ids = JSON.parse(kind === 'wb.supply'
    ? db(a).prepare('SELECT confirmed_json FROM wb_take_plan WHERE account=? AND epoch=? AND supply=?').get(ctx.account, a.activationId, String(id))?.confirmed_json ?? row.orders_json
    : row.orders_json);
  if (ctx.aggregate?.kind === 'oz.batch' && ['ms.demand','ms.retireorder'].includes(kind)
    && row.scope !== ctx.aggregate.id) throw fail('документ относится к другой партии');
  if ((exact || (ctx.aggregate?.kind === 'oz.batch' && ['ms.demand','ms.retireorder'].includes(kind))) ? JSON.stringify([...ids].sort()) !== JSON.stringify(ctx.ids)
    : ids.some(id => !ctx.ids.includes(id)) && (!row.scope || row.scope!==ctx.aggregate?.id)) throw fail('состав документа не доказан');
  return row;
}
export function ownedNewResource(kind,id,account,{scope}={}) {
  try { const a=newOrderActivation(); const row=db(a).prepare('SELECT * FROM resource WHERE kind=? AND account=? AND id=?').get(kind,account,String(id));
    return row?.epoch === a.activationId && (scope===undefined || row.scope===scope)
      && (!row.creator || db(a).prepare('SELECT status FROM operation WHERE key=?').get(row.creator)?.status==='acknowledged')
      ? JSON.parse(kind==='wb.supply' ? db(a).prepare('SELECT confirmed_json FROM wb_take_plan WHERE account=? AND epoch=? AND supply=?').get(account,a.activationId,String(id))?.confirmed_json ?? row.orders_json : row.orders_json) : null;
  } catch { return null; }
}
export function bindNewResource(kind,id,ids = context.getStore()?.ids,creator=null) {
  const ctx=context.getStore(); const a=newOrderActivation();
  assertNewOrderIds(ids ?? []);
  if (!ctx || !id || !ids?.length) throw fail('ресурс без заказов');
  const d=db(a); const previous=d.prepare('SELECT * FROM resource WHERE kind=? AND account=? AND id=?').get(kind,ctx.account,String(id));
  if (previous && previous.epoch !== a.activationId) throw fail('ресурс другой эпохи');
  if (ctx.aggregate?.kind === 'oz.batch' && previous && (previous.scope !== ctx.aggregate.id
    || JSON.stringify(JSON.parse(previous.orders_json).sort()) !== JSON.stringify([...ids].sort()))) throw fail('документ другой партии');
  const merged=[...new Set([...(previous ? JSON.parse(previous.orders_json) : []),...ids])].sort();
  d.prepare('INSERT INTO resource VALUES(?,?,?,?,?,?,?) ON CONFLICT(kind,account,id) DO UPDATE SET orders_json=excluded.orders_json')
    .run(kind,ctx.account,String(id),a.activationId,JSON.stringify(merged),ctx.aggregate?.id ?? null,creator);
}

export function newDocumentCode(value) { return `fbs:${newOrderActivation().activationId}:${value}`; }
export function newDocumentName(value) { return `[${newOrderActivation().activationId}] ${value}`; }

export function rejectedNewDocumentBody(kind,body) {
  const ctx=context.getStore(),a=newOrderActivation();
  if(ctx?.platform!=='wb' || !['demand','retireorder'].includes(kind))return body;
  const rows=db(a).prepare(`SELECT o.*,i.request_json,i.aggregate_json FROM operation o
    JOIN operation_intent i ON i.operation_key=o.key WHERE o.epoch=? AND o.account=?
    AND o.platform='wb' AND o.action=? AND o.status='rejected' ORDER BY o.rowid DESC`)
    .all(a.activationId,ctx.account,`ms.${kind}.create`);
  const op=rows.find(o=>JSON.parse(o.aggregate_json??'null')?.id===ctx.aggregate?.id
    && JSON.stringify(JSON.parse(o.orders_json).sort())===JSON.stringify([...ctx.ids].sort()));
  if(!op)return body;
  const saved=JSON.parse(op.request_json);
  // Только вычисленное заново время заменяем исходным. Товары, ячейки и реквизиты обязаны совпасть.
  const proposed={...body,moment:saved.body.moment};
  if(kind==='retireorder' && body.supportingTransactionDate===body.moment.slice(0,10)+' 00:00:00.000')
    proposed.supportingTransactionDate=saved.body.supportingTransactionDate;
  if(op.payload_hash!==sha(['POST',`/entity/${kind}`,proposed]))throw fail('состав отклонённого документа изменился — исходный запрос не повторён');
  return saved.body;
}

// Исходный запрос не восстанавливаем по нынешним остаткам, времени или составу заказа.
export function pendingNewWrites(action,includeAcknowledged=false) {
  const ctx=context.getStore(),a=newOrderActivation();
  if(!ctx || ctx.activationId!==a.activationId)throw fail('нет контекста сверки');
  return db(a).prepare(`SELECT o.*,i.request_json,i.facts_json,i.aggregate_json FROM operation o
    JOIN operation_intent i ON i.operation_key=o.key
    WHERE o.epoch=? AND o.platform=? AND o.account=? AND o.action=? AND o.status IN ('attempted',?)`)
    .all(a.activationId,ctx.platform,ctx.account,action,includeAcknowledged&&action==='oz.ship'?'acknowledged':'attempted').map(o=>({...o,request:JSON.parse(o.request_json),
      facts:JSON.parse(o.facts_json),aggregate:JSON.parse(o.aggregate_json??'null')}))
    .filter(o=>JSON.parse(o.orders_json).every(id=>ctx.ids.includes(id)) && o.aggregate?.id===ctx.aggregate?.id);
}

export function rejectedNewLossAttempt(action) {
  const ctx=context.getStore(),a=newOrderActivation();
  if(ctx?.aggregate?.kind!=='wb.loss' || ctx.activationId!==a.activationId
    || !['ms.loss.create','ms.loss.append'].includes(action))return null;
  const op=db(a).prepare(`SELECT o.*,i.request_json,i.aggregate_json FROM operation o
    JOIN operation_intent i ON i.operation_key=o.key WHERE o.epoch=? AND o.platform='wb'
    AND o.account=? AND o.action=? ORDER BY o.rowid DESC`).all(a.activationId,ctx.account,action)
    .find(o=>JSON.stringify(JSON.parse(o.orders_json).sort())===JSON.stringify([...ctx.ids].sort())
      && JSON.parse(o.aggregate_json??'null')?.id===ctx.aggregate.id);
  if(op?.status!=='rejected')return null;
  const request=JSON.parse(op.request_json);
  if(op.payload_hash!==sha([request.method,request.path,request.body??null]))throw fail('исходный отклонённый запрос списания изменился');
  return {...op,request};
}

export function hasRejectedNewBatchAttempt(action) {
  const ctx=context.getStore(),a=newOrderActivation();
  if(ctx?.aggregate?.kind!=='oz.batch' || ctx.activationId!==a.activationId
    || !['ms.demand.create','ms.retireorder.create'].includes(action))return false;
  const rows=db(a).prepare(`SELECT o.status,i.aggregate_json FROM operation o
    JOIN operation_intent i ON i.operation_key=o.key WHERE o.epoch=? AND o.platform='oz'
    AND o.account=? AND o.action=?`).all(a.activationId,ctx.account,action)
    .filter(o=>JSON.parse(o.aggregate_json??'null')?.id===ctx.aggregate.id);
  return rows.length>0 && rows.every(r=>r.status==='rejected');
}

function rememberEvidence(d,key,evidence) {
  const row=d.prepare('SELECT evidence_json FROM operation_intent WHERE operation_key=?').get(key);
  if(!row)throw fail('нет исходного запроса для сверки');
  d.prepare('UPDATE operation_intent SET evidence_json=? WHERE operation_key=?')
    .run(JSON.stringify([...JSON.parse(row.evidence_json),{at:new Date().toISOString(),...evidence}]),key);
}

export async function reconcileNewWrite(key) {
  const ctx=context.getStore(),a=newOrderActivation(),d=db(a);
  const action=d.prepare('SELECT action FROM operation WHERE key=?').get(key)?.action;
  const op=pendingNewWrites(action,action==='oz.ship').find(o=>o.key===key);
  if(!op || !writeVerifier || op.payload_hash!==sha([op.request.method,op.request.path,op.request.body??null])) throw fail('исходная попытка не подтверждена');
  const spec=classify(op.request,ctx);
  const evidence=await writeVerifier({request:op.request,spec,ids:JSON.parse(op.orders_json),context:ctx,reconcile:true,intent:op});
  if(evidence?.applied===false && evidence?.confirmedAbsent===true) {
    if(newOrderActivation().activationId!==a.activationId)throw fail('допуск изменился во время сверки');
    d.exec('BEGIN IMMEDIATE');
    try {
      rememberEvidence(d,key,{readback:evidence,prior:{status:op.response_status,body:op.response_body}});
      d.prepare("UPDATE operation SET status='rejected' WHERE key=?").run(key);
      d.exec('COMMIT');
    }catch(e){d.exec('ROLLBACK');throw e;}
    return null;
  }
  if(evidence?.applied!==true || !evidence.result)throw fail('результат операции пока не подтверждён чтением');
  if(newOrderActivation().activationId!==a.activationId)throw fail('допуск изменился во время сверки');
  d.exec('BEGIN IMMEDIATE');
  try {
    if(spec.created)bindNewResource(spec.created,String(evidence.result.id),JSON.parse(op.orders_json),key);
    if(spec.action==='oz.ship') {
      const ids=JSON.parse(op.orders_json),numbers=evidence.result.result;
      if(numbers.length!==1 || numbers[0]!==ids[0])saveNewSplit(d,ctx.account,a.activationId,ids[0],op.facts[0],numbers,
        op.request.body.packages.flatMap(p=>p.products),evidence.facts,key);
    }
    rememberEvidence(d,key,{readback:evidence,prior:{status:op.response_status,body:op.response_body}});
    d.prepare("UPDATE operation SET status='acknowledged',response_status=200,response_body=?,response_type='application/json' WHERE key=?")
      .run(JSON.stringify(evidence.result),key);
    d.exec('COMMIT');
  }catch(e){d.exec('ROLLBACK');throw e;}
  return evidence.result;
}

export function wbTakePlans(account) {
  const a=newOrderActivation();
  return db(a).prepare("SELECT * FROM wb_take_plan WHERE account=? AND epoch=? AND status!='complete' ORDER BY at")
    .all(account,a.activationId).map(r=>({...r,planned:JSON.parse(r.planned_json),orders:JSON.parse(r.orders_json),confirmed:JSON.parse(r.confirmed_json)}));
}
export function beginWbTakePlan(name) {
  const ctx=context.getStore(),a=newOrderActivation();
  if(ctx?.platform!=='wb' || ctx.activationId!==a.activationId || wbTakePlans(ctx.account).length) throw fail('уже есть незавершённый запуск');
  db(a).prepare('INSERT INTO wb_take_plan VALUES(?,?,?,?,?,?,?,?,?)').run(ctx.account,a.activationId,name,null,
    JSON.stringify(ctx.ids),JSON.stringify(ctx.facts.map(f=>({id:f.id,createdAt:f.createdAt,skus:f.order.skus}))),
    '[]','planned',new Date().toISOString());
  return wbTakePlans(ctx.account).find(p=>p.name===name);
}
export async function reconcileWbTakeCreation(name,supply) {
  const ctx=context.getStore(),a=newOrderActivation(),d=db(a);
  const plan=wbTakePlans(ctx?.account).find(p=>p.name===name);
  if(ctx?.aggregate?.kind!=='wb.take' || !plan || !supply?.id || supply.name!==name || supply.done
    || plan.supply && plan.supply!==supply.id || !writeVerifier) throw fail('поставка запуска не подтверждена');
  const body={name};
  const op=d.prepare("SELECT * FROM operation WHERE epoch=? AND platform='wb' AND account=? AND action='wb.supply.create' AND payload_hash=? AND status!='rejected' ORDER BY rowid DESC LIMIT 1")
    .get(a.activationId,ctx.account,sha(['POST','/api/v3/supplies',body]));
  const key=op?.key;
  if(!op || op.epoch!==a.activationId || op.payload_hash!==sha(['POST','/api/v3/supplies',body])) throw fail('нет исходной попытки создания поставки');
  await writeVerifier({request:{kind:'wb',account:ctx.account,method:'POST',path:'/api/v3/supplies',body},
    spec:{action:'wb.supply.create'},result:supply,ids:ctx.ids,context:ctx,reconcile:true});
  if(newOrderActivation().activationId!==a.activationId)throw fail('допуск изменился во время сверки');
  d.exec('BEGIN IMMEDIATE');
  try {
    bindNewResource('wb.supply',supply.id,ctx.ids,key);
    d.prepare("UPDATE operation SET status='acknowledged',response_status=201,response_body=?,response_type='application/json' WHERE key=?")
      .run(JSON.stringify({id:supply.id}),key);
    d.prepare('UPDATE wb_take_plan SET supply=? WHERE account=? AND epoch=? AND name=?').run(supply.id,ctx.account,a.activationId,name);
    d.exec('COMMIT');
  }catch(e){d.exec('ROLLBACK');throw e;}
  ctx.aggregate.id=supply.id;
}
export function confirmWbTakePlan(name,members,complete=false) {
  const ctx=context.getStore(),a=newOrderActivation(),d=db(a);
  const plan=wbTakePlans(ctx?.account).find(p=>p.name===name);
  const excluded=new Set(ctx?.facts?.filter(f=>confirmedWbCancellation(f)
    || (!plan?.confirmed.includes(f.id) && !members.includes(f.id) && (f.returned || (f.order?.supplyId && f.order.supplyId!==plan?.supply)))).map(f=>f.id));
  if(ctx?.aggregate?.kind!=='wb.take' || !plan?.supply || ctx.aggregate.id!==plan.supply
    || !Array.isArray(members) || new Set(members).size!==members.length || members.some(id=>!plan.planned.includes(id))
    || plan.confirmed.some(id=>!members.includes(id)&&!excluded.has(id))
    || complete && plan.planned.some(id=>!members.includes(id)&&!excluded.has(id))) throw fail('состав запуска не подтверждён');
  const confirmed=[...new Set([...plan.confirmed,...members])].sort();
  d.exec('BEGIN IMMEDIATE');
  try {
    d.prepare('UPDATE wb_take_plan SET confirmed_json=?,status=? WHERE account=? AND epoch=? AND name=?')
      .run(JSON.stringify(confirmed),complete?'complete':'partial',ctx.account,a.activationId,name);
    if (complete) {
      d.prepare("UPDATE resource SET orders_json=? WHERE kind='wb.supply' AND account=? AND epoch=? AND id=?")
        .run(JSON.stringify(confirmed), ctx.account, a.activationId, plan.supply);
    }
    for(const op of d.prepare("SELECT * FROM operation WHERE account=? AND epoch=? AND action='wb.supply.add' AND status='attempted'").all(ctx.account,a.activationId)) {
      const ids=JSON.parse(op.orders_json);
      if(ids.every(id=>members.includes(id)) && op.payload_hash===sha(['PATCH',`/api/marketplace/v3/supplies/${plan.supply}/orders`,{orders:ids.map(Number)}]))
        d.prepare("UPDATE operation SET status='acknowledged',response_status=204,response_body=NULL WHERE key=?").run(op.key);
    }
    d.exec('COMMIT');
  }catch(e){d.exec('ROLLBACK');throw e;}
  return confirmed;
}
export function markWbTakePlanUnknown(name) {
  const ctx=context.getStore(),a=newOrderActivation();
  if(ctx?.platform==='wb' && ctx.activationId===a.activationId) {
    db(a).prepare("UPDATE wb_take_plan SET status='unknown' WHERE account=? AND epoch=? AND name=? AND status!='complete'")
      .run(ctx.account,a.activationId,name);
  }
}
export function completeClosedWbTakePlan(account, name, supplyId, members) {
  const a = newOrderActivation(), d = db(a);
  if (!a.accounts.some(x => x.id === account && x.platform === 'wb')) throw fail('кабинет не разрешён');
  const plan = wbTakePlans(account).find(p => p.name === name && p.supply === supplyId);
  if (!plan || !Array.isArray(members) || !members.length || new Set(members).size !== members.length
    || members.some(id => !plan.planned.includes(String(id)))) {
    throw fail('состав закрытой поставки запуска не подтверждён');
  }
  const confirmed = [...new Set([...plan.confirmed, ...members.map(String)])].sort();
  const patchPath = `/api/marketplace/v3/supplies/${supplyId}/orders`;
  d.exec('BEGIN IMMEDIATE');
  try {
    d.prepare("UPDATE wb_take_plan SET confirmed_json=?,status='complete' WHERE account=? AND epoch=? AND name=? AND supply=?")
      .run(JSON.stringify(confirmed), account, a.activationId, name, supplyId);
    d.prepare("UPDATE resource SET orders_json=? WHERE kind='wb.supply' AND account=? AND epoch=? AND id=?")
      .run(JSON.stringify(confirmed), account, a.activationId, supplyId);
    for (const op of d.prepare("SELECT * FROM operation WHERE account=? AND epoch=? AND action='wb.supply.add' AND status='attempted'").all(account, a.activationId)) {
      const ids = JSON.parse(op.orders_json);
      if (op.payload_hash !== sha(['PATCH', patchPath, { orders: ids.map(Number) }])) continue;
      if (ids.some(id => confirmed.includes(id))) {
        d.prepare("UPDATE operation SET status='acknowledged',response_status=204,response_body=NULL WHERE key=?").run(op.key);
      } else {
        d.prepare("UPDATE operation SET status='rejected' WHERE key=?").run(op.key);
      }
    }
    d.exec('COMMIT');
  } catch (e) { d.exec('ROLLBACK'); throw e; }
  return confirmed;
}

function wbTakePatchScope(supplyId,path,body,ctx) {
  if(ctx.aggregate?.kind!=='wb.take')return {scope:supplyId};
  if(path!==`/api/marketplace/v3/supplies/${ctx.aggregate.id}/orders`)throw fail('другая поставка при продолжении запуска');
  const a=newOrderActivation(),d=db(a),payload=sha(['PATCH',path,body]);
  const parents=d.prepare("SELECT * FROM operation WHERE platform='wb' AND account=? AND epoch=? AND action='wb.supply.add' AND status!='acknowledged'")
    .all(ctx.account,a.activationId).filter(op=>{
      const ids=JSON.parse(op.orders_json);
      return ids.every(id=>ctx.ids.includes(id)) && op.payload_hash===sha(['PATCH',path,{orders:ids.map(Number)}]);
    });
  const exact=parents.find(op=>op.payload_hash===payload);
  return {scope:exact?d.prepare('SELECT scope FROM operation_order WHERE operation_key=? LIMIT 1').get(exact.key).scope
    : parents.length?`resume:${sha(parents.map(p=>p.key).sort())}`:supplyId,resumeParents:parents.map(p=>p.key)};
}

// Unknown writes are never repeated. A complete, independent customer-order read
// may confirm their postcondition, including old multi-order attempts after restart.
export async function reconcileNewReserveReleases(ids) {
  assertNewOrderIds(ids);
  const ctx = context.getStore(), a = newOrderActivation(), d = db(a);
  const wanted = new Set(ids.map(String)), confirmed = new Set(), blocked = {};
  const operations = new Map();
  for (const id of wanted) for (const row of d.prepare(`SELECT o.* FROM operation_order x JOIN operation o ON o.key=x.operation_key
    WHERE x.platform=? AND x.account=? AND x.order_id=? AND x.action='ms.reserve.release' AND o.status NOT IN ('acknowledged','rejected')`)
    .all(ctx.platform,ctx.account,id)) operations.set(row.key,row);
  for (const op of operations.values()) {
    const orderIds = JSON.parse(op.orders_json), affected = orderIds.filter(id => wanted.has(id));
    try {
      if (op.epoch !== a.activationId || !writeVerifier) throw fail('нет допуска сверки резерва');
      const owned = d.prepare("SELECT * FROM resource WHERE kind='ms.customerorder' AND account=? AND epoch=?")
        .all(ctx.account,a.activationId);
      const body = orderIds.map(id => {
        const matches = owned.filter(r => r.orders_json === JSON.stringify([id]));
        if (matches.length !== 1 || !/^[A-Za-z0-9_-]+$/.test(matches[0].id)) throw fail('связь заказа МойСклада неоднозначна');
        if(matches[0].creator && d.prepare('SELECT status FROM operation WHERE key=?').get(matches[0].creator)?.status!=='acknowledged') throw fail('связь заказа МойСклада ещё не подтверждена');
        return { meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/customerorder/${matches[0].id}` }, applicable: false };
      });
      const result = await writeVerifier({request:{kind:'ms',account:ctx.account,method:'GET',body},
        spec:{action:'ms.reserve.readback'},ids:orderIds,context:ctx});
      const current = newOrderActivation();
      if (current.activationId !== a.activationId || current.notBefore !== a.notBefore
        || !current.accounts.some(x => x.id === ctx.account && x.platform === ctx.platform)) throw fail('допуск сверки отозван');
      if (!Array.isArray(result) || result.length !== orderIds.length || orderIds.some((id,i) =>
        result[i]?.name !== id || result[i]?.id !== body[i].meta.href.split('/').at(-1)
        || typeof result[i]?.applicable !== 'boolean')) throw fail('неполная сверка резерва');
      const transientReject = orderIds.length === 1 && result[0].applicable === true
        && isTransientMsResponse(op.response_status, op.response_body);
      if (!transientReject) {
        for (const row of result) if (wanted.has(row.name)) {
          if (row.applicable === false) confirmed.add(row.name);
          else blocked[row.name] = 'неизвестный исход прежней попытки: резерв ещё действует, нужна сверка без автоматического повтора';
        }
      }
      if (result.every(row => row.applicable === false) || transientReject) {
        d.exec('BEGIN IMMEDIATE');
        try {
          const latest = d.prepare('SELECT * FROM operation WHERE key=?').get(op.key);
          if (latest?.epoch !== a.activationId || latest.payload_hash !== op.payload_hash
            || latest.orders_json !== op.orders_json) throw fail('журнал резерва изменился');
          if (latest.status !== 'acknowledged' && latest.status !== 'rejected') {
            d.prepare('INSERT OR IGNORE INTO reserve_reconciliation VALUES(?,?,?,?)').run(op.key,new Date().toISOString(),
              JSON.stringify(result),JSON.stringify({status:latest.response_status,body:latest.response_body,type:latest.response_type}));
            if (transientReject) d.prepare("UPDATE operation SET status='rejected' WHERE key=?").run(op.key);
            else d.prepare("UPDATE operation SET status='acknowledged',response_status=200,response_body=?,response_type='application/json' WHERE key=?")
              .run(JSON.stringify(result),op.key);
          }
          d.exec('COMMIT');
        } catch (e) { d.exec('ROLLBACK'); throw e; }
      }
    } catch (e) { for (const id of affected) {confirmed.delete(id);blocked[id]=`сверка резерва не завершена: ${e.message}`;} }
  }
  return {confirmed:[...confirmed],blocked};
}

// Queue readback does not require an order to remain eligible for a new write:
// it may have been cancelled after the original release already succeeded.
export function reconcileNewReserveQueue({account,platform,ids}) {
  const a=newOrderActivation();
  if(!a.accounts.some(x=>x.id===account && x.platform===platform) || !Array.isArray(ids) || !ids.length
    || ids.some(id=>typeof id!=='string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id))) throw fail('нет допуска сверки очереди');
  return context.run({account,platform,ids,activationId:a.activationId,readOnly:true},()=>reconcileNewReserveReleases(ids));
}

// Only a stored batch intent and a complete independent provider readback can acknowledge
// an interrupted creation. This never sends a write or clears a claim for a blind retry.
export async function reconcileNewBatchDocument(request, document) {
  const ctx = context.getStore(), a = newOrderActivation();
  if (!ctx || ctx.activationId !== a.activationId || ctx.aggregate?.kind !== 'oz.batch'
    || request.kind !== 'ms' || request.account !== ctx.account || request.method !== 'POST'
    || !/^\/entity\/(demand|retireorder)$/.test(request.path) || !document?.id || !writeVerifier) throw fail('нет контекста сверки партии');
  const spec = classify(request, ctx), d = db(a);
  let key = sha([ctx.platform, ctx.account, spec.action, [...ctx.ids].sort(), spec.scope]);
  let scope = spec.scope;
  for (let previous = d.prepare('SELECT * FROM operation WHERE key=?').get(key); previous?.status === 'rejected'; previous = d.prepare('SELECT * FROM operation WHERE key=?').get(key)) {
    scope = `retry:${key}`; key = sha([ctx.platform, ctx.account, spec.action, [...ctx.ids].sort(), scope]);
  }
  const op = d.prepare('SELECT * FROM operation WHERE key=?').get(key);
  if (!op || op.epoch !== a.activationId || op.payload_hash !== sha([request.method, request.path, request.body ?? null])
    || JSON.stringify(JSON.parse(op.orders_json).sort()) !== JSON.stringify(ctx.ids)) throw fail('нет совпадающего намерения в журнале допуска');
  if (document.externalCode !== request.body.externalCode) throw fail('ключ найденного документа отличается от партии');
  await writeVerifier({ request, spec, result: document, ids: ctx.ids, context: ctx });
  if (newOrderActivation().activationId !== a.activationId) throw fail('допуск изменился во время сверки');
  d.exec('BEGIN IMMEDIATE');
  try {
    bindNewResource(spec.created, String(document.id), ctx.ids, key);
    d.prepare("UPDATE operation SET status='acknowledged',response_status=200,response_body=?,response_type='application/json' WHERE key=?")
      .run(JSON.stringify(document), key);
    d.exec('COMMIT');
  } catch (e) { d.exec('ROLLBACK'); throw e; }
}

function classify({kind,path,method,body},ctx) {
  if(ctx.aggregate?.kind==='oz.reserve' && !(kind==='ms' && method==='POST' && path==='/entity/customerorder')) {
    throw fail('контекст резерва Ozon разрешает только снятие проведения заказа');
  }
  if(ctx.aggregate?.kind==='wb.active' && !(ctx.aggregate.purpose==='resend' && kind==='wb' && method==='PUT'
    && /^\/api\/v3\/orders\/\d+\/meta\/sgtin$/.test(path)
    || ctx.aggregate.purpose==='demand' && kind==='ms' && method==='POST'
      && (path==='/entity/customerorder' || /^\/entity\/demand(?:\/[^/]+\/positions)?$/.test(path)))) {
    throw fail('контекст активных заказов разрешает только выбранное действие');
  }
  if(ctx.aggregate?.kind==='wb.retire' && !(kind==='ms' && method==='POST'
    && /^\/entity\/retireorder(?:\/[^/]+\/positions)?$/.test(path))) {
    throw fail('контекст вывода кодов разрешает только вывод кодов этой поставки');
  }
  if(ctx.aggregate?.kind==='wb.deliver' && !(kind==='wb'
    && ((path===`/api/v3/supplies/${ctx.aggregate.id}/deliver` && method==='PATCH')
      || (path===`/api/v3/supplies/${ctx.aggregate.id}/trbx` && method==='POST')))) {
    throw fail('контекст закрытия разрешает только короба и передачу этой поставки');
  }
  if(ctx.aggregate?.kind==='wb.loss' && (kind!=='ms'
    || !(/^\/entity\/loss(?:\/[^/]+\/positions)?$/.test(path) && method==='POST')
      && !(/^\/entity\/demand\/[^/]+\/positions\/[^/]+$/.test(path) && ['PUT','DELETE'].includes(method)))) {
    throw fail('контекст ненайденных разрешает только списание и уменьшение отгрузки');
  }
  let m;
  if (kind==='wb') {
    if (method==='PUT' && (m=/^\/api\/v3\/orders\/(\d+)\/meta\/sgtin$/.exec(path))) {
      const previous=db(newOrderActivation()).prepare(`SELECT o.* FROM operation_order x JOIN operation o ON o.key=x.operation_key
        WHERE x.platform='wb' AND x.account=? AND x.order_id=? AND x.action='wb.order.marking'
        ORDER BY o.rowid DESC LIMIT 1`).get(ctx.account,m[1]);
      const payload=sha([method,path,body ?? null]);
      const scope=!previous ? '' : previous.payload_hash===payload
        ? db(newOrderActivation()).prepare('SELECT scope FROM operation_order WHERE operation_key=? LIMIT 1').get(previous.key).scope
        : `after:${previous.key}`;
      return {action:'wb.order.marking',ids:[m[1]],scope};
    }
    if (method==='POST' && path==='/api/v3/supplies') return {action:'wb.supply.create',
      ...(ctx.cancellationIds ? {ids:ctx.cancellationIds,scope:`cancel:${ctx.aggregate?.id ?? ctx.ids.join(',')}`} : {scope:String(body?.name ?? '')}),created:'wb.supply'};
    if (method==='PATCH' && (m=/^\/api\/marketplace\/v3\/supplies\/([^/]+)\/orders$/.exec(path))) {
      assertNewResource('wb.supply',m[1]);
      const ids=body?.orders?.map(String);
      if(ctx.cancellationIds && (!ids?.length || ids.some(id=>!ctx.cancellationIds.includes(id)))) throw fail('переносится не ненайденный заказ');
      return {action:'wb.supply.add',ids,...(ctx.cancellationIds ? {scope:`cancel:${m[1]}`} : wbTakePatchScope(m[1],path,body,ctx))};
    }
    if ((m=/^\/api\/v3\/supplies\/([^/]+)\/(trbx|deliver)$/.exec(path)) && method===(m[2]==='trbx'?'POST':'PATCH')) {
      assertNewResource('wb.supply',m[1],{exact:true}); return {action:m[2]==='trbx'?'wb.supply.boxes':'wb.supply.deliver',scope:m[1]};
    }
  }
  if (kind==='oz' && method==='POST') {
    const actions={'/v6/fbs/posting/product/exemplar/create-or-get':'oz.exemplar.create',
      '/v6/fbs/posting/product/exemplar/set':'oz.exemplar.set','/v4/posting/fbs/ship':'oz.ship'};
    if (actions[path]) return {action:actions[path],ids:[String(body?.posting_number)],scope:''};
  }
  if (kind==='ms') {
    if (path==='/entity/customerorder' && method==='POST' && Array.isArray(body) && body.length) {
      const ids=[];
      for(const item of body) {
        if(Object.keys(item).some(k=>!['meta','applicable'].includes(k)) || item.applicable!==false) throw fail('неизвестное изменение резерва');
        const id=/\/entity\/customerorder\/([^/?]+)$/.exec(item.meta?.href ?? '')?.[1];
        const row=assertNewResource('ms.customerorder',id); ids.push(...JSON.parse(row.orders_json));
      }
      return {action:'ms.reserve.release',ids:[...new Set(ids)],scope:''};
    }
    if ((m=/^\/entity\/(demand|loss|retireorder)(?:\/([^/]+)(?:\/(positions)(?:\/([^/]+))?)?)?$/.exec(path))) {
      const [,type,id,positions]=m;
      if (!id && method==='POST' && body && !Array.isArray(body)) return {action:`ms.${type}.create`,scope:'',created:`ms.${type}`};
      if (id) {
        assertNewResource(`ms.${type}`,id);
        if (positions && method==='POST') return {action:`ms.${type}.append`,scope:`${id}:${sha(body)}${ctx.aggregate?.kind==='wb.loss'?':'+sha(ctx.aggregate.lossIds):''}`};
        if(type==='demand' && ['PUT','DELETE'].includes(method)) return {action:'ms.demand.adjust',scope:`${id}:${sha([path,body])}`};
      }
    }
  }
  throw fail('неизвестная внешняя операция');
}

export function isNewOrderRead({kind,path,method='GET'}) {
  const clean=path.split('?')[0];
  if(['wb','ms'].includes(kind) && method==='GET') return true;
  if(kind==='ms' && method==='POST' && /^\/entity\/(product|variant)\/[^/?]+\/export\/?$/.test(clean)) return true;
  if(kind==='wb' && method==='POST' && ['/api/v3/orders/stickers','/api/v3/orders/status','/api/marketplace/v3/orders/meta'].includes(clean)) return true;
  if(kind==='wb' && method==='POST' && /^\/api\/v3\/supplies\/[^/]+\/trbx\/stickers$/.test(clean)) return true;
  return kind==='oz' && method==='POST' && ['/v4/posting/fbs/unfulfilled/list','/v3/posting/fbs/list','/v3/posting/fbs/get',
    '/v2/posting/fbs/get-by-barcode',
    '/v1/posting/fbs/restrictions','/v3/product/info/list','/v1/carriage/get','/v1/returns/list',
    '/v2/carriage/delivery/list','/v2/posting/fbs/package-label','/v3/posting/fbs/package-label/create','/v2/posting/fbs/package-label/get','/v5/fbs/posting/product/exemplar/status'].includes(clean);
}

export function assertNewOrderSendAllowed(request) {
  if (isNewOrderRead(request)) return;
  const a = newOrderActivation(), ctx = context.getStore();
  if (!ctx || ctx.readOnly || ctx.account !== request.account || ctx.activationId !== a.activationId
    || !a.accounts.some(x => x.id === ctx.account && x.platform === ctx.platform)
    || !a.actions.includes(classify(request, ctx).action)
    || (request.kind === 'ms' && process.env.MS_WRITE !== '1')) throw fail('допуск отозван в сетевой очереди');
}

export async function newOrderTransport(request,send,releaseSlot) {
  if(isNewOrderRead(request)) return send();
  const a=newOrderActivation(); const ctx=context.getStore();
  if(!ctx || ctx.readOnly || ctx.account!==request.account || ctx.activationId!==a.activationId) throw fail('запись вне проверенного контекста');
  if(request.kind==='wb' && process.env.WB_WRITE!=='1' && process.env.WB_SANDBOX!=='1') throw fail('WB_WRITE выключен');
  if(request.kind==='oz' && process.env.OZON_WRITE!=='1') throw fail('OZON_WRITE выключен');
  if(request.kind==='ms' && process.env.MS_WRITE!=='1') throw fail('MS_WRITE выключен');
  const spec=classify(request,ctx); const ids=spec.ids ?? ctx.ids;
  if (ctx.aggregate?.retireOnly && spec.action !== 'ms.retireorder.create') throw fail('контекст исключений разрешает только вывод кодов партии');
  assertNewOrderIds(ids);
  if(!ids.length || !a.actions.includes(spec.action)) throw fail('действие не разрешено');
  // Re-read provider facts after every network queue/slot and before claiming an attempt.
  const facts=await resolver({account:ctx.account,platform:ctx.platform,ids,aggregate:ctx.aggregate});
  if(!Array.isArray(facts) || facts.length!==ids.length) throw fail('неполный readback перед записью');
  for(const id of ids) validateAggregateFact(a,ctx.account,ctx.platform,id,facts.find(x=>x.id===id),ctx.aggregate);
  if(ctx.aggregate?.kind==='wb.active' && ['wb.order.marking','ms.reserve.release'].includes(spec.action)) {
    for(const id of ids) validateFact(a,ctx.account,ctx.platform,id,facts.find(x=>x.id===id));
  }
  if(spec.action.startsWith('oz.') && facts.some(x=>x.providerStatus!=='awaiting_packaging')) throw fail('Ozon уже обработан или не готов к сборке');
  if(spec.action==='wb.supply.add' && facts.some(x=>ctx.cancellationIds
    ? !['new','confirm'].includes(x.providerStatus) : x.providerStatus!=='new')) throw fail('задание WB уже принято в работу');
  if(spec.action==='wb.order.marking' && facts.some(x=>!['new','confirm'].includes(x.providerStatus))) throw fail('окно передачи маркировки WB закрыто');
  const current=newOrderActivation();
  if(current.activationId!==a.activationId || current.notBefore!==a.notBefore || !current.actions.includes(spec.action)
    || !current.accounts.some(x=>x.id===ctx.account && x.platform===ctx.platform)
    || (request.kind==='ms' && process.env.MS_WRITE!=='1') || (request.kind==='oz' && process.env.OZON_WRITE!=='1')
    || (request.kind==='wb' && process.env.WB_WRITE!=='1' && process.env.WB_SANDBOX!=='1')) throw fail('допуск отозван во время проверки');
  const d=db(current); const payload=sha([request.method,request.path,request.body ?? null]);
  if(spec.action==='ms.reserve.release' && ((ctx.platform==='wb' && ctx.reserveSupply) || ctx.aggregate?.kind==='oz.reserve')) {
    if(!writeVerifier) throw fail('нет проверки проведённой отгрузки перед снятием резерва');
    await writeVerifier({request,spec:{action:'ms.reserve.prerequisite'},ids,context:ctx});
  }
  let key=sha([ctx.platform,ctx.account,spec.action,[...ids].sort(),spec.scope]);
  let scope=spec.scope;
  // Отказ авторизации или лимит не превращаем в неизвестное списание. Каждую попытку сохраняем.
  for(let previous=d.prepare('SELECT * FROM operation WHERE key=?').get(key);previous?.status==='rejected';previous=d.prepare('SELECT * FROM operation WHERE key=?').get(key)) {
    if(previous.payload_hash!==payload)throw fail('состав повторного запроса изменился');
    scope=`retry:${key}`;key=sha([ctx.platform,ctx.account,spec.action,[...ids].sort(),scope]);
  }
  let retry=false;
  for(const id of ids) {
    const pendings=d.prepare(`SELECT o.* FROM operation_order x JOIN operation o ON o.key=x.operation_key
      WHERE x.platform=? AND x.account=? AND x.order_id=? AND x.action=? AND o.status NOT IN ('acknowledged','rejected')`)
      .all(ctx.platform,ctx.account,id,spec.action);
    for(const pending of pendings) {
      if(spec.action==='oz.exemplar.create' && pending.key===key && pending.payload_hash===payload
        && d.prepare('SELECT 1 FROM operation_intent WHERE operation_key=?').get(key)) {
        retry=true;continue;
      }
      if(spec.action==='wb.supply.add' && ctx.aggregate?.kind==='wb.take' && spec.resumeParents?.includes(pending.key)) {
        if(facts.some(f=>f.providerStatus!=='new' || f.order?.supplyId)) throw fail('повтор запуска не подтверждён свежим составом');
        if(pending.key===key)retry=true;
        continue;
      }
      if(pending.key!==key || pending.payload_hash!==payload || !writeVerifier
        || !['wb.order.marking','oz.exemplar.set','ms.demand.adjust','wb.supply.deliver'].includes(spec.action)) throw fail('неизвестный исход прежней попытки требует сверки');
      const evidence=await writeVerifier({request,spec,ids,context:ctx,reconcile:true,intent:pending});
      if(evidence?.applied===true) {
        d.prepare("UPDATE operation SET status='acknowledged',response_status=204,response_body=NULL WHERE key=?").run(key);
        return new Response(null,{status:204});
      }
      const allowRetry=(spec.action==='ms.demand.adjust' && evidence?.applied===false)
        || (spec.action==='wb.supply.deliver' && evidence?.applied===false && pending.response_status!==null && pending.response_status>=400)
        || (['wb.order.marking','oz.exemplar.set'].includes(spec.action) && evidence?.applied===false && [502,503,504].includes(pending.response_status));
      if(!allowRetry) throw fail('запись не подтверждена чтением');
      retry=true;
    }
  }
  const old=d.prepare('SELECT * FROM operation WHERE key=?').get(key);
  if(old?.status==='acknowledged' && old.payload_hash===payload && spec.action==='oz.exemplar.create'
    && d.prepare('SELECT 1 FROM operation_intent WHERE operation_key=?').get(key))retry=true;
  if(old && !retry) {
    if(old.status==='acknowledged' && old.payload_hash===payload) {
      // An integration may have conducted the customer order again since the
      // original acknowledgement. Cached success alone must not clear its queue.
      if(['ms.reserve.release','wb.order.marking'].includes(spec.action)) {
        if(!writeVerifier) throw fail('нет чтения для подтверждения снятия резерва');
        releaseSlot?.();
        await writeVerifier({request,spec,result:old.response_body?JSON.parse(old.response_body):null,ids,context:ctx});
      }
      return new Response(old.response_body || null,{status:old.response_status,headers:{'content-type':old.response_type ?? 'application/json'}});
    }
    throw fail('предыдущая попытка требует сверки, автоматический повтор запрещён');
  }
  if(!retry) {
    const before=['ms.demand.append','ms.retireorder.append','ms.loss.append'].includes(spec.action)
      ? await writeVerifier({request,spec,ids,context:ctx,prepare:true}) : undefined;
    if(before)request={...request,before};
    d.exec('BEGIN IMMEDIATE');
    try {
      d.prepare('INSERT INTO operation(key,epoch,platform,account,action,orders_json,payload_hash,status,at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(key,a.activationId,ctx.platform,ctx.account,spec.action,JSON.stringify(ids),payload,'attempted',new Date().toISOString());
      const claim=d.prepare('INSERT INTO operation_order VALUES(?,?,?,?,?,?)');
      for(const id of ids) claim.run(ctx.platform,ctx.account,id,spec.action,scope,key);
      d.prepare('INSERT INTO operation_intent VALUES(?,?,?,?,?)').run(key,
        JSON.stringify({kind:request.kind,account:request.account,method:request.method,path:request.path,body:request.body,before}),
        JSON.stringify(facts),JSON.stringify(ctx.aggregate??null),'[]');
      d.exec('COMMIT');
    } catch {d.exec('ROLLBACK'); throw fail('повтор или пересекающаяся операция');}
  }
  if(retry && d.prepare('SELECT 1 FROM operation_intent WHERE operation_key=?').get(key))
    rememberEvidence(d,key,{retry:spec.action,prior:{status:old?.status,responseStatus:old?.response_status,body:old?.response_body}});
  if(retry)d.prepare("UPDATE operation SET status='attempted' WHERE key=?").run(key);
  // Неизвестный исход сохраняется до сверки; исходный запрос и прежние ответы не стираются.
  let response;
  try { response=await send(); }
  catch (e) {
    if(spec.action==='ms.reserve.release') d.prepare('UPDATE operation SET response_body=?,response_type=? WHERE key=?')
      .run(JSON.stringify({transportError:e.name ?? 'Error'}),'application/vnd.fbs.transport-error+json',key);
    throw e;
  }
  // Preserve the provider response before any JSON/business/readback check can fail.
  let savedResponseBody=null;
  {
    try {
      const evidence=await response.clone().text();
      if(evidence.length>4*1024*1024) throw fail('ответ записи слишком большой');
      savedResponseBody=evidence;
      d.prepare('UPDATE operation SET response_status=?,response_body=?,response_type=? WHERE key=?')
        .run(response.status,evidence,response.headers.get('content-type'),key);
    } catch(e) {
      d.prepare('UPDATE operation SET response_status=?,response_body=?,response_type=? WHERE key=?')
        .run(response.status,JSON.stringify({responseReadError:e.name ?? 'Error'}),'application/vnd.fbs.transport-error+json',key);
      throw e;
    }
  }
  if(!response.ok) {
    if([401,403,429].includes(response.status) || (request.kind==='ms' && isMsConcurrentReject(response.status,savedResponseBody)))
      d.prepare("UPDATE operation SET status='rejected' WHERE key=?").run(key);
    return response;
  }
  const raw=await response.clone().text();
  if(raw.length>4*1024*1024) throw fail('ответ записи слишком большой');
  let result;
  try {result=raw ? JSON.parse(raw) : null;} catch {throw fail('неоднозначный ответ записи');}
  if(result?.errors || result?.error || (Array.isArray(result) && result.some(x=>x?.errors))) throw fail('ответ содержит частичную ошибку');
  if(spec.created) {
    if(!result?.id) throw fail('создание не вернуло идентификатор');
    bindNewResource(spec.created,String(result.id),ids,key);
    if(spec.created==='wb.supply' && ctx.aggregate?.kind==='wb.take') {
      d.prepare('UPDATE wb_take_plan SET supply=? WHERE account=? AND epoch=? AND name=?')
        .run(String(result.id),ctx.account,a.activationId,ctx.aggregate.name);
      ctx.aggregate.id=String(result.id);
    }
  }
  if(spec.action==='oz.ship') {
    const numbers=result?.result ?? result;
    if(!Array.isArray(numbers) || !numbers.length || numbers.some(x=>typeof x!=='string') || new Set(numbers).size!==numbers.length) throw fail('Ozon не подтвердил номера отправлений');
    if(numbers.length!==1 || numbers[0]!==ids[0]) {
      const children=await resolver({account:ctx.account,platform:'oz',ids:numbers,aggregate:null});
      const root=facts[0]; const baseline=pendingOrdersAllowed(a)?null:protectedJson(a.knownOldOzonFile);
      const totals=items=>{
        const sum=new Map(); for(const p of items) {
          if(!Number.isSafeInteger(Number(p.product_id)) || !Number.isSafeInteger(Number(p.quantity)) || Number(p.quantity)<=0) throw fail('неполный состав разделения');
          const key=String(p.product_id);sum.set(key,(sum.get(key)??0)+Number(p.quantity));
        }return JSON.stringify([...sum].sort());
      };
      if(!Array.isArray(children) || children.length!==numbers.length || children.some(c=>!numbers.includes(c.id)
        || c.rootOrderId!==root.rootOrderId || c.rootOrderNumber!==root.rootOrderNumber
        || !c.complete || !c.identityVerified || c.cancelled!==false || c.returned!==false
        || (c.parentPosting && c.parentPosting!==ids[0]) || !Array.isArray(c.products)
        || Date.now()-stamp(c.observedAt)>60_000 || baseline?.postings.includes(c.id))) throw fail('неподтверждённая родословная разделения');
      if(totals(children.flatMap(c=>c.products))!==totals((request.body?.packages??[]).flatMap(p=>p.products??[]))) throw fail('состав дочерних отправлений отличается от ship');
      d.exec('BEGIN IMMEDIATE');
      try {
        saveNewSplit(d,ctx.account,a.activationId,ids[0],root,numbers,(request.body?.packages??[]).flatMap(p=>p.products??[]),children,key);
        d.exec('COMMIT');
      }
      catch(e){d.exec('ROLLBACK');throw fail('конфликт родословной отправлений');}
    }
  }
  if(spec.action==='ms.reserve.release' && (!Array.isArray(result) || result.length!==request.body.length
    || result.some(x=>x.errors || x.applicable!==false))) throw fail('частичное снятие резерва требует сверки');
  // Keep the accepted response even when asynchronous provider readback times out.
  // The operation remains attempted and cannot be sent a second time.
  if(spec.action==='oz.ship') d.prepare('UPDATE operation SET response_status=?,response_body=?,response_type=? WHERE key=?')
    .run(response.status,raw,response.headers.get('content-type'),key);
  if(writeVerifier) await writeVerifier({request,spec,result,ids,context:ctx});
  d.prepare('UPDATE operation SET status=?,response_status=?,response_body=?,response_type=? WHERE key=?')
    .run('acknowledged',response.status,raw,response.headers.get('content-type'),key);
  return response;
}

export const newOrderBackgroundAllowed = () => newOrdersEnabled() && process.env.FBS_WORKERS_ENABLED==='1';
export function checkNewOrderStorage() {
  db(newOrderActivation()).prepare('SELECT key FROM operation LIMIT 1').get();
}
export function closeNewOrderLedger() { database?.close(); database=null; databasePath=null; }
// Read-only карта владельцев поставок WB для раздела «Итоги» (восстановление кабинета исторических строк).
export function listWbSupplyOwners() {
  if (!newOrdersEnabled()) return [];
  try {
    const a = newOrderActivation();
    const d = db(a);
    const bySupply = new Map();
    for (const r of d.prepare("SELECT account, id FROM resource WHERE kind = 'wb.supply'").all()) {
      if (r.id && r.account) bySupply.set(String(r.id), { supply: String(r.id), acc: String(r.account), name: '' });
    }
    for (const r of d.prepare('SELECT account, supply, name FROM wb_take_plan WHERE supply IS NOT NULL').all()) {
      if (!r.supply || !r.account) continue;
      const cur = bySupply.get(String(r.supply)) ?? { supply: String(r.supply), acc: String(r.account), name: '' };
      if (!cur.name && r.name) cur.name = String(r.name);
      bySupply.set(cur.supply, cur);
    }
    return [...bySupply.values()];
  } catch {
    return [];
  }
}
