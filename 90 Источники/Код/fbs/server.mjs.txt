// Локальный сервер: раздаёт PWA и проксирует запросы к WB / МойСклад,
// чтобы токены не уезжали в браузер. Зависимостей нет, только stdlib Node.
import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { readFile, rename, mkdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac, createHash, timingSafeEqual, randomBytes, scryptSync } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createMsRequestQueue } from './ms-request-queue.mjs';
import { readPagedRows } from './paged-rows.mjs';
import { fromRuLayout } from './static/scan-code.mjs';
export { fromRuLayout } from './static/scan-code.mjs';
import { initInventory, inventoryState, openInventory, editInventory, addInventoryPlace, inventoryPlan } from './inventory.mjs';
import { initReceiving, createReceivingController } from './receiving.mjs';
import { initReturns, createReturnsController } from './returns.mjs';
import { buildStats, buildStatsCsv, normalizeAccFilter, parsePeriod, ACCOUNT_META } from './stats.mjs';
import { initOzBatches, createOzBatches, batchPostings, ozShipStamp } from './ozon-batches.mjs';
import { initOzLabels, saveOzLabel, ozLabelMetadata } from './ozon-labels.mjs';
import { assertTransportAdmission, withAdmittedMarking, operationalRouteBlocked, backgroundProcessingAllowed } from './admission.mjs';
import { warehouseEnabled, warehouseRouteAllowed, withWarehouseRequest, currentWarehouseContext,
  warehouseTransport, setWarehouseReadClient, closeWarehouseLedger, checkWarehouseStorage,
  assertWarehouseSendAllowed, verifyWarehouseDocument, withWarehouseWriteIntent,
  legacyWarehouseDocuments, reconcileWarehouseCreation, reconcileLegacyWarehouseOperations, inventoryWarehouseIntents,
  isWarehouseIntentRejected, isWarehouseWorkRejected, withWarehouseAccount, listSlotWarehouseOps } from './warehouse-runtime.mjs';
import { newOrdersEnabled, newOrderActivation, setNewOrderResolver, withNewOrders, currentNewOrderContext,
  assertNewOrderIds, assertNewResource, ownedNewResource, bindNewResource, newOrderTransport,
  newDocumentCode, newDocumentName, newOrderBackgroundAllowed, isNewOrderRead, closeNewOrderLedger,
  pendingOrdersAllowed, admittedOrderCreatedAt, eligibleNewOrderFact, verifiedNewSplit, setNewOrderWriteVerifier, newSplitEvidence, assertNewUnitIds,
  reconcileNewBatchDocument, withNewOrderCancellation, reconcileNewReserveReleases, reconcileNewReserveQueue,
  pendingNewWrites, reconcileNewWrite, rejectedNewDocumentBody, rejectedNewLossAttempt, hasRejectedNewBatchAttempt,
  checkNewOrderStorage, assertNewOrderSendAllowed, confirmedWbCancellation, wbTakePlans, beginWbTakePlan,
  confirmWbTakePlan, markWbTakePlanUnknown, reconcileWbTakeCreation, completeClosedWbTakePlan, isTransientMsResponse, listWbSupplyOwners } from './new-order-runtime.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '..');
const STATIC = join(ROOT, 'static');
// Данные держим отдельно от кода: на сервере обновление — это перезалив каталога приложения,
// а в data/ лежит единственная в мире связка «задание ↔ код маркировки ↔ стикер» и учётки.
// Ни то, ни другое не восстановить ни из WB, ни из МойСклада. На маке путь прежний.
const DATA = process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : join(ROOT, 'data');
const PORT = Number(process.env.PORT ?? 8443);
const SESSION_DAYS = 30;

// У Node fetch свой таймаут — пять минут, и это не запас, а простой всей смены: вызовы WB идут
// одной очередью, поэтому зависший запрос держит и остальные телефоны. Режем целиком вместе
// с чтением тела, поэтому не 15 секунд: страница заданий — это 600 КБ на медленном канале.
const API_TIMEOUT = 30_000;
export const msRateOptions = (env = process.env) => {
  const inTest = Boolean(env.NODE_TEST_CONTEXT);
  const max = Number(env.FBS_MS_RATE_MAX ?? 9);
  const win = Number(env.FBS_MS_RATE_WINDOW_MS ?? (inTest ? 30 : 3000));
  const cd = Number(env.FBS_MS_RATE_COOLDOWN_MS ?? (inTest ? 30 : 1500));
  return {
    maxRequests: Number.isFinite(max) ? max : 9,
    windowMs: Number.isFinite(win) && win > 0 ? win : (inTest ? 30 : 3000),
    minCooldownMs: Number.isFinite(cd) && cd > 0 ? cd : (inTest ? 30 : 1500),
  };
};
const msQueues = {
  1: createMsRequestQueue(3, undefined, msRateOptions()),
  2: createMsRequestQueue(3, undefined, msRateOptions()),
};

const isSandbox = () => process.env.WB_SANDBOX === '1';

// Запись в боевой WB. Песочнице можно всё, бою — только когда владелец явно разрешил на время
// проверки: WB_WRITE=1 в .env. Флагом, а не правкой кода: сервер слушает всю локальную сеть,
// телефоны смены ходят этим же кодом, и снятый барьер должен сниматься на один запуск сервера
// и возвращаться сам. Через него идут все четыре пишущих пути — прокси, запуск в сборку,
// передача в доставку и отправка кодов ЧЗ.
const mayWriteProd = () => isSandbox() || process.env.WB_WRITE === '1';

// Кабинетов два, и работают с ними одновременно: один телефон разбирает поставку Альфы,
// другой — Беты. Поэтому кабинет живёт не в переменной сервера, а в куке телефона и едет
// с запросом через AsyncLocalStorage — иначе пришлось бы тащить его параметром через всю цепочку
// «ручка → кэш → очередь → fetch».
// Площадка — поле кабинета, а не часть его номера: `'1'` и `'2'` уже лежат в базе (`spread.acc`)
// и в `externalCode` документов раскладки МойСклада («spread:<сектор>:1:<день>»), и ключ
// «wb:1» из плана задвоил бы проведённые перемещения в день выкатки. Кабинет Ozon один
// и без нумерации — как и его ключи в .env.
const ACCOUNT_NAMES = [
  { id: '1', platform: 'wb', name: 'Альфа' },
  { id: '2', platform: 'wb', name: 'Бета' },
  { id: 'oz', platform: 'oz', name: 'Бета · Ozon' },
];
// Кабинет считается заведённым, если под него есть токен: с одним WB_TOKEN приложение работает
// как раньше, выбирать не из чего.
const hasKeys = (a) => (a.platform === 'oz'
  ? !!(process.env.OZON_CLIENT_ID && process.env.OZON_API_KEY)
  : !!process.env[`WB_TOKEN_${a.id}`]);
export const accounts = () => ACCOUNT_NAMES.filter(hasKeys);

const accStore = new AsyncLocalStorage();
const accId = () => accStore.getStore() ?? accounts()[0]?.id ?? '';
// Без нумерованных токенов кабинет один и он WB — как было до кабинетов вовсе.
const platformOf = () => accounts().find((a) => a.id === accId())?.platform ?? 'wb';
// Тесты и разовые проверки зовут клиентов площадок от имени кабинета, минуя куку.
export const runAs = (id, fn) => accStore.run(id, fn);

// Имя задаёт сервер в момент создания: часы телефона и присланное name не влияют на поставку.
export function newSupplyName(at = new Date()) {
  const cabinet = accounts().find((a) => a.id === accId())?.name || 'WB';
  const timeZone = 'Europe/Moscow';
  return `${at.toLocaleDateString('ru-RU', { timeZone })} ${cabinet} ${at.toLocaleTimeString('ru-RU', {
    timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  })}`;
}

// Кто работает — берём из сессии, а не из тела запроса: имя это подпись работы, и присланное
// телефоном значение подделывалось бы одной правкой в консоли. Лежит рядом с кабинетом,
// чтобы не тащить параметр через каждую ручку.
const meStore = new AsyncLocalStorage();
const demandCutStore = new AsyncLocalStorage();
const meName = () => meStore.getStore()?.name || 'без имени';
// В лог необратимых кнопок пишем логин, а не имя: тёзки в разных учётках — разные люди,
// и разбирать «кто закрыл поставку в 14:20» надо тем же ключом, каким подписаны учётки.
const meLogin = () => meStore.getStore()?.login ?? '?';
// Один кабинет и без нумерованных токенов: .env со старым WB_TOKEN продолжает работать.
const wbToken = () => process.env[`WB_TOKEN_${accId()}`] ?? process.env.WB_TOKEN;
// Кэши общие на процесс, а данные у кабинетов разные — ключ подписываем кабинетом.
const ck = (id) => `${accId()}|${id}`;
function setCached(map, key, val, max = 2000) {
  if (map.has(key)) map.delete(key);
  else while (map.size >= max) map.delete(map.keys().next().value);
  map.set(key, val);
  return val;
}

// Admission can explicitly include pending orders of any age. Provider status,
// identity and the durable operation journal still control every external action.
const admissionFacts = new Map();
const verifiedLegacyDocs = new Map();
const eligibleCreation = row => {
  if (!newOrdersEnabled()) return false;
  const created = Date.parse(row?.createdAt ?? row?.created_at);
  const a=newOrderActivation();
  return Number.isFinite(created) && (pendingOrdersAllowed(a) || created >= Date.parse(a.notBefore)) && created <= Date.now();
};
async function resolveNewOrderFacts({ account, platform, ids, aggregate }) {
  const requestedIds=ids;
  if(['wb.take','wb.active'].includes(aggregate?.kind))ids=aggregate.ids;
  if (account !== accId() || platform !== platformOf()) throw new Error('FBS: неверный кабинет проверки');
  const observedAt = new Date().toISOString();
  if (platform === 'oz') {
    let frozenBatch = null;
    if (aggregate?.kind === 'oz.batch') {
      const batch = await ozBatches.get(aggregate.id);
      frozenBatch = batch;
      const fullIds = aggregate.retireOnly ? aggregate.batchIds : aggregate.ids;
      if (batch.account !== account || batch.epoch !== newOrderActivation().activationId
        || !Array.isArray(fullIds) || JSON.stringify(batchPostings(batch)) !== JSON.stringify([...fullIds].sort())
        || ids.some(id => !aggregate.ids.includes(id))) throw new Error('FBS: точный состав партии или период активации изменился');
      if (aggregate.retireOnly) {
        // Исключать можно только подтверждённые отмены; состав исходной партии сохраняется.
        for (const row of batch.snapshot.filter(r => !aggregate.ids.includes(r.posting))) {
          for (const number of row.result) {
            const p = await ozBatchPosting(number);
            if (p?.posting_number !== number || !['cancelled', 'returned'].includes(p.status)) {
              throw new Error('FBS: исключённое отправление больше не отменено — откройте вывод заново');
            }
          }
        }
      }
      const d = await getDb();
      for (const row of batch.snapshot.filter(r => ids.includes(r.posting))) {
        const live = d.prepare('SELECT * FROM oz_ship WHERE posting=?').get(row.posting);
        if (!live || ozShipStamp(live) !== row.shipStamp
          || d.prepare('SELECT batch FROM oz_batch_member WHERE account=? AND posting=?').get(account, row.posting)?.batch !== batch.id) {
          throw new Error('FBS: журнал сборки или принадлежность отправления партии изменились');
        }
        for (const code of row.codes) {
          const mark = d.prepare("SELECT ki,sku,wbAt,supply FROM mark WHERE src='oz' AND orderId=?").get(code.orderId);
          if (!mark?.wbAt || mark.ki !== code.ki || mark.sku !== code.sku || mark.supply !== row.supply) {
            throw new Error('FBS: маркировка партии изменилась перед записью');
          }
        }
      }
    }
    const facts = [];
    for (const id of ids) {
      const split=newSplitEvidence(account,id);
      if(split) {
        const children=await resolveNewOrderFacts({account,platform,ids:split.children,aggregate:null});
        const quantities=items=>{
          const totals=new Map();for(const item of items) totals.set(String(item.product_id),(totals.get(String(item.product_id))??0)+Number(item.quantity));
          return JSON.stringify([...totals].sort());
        };
        const complete=children.length===split.children.length && children.every(c=>c.complete && c.identityVerified
          && c.rootOrderId===split.fact.rootOrderId && c.rootOrderNumber===split.fact.rootOrderNumber
          && (!c.parentPosting || c.parentPosting===id)
          && (!split.pending || ['awaiting_deliver','delivering','driver_pickup','delivered'].includes(c.providerStatus)))
          && quantities(children.flatMap(c=>c.products))===quantities(split.products);
        facts.push({...split.fact,observedAt,source:split.pending?'oz:ship-response+fresh-children':'oz:confirmed-split+fresh-children',complete,
          cancelled:children.some(c=>c.cancelled),returned:children.some(c=>c.returned),providerStatus:'awaiting_deliver'});
        continue;
      }
      const p = await ozBatchPosting(id);
      facts.push({ id: p?.posting_number, account, platform, createdAt: p?.in_process_at,
        creationSource: 'provider_in_process_at', observedAt, source: 'oz:/v3/posting/fbs/get:in_process_at',
        rootOrderId: String(p?.order_id ?? ''), rootOrderNumber: String(p?.order_number ?? ''), parentPosting: p?.parent_posting_number,
        products:(p?.products??[]).map(x=>({product_id:x.sku,quantity:x.quantity})),
        unitIds:Array.isArray(p?.products)?ozUnits([p],new Map()).map(u=>String(u.id)):[],
        providerStatus:p?.status,
        identityVerified: p?.posting_number === id && !!p?.order_id,
        complete: Array.isArray(p?.products) && p.products.length > 0 && typeof p?.status === 'string',
        cancelled: p?.status === 'cancelled' || !!p?.cancellation?.cancel_reason,
        returned: p?.status === 'returned', split: !!p?.parent_posting_number || !!p?.is_multibox || Number(p?.multi_box_qty) > 1 });
    }
    if (frozenBatch) for (const fact of facts) {
      const saved = frozenBatch.snapshot.find(r => r.posting === fact.id);
      if (!saved || ozItemTotals(fact.products) !== ozItemTotals(saved.items)) throw new Error('FBS: состав Ozon изменился перед записью документа партии');
    }
    return facts;
  }
  const key = `${account}:${newOrderActivation().activationId}`;
  let hit = admissionFacts.get(key);
  if (['wb.deliver','wb.retire','wb.active','wb.reserve','wb.take'].includes(aggregate?.kind) || (aggregate?.kind==='wb.loss' && !aggregate.orderStamp) || !hit || Date.now() - hit.at > 30_000 || ids.some(id => !hit.rows.has(id))) {
    const fresh = await wbOnce('/api/v3/orders/new');
    if (!Array.isArray(fresh?.orders)) throw new Error('FBS: нет полного списка новых заданий');
    const rows = new Map(fresh.orders.map(o => [String(o.id),o]));
    if (ids.some(id => !rows.has(id))) {
      let next = 0;
      const a=newOrderActivation();
      const missing=ids.filter(id=>!rows.has(id));
      const dates=[];
      if(aggregate?.kind==='wb.take') {
        const plan=wbTakePlans(account).find(p=>p.name===aggregate.name);
        const planDates=(plan?.orders??[]).filter(o=>missing.includes(o.id)).map(o=>Date.parse(o.createdAt)).filter(Number.isFinite);
        if(planDates.length===missing.length) dates.push(Math.min(...planDates)-300_000);
      }
      if(!dates.length) {
        const admittedDates=[];
        for(const id of missing) {
          const admitted=admittedOrderCreatedAt(account,platform,id);
          if(pendingOrdersAllowed(a) && !admitted) throw new Error(`FBS: задание ${id} не находится в новых и ранее не допущено`);
          if(admitted && Number.isFinite(Date.parse(admitted))) admittedDates.push(Date.parse(admitted));
        }
        if(admittedDates.length===missing.length) {
          const minAdmitted=Math.min(...admittedDates)-300_000;
          dates.push(pendingOrdersAllowed(a)?minAdmitted:Math.max(Date.parse(a.notBefore),minAdmitted));
        } else {
          dates.push(Date.parse(a.notBefore));
        }
      }
      const from = Math.floor(Math.min(...dates) / 1000);
      const loadOrdersWindow = async () => {
        next = 0;
        do {
          const page = await wbOnce(`/api/v3/orders?limit=1000&next=${next}&dateFrom=${from}`);
          if (!Array.isArray(page?.orders)) throw new Error('FBS: неполная страница состава WB');
          for (const o of page.orders) rows.set(String(o.id),o);
          // WB завершает список курсором 0, в том числе на полной странице.
          if (page.orders.length === 0 || page.next === 0) break;
          if (!/^[0-9]{1,20}$/.test(String(page.next)) || BigInt(page.next) <= BigInt(next)) throw new Error('FBS: неполная пагинация WB');
          next = page.next;
        } while (true);
      };
      await loadOrdersWindow();
      if (['wb.take', 'wb.active'].includes(aggregate?.kind) && ids.some(id => !rows.has(id)) && !process.env.NODE_TEST_CONTEXT) {
        await new Promise((r) => setTimeout(r, 1200));
        await loadOrdersWindow();
      }
    }
    hit = { at: Date.now(), rows }; setCached(admissionFacts, key, hit, 64);
  }
  if (aggregate?.kind === 'wb.supply') {
    // This endpoint has no date window: even an ancient manually added order is seen.
    const membership=await wbOnce(`/api/marketplace/v3/supplies/${aggregate.id}/order-ids`);
    if(!Array.isArray(membership?.orderIds)
      || JSON.stringify(membership.orderIds.map(String).sort())!==JSON.stringify([...aggregate.ids].sort())) throw new Error('FBS: состав поставки изменился или неполон');
  }
  const statuses=[];
  for(let i=0;i<ids.length;i+=1000) {
    const page=await wbOnce('/api/v3/orders/status','POST',{orders:ids.slice(i,i+1000).map(Number)});
    if(!Array.isArray(page?.orders)) throw new Error('FBS: нет статусов заданий');
    statuses.push(...page.orders);
  }
  const facts=ids.map(id=>{
    const idStr=String(id);
    const row=hit.rows.get(idStr); const status=statuses.filter(s=>String(s.id)===idStr);
    const s=status[0];
    return {id:row?String(row.id):idStr,account,platform,createdAt:row?.createdAt,creationSource:'provider_original_created_at',
      observedAt,source:'wb:orders+orders/status',identityVerified:String(row?.id)===idStr,
      providerStatus:s?.supplierStatus,
      wbStatus:s?.wbStatus,order:row,
      complete:status.length===1 && typeof s?.supplierStatus==='string' && typeof s?.wbStatus==='string',
      cancelled:!!cancelOf(s),returned:['canceled','canceled_by_client','declined_by_client','defect'].includes(s?.wbStatus),split:false};
  });
  if(aggregate?.kind==='wb.take') {
    const plan=wbTakePlans(account).find(p=>p.name===aggregate.name);
    if(!plan || plan.supply!==aggregate.id || JSON.stringify(plan.planned)!==JSON.stringify([...ids].sort())) throw new Error('FBS: план запуска изменился');
    const membership=plan.supply?await wbOnce(`/api/marketplace/v3/supplies/${plan.supply}/order-ids`):{orderIds:[]};
    const members=Array.isArray(membership?.orderIds)?membership.orderIds.map(String):null;
    if(!members || new Set(members).size!==members.length || members.some(id=>!plan.planned.includes(id))
      || plan.confirmed.some(id=>!members.includes(id)&&!confirmedWbCancellation(facts.find(f=>f.id===id)))) throw new Error('FBS: полный состав незавершённого запуска не подтверждён');
    const isExcludedTake = (fact) => {
      if (confirmedWbCancellation(fact)) return true;
      if (plan.confirmed.includes(fact.id) || members.includes(fact.id)) return false;
      return fact.returned || Boolean(fact.order?.supplyId && fact.order.supplyId !== plan.supply);
    };
    for(const fact of facts) {
      const saved=plan.orders.find(o=>o.id===fact.id);
      if(!saved) throw new Error(`FBS: заказ ${fact.id} отсутствует в исходном плане запуска`);
      if(!fact.order) {
        if(!plan.confirmed.includes(fact.id) && !members.includes(fact.id) && (confirmedWbCancellation(fact) || fact.returned)) continue;
        throw new Error(`FBS: заказ ${fact.id} не найден в выдаче WB — нажмите «Завершить по факту WB»`);
      }
      if(saved.createdAt!==fact.createdAt) throw new Error(`FBS: у заказа ${fact.id} изменилась дата создания (${saved.createdAt} → ${fact.createdAt})`);
      if(!confirmedWbCancellation(fact) && !fact.returned && JSON.stringify(saved.skus)!==JSON.stringify(fact.order?.skus)) {
        throw new Error(`FBS: у заказа ${fact.id} изменился состав (skus) в WB`);
      }
      if(fact.order?.supplyId && fact.order.supplyId!==plan.supply && (plan.confirmed.includes(fact.id) || members.includes(fact.id))) {
        throw new Error(`FBS: заказ ${fact.id} относится к другой поставке (${fact.order.supplyId})`);
      }
    }
    for(const fact of facts) if(!isExcludedTake(fact)
      && (members.includes(fact.id)?fact.providerStatus!=='confirm':fact.providerStatus!=='new'||!!fact.order?.supplyId))
      throw new Error(`FBS: состояние заказа ${fact.id} (${fact.providerStatus}/${fact.wbStatus}) не совпало с составом запуска`);
    aggregate.members=members;
    aggregate.excludedIds=facts.filter(isExcludedTake).map(f=>f.id);
  }
  if(['wb.deliver','wb.retire','wb.active'].includes(aggregate?.kind)) {
    const denied=reason=>Object.assign(new Error(`FBS: ${reason}`),{status:423});
    const original=ownedNewResource('wb.supply',aggregate.id,account);
    const membership=await wbOnce(`/api/marketplace/v3/supplies/${aggregate.id}/order-ids`);
    const members=Array.isArray(membership?.orderIds)?membership.orderIds.map(String):null;
    if(aggregate.kind==='wb.active') {
      const bad=facts.find(f=>!f.complete || !f.identityVerified
        || admittedOrderCreatedAt(account,'wb',f.id)!==f.createdAt
        || (f.cancelled || f.returned) && !confirmedWbCancellation(f));
      if(bad) {
        const why=!bad.identityVerified?'не найден в /orders':!bad.complete?`нет статуса (${bad.providerStatus}/${bad.wbStatus})`
          :admittedOrderCreatedAt(account,'wb',bad.id)!==bad.createdAt?'изменилась дата создания'
          :`отмена/возврат (${bad.wbStatus})`;
        throw denied(`полный актуальный состав активных заказов не подтверждён (${bad.id}: ${why})`);
      }
    }
    if(!original || JSON.stringify([...original].sort())!==JSON.stringify([...ids].sort())
      || !Array.isArray(members) || (aggregate.kind!=='wb.active' && !members.length) || new Set(members).size!==members.length
      || members.some(id=>!original.includes(id))) throw denied('посторонние или неполные задания в закрываемой поставке');
    const stamp=JSON.stringify([...members].sort());
    if(aggregate.memberStamp && aggregate.memberStamp!==stamp) throw denied('состав поставки изменился перед передачей');
    const lost=new Set(lostIds(await doneOf(aggregate.id)).map(String));
    const moved=facts.filter(f=>!members.includes(f.id) && lost.has(f.id) && f.order?.supplyId!==aggregate.id
      && ownedNewResource('wb.supply',f.order?.supplyId,account,{scope:aggregate.id})?.includes(f.id));
    // Ненайденное уже перенесено штатным списанием. Сверяем назначение, сохраняя исходную историю.
    for(const target of new Set(moved.map(f=>f.order.supplyId))) {
      const result=await wbOnce(`/api/marketplace/v3/supplies/${target}/order-ids`);
      const targetIds=Array.isArray(result?.orderIds)?result.orderIds.map(String):null;
      if(!targetIds || new Set(targetIds).size!==targetIds.length
        || moved.some(f=>f.order.supplyId===target && !targetIds.includes(f.id) && !confirmedWbCancellation(f)))
        throw denied('перенос ненайденного в поставку назначения не подтверждён');
    }
    const movedStamp=JSON.stringify(moved.map(f=>[f.id,f.order.supplyId]).sort());
    if(aggregate.movedStamp && aggregate.movedStamp!==movedStamp) throw denied('перенос ненайденного изменился перед записью');
    aggregate.movedStamp=movedStamp;
    aggregate.movedIds=moved.map(f=>f.id);
    for(const fact of facts) {
      if(!members.includes(fact.id) && !confirmedWbCancellation(fact) && !aggregate.movedIds.includes(fact.id)) throw denied('исчезновение задания из закрываемой поставки не доказано отменой или переносом ненайденного');
      if(fact.order?.supplyId && fact.order.supplyId!==aggregate.id && !aggregate.movedIds.includes(fact.id)) throw denied('исходный заказ относится к другой поставке');
    }
    if(['wb.retire','wb.active'].includes(aggregate.kind)) {
      const cancelled=JSON.stringify(facts.filter(confirmedWbCancellation).map(f=>f.id).sort());
      if(aggregate.cancelStamp && aggregate.cancelStamp!==cancelled) throw denied('отмены изменились перед выводом кодов — обновите поставку');
      aggregate.cancelStamp=cancelled;
    }
    if(aggregate.kind==='wb.active') {
      const stamp=createHash('sha256').update(JSON.stringify(facts.map(f=>[f.id,f.order?.skus]).sort())).digest('hex');
      if(aggregate.orderStamp && aggregate.orderStamp!==stamp) throw denied('товар исходного задания изменился перед записью');
      aggregate.orderStamp=stamp;
    }
    aggregate.memberStamp=stamp;
  }
  if(aggregate?.kind==='wb.loss') {
    const original=ownedNewResource('wb.supply',aggregate.id,account);
    const marked=lostIds(await doneOf(aggregate.id)).map(String).sort();
    if(!original || JSON.stringify([...original].sort())!==JSON.stringify([...ids].sort())
      || JSON.stringify(marked)!==JSON.stringify([...aggregate.lossIds].sort())) throw new Error('FBS: исходный состав или отметки ненайденных изменились');
    const membership=await wbOnce(`/api/marketplace/v3/supplies/${aggregate.id}/order-ids`);
    const members=membership?.orderIds?.map(String);
    if(!Array.isArray(members) || new Set(members).size!==members.length || members.some(id=>!original.includes(id))) throw new Error('FBS: посторонние или неполные задания в поставке');
    if(facts.some(f=>!f.complete || !f.identityVerified || admittedOrderCreatedAt(account,'wb',f.id)!==f.createdAt
      || (f.cancelled || f.returned) && !confirmedWbCancellation(f))) throw new Error('FBS: полный актуальный состав ненайденных не подтверждён');
    for(const fact of facts) {
      const lost=marked.includes(fact.id);
      const relocated=lost && fact.order?.supplyId && ownedNewResource('wb.supply',fact.order.supplyId,account,{scope:aggregate.id})?.includes(fact.id);
      if(!members.includes(fact.id) && !confirmedWbCancellation(fact) && !relocated) throw new Error('FBS: исчезновение задания из поставки не доказано');
      if(fact.order?.supplyId && fact.order.supplyId!==aggregate.id && !relocated) throw new Error('FBS: задание относится к другой поставке');
      if(!Array.isArray(fact.order?.skus) || !fact.order.skus[0]) throw new Error('FBS: нет товара исходного задания');
    }
    if(aggregate.orderStamp && aggregate.orderStamp!==createHash('sha256').update(JSON.stringify(facts.map(f=>[f.id,f.order.skus]).sort())).digest('hex')) throw new Error('FBS: товар исходного задания изменился');
    const cancelled=JSON.stringify(facts.filter(confirmedWbCancellation).map(f=>f.id).sort());
    if(aggregate.cancelStamp && aggregate.cancelStamp!==cancelled) throw new Error('FBS: отмены изменились после начала списания — нужна сверка');
    aggregate.cancelStamp=cancelled;
  }
  return facts.filter(f=>requestedIds.includes(f.id));
}
setNewOrderResolver(async request => {
  const facts = await resolveNewOrderFacts(request);
  await assertSessionWriteAllowed();
  return facts;
});

const UPSTREAMS = {
  wb: {
    base: 'https://marketplace-api.wildberries.ru',
    sandbox: 'https://marketplace-api-sandbox.wildberries.ru',
    // Боевой токен — только на чтение, пишущие сценарии гоняем в песочнице отдельным токеном.
    auth: () => (isSandbox() ? process.env.WB_SANDBOX_TOKEN : wbToken()),
  },
  ms: {
    base: 'https://api.moysklad.ru',
    auth: () => {
      const tok = msRef()?.token?.();
      return tok ? `Bearer ${tok}` : undefined;
    },
  },
};

// Прокси открыт всей локальной сети, поэтому запись закрыта на сервере, а не договорённостью.
// В боевом WB проходит только чтение плюс POST-методы, которые WB сам помечает x-readonly-method
// (стикеры, статусы) — их пускает и токен «только чтение». Всё остальное пишущее — через песочницу.
// У МойСклада ни песочницы, ни readonly-токена нет, поэтому /ms/* — только GET до волны 5.
const WB_PROD_POST = new Set(['/api/v3/orders/stickers', '/api/v3/orders/status']);

export const mayWrite = ({ kind, path }) =>
  kind === 'wb' && (mayWriteProd() || WB_PROD_POST.has(path.split('?')[0]));

// Приложение уходит на склад, где в сети есть чужие устройства: без пина любой телефон
// читает задания и ходит в WB от имени владельца. Пин проверяется здесь, не в браузере.
const SESSION_SECRET = process.env.SESSION_SECRET || randomBytes(32).toString('hex');
const sign = (v) => createHmac('sha256', SESSION_SECRET).update(String(v)).digest('hex');

const eq = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

// Ролей две: старший смены запускает задания в сборку, сборщик только сканирует. И роль,
// и логин лежат в той же подписанной куке — иначе их можно было бы поменять из браузера,
// а логин это подпись работы: по нему в отметках видно, кто собрал вещь.
// Логин без точек (`okLogin`), поэтому разбор по точке однозначен.
export function checkAuth(cookieHeader) {
  const m = /(?:^|;\s*)fbs_auth=([^;]+)/.exec(cookieHeader ?? '');
  if (!m) return null;
  // Битый %-энкодинг в куке значит только одно: она не наша. Без try телефон с испорченной
  // кукой валил бы decodeURIComponent на каждом запросе, включая статику.
  let raw;
  try { raw = decodeURIComponent(m[1]); } catch { return null; }
  const [exp, role, login, sid, sig] = raw.split('.');
  if (!exp || !role || !login || !sid || !sig || Number(exp) < Date.now()) return null;
  return eq(sig, sign(`${exp}.${role}.${login}.${sid}`)) ? { role, login, sid } : null;
}

export const makeCookie = (secure, { role, login, sid }, now = Date.now()) => {
  const exp = now + SESSION_DAYS * 864e5;
  const v = `${exp}.${role}.${login}.${sid}`;
  return `fbs_auth=${v}.${sign(v)}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
};

// Кабинет держим отдельной кукой, а не внутри подписанной сессии: он не даёт прав — переключить
// его может любой, кто уже вошёл по пину, — а формат сессии остаётся прежним. Чужое значение
// в куке ничего не открывает: неизвестный номер отбрасывается в первый кабинет.
export const pickAccount = (cookieHeader) => {
  const list = accounts();
  const m = /(?:^|;\s*)fbs_acc=([^;]+)/.exec(cookieHeader ?? '');
  return list.some((a) => a.id === m?.[1]) ? m[1] : list[0]?.id;
};

const accCookie = (secure, id) =>
  `fbs_acc=${id}; Path=/; Max-Age=${SESSION_DAYS * 86400}; SameSite=Strict${secure ? '; Secure' : ''}`;

// За туннелем https обрывается на нём, а до сервера запрос идёт по localhost открытым — сокет
// не зашифрован, и обе куки уходили бы без Secure. Протокол берём из заголовка, который ставит
// туннель. Подделать его можно, но толку нет: он влияет только на куку самого отправителя.
const isSecure = (req) =>
  req.socket.encrypted === true || req.headers['x-forwarded-proto'] === 'https';

// Перебор гасим паузой и блокировкой. Считаем промахи на пару «логин + адрес», а не на весь
// сервер: с публичного адреса пять неверных паролей от постороннего закрывали бы вход всей
// смене, и так по кругу — сборщик, которого только что вытеснили с другого телефона, войти
// уже не мог бы. Записей не больше тысячи: перебор логинов иначе раздул бы карту.
const attempts = new Map(); // «логин|адрес» → { fails, until }
const ATTEMPT_MAX = 5;
const ATTEMPT_LOCK = 60_000;

// За обратным прокси адрес клиента приходит заголовком: без него все запросы выглядят
// как один localhost, и блокировка снова становится общей. Но верить заголовку по умолчанию
// нельзя — присылает его клиент, и, меняя его на каждом запросе, посторонний получает каждый раз
// новый счётчик промахов и не упирается в паузу никогда (проверено 20.08.2026: 12 попыток подряд,
// ни одного 429; с постоянным заголовком 429 приходит на шестой). Поэтому по умолчанию берём адрес
// сокета, а заголовок читаем только там, где сказано, что перед нами свой прокси, — и тогда
// ПОСЛЕДНИЙ элемент: и Caddy, и nginx дописывают увиденный ими адрес в конец, всё левее прислал
// клиент. Хоп ровно один (Caddy → приложение), иначе последним был бы уже соседний прокси.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
export const clientIp = (req, trust = TRUST_PROXY) =>
  (trust ? String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim() : '')
  || req.socket.remoteAddress || '';

// Манифест браузер тянет без куки (credentials mode "omit"), и под пином PWA не ставится
// ярлыком. Данных в этих двух файлах нет, поэтому отдаём их всем.
const PUBLIC = new Set(['/manifest.json', '/icon.svg']);

const LOGIN_PAGE = `<!doctype html><html lang=ru><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name=description content="Вход в приложение Поток для сборки заказов Wildberries и Ozon">
<title>Поток — вход</title>
<link rel=icon href=/icon.svg>
<link rel=manifest href=/manifest.json>
<meta name=theme-color content="#111827">
<style>
 html{color-scheme:dark}
 *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
 body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:env(safe-area-inset-top) 16px env(safe-area-inset-bottom);background:#111827;color:#e5e7eb;font:16px/1.4 system-ui,sans-serif}
 form{display:grid;gap:12px;width:min(340px,100%);padding:24px 0}
 .brand{text-align:center;margin-bottom:14px}
 .brand img{display:block;margin:0 auto 14px;width:80px;height:80px}
 .brand h1{margin:0;font-size:32px;letter-spacing:-1px}
 .brand span{display:block;margin-top:6px;color:#94a3b8;font-size:14px}
 input,button{font:inherit;min-height:48px;border-radius:10px;touch-action:manipulation}
 input{width:100%;padding:13px 16px;border:1px solid #374151;background:#0b1220;color:#e5e7eb;text-align:left}
 input:focus-visible,button:focus-visible{outline:2px solid #c4b5fd;outline-offset:2px}
 .pw-wrap{position:relative;display:flex;align-items:center}
 .pw-wrap input{padding-right:86px}
 .eye{position:absolute;right:6px;min-height:36px;height:36px;padding:0 10px;border:0;border-radius:8px;background:#1f2937;color:#c4b5fd;font-size:13px;font-weight:600;cursor:pointer}
 .sub{border:0;padding:13px 16px;background:#7c3aed;color:#fff;font-weight:600;cursor:pointer}
 .sub:disabled{background:#2d2547;color:#94a3b8;cursor:default}
 p{min-height:22px;color:#fca5a5;text-align:center;margin:0;font-size:14px}
</style>
<form id=f>
 <div class=brand><img src=/icon.svg alt="" width=80 height=80><h1>Поток</h1><span>От заказа до отгрузки</span></div>
 <input id=lg name=login aria-label="Логин" autocapitalize=off autocorrect=off autocomplete=username placeholder="Логин" spellcheck=false required>
 <div class=pw-wrap>
  <input id=pw name=password aria-label="Пароль" type=password autocomplete=current-password placeholder="Пароль" required>
  <button id=eye type=button class=eye aria-label="Показать пароль">Показать</button>
 </div>
 <button id=sub class=sub type=submit>Войти</button>
 <p id=err role=alert></p>
</form>
<script>
eye.onclick = () => {
  const show = pw.type === 'password';
  pw.type = show ? 'text' : 'password';
  eye.textContent = show ? 'Скрыть' : 'Показать';
  pw.focus();
};
f.onsubmit = async (e) => {
  e.preventDefault();
  if (sub.disabled) return;
  err.textContent = '';
  sub.disabled = true;
  sub.textContent = 'Вхожу…';
  try {
    const r = await fetch('/login', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ login: lg.value.trim(), password: pw.value }) });
    if (r.ok) return location.replace('/');
    err.textContent = (await r.json().catch(() => ({}))).error ?? 'Ошибка входа';
    pw.value = '';
    pw.focus();
  } catch {
    err.textContent = 'Нет связи с сервером — попробуй ещё раз';
  } finally {
    sub.disabled = false;
    sub.textContent = 'Войти';
  }
};
</script>`;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
const GZIP_EXTS = new Set(['.html', '.js', '.mjs', '.json', '.svg']);
const staticGzipCache = new Map();

function etagMatches(header, etag) {
  if (!header) return false;
  const norm = (s) => s.trim().replace(/^W\//, '');
  const target = norm(etag);
  return String(header).split(',').some((tag) => {
    const t = tag.trim();
    return t === '*' || norm(t) === target;
  });
}

function acceptsGzip(header) {
  if (!header) return false;
  for (const part of String(header).split(',')) {
    const [enc, ...params] = part.trim().toLowerCase().split(';');
    if (enc.trim() !== 'gzip') continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    if (!q) return true;
    const n = Number(q.slice(2));
    return Number.isFinite(n) && n > 0;
  }
  return false;
}

export async function serveStatic(req, res, urlPath = req.url) {
  const file = resolveStatic(urlPath);
  if (!file) return json(res, 403, { error: 'forbidden' });
  let st;
  try {
    st = await stat(file);
  } catch {
    return json(res, 404, { error: 'not found' });
  }
  if (!st.isFile()) return json(res, 404, { error: 'not found' });

  const ext = extname(file);
  const compressible = st.size >= 1024 && GZIP_EXTS.has(ext);
  const etag = `W/"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
  const baseHeaders = {
    'etag': etag,
    // PWA стоит ярлыком: no-cache + ETag проверяет свежесть при каждом открытии,
    // но отдаёт 304 без перекачки 1.26 МБ воркера по складскому Wi-Fi.
    'cache-control': 'no-cache',
    ...(compressible && { 'vary': 'Accept-Encoding' }),
  };

  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, baseHeaders);
    res.end();
    return;
  }

  const mime = MIME[ext] ?? 'application/octet-stream';
  if (compressible && acceptsGzip(req.headers['accept-encoding'])) {
    let cached = staticGzipCache.get(file);
    if (!cached || cached.etag !== etag) {
      let raw;
      try { raw = await readFile(file); } catch { return json(res, 404, { error: 'not found' }); }
      const gz = gzipSync(raw, { level: 6 });
      cached = { etag, gz: gz.length < raw.length ? gz : null };
      if (staticGzipCache.size >= 32) staticGzipCache.delete(staticGzipCache.keys().next().value);
      staticGzipCache.set(file, cached);
    }
    if (cached.gz) {
      res.writeHead(200, {
        ...baseHeaders,
        'content-type': mime,
        'content-encoding': 'gzip',
        'content-length': cached.gz.length,
      });
      res.end(req.method === 'HEAD' ? undefined : cached.gz);
      return;
    }
  }

  let body;
  try { body = await readFile(file); } catch { return json(res, 404, { error: 'not found' }); }
  res.writeHead(200, {
    ...baseHeaders,
    'content-type': mime,
    'content-length': body.length,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

export function resolveStatic(urlPath) {
  let rel;
  // Битый %-энкодинг в адресе не должен ронять сервер посреди смены.
  try { rel = decodeURIComponent(urlPath.split('?')[0]); } catch { return null; }
  // Скрытые служебные файлы (.DS_Store, .git и т. п.) не раздаются наружу.
  if (rel.split(/[\\/]/).some((seg) => seg.startsWith('.') && seg !== '.')) return null;
  const file = resolve(STATIC, '.' + (rel === '/' ? '/index.html' : rel));
  // Разделитель берём у платформы: на складе сервер живёт на винде, а там resolve возвращает
  // путь через «\», и сравнение с «/» отбивало всё, кроме index.html — манифест уходил в 404,
  // то есть PWA переставала ставиться ярлыком. Обратный слэш там же и разделитель, поэтому
  // проверка на выход за static/ остаётся честной.
  return file.startsWith(STATIC + sep) || file === join(STATIC, 'index.html') ? file : null;
}

export function parseProxy(urlPath) {
  const m = /^\/(wb|ms)(\/.*)$/.exec(urlPath);
  return m ? { kind: m[1], path: m[2] } : null;
}

// Тела у нас крошечные: самое большое — список из ста id на стикеры. Лимит нужен потому, что
// `/login` отвечает до всякой авторизации: без него любой снаружи льёт в сокет бесконечный
// поток, память кончается, и вместе с процессом уходят замки полок и кэши состава поставки.
const BODY_MAX = 1 << 20;

const requestBodies = new WeakMap();
async function readBody(req, maxBytes = BODY_MAX) {
  if (requestBodies.has(req)) return requestBodies.get(req);
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : BODY_MAX;
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) {
      req.destroy();
      throw Object.assign(new Error('слишком большое тело запроса'), { status: 413 });
    }
    chunks.push(c);
  }
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  requestBodies.set(req, body);
  return body;
}

let ozNextAt = 0;
async function throttleOz(stepMs = 45) {
  const now = performance.now();
  const startAt = Math.max(now, ozNextAt);
  ozNextAt = startAt + stepMs;
  if (startAt > now) await new Promise((r) => setTimeout(r, Math.ceil(startAt - now)));
}

async function admittedFetch(request, url, options) {
  const writing = !isNewOrderRead(request);
  if (writing) await assertSessionWriteAllowed();
  const send = body => request.kind === 'ms'
    ? msQueues[msRef(request.account)?.profile ?? '1'].fetch(url, {
      ...options,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: request.allowExportRedirect && !writing ? 'manual' : 'error',
    }, async () => {
      if (writing) await assertSessionWriteAllowed();
      if (currentWarehouseContext()) assertWarehouseSendAllowed(request);
      else if (process.env.FBS_ACTIVATION_FILE) assertNewOrderSendAllowed(request);
      else assertTransportAdmission(request);
    })
    : (async () => {
      if (writing) await assertSessionWriteAllowed();
      if (request.kind === 'oz') await throttleOz();
      return fetch(url, { ...options, redirect: 'error' });
    })();
  if (currentWarehouseContext()) return warehouseTransport(request, send);
  if (process.env.FBS_ACTIVATION_FILE) return newOrderTransport(request, send);
  assertTransportAdmission(request);
  return send();
}

async function proxy(req, res, { kind, path }) {
  if (kind === 'wb' && platformOf() !== 'wb') {
    return json(res, 400, { error: 'кабинет Ozon: стикеры WB тут не печатаются' });
  }
  const up = UPSTREAMS[kind];
  const token = up.auth();
  if (!token || token === 'Bearer undefined') {
    return json(res, 500, { error: `нет токена для ${kind}, заполни .env` });
  }
  const base = kind === 'wb' && isSandbox() ? up.sandbox : up.base;
  const started = Date.now();
  try {
    const reqBody = await readBody(req);
    const sendOnce = () => admittedFetch({ kind, path, method: req.method, account: accId() }, base + path, {
      method: req.method,
      headers: {
        Authorization: token,
        'Content-Type': req.headers['content-type'] ?? 'application/json',
        // МойСклад требует charset буквально: на голом application/json отвечает 400 (код 1062).
        Accept: kind === 'ms' ? 'application/json;charset=utf-8' : 'application/json',
      },
      body: reqBody,
      signal: AbortSignal.timeout(API_TIMEOUT),
    });
    let r = await sendOnce();
    if (kind === 'ms' && req.method === 'GET') {
      for (let attempt = 0; attempt < 3 && (r.status === 429 || r.status === 503); attempt++) {
        const pause = msPause(attempt, msRetryHint(r.headers));
        console.warn(`${r.status} от МойСклада на proxy GET ${path.split('?')[0]}, жду ${pause} мс и повторяю`);
        await new Promise((done) => setTimeout(done, pause));
        r = await sendOnce();
      }
    }
    const buf = Buffer.from(await r.arrayBuffer());
    console.log(`${req.method} ${kind}${path} → ${r.status} (${Date.now() - started}ms)`);
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' });
    res.end(buf);
  } catch (e) {
    console.error(`${req.method} ${kind}${path} → ${e.message}`);
    json(res, 502, { error: e.message });
  }
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

// Дальше — «На сборке». Телефону эти запросы не отдать: состав поставки WB отдельным методом
// не показывает, его приходится вылавливать перебором всех заданий, а запуск в сборку — это
// до десятка PATCH подряд. И то и другое делает сервер, телефон дёргает одну ручку.
// У песочницы лимит — 1 запрос в секунду сразу на все методы, у боя свой на каждый.
// Выстраиваем вызовы в очередь с паузой: иначе перебор страниц и пачки PATCH ловят 429.
// Очередь у каждой площадки своя: перебор шести страниц WB не должен держать ленту Ozon.
function queue(pause) {
  let chain = Promise.resolve();
  let lastCall = 0;
  return (fn) => {
    const run = chain.then(async () => {
      const wait = lastCall + pause() - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastCall = Date.now();
      return fn();
    });
    chain = run.catch(() => {}); // одна ошибка не должна вешать очередь
    return run;
  };
}
const queued = queue(() => (isSandbox() ? 1100 : 120));

const wb = (path, method, body) => queued(() => wbOnce(path, method, body));

async function wbOnce(path, method = 'GET', body, attempt = 0) {
  // Под кабинетом Ozon у всех ручек WB нет ни токена, ни смысла: без этой строки
  // ответом был бы «401 от WB», по которому не понять, что телефон стоит не на той площадке.
  if (platformOf() !== 'wb') throw new Error('кабинет Ozon: этот раздел ходит в WB, лента Ozon ещё не подключена');
  const up = UPSTREAMS.wb;
  const r = await admittedFetch({ kind: 'wb', path, method, body, account: accId() }, (isSandbox() ? up.sandbox : up.base) + path, {
    method,
    redirect: 'error',
    headers: { Authorization: up.auth(), 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(API_TIMEOUT),
  });
  const text = await r.text();
  console.log(`${method} wb${path.split('?')[0]} → ${r.status}`);
  let data = null;
  let unsafeIdentifier = false;
  try {
    data = text ? JSON.parse(text, (key, value, context) => {
      if (typeof value !== 'number' || !Number.isInteger(value) || Number.isSafeInteger(value)) return value;
      // Курсор передаётся строкой; числовые ID в существующей сборке нельзя округлять.
      if (key === 'next' && /^\/api\/v3\/(orders|supplies)\?/.test(path)) return context.source;
      unsafeIdentifier = true;
      return value;
    }) : null;
  } catch { /* 204 и пустые ответы */ }
  if (unsafeIdentifier) throw new Error('WB: числовой идентификатор превышает точный диапазон; операция остановлена без округления');
  // Лимитер WB срабатывает и при аккуратной паузе, а на складе это была бы пустая лента.
  if (r.status === 429 && attempt < 4 && isNewOrderRead({ kind: 'wb', path, method })) {
    const hdr = Number(r.headers.get('x-ratelimit-retry') ?? r.headers.get('retry-after'));
    const baseMs = Number.isFinite(hdr) && hdr > 0 ? Math.ceil(hdr * 1000) : 2000 * (attempt + 1);
    const pause = Math.min(30_000, baseMs + Math.floor(Math.random() * 400));
    console.warn(`429 от WB на ${path.split('?')[0]}, жду ${pause} мс и повторяю`);
    await new Promise((done) => setTimeout(done, pause));
    return wbOnce(path, method, body, attempt + 1);
  }
  // У поставок WB кладёт причину в code (SupplyClosed, SupplyNotClosed) и молчит в остальных
  // полях — без него старший видел бы «WB 409» и не понял, что поставку уже закрыли.
  if (!r.ok) {
    const err = new Error(data?.message ?? data?.detail ?? data?.title ?? data?.code ?? `WB ${r.status}`);
    // Тело нужно там, где отказ частичный: у PATCH .../supplies/{id}/orders в `data` лежат
    // непринятые задания, а остальные переезжают.
    err.data = data?.data;
    throw err;
  }
  return data;
}

// Ozon Seller API: всё — POST на api-seller.ozon.ru, ключ выдаётся парой «Client-Id + Api-Key».
// Наружу через прокси не отдаётся вовсе (`parseProxy` знает только wb и ms): ключ полный,
// readonly-роли на нём нет, и любой вошедший из консоли телефона собрал бы чужое отправление.
// Чтение у Ozon тоже POST, поэтому правило «GET безопасен» тут не работает — барьер держится
// на белом списке читающих путей (все прогнаны живьём 04–07.09.2026), остальное — только
// под OZON_WRITE=1. Отдельно от WB_WRITE: тот на сервере стоит всегда и открыл бы запись
// в боевой Ozon в тот же миг, а песочницы у Ozon нет.
const OZ_BASE = 'https://api-seller.ozon.ru';
const OZ_READ = new Set([
  '/v4/posting/fbs/unfulfilled/list', '/v3/posting/fbs/list', '/v3/posting/fbs/get',
  '/v2/posting/fbs/get-by-barcode',
  '/v1/posting/fbs/restrictions', '/v3/product/info/list', '/v1/carriage/get',
  '/v1/returns/list', '/v2/carriage/delivery/list',
  // Этикетка ничего не меняет: на несобранное отвечает 400, на собранное отдаёт PDF [08.09.2026].
  '/v2/posting/fbs/package-label', '/v3/posting/fbs/package-label/create', '/v2/posting/fbs/package-label/get',
  '/v5/fbs/posting/product/exemplar/status',
]);
export const ozAllowed = (path) => OZ_READ.has(path) || process.env.OZON_WRITE === '1';
// Лимит Ozon — 50 запросов в секунду на кабинет, пауза нужна символическая.
const ozQueued = queue(() => 25);
export const oz = (path, body) => ozQueued(() => ozOnce(path, body));

async function ozOnce(path, body = {}, attempt = 0) {
  if (platformOf() !== 'oz') throw new Error('кабинет WB: этот раздел ходит в Ozon');
  if (!ozAllowed(path)) throw new Error(`запись в боевой Ozon закрыта (${path}) — нужен OZON_WRITE=1`);
  const r = await admittedFetch({ kind: 'oz', path, method: 'POST', body, account: accId() }, OZ_BASE + path, {
    method: 'POST',
    headers: {
      'Client-Id': process.env.OZON_CLIENT_ID, 'Api-Key': process.env.OZON_API_KEY,
      'Content-Type': 'application/json', Accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(API_TIMEOUT),
  });
  const raw = Buffer.from(await r.arrayBuffer());
  console.log(`POST oz${path} → ${r.status}`);
  // Этикетка приходит файлом, а не JSON, — отдаём байты как есть.
  if (r.ok && (r.headers.get('content-type') ?? '').includes('pdf')) return raw;
  const text = raw.toString('utf8');
  let data = null;
  let unsafeIdentifier = false;
  try {
    data = text ? JSON.parse(text, (key, value, context) => {
      if (typeof value !== 'number' || !Number.isInteger(value) || Number.isSafeInteger(value)) return value;
      if (key === 'order_id' || key === 'order_number') return context.source;
      if (key === 'sku' || key === 'id' || key.endsWith('_id')) unsafeIdentifier = true;
      return value;
    }) : null;
  } catch { /* мёртвый путь отвечает плоским текстом */ }
  if (unsafeIdentifier) throw new Error('Ozon: числовой идентификатор превышает точный диапазон; операция остановлена без округления');
  const retryableOz429 = isNewOrderRead({ kind: 'oz', path, method: 'POST' })
    || ['/v6/fbs/posting/product/exemplar/create-or-get', '/v6/fbs/posting/product/exemplar/set', '/v4/posting/fbs/ship'].includes(path);
  if (r.status === 429 && attempt < 3 && retryableOz429) {
    const pause = 2000 * (attempt + 1);
    console.warn(`429 от Ozon на ${path}, жду ${pause} мс и повторяю`);
    await new Promise((done) => setTimeout(done, pause));
    return ozOnce(path, body, attempt + 1);
  }
  // Ozon кладёт причину в `message`, а код вроде INVALID_POSTING_STATE — в `details`;
  // на снятом методе `code: 9`, на нехватке роли — `code: 7`.
  if (!r.ok) {
    const err = new Error(data?.message ?? (text || `Ozon ${r.status}`).slice(0, 200));
    err.code = data?.code;
    err.details = data?.details;
    throw err;
  }
  return data?.result ?? data;
}

// Продолжение определяется курсором: короткая страница тоже может иметь следующую.
async function wbPages(make, field) {
  const out = [];
  for (let next = 0; ; ) {
    const d = await wb(make(next));
    const rows = d?.[field];
    if (!Array.isArray(rows)) throw new Error('WB: некорректный ответ списка — обновите после восстановления связи');
    out.push(...rows);
    if (!rows.length || d.next === 0 || d.next === '0' || d.next === null) return out;
    if (!/^[0-9]{1,20}$/.test(String(d.next)) || BigInt(d.next) <= BigInt(next)) {
      throw new Error('WB: некорректный курсор списка — полный состав не получен');
    }
    next = d.next;
  }
}

// Имена всех поставок, включая закрытые: по ним отличается отгрузка соседней поставки от
// дополнительной отгрузки нашей (см. pickDemands). Опрос сюда не ходит, ему хватает
// последнего известного набора.
const supplyNames = new Map(); // кабинет → Set имён

// Набор имён заполняется здесь, а не в openSupplies: списание кодов, списание недостачи,
// повтор отгрузки и «Итоги» ищут поставку среди всех, включая закрытые, и после перезапуска
// сервера первым действием смены может быть любое из них. С пустым набором pickDemands
// забирает отгрузку соседней поставки с тем же именем, количества складываются, и placeOrders
// раскладывает задания по ячейкам, где их нет, — а карта потом живёт в кэше пять минут
// и уходит в необратимый «Вывод из оборота».
const saveSupplyMeta = async (list, src = 'wb', acc = accId()) => {
  if (!Array.isArray(list) || !list.length) return;
  try {
    const d = await getDb();
    const now = Date.now();
    const stmt = d.prepare(`insert into supply_meta (src, supply, acc, name, done, updatedAt)
      values (?, ?, ?, ?, ?, ?)
      on conflict(src, supply) do update set
        acc = case when excluded.acc <> '' then excluded.acc else supply_meta.acc end,
        name = case when excluded.name <> '' then excluded.name else supply_meta.name end,
        done = coalesce(excluded.done, supply_meta.done),
        updatedAt = excluded.updatedAt`);
    for (const s of list) {
      if (!s?.id) continue;
      stmt.run(src, String(s.id), String(acc ?? ''), String(s.name ?? ''), s.done === undefined || s.done === null ? null : (s.done ? 1 : 0), now);
    }
  } catch (e) {
    console.error(`кэш поставок не обновлён: ${e.message}`);
  }
};

const allSupplies = async ({ includeUnconfirmed = false } = {}) => {
  const all = await wbPages((n) => `/api/v3/supplies?limit=1000&next=${n}`, 'supplies');
  supplyNames.set(accId(), new Set(all.map((s) => norm(s.name))));
  await saveSupplyMeta(all, 'wb', accId());
  return newOrdersEnabled() && !includeUnconfirmed ? all.filter(s=>ownedNewResource('wb.supply',s.id,accId())) : all;
};

// Незакрытые поставки. Своего хранилища не заводим: WB и есть общее состояние для всех
// телефонов смены — какую поставку выбрал старший, видят все.
// Поставку «… (отмена)» телефоны не видят: собирать в ней нечего — это отложенные под отмену
// в кабинете WB заказы, — а активная поставка это последняя открытая, и лента сборки открылась
// бы прямо на ней. Заодно её нельзя передать в доставку: вещей этих в коробе нет.
const isCancelBin = (s) => / \(отмена\)$/.test(String(s.name ?? ''));
const openSupplies = async () => (platformOf() === 'oz' ? ozSupplies()
  : (await allSupplies()).filter((s) => !s.done && !isCancelBin(s)));

// ── Ozon: отправления вместо поставок ─────────────────────────────────────────────────────
// Поставки у Ozon нет: отправление живёт само и уходит из списка после ship. А на id поставки
// у нас держится всё — отметки, замки, версия состава, селектор в шапке. Поэтому «поставка»
// Ozon — это день срока отгрузки (`shipment_date`, решение от 07.09.2026): `oz:2026-09-08`,
// «Ozon до 08.09». Ноль новых таблиц, собранное само уходит из ленты, а отгрузке МойСклада
// (этап 6) достаётся готовое имя дня. Поля `cutoff` в самом отправлении нет — только в фильтре.
const isOzSupply = (s) => String(s?.id ?? '').startsWith('oz:');
// В ленте сотни дат: новый Intl-форматтер на каждую временно раздувает нативную память.
const mskDayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' });
const mskDay = (iso) => {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? 'Invalid Date' : mskDayFormat.format(at);
};
// Остатки товаров Ozon числятся на складе Беты (проверено 07.09.2026 по четырём живым
// отправлениям), там же будет и отгрузка. В MS_REF под своим ключом не заводим: msStores()
// показал бы этот склад в «Инвентаризации» дважды.
const OZ_MS = '2';

// Несобранные отправления кабинета. Метод называется unfulfilled, но отдаёт и delivering
// (13 строк, из них 4 к сборке — 07.09.2026), поэтому статус фильтруем сами. Окно фильтра
// обязательно; берём с запасом в обе стороны — просроченное собирать тоже надо.
const ozCache = new Map(); // кабинет → { at, rows, inflight }
function ozPostings() {
  const key = ck('postings');
  const hit = ozCache.get(key) ?? {};
  if (hit.rows && Date.now() - hit.at < 10_000) return Promise.resolve(hit.rows);
  if (hit.inflight) return hit.inflight;
  const inflight = ozUnfulfilled()
    .then((rows) => { ozCache.set(key, { at: Date.now(), rows }); return rows; })
    .catch((e) => { ozCache.delete(key); throw e; });
  ozCache.set(key, { ...hit, inflight });
  return inflight;
}
async function ozUnfulfilled() {
  const now = Date.now();
  const filter = {
    cutoff_from: new Date(now - 60 * 864e5).toISOString(),
    cutoff_to: new Date(now + 30 * 864e5).toISOString(),
  };
  const out = [];
  const cursors = new Set();
  for (let cursor; ; ) {
    const page = await oz('/v4/posting/fbs/unfulfilled/list', {
      sort_dir: 'ASC', filter, limit: 100, ...(cursor ? { cursor } : {}),
    });
    if (!Array.isArray(page?.postings) || typeof page.has_next !== 'boolean') {
      throw new Error('Ozon: некорректный ответ списка отправлений');
    }
    out.push(...page.postings);
    if (!page.has_next) break;
    if (typeof page.cursor !== 'string' || !page.cursor || cursors.has(page.cursor)) {
      throw new Error('Ozon: некорректный курсор списка отправлений');
    }
    cursors.add(page.cursor);
    cursor = page.cursor;
  }
  return out.filter((p) => p.status === 'awaiting_packaging' && (!newOrdersEnabled() || eligibleNewOrderFact({
    id:p.posting_number,account:accId(),platform:'oz',createdAt:p.in_process_at,
    creationSource:'provider_in_process_at',observedAt:new Date().toISOString(),source:'oz:unfulfilled/list:in_process_at',
    rootOrderId:String(p.order_id ?? ''),rootOrderNumber:String(p.order_number ?? ''),parentPosting:p.parent_posting_number,
    providerStatus:p.status,identityVerified:!!p.order_id,complete:Array.isArray(p.products)&&p.products.length>0,
    cancelled:!!p.cancellation?.cancel_reason,returned:false,split:!!p.parent_posting_number||!!p.is_multibox||Number(p.multi_box_qty)>1})));
}

export function ozDays(postings) {
  const days = new Map();
  for (const p of postings) {
    const day = mskDay(p.shipment_date);
    const s = days.get(day) ?? { id: `oz:${day}`, name: `Ozon до ${day.slice(8)}.${day.slice(5, 7)}`, day, createdAt: p.in_process_at, postings: 0, units: 0 };
    if (!s.cutoff || p.shipment_date < s.cutoff) s.cutoff = p.shipment_date;
    if (p.in_process_at < s.createdAt) s.createdAt = p.in_process_at;
    s.postings += 1;
    s.units += (p.products ?? []).reduce((n, x) => n + (Number(x.quantity) || 0), 0);
    days.set(day, s);
  }
  // Ближайший срок — последним: pickSupply берёт последнюю из списка, а собирать надо то, что горит.
  return [...days.values()].sort((a, b) => (a.day < b.day ? 1 : -1));
}
const ozSupplyName = (id) => {
  const day = String(id).slice(3);
  return `Ozon до ${day.slice(8)}.${day.slice(5, 7)}`;
};
const ozDispositionCache = new Map();
async function ozDemandDisposition(row, cachedOnly = false) {
  if (row.demandAt) return { demandRequired: false, demandExplanation: 'Отгрузка МойСклада создана' };
  const key = ck(row.posting), hit = ozDispositionCache.get(key);
  if (hit && hit.result === row.result && (cachedOnly || Date.now() - hit.at < 30_000)) return hit.promise;
  if(cachedOnly) return {demandRequired:null,providerStatus:'unknown',demandExplanation:'Статус Ozon не подтверждён — требуется сверка'};
  const promise = (async () => {
    try {
      const numbers = JSON.parse(row.result);
      if (!Array.isArray(numbers) || !numbers.length || numbers.some(n => typeof n !== 'string')) throw new Error('нет номеров ship');
      const statuses = [];
      for (const posting of numbers) {
        const p = await oz('/v3/posting/fbs/get', { posting_number: posting, with: { analytics_data: false, financial_data: false } });
        if (p?.posting_number !== posting || !['cancelled', 'returned', 'awaiting_deliver', 'delivering', 'driver_pickup', 'delivered'].includes(p.status)
          || p.substatus === 'ship_failed' || (p.cancellation?.cancel_reason && !['cancelled', 'returned'].includes(p.status))) throw new Error('статус не подтверждён');
        statuses.push(p.status);
      }
      const excluded = statuses.every(s => ['cancelled', 'returned'].includes(s));
      return { demandRequired: !excluded, providerStatus: statuses.join(', '),
        demandExplanation: excluded ? 'Отменено или возвращено в Ozon — новая отгрузка не требуется' : 'Отгрузка МойСклада ещё не создана' };
    } catch {
      return { demandRequired: null, providerStatus: 'unknown', demandExplanation: 'Статус Ozon не подтверждён — требуется сверка' };
    }
  })();
  setCached(ozDispositionCache, key, { at: Date.now(), result: row.result, promise }, 500);
  return promise;
}
const ozSupplies = async () => {
  const days = ozDays(await ozPostings());
  // Завершённый день остаётся в выборе: после отгрузки МойСклада карточки и этикетки
  // нужны складу снова, а Ozon уже не отдаёт отправления в списке несобранных.
  const shipped = (await getDb()).prepare(`select supply, min(at) at, count(*) sent,
    sum(case when demandAt is null then 1 else 0 end) pending from oz_ship
    where result is not null and err is null and at > ? group by supply`)
    .all(Date.now() - 30 * 864e5);
  const history = [];
  for (const row of shipped) {
    const pendingRows = (await getDb()).prepare(`SELECT posting,result FROM oz_ship
      WHERE supply=? AND demandAt IS NULL AND result IS NOT NULL AND err IS NULL`).all(row.supply);
    const dispositions = await Promise.all(pendingRows.map(row=>ozDemandDisposition(row,true)));
    const state = { pendingDemand: dispositions.some(x => x.demandRequired === true),
      unknownDemand: dispositions.filter(x => x.demandRequired === null).length,
      excludedDemand: dispositions.filter(x => x.demandRequired === false).length };
    const active = days.find((s) => s.id === row.supply);
    if (active) {
      active.sent = row.sent;
      Object.assign(active, state);
    } else {
      history.push({ id: row.supply, name: ozSupplyName(row.supply), day: String(row.supply).slice(3),
        createdAt: new Date(row.at).toISOString(), postings: 0, units: 0,
        sent: row.sent, ...state });
    }
  }
  return [...history.sort((a, b) => a.day.localeCompare(b.day)), ...days];
};

// Штрихкод в отправлении не лежит — только sku Ozon; штрихкод карточки отдаёт product/info/list,
// и он же лежит в модификации МойСклада (245 из 245 сошлись при разведке 04.09.2026).
// Карточку правят руками, держим вечно.
const ozCodes = new Map(); // sku Ozon → штрихкоды карточки
async function ozBarcodes(skus) {
  const need = skus.filter((x) => !ozCodes.has(x));
  for (let i = 0; i < need.length; i += 1000) {
    const { items = [] } = (await oz('/v3/product/info/list', { sku: need.slice(i, i + 1000) })) ?? {};
    for (const it of items) setCached(ozCodes, it.sku, (it.barcodes ?? []).map(String), 5000);
  }
  return ozCodes;
}

// Отправление разворачивается в штуки: единица работы на полке — вещь, и фронт про отправления
// не знает. Однопозиционное (90% истории) называется своим номером, многопозиционное —
// «<номер>#<sku>#<n>»: номер отправления читается из обоих видов до первого «#».
async function ozOrders(supply) {
  const mine = (await ozPostings()).filter((p) => mskDay(p.shipment_date) === supply.day);
  return ozUnits(mine, await ozBarcodes([...new Set(mine.flatMap((p) => p.products.map((x) => x.sku)))]));
}
export function ozUnits(postings, codes) {
  const out = [];
  for (const p of postings) {
    if (!Array.isArray(p.products) || !p.products.length || p.products.some(x => !x?.sku
      || !Number.isSafeInteger(Number(x.quantity)) || Number(x.quantity) <= 0)
      || new Set(p.products.map(x => String(x.sku))).size !== p.products.length) throw new Error('Ozon: некорректные количества или неоднозначный состав SKU');
    const units = p.products.reduce((a, x) => a + Number(x.quantity), 0);
    if (!Number.isSafeInteger(units)) throw new Error('Ozon: количество экземпляров превышает точный диапазон');
    const cancel = p.cancellation?.cancel_reason || undefined;
    for (const x of p.products) {
      for (let i = 1; i <= Number(x.quantity); i += 1) {
        out.push({
          id: units > 1 ? `${p.posting_number}#${x.sku}#${i}` : p.posting_number,
          src: 'oz', posting: p.posting_number, article: x.offer_id, productName: x.name,
          price: Number(x.price) || 0,
          skus: codes.get(x.sku) ?? [], createdAt: p.in_process_at, cutoff: p.shipment_date, cancel,
          ...(p.is_multibox || Number(p.multi_box_qty) > 1 ? { multibox: true } : {}),
          // SKU Ozon нужен для сборки отправления (ship идёт по product_id).
          ozSku: x.sku,
        });
      }
    }
  }
  return out;
}

// ── Ozon: сборка отправления ──────────────────────────────────────────────────────────────
// Ozon собирает отправление целиком, а единица ленты — штука: ship уходит сам, когда отмечена
// последняя штука отправления (решение от 08.09.2026). Порядок у Ozon жёсткий и обратный WB:
// сперва коды ЧЗ на экземпляры (exemplar/set, проверка асинхронная), потом ship, и только после
// него этикетка — на несобранное package-label отвечает 400 INVALID_ARGUMENT [факт 08.09.2026],
// а готова она через 45–60 с после ship [док]. Поэтому нет ни отдельного «этапа 5» с кодами,
// ни стикера сразу после скана: кнопка «Этикетка» ждёт.
// Состояние лежит в базе (oz_ship): unfulfilled/list собранное уже не отдаёт, спрашивать Ozon
// на каждое нажатие кнопки нельзя, а после перезапуска сервера отправление не должно
// собираться второй раз. Ошибка тоже лежит там: следующая отметка или кнопка пробуют снова.
const OZ_SHIP = '/v4/posting/fbs/ship';
const OZ_MARK_TYPE = 'mandatory_mark'; // допустимое значение exemplar/set, подтверждено ответом Ozon
const OZ_LABEL_WAIT = 45_000;

function ozSupplyContext(id) {
  const known = ordersCache.get(ck(id))?.supply;
  if (known) return known;
  // Телефон сохраняет открытую ленту при перезапуске сервера. День Ozon восстанавливается
  // из её id; состав и допуск к записи по-прежнему проверяются по данным площадки.
  const day = /^oz:(\d{4}-\d{2}-\d{2})$/.exec(String(id))?.[1];
  if (!day || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) return null;
  return { id: String(id), day, name: ozSupplyName(id) };
}

// Готово ли отправление к ship и с чем. Чистая, для тестов: units — его штуки из состава
// (с marked и ozSku), done — отметки поставки, marks — строки реестра по id штуки.
// Ненайденное и отменённое не собирается вовсе — частичная сборка (ship/package) это отдельная
// работа. Неотмеченная штука — просто «ещё не всё», без причины: обычное состояние полки.
export function ozShipPlan(units, done, marks) {
  if (!units.length) return { ok: false, why: 'штук отправления в составе нет' };
  if (units.some((u) => !Number.isSafeInteger(Number(u.ozSku)) || Number(u.ozSku) <= 0)) {
    return { ok: false, why: 'у товара нет корректного SKU Ozon — отправление не собрано' };
  }
  if (units.some((u) => u.multibox)) return { ok: false, why: 'многоместное отправление — упаковку нужно разобрать вручную' };
  const bad = units.find((u) => u.cancel);
  if (bad) return { ok: false, why: `отправление отменено: ${bad.cancel}` };
  if (units.some((u) => done[markKey(u.id, 'oz')]?.lost)) {
    return { ok: false, why: 'в отправлении ненайденная вещь — собрать целиком нельзя' };
  }
  if (units.some((u) => !done[markKey(u.id, 'oz')])) return { ok: false, why: null };
  if (units.some((u) => u.marked == null)) return { ok: false, why: 'Маркировка товара неизвестна — проверьте справочник МойСклада перед сборкой Ozon' };
  const noCode = units.find((u) => u.marked && !marks.get(String(u.id))?.scan);
  if (noCode) return { ok: false, why: `нет кода ЧЗ у ${noCode.id}` };
  const byProduct = new Map();
  for (const u of units) {
    const productId = Number(u.ozSku);
    const p = byProduct.get(productId)
      ?? byProduct.set(productId, { product_id: productId, quantity: 0, exemplars: [] }).get(productId);
    p.quantity += 1;
    const scan = marks.get(String(u.id))?.scan;
    p.exemplars.push(scan ? { marks: [{ mark: scan, mark_type: OZ_MARK_TYPE }] } : {});
  }
  const products = [...byProduct.values()];
  return {
    ok: true,
    packages: [{ products: products.map((p) => ({ product_id: p.product_id, quantity: p.quantity })) }],
    exemplars: products.map((p) => ({ product_id: p.product_id, quantity: p.quantity, exemplars: p.exemplars })),
    codes: products.some((p) => p.exemplars.some((e) => e.marks)),
  };
}

const shipRow = async (posting) => (await getDb()).prepare('select * from oz_ship where posting = ?').get(posting);
const shipState = async (posting, supply, { result = null, err = null, items = null, shipmentDate = null }) => (await getDb())
  .prepare(`insert into oz_ship (posting, supply, at, result, err, items, shipmentDate) values (?, ?, ?, ?, ?, ?, ?)
            on conflict(posting) do update set supply = excluded.supply, at = excluded.at,
            result = excluded.result, err = excluded.err, items = coalesce(excluded.items, oz_ship.items),
            shipmentDate = coalesce(excluded.shipmentDate, oz_ship.shipmentDate)`)
  .run(posting, sup(supply), Date.now(), result, err, items && JSON.stringify(items), shipmentDate);

// Состав уезжает из unfulfilled/list сразу после ship, поэтому для отгрузки МойСклада держим
// его рядом с результатом ship. Штрихкод берём позже из карточки Ozon: в самом ship есть sku.
export function ozDemandOrders(rows, codes) {
  const out = [];
  for (const row of rows) {
    let items;
    try { items = JSON.parse(row.items); } catch { continue; }
    for (const { product_id, quantity } of items ?? []) {
      for (let i = 0; i < Number(quantity); i++) out.push({
        skus: codes.get(Number(product_id)) ?? [], posting: row.posting,
      });
    }
  }
  return out;
}

export function ozReservablePostings(rows, orders, lostSkus = []) {
  const lost = new Set(lostSkus);
  return rows.filter((r) => {
    // После дробления Ozon может выдать новые номера: связь с заказом покупателя
    // по старому номеру уже не доказана.
    let shipped;
    try { shipped = JSON.parse(r.result); } catch { return false; }
    if (!Array.isArray(shipped) || ((shipped.length !== 1 || shipped[0] !== r.posting)
      && !(newOrdersEnabled() && verifiedNewSplit(accId(),r.posting,shipped)))) return false;
    const units = orders.filter((o) => o.posting === r.posting);
    return units.length > 0 && units.every((o) => o.skus?.[0] && !lost.has(o.skus[0]));
  }).map((r) => ({ name: r.posting, createdAt: new Date(r.at).toISOString() }));
}

// Коды ЧЗ у Ozon кладутся не на задание, а на экземпляры отправления, и проверяются
// асинхронно: create-or-get даёт exemplar_id и говорит, где код обязателен; set кладёт коды
// (всегда полным набором [док]); status отвечает, можно ли собирать. Значения status — из
// документации, живьём не проверены: ship_available / ship_not_available / validation_in_process.
async function ozExemplars(posting, products) {
  const got = await oz('/v6/fbs/posting/product/exemplar/create-or-get', { posting_number: posting });
  const known = new Map((got?.products ?? []).map((p) => [Number(p.product_id), p]));
  for (const p of products) {
    const g = known.get(p.product_id);
    if (!g || (g.exemplars ?? []).length < p.exemplars.length) {
      throw new Error(`Ozon не вернул экземпляры товара ${p.product_id}`);
    }
    if (g?.is_mandatory_mark_needed && p.exemplars.some((e) => !e.marks)) {
      throw new Error(`Ozon требует код ЧЗ на товар ${p.product_id}, а его нет`);
    }
    p.exemplars = p.exemplars.map((e, i) => {
      const id = Number(g.exemplars[i].exemplar_id);
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Ozon не вернул ID экземпляра товара ${p.product_id}`);
      return { exemplar_id: id, is_gtd_absent: true, is_rnpt_absent: true, ...e };
    });
  }
  await oz('/v6/fbs/posting/product/exemplar/set', { posting_number: posting, products });
  for (let i = 0; i < 15; i += 1) {
    const st = await oz('/v5/fbs/posting/product/exemplar/status', { posting_number: posting });
    if (st?.status === 'ship_available') return;
    if (st?.status === 'ship_not_available') {
      const bad = (st.products ?? []).flatMap((p) => p.exemplars ?? []).flatMap((e) => e.marks ?? [])
        .flatMap((m) => m.error_codes ?? []);
      throw new Error(`Ozon отверг коды ЧЗ: ${bad.join(', ') || st.status}`);
    }
    await new Promise((done) => setTimeout(done, 2000));
  }
  throw new Error('Ozon не закончил проверку кодов ЧЗ за 30 с');
}

// Собрать отправление, если оно готово. Возвращает строку oz_ship после попытки или null,
// когда отправление ещё не собрано целиком. Замок на отправление: последнюю штуку могут
// отметить два телефона разом, а второй ship на awaiting_deliver — отказ, которого не нужно.
async function ozShip(supply, posting) {
  if(newOrdersEnabled()) {
    if(!newOrderBackgroundAllowed()) return null;
    assertNewOrderIds([posting]);
  }
  const job = `ozship:${accId()}:${posting}`;
  if (await lockOn(job, 5 * 60_000)) return shipRow(posting);
  try {
    const was = await shipRow(posting);
    if (was && !was.err) return was;
    if(newOrdersEnabled()) {
      const pending=pendingNewWrites('oz.ship',true).filter(op=>JSON.parse(op.orders_json).includes(posting));
      if(pending.length>1)throw new Error('Несколько исходных попыток Ozon — состав сверки неоднозначен');
      if(pending.length) {
        if(!was?.items)throw new Error('Не сохранён исходный состав сборки Ozon');
        const op=pending[0],result=await reconcileNewWrite(op.key);
        if(result!==null) {
          await shipState(posting,supply,{result:JSON.stringify(result.result),items:JSON.parse(was.items),shipmentDate:was.shipmentDate});
          const units=op.facts.flatMap(f=>f.unitIds);
          (await getDb()).prepare(`UPDATE mark SET wbAt=coalesce(wbAt,?) WHERE src='oz' AND ki IS NOT NULL AND orderId IN (${units.map(()=>'?')})`)
            .run(Date.now(),...units);
          ozCache.delete(ck('postings'));
          return shipRow(posting);
        }
      }
    }
    const known = ozSupplyContext(supply);
    if (!known) return null;
    const { orders } = await placedOrders(known, 60_000);
    const units = orders.filter((o) => o.posting === posting);
    const d = await getDb();
    const marks = new Map(units.length
      ? d.prepare(`select orderId, scan from mark where src = 'oz' and orderId in (${units.map(() => '?').join(',')})`)
        .all(...units.map((u) => String(u.id))).map((r) => [r.orderId, r])
      : []);
    const plan = ozShipPlan(units, await doneOf(supply), marks);
    if (!plan.ok) {
      if (!plan.why) return null;
      await shipState(posting, supply, { err: plan.why });
      return shipRow(posting);
    }
    if (!ozAllowed(OZ_SHIP)) {
      // Барьер: собрано, но в боевой Ozon не уходит. Причина видна на кнопке «Этикетка».
      console.log(`ship ${posting}: собрано ${units.length} шт., запись в боевой Ozon закрыта`);
      await shipState(posting, supply, { err: 'запись в боевой Ozon закрыта — нужен OZON_WRITE=1' });
      return shipRow(posting);
    }
    const shippedItems = plan.packages[0].products.map((p) => {
      const unit = units.find((u) => Number(u.ozSku) === p.product_id);
      return { ...p, offer_id: unit?.article, name: unit?.productName ?? unit?.title ?? null };
    });
    await shipState(posting,supply,{items:shippedItems,shipmentDate:units[0]?.cutoff,err:'Ожидается подтверждение сборки Ozon'});
    if (plan.codes) await ozExemplars(posting, plan.exemplars);
    const r = await oz(OZ_SHIP, { posting_number: posting, packages: plan.packages, with: { additional_data: false } });
    // Ozon может поделить отправление: этикетки просим на то, что вернул ship.
    const numbers = Array.isArray(r) && r.length ? r.map(String) : [posting];
    await shipState(posting, supply, { result: JSON.stringify(numbers), items: shippedItems, shipmentDate: units[0]?.cutoff });
    // Коды уехали вместе с отправлением: wbAt здесь значит «в площадке», как у WB.
    d.prepare(`update mark set wbAt = ? where src = 'oz' and ki is not null and orderId in (${units.map(() => '?').join(',')})`)
      .run(Date.now(), ...units.map((u) => String(u.id)));
    // Из несобранных оно ушло — лента обновится по stamp на ближайшем опросе.
    ozCache.delete(ck('postings'));
    console.log(`ship ${posting} (${meLogin()}): ${units.length} шт., этикетки на ${numbers.join(', ')}`);
    return shipRow(posting);
  } catch (e) {
    console.error(`ship ${posting}: ${e.message}`);
    await shipState(posting, supply, { err: e.message });
    return shipRow(posting);
  } finally {
    await lockOff(job);
  }
}

async function ozLabelPending(posting, supply) {
  if (!ozAllowed(OZ_SHIP) || (newOrdersEnabled() && !newOrderBackgroundAllowed())) return false;
  const known = supply && ozSupplyContext(supply);
  if (!known) return false;
  const { orders } = await placedOrders(known, 60_000);
  const units = orders.filter(unit => unit.posting === posting);
  if (!units.length) return false;
  const marks = new Map((await getDb()).prepare(`SELECT orderId,scan FROM mark WHERE src='oz'
    AND orderId IN (${units.map(() => '?').join(',')})`).all(...units.map(unit => String(unit.id)))
    .map(mark => [mark.orderId, mark]));
  return ozShipPlan(units, await doneOf(supply), marks).ok;
}

function ozLabelChildren(row) {
  if (!row?.result || row.err) return null;
  try {
    const children = JSON.parse(row.result);
    return Array.isArray(children) && children.length > 0 && children.length <= 100
      && children.every(child => typeof child === 'string' && child) ? children : null;
  } catch { return null; }
}

const ozLabelTasks = new Map(); // account:child → { tasks: [{ id, type }], at }
const OZ_LABEL_TASK_TTL = 5 * 60_000;
const OZ_LABEL_FALLBACK_AFTER_MS = 15_000;
const OZ_LABEL_PENDING_STATUSES = new Set(['pending', 'in_progress', 'processing', 'waiting', 'queued', 'created', 'new']);
const OZ_LABEL_FAILED_STATUSES = new Set(['error', 'failed', 'rejected', 'canceled', 'cancelled']);

function normalizeOzLabelTasks(created) {
  const rank = (type) => (type === 'small_label' ? 0 : type === 'big_label' ? 1 : 2);
  const raw = Array.isArray(created?.tasks)
    ? created.tasks.filter((t) => t?.task_id != null && t.task_id !== '')
      .map((t) => ({ id: t.task_id, type: String(t.task_type || '') }))
    : (created?.task_id != null && created.task_id !== '' ? [{ id: created.task_id, type: '' }] : []);
  const seen = new Set();
  return raw
    .sort((a, b) => rank(a.type) - rank(b.type))
    .filter((t) => {
      const k = String(t.id);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

function safeOzLabelFileUrl(rawUrl) {
  const u = new URL(String(rawUrl));
  if (u.protocol !== 'https:' || u.username || u.password) {
    throw new Error('Ozon вернул небезопасную ссылку на этикетку');
  }
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host === '::1' || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) {
    throw new Error('Ozon вернул недопустимый адрес этикетки');
  }
  return u.href;
}

async function fetchOzLabelPdf(fileUrl) {
  const href = safeOzLabelFileUrl(fileUrl);
  const r = await fetch(href, {
    redirect: 'error',
    headers: { Accept: 'application/pdf, application/octet-stream, */*' },
    signal: AbortSignal.timeout(API_TIMEOUT),
  });
  if (!r.ok) throw new Error(`скачивание PDF Ozon: HTTP ${r.status}`);
  const pdf = Buffer.from(await r.arrayBuffer());
  if (!pdf.length) throw new Error('Ozon отдал пустой PDF этикетки');
  return pdf;
}

async function requestOzLabelPdf(child) {
  const key = `${accId()}:${child}`;
  const cached = ozLabelTasks.get(key);
  let createdAt = cached && Date.now() - cached.at < OZ_LABEL_TASK_TTL && cached.tasks?.length ? cached.at : 0;
  let tasks = createdAt ? cached.tasks.slice() : null;
  if (!tasks) {
    const created = await oz('/v3/posting/fbs/package-label/create', { posting_numbers: [child] });
    tasks = normalizeOzLabelTasks(created);
    if (!tasks.length) throw new Error('Ozon не вернул задачу генерации этикетки');
    createdAt = Date.now();
    setCached(ozLabelTasks, key, { tasks: tasks.slice(), at: createdAt }, 500);
  }
  const pollDelays = process.env.NODE_TEST_CONTEXT ? [5, 5, 5, 5] : [350, 500, 750, 1000];
  let lastError = null;
  const remaining = [];
  for (let idx = 0; idx < tasks.length; idx++) {
    const task = tasks[idx];
    let terminal = false;
    let lastGot = null;
    for (let i = 0; i < pollDelays.length; i++) {
      const got = await oz('/v2/posting/fbs/package-label/get', { task_id: task.id });
      if (Buffer.isBuffer(got)) {
        ozLabelTasks.delete(key);
        return got;
      }
      lastGot = got;
      const status = typeof got?.status === 'string' ? got.status.trim().toLowerCase() : '';
      const bad = Array.isArray(got?.unprinted_postings)
        ? got.unprinted_postings.find((p) => String(p.posting_number ?? '') === child)
        : null;
      if (bad) {
        lastError = bad.error_reason || 'Ozon отказал в печати этикетки';
        console.warn(`этикетка Ozon (${task.type || 'task'}): unprinted status=${status || '-'} reason=${lastError}`);
        terminal = true;
        break;
      }
      if (OZ_LABEL_FAILED_STATUSES.has(status) || (!got?.file_url && !status && got?.error)) {
        lastError = got.error || 'Ozon не смог сформировать этикетку';
        console.warn(`этикетка Ozon (${task.type || 'task'}): status=${status || '-'} error=${lastError}`);
        terminal = true;
        break;
      }
      if (got?.file_url && !OZ_LABEL_PENDING_STATUSES.has(status)) {
        ozLabelTasks.delete(key);
        return fetchOzLabelPdf(got.file_url);
      }
      if (status && !OZ_LABEL_PENDING_STATUSES.has(status) && !got?.file_url) {
        lastError = got.error || `Ozon завершил задачу (${status}) без файла этикетки`;
        console.warn(`этикетка Ozon (${task.type || 'task'}): status=${status} без file_url`);
        terminal = true;
        break;
      }
      if (i + 1 < pollDelays.length) await new Promise((resolve) => setTimeout(resolve, pollDelays[i]));
    }
    if (!terminal) {
      const st = typeof lastGot?.status === 'string' ? lastGot.status : '-';
      const hasUrl = Boolean(lastGot?.file_url);
      console.log(`этикетка Ozon (${task.type || 'task'}): ожидание status=${st} file_url=${hasUrl ? 'yes' : 'no'} keys=${Object.keys(lastGot || {}).join(',')}`);
      // Если компактная задача зависла в ожидании дольше 15 с и есть запасная (например big_label), пробуем следующую.
      if (idx + 1 < tasks.length && Date.now() - createdAt >= OZ_LABEL_FALLBACK_AFTER_MS) {
        remaining.push(task);
        continue;
      }
      remaining.push(task, ...tasks.slice(idx + 1));
      break;
    }
  }
  if (remaining.length) {
    setCached(ozLabelTasks, key, { tasks: remaining, at: createdAt }, 500);
    throw Object.assign(new Error('Ozon ещё готовит этикетку'), { retry: true });
  }
  ozLabelTasks.delete(key);
  throw new Error(lastError || 'Ozon не смог сформировать этикетку');
}

// Только получение этикетки уже собранного отправления. Никогда не запускает ship.
async function ozLabel(res, q) {
  if (platformOf() !== 'oz') return json(res, 400, { error: 'выбери кабинет Ozon' });
  const posting = (q.get('id') ?? '').split('#')[0];
  if (!posting) return json(res, 400, { error: 'нужен id штуки' });
  if (q.has('account') && q.get('account') !== accId()) return json(res, 409, { error: 'Выбран другой кабинет' });
  let row = await shipRow(posting);
  if (!row) {
    // The last scan starts ship in the background. Wait only when the full saved
    // assembly is ready; requesting a label must never perform ship itself.
    if (await ozLabelPending(posting, q.get('supply'))) {
      const running = (await getDb()).prepare('SELECT at FROM taking WHERE job=?')
        .get(`ozship:${accId()}:${posting}`);
      return json(res, 409, {
        retry: true, canComplete: !running || Date.now() - running.at >= 5 * 60_000,
        error: 'Коды сохранены — ожидаем завершения сборки Ozon',
      });
    }
    return json(res, 409, { error: 'Отправление ещё не собрано целиком — этикетка будет после последней вещи' });
  }
  if (row.err && /Ожидается подтверждение|не подтвердил ship/.test(row.err) && row.items) {
    try {
      const running = (await getDb()).prepare('SELECT at FROM taking WHERE job=?').get(`ozship:${accId()}:${posting}`);
      if ((!running || Date.now() - running.at >= 60_000) && ozAllowed('/v3/posting/fbs/get')) {
        const details = await oz('/v3/posting/fbs/get', { posting_number: posting, with: { analytics_data: false, financial_data: false } }).catch(() => null);
        const readyStatus = ['awaiting_deliver', 'delivering', 'driver_pickup', 'delivered'].includes(details?.status);
        if (details?.posting_number === posting && readyStatus && !details.cancellation?.cancel_reason
          && details.substatus !== 'ship_failed' && !details.is_multibox) {
          const prevAt = row.at;
          const numbers = ozLabelChildren({ result: row.result, err: null }) ?? [posting];
          await shipState(posting, row.supply, {
            result: JSON.stringify(numbers),
            items: JSON.parse(row.items),
            shipmentDate: row.shipmentDate,
          });
          const d = await getDb();
          if (prevAt && prevAt <= Date.now() - OZ_LABEL_WAIT) {
            d.prepare('UPDATE oz_ship SET at=? WHERE posting=?').run(prevAt, posting);
          }
          d.prepare("UPDATE mark SET wbAt=coalesce(wbAt,?) WHERE src='oz' AND ki IS NOT NULL AND (orderId=? OR orderId LIKE ?)")
            .run(Date.now(), posting, `${posting}#%`);
          ozCache.delete(ck('postings'));
          row = await shipRow(posting);
        }
      }
    } catch { /* Ошибку чтения оставим на штатном 409 ниже */ }
  }
  if (row.err) {
    const canComplete = await ozLabelPending(posting, q.get('supply')).catch(() => false);
    return json(res, 409, { canComplete, error: `Отправление не собрано: ${row.err}` });
  }
  if (q.has('supply') && q.get('supply') !== row.supply) return json(res, 409, { error: 'Отправление относится к другому дню Ozon' });
  const children = ozLabelChildren(row);
  if (!children) return json(res, 409, { error: 'Неизвестен состав этикеток отправления — нужна сверка' });
  if (q.has('document')) {
    if (q.get('account') !== accId()) return json(res, 409, { error: 'Выбран другой кабинет' });
    const doc = (await getDb()).prepare(`SELECT pdf FROM oz_label_document
      WHERE account=? AND posting=? AND child=? AND hash=?`).get(accId(), posting, q.get('child'), q.get('document'));
    if (!doc) return json(res, 404, { error: 'Этикетка не найдена' });
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'inline; filename="ozon-label.pdf"', 'cache-control': 'private, no-store' });
    return res.end(Buffer.from(doc.pdf));
  }
  const wait = OZ_LABEL_WAIT - (Date.now() - row.at);
  if (wait > 0) return json(res, 409, { retry: true, error: `Ozon готовит этикетку — ещё ${Math.ceil(wait / 1000)} с` });
  const db = await getDb();
  const uniqChildren = [...new Set(children)];
  const savedRows = new Map();
  for (const r of db.prepare(`SELECT child,hash,pdf,pages,error FROM oz_label_document
    WHERE account=? AND posting=? AND active=1`).all(accId(), posting)) {
    if (r.pdf && Buffer.from(r.pdf).length) savedRows.set(r.child, r);
  }
  const replySaved = () => {
    const documents = uniqChildren.map((c) => {
      const r = savedRows.get(c);
      let pages = [];
      try { pages = JSON.parse(r.pages || '[]'); } catch { /* повреждённый JSON страниц */ }
      return {
        child: c, document: r.hash, pdf: Buffer.from(r.pdf).toString('base64'),
        pages: Array.isArray(pages) ? pages : [], error: r.error ?? null,
      };
    });
    return json(res, 200, { posting, supply: row.supply, documents,
      labels: ozLabelMetadata(db, accId(), posting),
      ...(documents.length === 1 ? { pdf: documents[0].pdf } : {}) });
  };
  let currentChild = uniqChildren[0];
  try {
    if (!q.has('refresh') && uniqChildren.every((c) => {
      const r = savedRows.get(c);
      if (!r || r.error) return false;
      try {
        const pages = JSON.parse(r.pages || '[]');
        return Array.isArray(pages) && pages.length > 0 && pages.every((p) => !p.error);
      } catch { return false; }
    })) return replySaved();
    const documents = [];
    for (const child of uniqChildren) {
      currentChild = child;
      // The request itself binds the PDF to this child. Never use the order of PDF pages
      // to guess which child (or product) a sticker belongs to.
      const pdf = await requestOzLabelPdf(child);
      if (!Buffer.isBuffer(pdf)) throw new Error('Ozon ответил не PDF');
      let scanit = null;
      try {
        const details = await oz('/v3/posting/fbs/get', {
          posting_number: child,
          with: { barcodes: true, analytics_data: false, financial_data: false },
        });
        if (details?.posting_number === child) {
          scanit = details.scanit;
          saveOzShipBarcodes(db, posting, extractOzLabelBarcodes(details));
        }
      } catch { /* PDF remains available even if the optional metadata request fails. */ }
      documents.push(await saveOzLabel(db, accId(), posting, child, pdf, scanit));
    }
    return json(res, 200, { posting, supply: row.supply, documents,
      labels: ozLabelMetadata(db, accId(), posting),
      ...(documents.length === 1 ? { pdf: documents[0].pdf } : {}) });
  } catch (e) {
    if (e.retry || /not ready|ещё готовит/i.test(e.message)) return json(res, 409, { retry: true, error: 'Ozon ещё готовит этикетку' });
    // Если PDF уже сохранён в БД (в т.ч. с нераспознанным текстом), при отказе Ozon отдаём локальную копию.
    if (!q.has('refresh') && uniqChildren.every((c) => savedRows.has(c))) return replySaved();
    if (/NO_POSTINGS_FOR_BATCH_DOWNLOAD/i.test(e.message)) {
      const missingLocal = !uniqChildren.every((c) => savedRows.has(c));
      const noLocalPrefix = missingLocal
        ? (row.printedAt
          ? 'В приложении нет сохранённого PDF этой этикетки, а '
          : 'Этой этикетки нет в приложении (её не печатали здесь — вероятно, печатали через сам Ozon), а ')
        : '';
      const replyUnavailable = (withLocal, withoutLocal) => json(res, 409, {
        ...(missingLocal ? { warn: true } : {}),
        error: missingLocal ? `${noLocalPrefix}${withoutLocal}` : withLocal,
      });
      if (ozAllowed('/v3/posting/fbs/get')) {
        const details = await oz('/v3/posting/fbs/get', {
          posting_number: currentChild,
          with: { analytics_data: false, financial_data: false },
        }).catch(() => null);
        const st = details?.status;
        if (st === 'delivering' || st === 'driver_pickup') {
          return replyUnavailable(
            'Отправление уже передано в доставку — Ozon больше не выдаёт этикетку',
            'отправление уже передано в доставку — Ozon больше не отдаёт этикетку',
          );
        }
        if (st === 'delivered') {
          return replyUnavailable(
            'Отправление уже доставлено — Ozon больше не выдаёт этикетку',
            'отправление уже доставлено — Ozon больше не отдаёт этикетку',
          );
        }
        if (st === 'cancelled' || details?.cancellation?.cancel_reason) {
          return replyUnavailable(
            'Отправление отменено в Ozon — этикетка недоступна',
            'отправление отменено в Ozon — этикетка недоступна',
          );
        }
        if (st === 'awaiting_packaging') {
          return json(res, 409, { error: 'Отправление в Ozon ещё ожидает сборки — этикетка недоступна' });
        }
        if (st) {
          return replyUnavailable(
            `Ozon не выдаёт этикетку для статуса «${st}» (нужен awaiting_deliver)`,
            `Ozon не отдаёт этикетку для статуса «${st}» (нужен awaiting_deliver)`,
          );
        }
      }
      if (missingLocal) {
        return json(res, 409, {
          warn: true,
          error: `${noLocalPrefix}Ozon больше не отдаёт этикетку для этого отправления`,
        });
      }
    }
    return json(res, 502, { error: `этикетка Ozon: ${e.message}` });
  }
}

async function ozComplete(req, res) {
  if (platformOf() !== 'oz') return json(res, 400, { error: 'Выбери кабинет Ozon' });
  const { orderId, supply } = JSON.parse((await readBody(req))?.toString() || '{}');
  const posting = String(orderId ?? '').split('#')[0];
  if (!posting || !ozSupplyContext(supply)) return json(res, 400, { error: 'Нужны отправление и день сборки Ozon' });
  const previous = await shipRow(posting);
  if (previous && previous.supply !== supply) return json(res, 409, { error: 'Отправление относится к другому дню Ozon' });
  const row = await ozShip(supply, posting);
  if (row?.err) return json(res, 409, { error: `Сборка Ozon: ${row.err}` });
  if (!row?.result) return json(res, 409, { error: 'Сборка ещё не завершена: проверь, что собраны все вещи отправления' });
  return json(res, 200, { posting, supply });
}

// Отметка относится ко всему отправлению, включая все страницы этикеток после дробления.
// Только факт печати или подтверждение человека: получение PDF не означает печать.
async function ozPrinted(req, res) {
  if (platformOf() !== 'oz') return json(res, 400, { error: 'выбери кабинет Ozon' });
  const { labels } = JSON.parse((await readBody(req))?.toString() || '{}');
  if (!Array.isArray(labels) || !labels.length || labels.length > 100) {
    return json(res, 400, { error: 'нужен список отправлений (до 100)' });
  }
  const db = await getDb();
  for (const label of labels) {
    if(newOrdersEnabled() && currentNewOrderContext()) assertNewOrderIds([label?.posting]);
    const row = typeof label?.posting === 'string' ? await shipRow(label.posting) : null;
    if (!ozLabelChildren(row) || row.supply !== label.supply) {
      return json(res, 409, { error: 'отправление не собрано или относится к другому дню Ozon' });
    }
  }
  const at = Date.now();
  db.exec('begin');
  try {
    const update = db.prepare(`update oz_ship set printedAt = coalesce(printedAt, ?),
      printedBy = coalesce(printedBy, ?) where posting = ? and supply = ?`);
    for (const label of labels) update.run(at, meName(), label.posting, label.supply);
    db.exec('commit');
  } catch (e) { db.exec('rollback'); throw e; }
  return json(res, 200, { ok: true });
}

// Ячейки для Ozon: отгрузки в МойСкладе ещё нет (этап 6), поэтому товар ищется по штрихкоду
// карточки Ozon, а полка — по остаткам по ячейкам склада Беты, самые полные первыми, как их
// подбирает makeDemand. Форма карты та же, что у readSlots: placeOrders разницы не видит.
async function ozSlots(supply, prev) {
  const map = new Map();
  try {
    const orders = await supplyOrdersCached(supply);
    const codes = [...new Set(orders.map((o) => o.skus?.[0]).filter(Boolean))];
    if (!codes.length) return { map, demand: null, error: null };
    const store = msRef(OZ_MS).store;
    const [goods, stock, slots] = await Promise.all([
      findGoods(codes),
      ms(`/report/stock/byslot/current?filter=storeId=${store}`),
      storeSlots(store, OZ_MS),
    ]);
    const names = new Map(slots.map((x) => [x.id, x.name]));
    const byGood = new Map(); // товар → его ячейки
    for (const r of stock ?? []) {
      if (r.stock > 0) (byGood.get(r.assortmentId) ?? byGood.set(r.assortmentId, []).get(r.assortmentId)).push(r);
    }
    for (const c of codes) {
      const g = goods.get(pad14(c));
      if (!g) continue;
      const places = (byGood.get(g.id) ?? [])
        .sort((a, b) => b.stock - a.stock || String(names.get(a.slotId)).localeCompare(String(names.get(b.slotId))))
        .map((r) => ({ slot: names.get(r.slotId) ?? null, qty: r.stock }));
      const info = { title: g.name, href: g.href, barcode: g.barcode, marked: g.marked, gtin: g.codes.find((x) => x.length === 14) ?? pad14(c), places };
      for (const x of g.codes) if (goods.get(pad14(x))) map.set(pad14(x), info);
    }
    console.log(`ячейки «${supply.name}»: товаров ${codes.length}, найдено ${map.size ? codes.filter((c) => map.has(pad14(c))).length : 0}`);
    return { map, demand: 'остатки по ячейкам', error: null };
  } catch (e) {
    console.error(`ячейки для «${supply.name}»: ${e.message}`);
    if (prev?.map.size) return { ...prev, error: `${e.message}, ячейки из кэша` };
    return { map, demand: null, error: e.message };
  }
}

// Переданные в доставку за последний месяц. Нужны обоим старшим и после перезагрузки
// страницы: у закрытой поставки остаются два дела — QR водителю и списание кодов в МойСклад,
// а из списка открытых она пропала. Раньше последняя переданная помнилась в localStorage
// телефона, то есть второй старший до неё не дотягивался вовсе, а первый терял её вместе
// с очищенным хранилищем.
const closedSupplies = async (days) => {
  const edge = Date.now() - days * 86400_000;
  return (await allSupplies())
    .filter((s) => s.done && Date.parse(s.closedAt) >= edge)
    .sort((a, b) => (a.closedAt < b.closedAt ? 1 : -1))
    .map((s) => ({ id: s.id, name: s.name, closedAt: s.closedAt }));
};

// Выбранная поставка, иначе последняя открытая.
const pickSupply = (supplies, wanted) => supplies.find((s) => s.id === wanted) ?? supplies.at(-1) ?? null;

// Отдельного метода «состав поставки» у WB нет (GET /supplies/{id}/orders → 404), поэтому
// фильтруем задания по supplyId. Окно считаем от даты самой поставки: задание старше трёх
// суток в неё попасть не могло, а на боевом объёме каждый лишний день — это лишняя тысяча
// заданий в выдаче и ещё один запрос к WB.
const supplyOrders = async ({ id, createdAt }) => {
  const from = Math.floor(Date.parse(createdAt) / 1000) - 3 * 86400;
  const all = await wbPages((n) => `/api/v3/orders?limit=1000&next=${n}&dateFrom=${from}`, 'orders');
  return withStatus(all.filter((o) => o.supplyId === id));
};

// Задание могут отменить, пока оно лежит в поставке: на боевой поставке 07.08 такое нашлось
// сразу — 900 заданий, одно canceled_by_client. Собранная по нему вещь уедет зря, поэтому
// причина отмены едет на телефон отдельным полем.
const CANCEL_REASON = {
  canceled: 'отменено',
  canceled_by_client: 'отменил покупатель',
  declined_by_client: 'покупатель отказался',
  defect: 'брак',
};

export const cancelOf = (s) =>
  (s?.supplierStatus === 'cancel' ? 'отменено продавцом' : CANCEL_REASON[s?.wbStatus]) ?? null;

// Статуса в самом задании нет — WB отдаёт его отдельной ручкой, до 1000 id за раз (боевые
// 900 пришли одним запросом). Ручка помечена readonly, поэтому работает и боевым токеном.
async function withStatus(orders) {
  try {
    const st = [];
    for (let i = 0; i < orders.length; i += 1000) {
      const { orders: part = [] } = await wb('/api/v3/orders/status', 'POST', {
        orders: orders.slice(i, i + 1000).map((o) => o.id),
      });
      st.push(...part);
    }
    const by = new Map(st.map((s) => [s.id, s]));
    return orders.map((o) => {
      const cancel = cancelOf(by.get(o.id));
      return cancel ? { ...o, cancel } : o;
    });
  } catch (e) {
    // Лента без статусов лучше, чем отсутствие ленты: отменённое задание сборщик соберёт,
    // а без ленты не соберёт ничего.
    console.error(`статусы заданий не пришли: ${e.message}`);
    return orders;
  }
}

// Один перебор стоит шести запросов к WB и пяти тысяч заданий ради пятисот, а телефонов
// на смене несколько. Держим состав в памяти полминуты и склеиваем одновременные запросы
// в один: иначе три телефона, открывшие «Сборку», гоняют перебор трижды подряд.
const ordersCache = new Map(); // supplyId → { at, orders, inflight }
const ORDERS_TTL = 30_000;

function supplyOrdersCached(supply, maxAge = ORDERS_TTL) {
  const key = ck(supply.id);
  const hit = ordersCache.get(key) ?? {};
  if (hit.orders && Date.now() - hit.at < maxAge) return Promise.resolve(hit.orders);
  if (hit.inflight) return hit.inflight;
  const inflight = (isOzSupply(supply) ? ozOrders(supply) : supplyOrders(supply))
    .then((orders) => {
      // Поставку кладём рядом: /assembly/done знает только её id, а для перебора нужна дата.
      setCached(ordersCache, key, { at: Date.now(), orders, supply }, 200);
      return orders;
    })
    .catch((e) => {
      // Поставку оставляем: по ней /assembly/done знает, что перебирать. Раньше её сносило
      // вместе с заданиями, и после одного таймаута WB лента переставала подхватывать
      // доложенное — до тех пор, пока сборщик сам не нажмёт «Обновить».
      setCached(ordersCache, key, { supply }, 200);
      throw e;
    });
  setCached(ordersCache, key, { ...hit, inflight }, 200);
  return inflight;
};

// Версия состава поставки: телефон сравнивает её с той, что пришла с лентой, и при расхождении
// перезагружает список. Кроме состава подписываем и ячейки: ключ группы на телефоне — это
// «ячейка|товар», а отгрузка в МойСкладе появляется через 4–9 минут после поставки. Без ячейки
// в подписи телефон, успевший открыть ленту до неё, держал группы «—|sku», сосед — «А-01|sku»,
// и замки друг друга они не видели.
// Отмена входит в подпись наравне с ячейкой: состав поставки при ней не меняется, и без этого
// телефон, открывший ленту до отмены, продолжал бы предлагать задание к сборке.
// Сумма номеров из подписи убрана: у второй площадки номер задания — строка («0191448476-0032-1»),
// и сложение склеило бы их в мегабайтную конкатенацию вместо числа. Хэш и так считается по всем
// номерам, так что дешёвая половина подписи была ещё и лишней.
export const stampOf = (orders) =>
  `${orders.length}/`
  + createHash('sha1').update(orders.map((o) => `${o.id}:${o.slot ?? ''}:${o.cancel ?? ''}`).join()).digest('hex').slice(0, 8);

// Ячейки склада живут в МойСкладе, в позициях отгрузки. Отгрузку на поставку заводят руками
// и называют так же, как поставку WB («06.08 альфа утро 2»), поэтому находим её по имени.
// Проверено 06.08.2026: 500 заданий поставки нашли свою ячейку все до одного.
// 429 и 503 значат «запрос не обработан, зайди позже» — повтор безопасен любым методом.
// Оборванный запрос (таймаут, потерянная сеть) значит другое: прошёл он или нет, неизвестно,
// и повтор записи завёл бы второй документ, поэтому повторяем только чтение.
export const msRetry = (attempt, status, method) =>
  attempt < 5 && (status === 429 || status === 503 || (status == null && method === 'GET'));

// У МойСклада лимит одновременности жёстче лимита частоты: «не более 5 параллельных запросов
// от одного пользователя или решения» (раздел ограничений документации), и считает он их сам.
// Упирались мы именно в него, а не в частоту: в момент 429 x-ratelimit-remaining держался
// 41 из 45 (замер 21.08.2026), а четыре параллельных GET воспроизводят отказ на боевом
// аккаунте с первой попытки. Снятие резерва ходило четвёрками, и хватало любого фона — карты
// ячеек, ассортимента, второго запуска в сборку, — чтобы вылезти за потолок: 20.08 так
// осталось в резерве 1036 заказов, а телефоны сборщиков на четверть часа потеряли ячейки.
// Три слота, а не пять: два оставлены смене, чтобы запуск в сборку не отбирал у неё ленту.
// У WB такой ограничитель есть с самого начала (queued), у МойСклада не было вовсе.
// Массовые операции идут по 50 документов, и в общий потолок такая пачка не укладывается:
// снятие проведения с полусотни заказов — до полуминуты (замер 17.08.2026).
const MS_BULK_TIMEOUT = 120_000;

// Один поход к МойСкладу — под слотом. Слот держится ровно на время запроса и отпускается
// до паузы перед повтором: спящий вызов, занимающий слот, ничем не отличался бы от работающего.
const msOnce = async (path, body, method) => {
  const token = msRef(accId())?.token?.();
  return admittedFetch({ kind: 'ms', path, method, body, account: accId() }, 'https://api.moysklad.ru/api/remap/1.2' + path, {
      method,
      // Заголовок с charset обязателен буквально, иначе МойСклад отвечает 400 (код 1062).
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json;charset=utf-8',
        ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
      // Пачкой считается не только массив: документ с сотнями позиций МойСклад коммитит
      // дольше тридцати секунд, а оборванный ответ на проведённом перемещении — это документ,
      // о котором мы не знаем.
      signal: AbortSignal.timeout(Array.isArray(body) || body?.positions?.length > 50
        ? MS_BULK_TIMEOUT : API_TIMEOUT),
    });
};

// Читаем заголовки лимита МойСклада: x-lognex-retry-after и x-lognex-reset в мс,
// запасной вариант — длина окна x-lognex-retry-timeinterval.
export const msRetryHint = (headers) => {
  const retryAfter = Number(headers?.get?.('x-lognex-retry-after')) || 0;
  const reset = Number(headers?.get?.('x-lognex-reset')) || 0;
  const wait = Math.max(retryAfter, reset);
  if (wait > 0) return Math.max(wait, 500);
  return Number(headers?.get?.('x-lognex-retry-timeinterval')) || 0;
};

// Пауза перед повтором: не меньше того, что попросил МойСклад (джиттер строго сверху,
// чтобы не просыпаться раньше сброса окна), иначе растущая лесенка с разбросом.
export const msPause = (attempt, said, rnd = Math.random()) => {
  const req = Number(said);
  if (req > 0) return Math.max(req, Math.round(req * (0.5 + rnd)));
  return Math.round(2000 * (attempt + 1) * (0.5 + rnd));
};

const ms = async (path, body, method = body ? 'POST' : 'GET', attempt = 0) => {
  const again = async (why, said) => {
    const pause = msPause(attempt, said);
    console.warn(`${why} от МойСклада на ${method} ${path.split('?')[0]}, жду ${pause} мс и повторяю`);
    await new Promise((done) => setTimeout(done, pause));
    return ms(path, body, method, attempt + 1);
  };
  let r;
  try {
    r = await msOnce(path, body, method);
  } catch (e) {
    if (!msRetry(attempt, null, method)) throw e;
    return again(e.name);
  }
  // Сколько ждать, МойСклад говорит сам: x-lognex-retry-after / x-lognex-reset — миллисекунды до повтора,
  // x-lognex-retry-timeinterval — длина окна лимита.
  if (msRetry(attempt, r.status, method) && (!newOrdersEnabled() || method==='GET')
    && !(platformOf()==='oz' && method!=='GET' && /^\/entity\/(demand|retireorder)(?:\/|$)/.test(path))) {
    return again(r.status, msRetryHint(r.headers));
  }
  if (!r.ok) {
    // На записи текст ошибки — единственное, что объясняет отказ: у МойСклада коды ошибок
    // говорящие («не заполнено обязательное поле»), а по одному статусу не разобрать.
    const why = await r.text().catch(() => '');
    const said = (() => { try { return JSON.parse(why).errors?.[0]?.error; } catch { return null; } })();
    throw new Error(`МойСклад ${r.status}${said ? `: ${said}` : why ? `: ${why.slice(0, 200)}` : ''}`);
  }
  // Удалённая позиция отвечает 200 с пустым телом — разбор такого ответа падал бы на пустой строке.
  if (r.status === 204 || method === 'DELETE') return null;
  const data = await r.json();
  if (method === 'GET') {
    const list = /^\/entity\/[^/?]+(?:\?|$)/.test(path) || /\/(positions|slots)(?:\?|$)/.test(path);
    if (data?.error || (data?.errors && (!Array.isArray(data.errors) || data.errors.length))
      || (list && !Array.isArray(data?.rows))) throw new Error('МойСклад: ответ чтения не подтверждён — список не получен');
  }
  return data;
};

// Читающий экспорт родных этикеток/ценников МойСклада в PDF: 303 на подписанный URL print-prod.moysklad.ru.
const msExportPdf = async (path, body) => {
  if (!/^\/entity\/(product|variant)\/[^/?#]+\/export\/$/.test(path)) {
    throw new Error('Недопустимый путь экспорта этикетки');
  }
  const token = msRef(accId())?.token?.();
  const sendExport = () => admittedFetch(
    { kind: 'ms', path, method: 'POST', body, account: accId(), allowExportRedirect: true },
    'https://api.moysklad.ru/api/remap/1.2' + path,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json;charset=utf-8',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    },
  );
  let r = await sendExport();
  for (let attempt = 0; attempt < 3 && (r.status === 429 || r.status === 503); attempt++) {
    const pause = msPause(attempt, msRetryHint(r.headers));
    console.warn(`${r.status} от МойСклада на экспорт PDF ${path}, жду ${pause} мс и повторяю`);
    await new Promise((done) => setTimeout(done, pause));
    r = await sendExport();
  }
  let pdfRes = r;
  if (r.status === 303 || r.status === 302) {
    const loc = r.headers.get('location');
    let target = null;
    try { target = new URL(loc || ''); } catch {}
    if (!target || target.protocol !== 'https:' || !/^print[a-z0-9-]*\.moysklad\.ru$/i.test(target.hostname)) {
      throw new Error('МойСклад вернул неожиданный адрес печатной формы');
    }
    // Временная ссылка print-prod подписана в URL — заголовок Authorization на неё слать нельзя.
    pdfRes = await fetch(target.toString(), { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  }
  if (!pdfRes.ok) {
    const why = await pdfRes.text().catch(() => '');
    const said = (() => { try { return JSON.parse(why).errors?.[0]?.error; } catch { return null; } })();
    throw new Error(`МойСклад ${pdfRes.status}${said ? `: ${said}` : why ? `: ${why.slice(0, 200)}` : ''}`);
  }
  const buf = Buffer.from(await pdfRes.arrayBuffer());
  if (buf.length < 5 || buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error('МойСклад вернул не PDF-файл');
  }
  return buf;
};

// Ozon changes the posting status asynchronously after accepting ship. Retry only
// the readback: a second ship request could assemble the same package twice.
export async function confirmOzShip(numbers, read, pause = ms => new Promise(resolve => setTimeout(resolve, ms)), attempts = 16) {
  if (!Array.isArray(numbers) || !numbers.length || numbers.some(n => typeof n !== 'string' || !n)) {
    throw new Error('FBS: Ozon не подтвердил номера отправлений');
  }
  const pending = new Set(numbers);
  for (let attempt = 0; attempt < attempts; attempt++) {
    for (const posting of pending) {
      const row = await read(posting);
      if (row?.posting_number !== posting || row.substatus === 'ship_failed'
        || row.cancellation?.cancel_reason || ['cancelled', 'returned'].includes(row.status)) {
        throw new Error('FBS: Ozon не подтвердил ship чтением');
      }
      if (['awaiting_deliver', 'delivering', 'driver_pickup', 'delivered'].includes(row.status)) pending.delete(posting);
      else if (!['awaiting_packaging', 'awaiting_approve', 'awaiting_verification'].includes(row.status)) {
        throw new Error('FBS: Ozon не подтвердил ship чтением');
      }
    }
    if (!pending.size) return;
    if (attempt + 1 < attempts) await pause(2000);
  }
  throw new Error('FBS: Ozon не подтвердил ship чтением за 30 с — нужна сверка, повторная сборка не выполнялась');
}

async function verifyNewOrderWrite({request,spec,result,ids,context,reconcile=false,intent,prepare=false}) {
  if(spec.action==='ms.reserve.prerequisite') {
    return context.platform==='oz'
      ? verifyOzReserveDemand(context.aggregate?.id,ids.map(id=>({name:id})))
      : verifyWbReserveDemand(context.reserveSupply,ids.map(id=>({id})));
  }
  if(['ms.demand.append','ms.retireorder.append','ms.loss.append'].includes(spec.action) && (prepare || reconcile || request.before)) {
    const [,kind,id]=/^\/entity\/(demand|retireorder|loss)\/([^/]+)\/positions$/.exec(request.path)??[];
    if(!id)throw new Error('Не определён исходный документ дописывания');
    const doc=await ms(`/entity/${kind}/${id}`);
    if(doc?.id!==id)throw new Error('Исходный документ не подтверждён');
    if(prepare)return {...doc,positions:await documentRows(kind,id)};
    if(!request.before || request.before.id!==id || !Array.isArray(request.before.positions))
      throw new Error('Нет сохранённого состава документа до дописывания — повтор остановлен');
    if(kind==='loss')verifyLossHeader(request.before,doc);
    const baseHeader=request.before.externalCode===undefined?{...request.before,externalCode:doc.externalCode}:request.before;
    try {
      await ozBatches.verify(kind,{...baseHeader,positions:[...request.before.positions,...request.body]},doc);
      return {applied:true,result:doc};
    } catch(err) {
      if(reconcile && intent && isTransientMsResponse(intent.response_status,intent.response_body)) {
        try {
          await ozBatches.verify(kind,baseHeader,doc);
          return {applied:false,confirmedAbsent:true};
        } catch {}
      }
      throw err;
    }
  }
  if(reconcile && intent && ['ms.demand.create','ms.retireorder.create','ms.loss.create'].includes(spec.action)) {
    const kind=spec.action.split('.')[1],body=request.body;
    const filter=context?.aggregate?.kind==='oz.batch' && body.externalCode
      ? `externalCode=${body.externalCode}` : `name=${body.name}`;
    const found=await ms(`/entity/${kind}?limit=2&filter=${encodeURIComponent(filter)}`);
    if(Array.isArray(found?.rows) && found.rows.length===0 && Number(found.meta?.size??0)===0
      && isTransientMsResponse(intent.response_status,intent.response_body)) {
      return {applied:false,confirmedAbsent:true};
    }
    if(!Array.isArray(found.rows) || found.rows.length!==1 || Number(found.meta?.size??1)!==1)
      throw new Error('Документ исходной попытки не найден однозначно — повторное создание остановлено');
    const doc=await ms(`/entity/${kind}/${found.rows[0].id}`);
    if(kind==='loss')verifyLossHeader(body,doc);
    await ozBatches.verify(kind,body.externalCode===undefined?{...body,externalCode:doc.externalCode}:body,doc);
    return {applied:true,result:doc};
  }
  if(spec.action==='wb.supply.deliver' && reconcile) {
    const supply=/^\/api\/v3\/supplies\/([^/]+)\/deliver$/.exec(request.path)?.[1];
    const all=[];
    for(let next=0;;) {
      const page=await wbOnce(`/api/v3/supplies?limit=1000&next=${next}`);
      if(!Array.isArray(page?.supplies)) throw new Error('FBS: список поставок для сверки закрытия не получен');
      all.push(...page.supplies);
      if(!page.supplies.length || page.next===0 || page.next==='0' || page.next===null) break;
      if(!/^[0-9]{1,20}$/.test(String(page.next)) || BigInt(page.next)<=BigInt(next)) throw new Error('FBS: неполная пагинация поставок WB');
      next=page.next;
    }
    const matches=all.filter(s=>s.id===supply);
    if(matches.length!==1 || typeof matches[0].done!=='boolean') throw new Error('FBS: состояние поставки для сверки закрытия не подтверждено');
    return {applied:matches[0].done};
  }
  if(spec.action==='oz.exemplar.create') {
    const expected=context.facts.find(f=>f.id===ids[0])?.products;
    const products=result?.products;
    if(!Array.isArray(expected) || !Array.isArray(products) || products.length!==expected.length
      || new Set(products.map(p=>p.product_id)).size!==products.length
      || expected.some(p=>{
        const got=products.find(g=>Number(g.product_id)===Number(p.product_id));
        return !got || !Array.isArray(got.exemplars) || got.exemplars.length!==Number(p.quantity)
          || got.exemplars.some(e=>!Number.isSafeInteger(Number(e.exemplar_id)) || Number(e.exemplar_id)<=0)
          || new Set(got.exemplars.map(e=>String(e.exemplar_id))).size!==got.exemplars.length;
      }))throw new Error('Ozon не подтвердил полный состав и идентификаторы экземпляров');
  }
  if(spec.action==='oz.exemplar.set' && reconcile) {
    const got=await ozOnce('/v5/fbs/posting/product/exemplar/status',{posting_number:request.body.posting_number});
    const stamp=products=>JSON.stringify(products.flatMap(p=>(p.exemplars??[]).map(e=>[
      Number(p.product_id),Number(e.exemplar_id),
      (e.marks??[]).map(m=>[m.mark_type,m.mark]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ])).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))));
    if(got?.status==='ship_available' && Array.isArray(got.products)
      && stamp(got.products)===stamp(request.body.products))
      return {applied:true};
    if([502,503,504].includes(intent?.response_status) && typeof got?.status==='string' && Array.isArray(got.products))
      return {applied:false};
    throw new Error('Ozon пока не подтвердил исходные экземпляры и коды — повторная передача остановлена');
  }
  if(spec.action==='oz.ship' && reconcile && intent) {
    const root=intent.facts.find(f=>f.id===ids[0]);
    let saved=null;
    try {saved=intent.response_body?JSON.parse(intent.response_body):null;}catch{}
    const numbers=Array.isArray(saved?.result)?saved.result:Array.isArray(saved)?saved:[ids[0]];
    if(!numbers.length || new Set(numbers).size!==numbers.length)throw new Error('Неоднозначный сохранённый ответ Ozon');
    const facts=await resolveNewOrderFacts({account:context.account,platform:'oz',ids:numbers});
    if(!Array.isArray(saved?.result) && !Array.isArray(saved) && [502,503,504].includes(intent.response_status)
      && facts.length===1 && facts[0].id===ids[0] && facts[0].complete && facts[0].identityVerified
      && !facts[0].cancelled && !facts[0].returned && !facts[0].split && !facts[0].parentPosting
      && facts[0].rootOrderId===root.rootOrderId && facts[0].rootOrderNumber===root.rootOrderNumber
      && facts[0].providerStatus==='awaiting_packaging'
      && ozItemTotals(facts[0].products)===ozItemTotals(request.body.packages.flatMap(p=>p.products))) {
      return {applied:false,confirmedAbsent:true};
    }
    if(facts.length!==numbers.length || facts.some(f=>!f.complete || !f.identityVerified || f.cancelled || f.returned
      || !numbers.includes(f.id) || (f.parentPosting && f.parentPosting!==ids[0])
      || f.rootOrderId!==root.rootOrderId || f.rootOrderNumber!==root.rootOrderNumber
      || !['awaiting_deliver','delivering','driver_pickup','delivered'].includes(f.providerStatus)
      || (!saved && (f.split || f.parentPosting)))
      || ozItemTotals(facts.flatMap(f=>f.products))!==ozItemTotals(request.body.packages.flatMap(p=>p.products)))
      throw new Error('Ozon не подтвердил исходный состав и результат сборки — повторный ship остановлен');
    await confirmOzShip(numbers,posting=>ozOnce('/v3/posting/fbs/get',{posting_number:posting,with:{analytics_data:false,financial_data:false}}));
    return {applied:true,result:{result:numbers},facts};
  }
  if(spec.action==='wb.supply.create' && reconcile) {
    const matches=(await allSupplies({includeUnconfirmed:true})).filter(s=>norm(s.name)===norm(request.body.name));
    if(matches.length!==1 || matches[0].id!==result.id || matches[0].done) throw new Error('FBS: созданная поставка не подтверждена однозначно');
    const got=await wbOnce(`/api/marketplace/v3/supplies/${result.id}/order-ids`);
    if(!Array.isArray(got?.orderIds) || new Set(got.orderIds.map(String)).size!==got.orderIds.length
      || got.orderIds.some(id=>!ids.includes(String(id)))) throw new Error('FBS: посторонние задания в найденной поставке');
  }
  if(spec.action==='wb.order.marking') {
    const got=await wbOnce('/api/marketplace/v3/orders/meta','POST',{orders:ids.map(Number)});
    const row=got?.orders?.find(x=>String(x.id)===ids[0]);
    const value=row?.meta?.sgtin?.value;
    const codes=Array.isArray(value)?value:typeof value==='string'?[value]:[];
    if(codes.length===1 && codes[0]===request.body.sgtins[0]) return {applied:true};
    if(reconcile && [502,503,504].includes(intent?.response_status) && Array.isArray(got?.orders) && row && codes.length===0)
      return {applied:false};
    throw new Error('FBS: код WB не подтверждён чтением');
  }
  if(spec.action==='ms.demand.adjust') {
    const match=/^\/entity\/demand\/([^/]+)\/positions\/([^/]+)$/.exec(request.path);
    if(!match) throw new Error('FBS: неизвестное изменение отгрузки');
    const rows=await documentRows('demand',match[1]);
    if(!Array.isArray(rows)) throw new Error('FBS: нет позиций для сверки отгрузки');
    const row=rows.find(x=>x.id===match[2]);
    const applied=request.method==='DELETE'?!row:!!row && Number(row.quantity)===request.body.quantity;
    if(reconcile && !applied) {
      const plan=demandCutStore.getStore();
      if(!plan || plan.doc!==match[1] || plan.id!==match[2] || Number(row?.quantity)!==plan.before)
        throw new Error('FBS: позиции изменены вне сохранённого плана — повтор запрещён');
    }
    if(!applied && !reconcile) throw new Error('FBS: уменьшение отгрузки не подтвердилось');
    return {applied};
  }
  if(spec.action==='ms.reserve.readback') {
    const ref=msRef(context.platform==='oz'?OZ_MS:context.account);
    const agent=context.platform==='oz'?ref?.agentOz:ref?.agentWb;
    if(request.account!==accId() || context.account!==accId() || !ref || request.body.length!==ids.length) throw new Error('FBS: неверный кабинет сверки резерва');
    const verified=[];
    for(let i=0;i<ids.length;i++) {
      const id=request.body[i].meta.href.split('/').at(-1);
      const doc=await ms(`/entity/customerorder/${id}`);
      if(doc?.id!==id || String(doc.name)!==ids[i] || typeof doc.applicable!=='boolean'
        || doc.organization?.meta?.href!==msMeta(`organization/${ref.org}`).meta.href
        || doc.agent?.meta?.href!==msMeta(`counterparty/${agent}`).meta.href) throw new Error('FBS: личность или кабинет заказа при сверке резерва не подтверждены');
      verified.push({id:doc.id,name:String(doc.name),applicable:doc.applicable});
    }
    return verified;
  }
  if(spec.created?.startsWith('ms.')) {
    const type=spec.created.slice(3);
    const doc=await ms(`/entity/${type}/${result.id}`);
    if (context?.aggregate?.kind === 'oz.batch') await ozBatches.verify(type, request.body, doc);
    if(doc?.id!==result.id || (request.body.applicable!==undefined && doc.applicable!==request.body.applicable)
      || doc.organization?.meta?.href!==request.body.organization?.meta?.href
      || (request.body.store && doc.store?.meta?.href!==request.body.store.meta.href)) throw new Error('FBS: МойСклад не подтвердил созданный документ');
    const positions=await documentRows(type,result.id);
    if(ozPositionStamp(positions)!==ozPositionStamp(request.body.positions ?? [])) throw new Error('FBS: позиции созданного документа не совпали');
    if(type==='retireorder') {
      const codes=rows=>rows.flatMap(p=>(p.trackingCodes??[]).map(c=>c.cis)).sort();
      if(JSON.stringify(codes(positions))!==JSON.stringify(codes(request.body.positions??[]))) throw new Error('FBS: коды вывода из оборота не подтвердились');
    }
  }
  if(spec.action==='ms.reserve.release') {
    for(const item of request.body) {
      const id=item.meta.href.split('/').at(-1);
      const doc=await ms(`/entity/customerorder/${id}`);
      if(doc?.id!==id || doc.applicable!==false || !ids.includes(String(doc.name))) throw new Error('FBS: снятие резерва не подтвердилось чтением');
    }
  }
  if(spec.action==='wb.supply.add') {
    const supply=/\/supplies\/([^/]+)\/orders$/.exec(request.path)?.[1];
    const got=await wbOnce(`/api/marketplace/v3/supplies/${supply}/order-ids`);
    if(!Array.isArray(got?.orderIds) || ids.some(id=>!got.orderIds.map(String).includes(id))
      || got.orderIds.some(id=>!currentNewOrderContext().ids.includes(String(id)))) throw new Error('FBS: состав новой поставки не подтвердился');
  }
  if(spec.action==='oz.ship') {
    const numbers=result.result ?? result;
    await confirmOzShip(numbers, posting => ozOnce('/v3/posting/fbs/get', {
      posting_number: posting, with: { analytics_data: false, financial_data: false },
    }));
  }
}
setNewOrderWriteVerifier(verifyNewOrderWrite);
setWarehouseReadClient((path, body) => {
  const href = body?.store?.meta?.href ?? body?.targetStore?.meta?.href ?? body?.sourceStore?.meta?.href ?? '';
  const storeId = href.split('?')[0].split('/').at(-1);
  const orgId = (body?.organization?.meta?.href ?? '').split('?')[0].split('/').at(-1);
  const targetAcc = ['1', '2'].find((a) => {
    const r = msRef(a);
    return (storeId && (r?.store === storeId || r?.receiving?.ordersStore === storeId || r?.returns?.avitoStore === storeId))
      || (!storeId && orgId && (r?.org === orgId || r?.orgLoss === orgId));
  });
  return targetAcc ? runMsAcc(targetAcc, () => ms(path)) : ms(path);
});

function verifyLossHeader(body,doc) {
  if(doc.applicable!==body.applicable || ['store','project','owner'].some(k=>doc[k]?.meta?.href!==body[k]?.meta?.href))
    throw new Error('Состояние, склад или реквизиты списания изменились — повтор остановлен');
}

// МойСклад отбивает 429, если дёрнуть его одиннадцатью запросами разом (проверено на боевой
// поставке 06.08.2026), а последовательно те же одиннадцать — это лишние четыре секунды перед
// лентой. Идём четвёрками.
const inChunks = async (items, size, fn) => {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
  return out;
};

// Юрлицо и склад у кабинетов свои, контрагент и проект общие — так заведены все ФБС-отгрузки
// склада (образцы «06.08 бета вечер» и «07.08 альфа утро 1», разобраны 07.08.2026).
// Отсюда же берёт юрлицо вывод из оборота: первая организация списка — это «ООО «Склад-Демо»»,
// и документы, ушедшие на неё, пришлось переписывать руками.
const MS_REF = {
  1: { org: '10000000-0000-4000-8000-000000000001', store: '10000000-0000-4000-8000-000000000002' },
  2: { org: '10000000-0000-4000-8000-000000000003', store: '10000000-0000-4000-8000-000000000004' },
};
const MS_AGENT = '10000000-0000-4000-8000-000000000005'; // ООО «Вайлдберриз»
const OZ_MS_AGENT = '10000000-0000-4000-8000-000000000006'; // ООО «Интернет Решения»
const MS_PROJECT = '10000000-0000-4000-8000-000000000007'; // проект «ФБС»

// Недостача на полке уезжает в те же документы, какими её заводит склад руками: списание
// с проектом «Несоответствие остатков». Юрлицо у них не то, что у отгрузки, — «ООО «Склад-Демо»»
// стоит во всех ста последних таких документах (разобрано 13.08.2026), склад при этом свой
// у кабинета, а цена позиции — себестоимость товара.
const MS_PROJECT_LOSS = '10000000-0000-4000-8000-000000000008';
const MS_ORG_LOSS = '10000000-0000-4000-8000-000000000009';
// Без «Сотрудника создания» списание не сохраняется вовсе (412, код 3000): в этом аккаунте оно
// заведено обязательным дополнительным полем. И это не сотрудник МойСклада, а запись
// пользовательского справочника — 62 имени работников склада.
const MS_LOSS_ATTR = '10000000-0000-4000-8000-000000000010';
const MS_LOSS_DICT = '10000000-0000-4000-8000-000000000011';
// У перемещения то же обязательное поле «Сотрудник создания», но справочник свой — 129 имён
// против 62 у списания (разобрано 19.08.2026). Записи ADMIN в нём нет вовсе.
const MS_MOVE_ATTR = '10000000-0000-4000-8000-000000000012';
const MS_MOVE_DICT = '10000000-0000-4000-8000-000000000013';
// У оприходования поле то же и обязательное, а справочник общий с перемещением (разведано
// 27.08.2026) — значит имя, проверенное при открытии сектора, подпишет и приход.
const MS_ENTER_ATTR = '10000000-0000-4000-8000-000000000014';

const ACCOUNT_A_COMMON = {
  agentWb: MS_AGENT,
  agentOz: OZ_MS_AGENT,
  project: MS_PROJECT,
  projectLoss: MS_PROJECT_LOSS,
  orgLoss: MS_ORG_LOSS,
  who: {
    loss: { attr: MS_LOSS_ATTR, dict: MS_LOSS_DICT },
    move: { attr: MS_MOVE_ATTR, dict: MS_MOVE_DICT },
    enter: { attr: MS_ENTER_ATTR, dict: MS_MOVE_DICT },
  },
  receiving: {
    prefix: 'DEMO1',
    ordersStore: '10000000-0000-4000-8000-000000000015',
    defaultSlot: 'приемка',
    defectSlot: 'для Брака',
    poWaybillAttr: '10000000-0000-4000-8000-000000000016',
    moveReceivingAttr: '10000000-0000-4000-8000-000000000017',
    moveWaybillAttr: '10000000-0000-4000-8000-000000000018',
    projectDiff: '10000000-0000-4000-8000-000000000019',
  },
  returns: {
    returnSlot: 'Для возвратов',
    defectSlot: 'для Брака',
    avitoStore: '10000000-0000-4000-8000-000000000020', // Брак Авито( продажа)
    projectReturn: '10000000-0000-4000-8000-000000000021', // Возвраты
    projectDefect: '10000000-0000-4000-8000-000000000022', // Брак
    projectAvito: '10000000-0000-4000-8000-000000000023', // Продажа через АВИТО
  },
};

// Второй аккаунт МойСклада (account_b): используется для кабинетов Бета WB ('2') и Бета Ozon ('oz'),
// когда в .env задан MS_TOKEN_2.
const ACCOUNT_B_REF = {
  profile: '2',
  org: '20000000-0000-4000-8000-000000000001',
  store: '20000000-0000-4000-8000-000000000002',
  orgLoss: '20000000-0000-4000-8000-000000000001',
  agentWb: '20000000-0000-4000-8000-000000000003',
  agentOz: '20000000-0000-4000-8000-000000000004',
  project: '20000000-0000-4000-8000-000000000005',
  projectLoss: '20000000-0000-4000-8000-000000000006',
  who: {
    loss: { attr: '20000000-0000-4000-8000-000000000007', dict: '20000000-0000-4000-8000-000000000008' },
    move: { attr: '20000000-0000-4000-8000-000000000009', dict: '20000000-0000-4000-8000-000000000008' },
    enter: { attr: '20000000-0000-4000-8000-000000000010', dict: '20000000-0000-4000-8000-000000000008' },
  },
  receiving: {
    prefix: 'DEMO2',
    ordersStore: '20000000-0000-4000-8000-000000000011',
    defaultSlot: 'приемка',
    defectSlot: 'для Брака',
    poWaybillAttr: '20000000-0000-4000-8000-000000000012',
    moveReceivingAttr: '20000000-0000-4000-8000-000000000013',
    moveWaybillAttr: '20000000-0000-4000-8000-000000000014',
    projectDiff: '20000000-0000-4000-8000-000000000015',
  },
  returns: {
    returnSlot: 'Для возвратов',
    defectSlot: 'для Брака',
    avitoStore: '20000000-0000-4000-8000-000000000016', // Брак Авито( продажа)
    projectReturn: '20000000-0000-4000-8000-000000000017', // Возвраты
    projectDefect: '20000000-0000-4000-8000-000000000018', // Брак
    projectAvito: '20000000-0000-4000-8000-000000000019', // Продажа через АВИТО
  },
};

function msRef(acc = accId()) {
  const target = acc === 'oz' ? OZ_MS : String(acc ?? '');
  if (target === '1') {
    return {
      profile: '1',
      token: () => process.env.MS_TOKEN_1 || process.env.MS_TOKEN,
      ...MS_REF[1],
      ...ACCOUNT_A_COMMON,
    };
  }
  if (target === '2') {
    if (process.env.MS_TOKEN_2) {
      return {
        ...ACCOUNT_B_REF,
        token: () => process.env.MS_TOKEN_2,
      };
    }
    return {
      profile: '1',
      token: () => process.env.MS_TOKEN_1 || process.env.MS_TOKEN,
      ...MS_REF[2],
      ...ACCOUNT_A_COMMON,
      receiving: { ...ACCOUNT_A_COMMON.receiving, prefix: 'DEMO2' },
    };
  }
  return null;
}

const runMsAcc = (acc, fn) => accStore.run(acc, () => withWarehouseAccount(acc, fn));

async function docWhoFor(acc, entity, userName) {
  const spec = msRef(acc)?.who?.[entity];
  if (!spec) return { required: false, attr: null };
  const attr = await runMsAcc(acc, () => docWho(entity, spec.attr, spec.dict, userName));
  return { required: true, attr };
}

// Ссылка на сущность МойСклада. Тип выводится из пути, кроме ячейки: она лежит внутри склада,
// и первый сегмент её пути — store, а не slot.
const msMeta = (path) => ({
  meta: {
    href: `https://api.moysklad.ru/api/remap/1.2/entity/${path}`,
    type: path.includes('/slots/') ? 'slot' : path.split('/')[0],
    mediaType: 'application/json',
  },
});

// Списание МойСклад без «Сотрудника создания» не сохраняет вовсе (412), хотя у отгрузки и вывода
// из оборота это поле подставляется само. Берём владельца токена — того же человека, от чьего
// имени идут все наши документы. Спрашиваем каждый раз: списание недостачи жмут пару раз
// за смену, и ответ на один короткий запрос незачем держать в памяти процесса.
const msOwner = async () => msMeta(`employee/${(await ms('/context/employee')).id}`);

const slotCache = new Map(); // имя поставки → { at, res, inflight }
const SLOT_TTL = 5 * 60_000;
// Отгрузку создаёт интеграция (внешняя интеграция маркетплейсов) через 4–9 минут после того, как
// появилась поставка. Поэтому «ячеек нет» — это чаще «ещё нет», и такой ответ кэшировать надолго
// нельзя: старший запустит сборку и полчаса будет смотреть на список без ячеек.
const SLOT_TTL_EMPTY = 30_000;

// Имя отгрузки набирает человек, поэтому «05. 08 альфа утро 1» и «05.08 альфа утро 1» —
// это одна и та же поставка с лишним пробелом. Точное совпадение ищем первым, оно дешевле.
const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, '');

// WB отдаёт 13-значный баркод, МойСклад хранит у одного товара и 13-, и 14-значный GTIN.
// Приводим к 14: тогда один товар — это один ключ, а не два, и количество не удваивается.
const pad14 = (c) => String(c ?? '').padStart(14, '0');

// Тип поля важнее длины: и обычный штрихкод, и GTIN могут состоять из 13 цифр.
export const itemBarcode = (r) => (r?.barcodes ?? []).flatMap(Object.entries)
  .find(([type, code]) => type !== 'gtin' && code)?.[1] ?? '';

// Хвостовой номер в имени отбрасываем: смена дробит поставку на «утро 1…11», и это всё
// отгрузки одной поставки.
const stem = (s) => {
  // Сначала отделяем номер дополнительной отгрузки пробелом: после norm он слипся бы с секундами.
  const timed = String(s ?? '').trim().match(/^(.*\d{2}:\d{2}(?::\d{2})?)(?:\s+\d+)?$/);
  return timed ? norm(timed[1]) : norm(s).replace(/\d+$/, '');
};

// Какие отгрузки относятся к поставке. Замер на боевом 06.08.2026: поставка «05.08 альфа
// утро 1» — это 988 заданий и одиннадцать отгрузок «утро 1…11»; по одной отгрузке ячейку
// получали 688 заданий, по всем одиннадцати — 987. Но «06.08 альфа утро 1» — это уже
// отдельная поставка, и её отгрузку брать нельзя: количества сложились бы с нашими и
// раскидали задания по ячейкам, где их нет. Отсюда правило: наши — это отгрузки с тем же
// именем без хвостового номера, кроме тех, чьё имя занято другой поставкой.
export function pickDemands(rows, name, names = new Set()) {
  const taken = new Set([...names].filter((n) => n !== norm(name)));
  return rows.filter((r) => stem(r.name) === stem(name) && !taken.has(norm(r.name)));
}

async function findDemands({ name, createdAt }) {
  const since = new Date(Date.parse(createdAt) - 2 * 864e5).toISOString().slice(0, 10);
  const { rows = [] } = await ms(`/entity/demand?limit=100&order=moment,desc&filter=${encodeURIComponent(`moment>=${since} 00:00:00`)}`);
  const mine = pickDemands(rows, name, supplyNames.get(accId()) ?? new Set());
  if (mine.length) return mine;
  // Отгрузку могли завести раньше окна — тогда остаётся поиск точным именем.
  const exact = await ms(`/entity/demand?filter=name=${encodeURIComponent(name)}`);
  return (exact.rows ?? []).slice(0, 1);
}

// Версия состава считается вместе с ячейками, то есть на каждом опросе с каждого телефона.
// Отдельного похода в МойСклад это не стоит (карта живёт пять минут), но одновременные запросы
// после протухания надо склеить в один — тем же приёмом, что и состав поставки.
function slotsFor(supply) {
  const key = ck(supply.name);
  const hit = slotCache.get(key) ?? {};
  if (hit.res && Date.now() - hit.at < (hit.res.map.size ? SLOT_TTL : SLOT_TTL_EMPTY)) {
    return Promise.resolve(hit.res);
  }
  if (hit.inflight) return hit.inflight;
  const inflight = readSlots(supply, hit.res).then((res) => {
    setCached(slotCache, key, { at: Date.now(), res }, 200);
    return res;
  });
  setCached(slotCache, key, { ...hit, inflight }, 200);
  return inflight;
}

// Ошибок не бросает: без МойСклада сборка обязана работать, просто без ячеек.
async function readSlots(supply, prev) {
  if (isOzSupply(supply)) return ozSlots(supply, prev);
  const map = new Map();
  let demand = null;
  let error = null;
  try {
    const dems = await findDemands(supply);
    if (dems.length) {
      demand = dems.length > 1 ? `${dems[0].name} (+${dems.length - 1})` : dems[0].name;
      // Разбираем в порядке имён, а не ответов: иначе название и GTIN товара брались бы
      // из той отгрузки, которая ответила первой, и карта плыла бы от запуска к запуску.
      const pages = await inChunks(dems, 4, async (d) => ({ name: d.name,
        rows: await documentRows('demand', d.id, 'assortment.product,slot') }));
      pages.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
      console.log(`ячейки «${supply.name}»: отгрузок ${dems.length}, позиций ${pages.reduce((a, p) => a + p.rows.length, 0)}`);
      for (const p of pages.flatMap((x) => x.rows)) {
        const codes = (p.assortment?.barcodes ?? []).map((b) => String(Object.values(b)[0]));
        const tracking = p.assortment?.product?.trackingType ?? p.assortment?.trackingType;
        const slot = p.slot?.name ?? null;
        const qty = Number(p.quantity) || 0;
        // Один товар лежит в нескольких ячейках — это несколько позиций отгрузки с разным
        // количеством. Копим их списком: раньше вторая позиция затирала первую, и полка,
        // на которую никто не пойдёт, просто исчезала из ленты.
        for (const c of new Set(codes.map(pad14))) {
          const info = map.get(c) ?? {
            title: p.assortment?.name ?? null,
            barcode: itemBarcode(p.assortment),
            // Ссылка на товар — то, чем позиция документа отличается от строчки текста:
            // вывод из оборота собирается из неё же (см. retire).
            href: p.assortment?.meta?.href ?? null,
            // trackingType лежит у товара, а не у варианта, поэтому expand=assortment.product.
            marked: tracking ? tracking !== 'NOT_TRACKED' : null,
            // GTIN нужен телефону, чтобы сверить код Честного знака с товаром. 14-значного
            // баркода у товара может не быть — тогда годится 13-значный с ведущим нулём,
            // это тот же GTIN.
            gtin: codes.find((x) => x.length === 14) ?? c,
            places: [],
          };
          const same = info.places.find((pl) => pl.slot === slot);
          if (same) same.qty += qty;
          else info.places.push({ slot, qty });
          map.set(c, info);
        }
      }
      // Порядок строк в позициях МойСклада не обещан, а карта живёт пять минут: без сортировки
      // после протухания раскладка переставится, ключи групп разъедутся и замки повиснут
      // на группах, которых больше нет.
      for (const info of map.values()) {
        info.places.sort((a, b) => String(a.slot).localeCompare(String(b.slot)));
      }
    }
  } catch (e) {
    error = e.message;
    console.error(`ячейки для «${supply.name}»: ${e.message}`);
    // Ячейки уже были — держим их: пустая карта схлопнула бы у телефонов ключи групп
    // «ячейка|товар» в «—|товар», и замки повисли бы на полках, которых больше нет.
    // Ячейка — свойство полки, за пять минут она не меняется.
    if (prev?.map.size) return { ...prev, error: `${e.message}, ячейки из кэша` };
  }
  return { map, demand, error };
}

// Ячейка задания по его номеру среди заданий на тот же товар: первые qty — в первую ячейку,
// следующие — во вторую. Заданий бывает больше суммы qty (в МойСкладе посчитали на пару штук
// меньше) — хвост уходит в последнюю ячейку: товар всё равно лежит там.
function placeOf(places, n) {
  for (const p of places) {
    if (n < p.qty) return p.slot;
    n -= p.qty;
  }
  return places.at(-1)?.slot ?? null;
}

// Номер задания у WB число, у второй площадки — строка вида «0191448476-0032-1». Вычитание
// на ней даёт NaN, то есть компаратор, который ничего не сортирует, а от порядка здесь зависит
// раскладка по ячейкам: она обязана выйти одинаковой на всех телефонах. Числа (и числовые
// строки) сравниваем как числа — иначе «999» встало бы после «5451543503», — остальное как строки.
export const cmpId = (a, b) => {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
};

// Порядок заданий от WB между запросами не гарантирован, поэтому раскладываем по id: иначе
// у двух телефонов получится разная раскладка по ячейкам, а с ней и разные ключи групп —
// замок одного повиснет на группе, которой у другого нет.
export function placeOrders(orders, slots) {
  const seen = new Map(); // баркод → сколько заданий этого товара уже разложили
  return [...orders].sort((a, b) => cmpId(a.id, b.id)).map((o) => {
    const code = pad14(o.skus?.[0]);
    const info = slots.get(code);
    const n = seen.get(code) ?? 0;
    seen.set(code, n + 1);
    return {
      ...slim(o),
      slot: info ? placeOf(info.places, n) : null,
      title: info?.title ?? null,
      barcode: info?.barcode ?? '',
      // null, а не false: товара нет в отгрузке, и маркирован он или нет — мы не знаем.
      // Молчаливое false пропустило бы маркированную вещь мимо скана кода Честного знака.
      marked: info ? info.marked : null,
      gtin: info?.gtin ?? null,
    };
  });
}

// Лента и её версия обязаны считаться одним и тем же кодом: разойдись они хоть в порядке
// заданий, телефон перезагружал бы список на каждом опросе.
async function placedOrders(supply, maxAge) {
  const slots = await slotsFor(supply);
  return { slots, orders: placeOrders(await supplyOrdersCached(supply, maxAge), slots.map) };
}

// Полный ответ WB на 1000 заданий — 600 КБ, а приложению нужны пять полей. Телефон на складском
// вайфае эту разницу чувствует.
const slim = (o) => ({
  id: o.id, article: o.article, nmId: o.nmId,
  price: o.convertedPrice ?? o.price, skus: o.skus, createdAt: o.createdAt,
  // Только у отменённых: undefined в JSON не попадает.
  cancel: o.cancel,
  // Только у Ozon (у WB undefined и в JSON не попадает): источник для ключа отметки на телефоне
  // и номер отправления — единица ленты у Ozon это штука, а ship идёт на отправление целиком.
  src: o.src, posting: o.posting, cutoff: o.cutoff, multibox: o.multibox,
  ...(o.src === 'oz' && { ozSku: o.ozSku, productName: o.productName }),
});

// Сколько новых заданий показывать старшему списком: на боевом их под две тысячи, и весь
// список ему всё равно не нужен — он отправляет в сборку N самых старых.
const HEAD = 200;

// Отметки сборки. На одной поставке работает несколько человек, и в localStorage телефона они
// друг друга не видят: двое пойдут к одной полке за одной коробкой. Поэтому отметки общие,
// живут на сервере и подписаны именем. В WB они не уходят — там истина меняется поставкой.
// Лежат в базе. Раньше это был один JSON-файл, и каждая серия сканов переписывала его целиком:
// на 13 тыс. отметок — 2.5 мс синхронной блокировки всех телефонов, на 200 тыс. — 38 мс,
// а история растёт со всеми сменами сразу. Плюс запись была отложенной, и последние отметки
// смены жили только в памяти до дебаунса.
const MARKS_FILE = join(DATA, 'marks.json');

// Ключ отметки — пара «источник + id», а не голый orderId: при второй площадке номера
// заданий столкнутся и сборщик увидит чужие отметки. Источник параметром, а не константой,
// но по умолчанию прежний: пока площадка одна, все вызовы зовут его без второго аргумента.
export const markKey = (orderId, src = 'wb') => `${src}:${orderId}`;
// Не `ids.map(markKey)`: map подставляет вторым аргументом индекс, и ключ выходил «0:<id>» —
// так 07.09.2026 на боевой ушла отметка «Нет», которую ни один телефон не увидел.
export const markKeys = (ids, src = 'wb') => ids.map((id) => markKey(id, src));

// Файлы, записанные до появления источника в ключе, читаются как есть.
export function migrateMarks(all) {
  for (const bySupply of Object.values(all)) {
    for (const [k, v] of Object.entries(bySupply)) {
      if (!k.includes(':')) { bySupply[markKey(k)] = v; delete bySupply[k]; }
    }
  }
  return all;
}

// Наружу отметка уходит тем же объектом, каким лежала в файле: телефон читает who, at, lost, bulk.
const markRow = (r) => [r.key, { who: r.who, at: r.at, ...(r.lost && { lost: 1 }), ...(r.bulk && { bulk: 1 }) }];
const sup = (supply) => String(supply ?? '');

const doneOf = async (supply) => Object.fromEntries((await getDb())
  .prepare('select key, who, at, lost, bulk from done where supply = ?').all(sup(supply)).map(markRow));

// Опрос телефона просит не всю поставку, а изменившееся с прошлого раза: на поставке в тысячу
// заданий полный список — это 35 КБ каждые пять секунд с каждого телефона, почти всегда те же.
// Отдаём заодно, сколько отметок в поставке всего: снятую отметку («вещь нашлась») дельта
// не показывает — её строки просто нет, — а расхождение чисел телефон видит и просит всё целиком.
const doneSince = async (supply, since) => Object.fromEntries((await getDb())
  .prepare('select key, who, at, lost, bulk from done where supply = ? and at > ?')
  .all(sup(supply), since).map(markRow));

const doneCount = async (supply) =>
  (await getDb()).prepare('select count(*) n from done where supply = ?').get(sup(supply)).n;

const hasDone = async (supply, key) =>
  !!(await getDb()).prepare('select 1 from done where supply = ? and key = ?').get(sup(supply), key);

const oneDone = async (supply, key) => {
  const r = (await getDb()).prepare('select key, who, at, lost, bulk from done where supply = ? and key = ?')
    .get(sup(supply), key);
  return r ? markRow(r)[1] : null;
};

// Пачкой, потому что кнопка «Все» отмечает всю полку разом: в файле это была одна атомарная
// запись, и половины отмеченной полки не бывало. Транзакция держит то же свойство.
async function setDone(supply, keys, m) {
  if(newOrdersEnabled()) assertNewUnitIds(keys.map(k=>k.slice(k.indexOf(':')+1)));
  writeDone(await getDb(), supply, keys, m);
}

function writeDone(d, supply, keys, m) {
  const ins = d.prepare(`insert into done (supply, key, who, at, lost, bulk, acc, login) values (?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(supply, key) do update set who = excluded.who, at = excluded.at,
      lost = excluded.lost, bulk = excluded.bulk,
      acc = coalesce(excluded.acc, done.acc),
      login = coalesce(excluded.login, done.login)`);
  const sId = sup(supply);
  const rawAcc = m.acc !== undefined ? m.acc : (accStore.getStore() ?? null);
  const rawLogin = m.login !== undefined ? m.login : (meStore.getStore()?.login ?? null);
  d.exec('savepoint write_done');
  try {
    for (const k of keys) {
      const acc = (sId.startsWith('oz:') || String(k).startsWith('oz:')) ? 'oz' : (rawAcc || null);
      ins.run(sId, k, m.who, m.at, m.lost ?? null, m.bulk ?? null, acc, rawLogin || null);
    }
    d.exec('release write_done');
  } catch (e) { d.exec('rollback to write_done; release write_done'); throw e; }
}

async function delDone(supply, keys) {
  if(newOrdersEnabled()) assertNewUnitIds(keys.map(k=>k.slice(k.indexOf(':')+1)));
  const d = await getDb();
  const del = d.prepare('delete from done where supply = ? and key = ?');
  d.exec('begin');
  try {
    for (const k of keys) del.run(sup(supply), k);
    d.exec('commit');
  } catch (e) { d.exec('rollback'); throw e; }
}

// Разовый переезд из marks.json. По строке за раз и с пропуском негодных: файл писался
// с первых дней, и одна кривая запись не должна мешать остальным — а транзакция на весь файл
// роняла бы сервер на старте, до всякой смены. Уже лежащее в базе не трогаем (do nothing):
// база свежее файла по определению. После успеха файл отодвигается — он же и путь назад.
async function importMarks(db) {
  if(process.env.FBS_ACTIVATION_FILE) return; // historical files never enroll orders in a new epoch
  if (!existsSync(MARKS_FILE)) return;
  let all;
  try {
    all = migrateMarks(JSON.parse(await readFile(MARKS_FILE, 'utf8')));
  } catch (e) {
    // Не бросаем: смена важнее переезда. Файл остаётся на месте, попробуем на следующем старте.
    return console.error(`! отметки из ${MARKS_FILE} не разобрались, переезд не сделан: ${e.message}`);
  }
  const ins = db.prepare(`insert into done (supply, key, who, at, lost, bulk) values (?, ?, ?, ?, ?, ?)
    on conflict(supply, key) do nothing`);
  let ok = 0, bad = 0;
  for (const [supplyId, bySupply] of Object.entries(all)) {
    for (const [key, m] of Object.entries(bySupply ?? {})) {
      try {
        ins.run(String(supplyId), String(key), m?.who ?? null, Number(m?.at) || 0,
          m?.lost ? 1 : null, m?.bulk ? 1 : null);
        ok += 1;
      } catch (e) {
        bad += 1;
        console.error(`отметка ${supplyId}/${key} не перенеслась: ${e.message}`);
      }
    }
  }
  const moved = `${MARKS_FILE}.imported`;
  await rename(MARKS_FILE, moved);
  console.log(`! отметки переехали в базу: ${ok} перенесено, ${bad} не смогли; файл отодвинут в ${moved}`);
}

// Замок на время необратимой ручки. Работа идёт секундами и десятками сетевых вызовов, а кнопку
// на телефоне возвращает перезагрузка страницы: без замка два нажатия успевают проскочить между
// чтением и записью, и в боевую систему уходит второй документ, которого не отменить. Ставим тем
// же запросом, которым проверяем. Лежит в базе, а не в памяти процесса: переживает и второй
// телефон, и перезапуск сервера посреди работы. Возвращает 0, если замок взят, иначе — сколько
// секунд идёт первое нажатие: «нажалось или нет» это и есть вопрос, на который отвечает 409.
export const lockOn = async (job, ttl) => {
  const d = await getDb();
  d.prepare('delete from taking where job = ? and at <= ?').run(job, Date.now() - ttl);
  const got = d.prepare('insert into taking (job, at) values (?, ?) on conflict(job) do nothing')
    .run(job, Date.now());
  if (got.changes) return 0;
  const cur = d.prepare('select at from taking where job = ?').get(job);
  return Math.max(1, Math.round((Date.now() - (cur?.at ?? Date.now())) / 1000));
};
const lockOff = async (job) => (await getDb()).prepare('delete from taking where job = ?').run(job);
// Долгая работа под замком продлевает его сама: сектор на тысячи позиций собирается дольше TTL,
// и протухший посреди дела замок пускал внутрь и второго старшего, и снятие скана — а строки
// к тому времени уже прочитаны и уезжают.
const lockTouch = async (job) => (await getDb())
  .prepare('update taking set at = ? where job = ?').run(Date.now(), job);

// Реестр маркировки. Коды есть и в МойСкладе (entity/retireorder, trackingCodes[].cis), и в WB
// (meta.sgtin), но связка «задание ↔ товар ↔ код ↔ стикер» существует только здесь: у МойСклада
// код привязан к варианту товара и документу, orderId там нет вовсе. Храним обе формы кода —
// ki для МойСклада и scan целиком для WB.
const DB_FILE = join(DATA, 'fbs.db');
let dbOpen = null;

// Как и с отметками: держим само открытие, иначе два одновременных скана открывают базу дважды.
// Провал не запоминаем: иначе один сбой диска запирал бы базу до перезапуска сервера, а выглядело
// бы это как «всех разлогинило» — сессия читается из той же базы.
const getDb = () => (dbOpen ??= openDb().catch((e) => { dbOpen = null; throw e; }));

// Штатная остановка обязана закрыть базу. Она в WAL, и без close() журнал fbs.db-wal переживает
// стоп контейнера: восстановление из копии двигает только сам файл, а осиротевший журнал на старте
// докатывается поверх подставленной копии — теряется и копия, и живые данные (проверено 20.08.2026:
// вместо 200 строк копии база показывает 250 живых, а откат открывает базу вовсе без таблиц).
// close() делает checkpoint, после штатной остановки -wal пустой и ловушки нет вовсе. Не открытую
// базу ради закрытия не открываем: getDb ленивый, до первого запроса закрывать нечего.
export const closeDb = async () => {
  stopBackgroundProcessing();
  ozDispositionCache.clear();
  verifiedLegacyDocs.clear();
  storeSlotsCache.clear();
  spreadCache.clear();
  msQueues[1].resetRate();
  msQueues[2].resetRate();
  closeWarehouseLedger();
  closeNewOrderLedger();
  if (!dbOpen) return;
  const d = dbOpen;
  dbOpen = null;
  try { (await d).close(); } catch (e) { console.error(`база не закрылась: ${e.message}`); }
};

// Реестр, заведённый до текстового ключа. Тип колонки в SQLite задним числом не меняется —
// `alter table ... alter column` он не умеет вовсе, — поэтому таблицу пересоздаём и переливаем;
// 43 тыс. боевых строк это доли секунды. Индексы уходят вместе со старой таблицей, а
// `create index if not exists` ниже заводит их заново. Перелилось не всё — не стартуем вовсе:
// связка «задание ↔ код маркировки ↔ стикер» есть только здесь, и половина реестра хуже,
// чем остановленный сервер, — по нему хотя бы понятно, что чинить.
function migrateMark(db) {
  const col = db.prepare('pragma table_info(mark)').all().find((c) => c.name === 'orderId');
  if (!col || col.type.toUpperCase() === 'TEXT') return;
  const before = db.prepare('select count(*) n from mark').get().n;
  const t0 = Date.now();
  db.exec('drop table if exists mark_new'); // хвост оборванной попытки
  db.exec('begin immediate');
  try {
    db.exec(`create table mark_new (
      orderId text not null,
      src text not null default 'wb',
      supply text, sku text, gtin text,
      ki text unique, scan text,
      stickerA text, stickerB text, stickerBarcode text,
      who text, at integer, wbAt integer,
      primary key (src, orderId)
    )`);
    db.exec(`insert into mark_new
      (orderId, src, supply, sku, gtin, ki, scan, stickerA, stickerB, stickerBarcode, who, at, wbAt)
      select cast(orderId as text), 'wb', supply, sku, gtin, ki, scan,
             stickerA, stickerB, stickerBarcode, who, at, wbAt from mark`);
    const moved = db.prepare('select count(*) n from mark_new').get().n;
    if (moved !== before) throw new Error(`перелилось ${moved} строк из ${before}`);
    db.exec('drop table mark');
    db.exec('alter table mark_new rename to mark');
    db.exec('commit');
  } catch (e) {
    db.exec('rollback');
    throw new Error(`реестр не переехал на текстовый ключ: ${e.message}`);
  }
  console.log(`реестр переведён на текстовый ключ: ${before} строк за ${Date.now() - t0} мс`);
}

async function openDb() {
  await mkdir(dirname(DB_FILE), { recursive: true });
  const { DatabaseSync } = await import('node:sqlite');
  // timeout: без него busy_timeout равен нулю, и любая занятая блокировка — это сразу ошибка
  // посреди смены. WAL: читатели перестают мешать писателю, поэтому ночной «vacuum into»
  // из бэкапа больше не встаёт поперёк скана. Проверено 18.08.2026, что бэкап это переживает:
  // копия снимается и после kill -9 сервера, когда -wal остался горячим.
  const db = new DatabaseSync(DB_FILE, { timeout: 5000 });
  db.exec('pragma journal_mode = wal');
  initInventory(db);
  initReceiving(db);
  initReturns(db);
  // Номер задания — текст, а ключ — пара «источник + номер». У WB номер числовой, у второй
  // площадки это строка «0191448476-0032-1», и `integer primary key` её не принимает вовсе
  // (datatype mismatch). Числовую строку он молча приводит к числу, и «0123» теряет ведущий
  // ноль — именно с него начинается половина номеров Ozon. Источник в ключе затем же, зачем
  // он в ключе отметки: номера площадок живут в своих пространствах и столкнуться не должны.
  db.exec(`create table if not exists mark (
    orderId text not null,
    src text not null default 'wb',
    supply text, sku text, gtin text,
    ki text unique, scan text,
    stickerA text, stickerB text, stickerBarcode text,
    who text, at integer, wbAt integer,
    primary key (src, orderId)
  )`);
  // Столбцы дописывались по ходу, поэтому досоздаём их у уже заведённых баз.
  const cols = db.prepare('pragma table_info(mark)').all().map((c) => c.name);
  for (const [name, type] of [['scan', 'text'], ['wbAt', 'integer']]) {
    if (!cols.includes(name)) db.exec(`alter table mark add column ${name} ${type}`);
  }
  migrateMark(db);
  const markCols = db.prepare('pragma table_info(mark)').all().map((c) => c.name);
  for (const [name, type] of [['acc', 'text'], ['login', 'text']]) {
    if (!markCols.includes(name)) db.exec(`alter table mark add column ${name} ${type}`);
  }
  db.exec(`create table if not exists mark_history (
    id integer primary key, src text, orderId text, supply text, ki text, scan text,
    who text, at integer, wbAt integer, replacedAt integer, replacedBy text
  )`);
  db.exec('create table if not exists wb_loss_pending (supply text primary key, plan text not null)');
  // Индексов не было вовсе, а по supply ходят и выгрузка, и списание кодов, и досыл,
  // и проверка перед передачей в доставку; по at — «Итоги» за период. Без них каждый такой
  // запрос перебирает весь реестр, а он растёт со всеми сменами сразу.
  db.exec('create index if not exists mark_supply on mark (supply, at)');
  db.exec('create index if not exists mark_at on mark (at)');
  // Замки полок. Раньше жили в памяти процесса, и перезапуск посреди смены отпускал их все
  // разом: сборщики, стоявшие у стеллажей, теряли свои полки и разбирали чужие. Протухшие
  // чистит liveLocks, миграции тут нет — замку пятнадцать минут, переезжать нечему.
  db.exec(`create table if not exists shelf_lock (
    supply text, grp text, login text, who text, at integer,
    primary key (supply, grp)
  )`);
  // Закрытые поставки и идущий запуск в сборку — тоже состояние смены, а не процесса.
  // Ключ у обоих подписан кабинетом (ck / accId): кабинеты работают одновременно, и запуск
  // у Альфы не должен отбивать запуск у Беты.
  db.exec(`create table if not exists closed_supply (key text primary key, at integer)`);
  // Кэш метаданных поставок для «Итогов»: сохраняет кабинет, имя и статус после закрытия и без лишних походов в WB API.
  db.exec(`create table if not exists supply_meta (
    src text not null,
    supply text not null,
    acc text not null default '',
    name text not null default '',
    done integer,
    updatedAt integer not null,
    primary key (src, supply)
  )`);
  db.exec('create index if not exists supply_meta_acc on supply_meta (acc, updatedAt)');
  // Собранные отправления Ozon: когда ушёл ship и на какие номера просить этикетку (Ozon
  // может поделить отправление), либо почему не ушёл. Спрашивать Ozon на каждом нажатии
  // «Этикетка» нельзя, а после перезапуска сервера отправление не должно собираться второй раз.
  db.exec('create table if not exists oz_ship (posting text primary key, supply text, at integer, result text, err text, items text, demandAt integer)');
  db.exec('create table if not exists oz_demand_pending (supply text primary key, plan text not null)');
  initOzBatches(db);
  initOzLabels(db);
  // После проведённой отгрузки поиск заказа покупателя может отстать от интеграции.
  // Очередь переживает рестарт и хранит только точное имя заказа, а не весь документ МойСклада.
  db.exec(`create table if not exists reserve_pending (
    src text not null, name text not null, supply text not null, createdAt text,
    retryAt integer not null, tries integer not null default 0, lastError text,
    primary key (src, name)
  )`);
  db.exec('create index if not exists reserve_pending_retry on reserve_pending (retryAt)');
  db.exec(`CREATE TABLE IF NOT EXISTS reserve_pending_v2 (
    epoch TEXT NOT NULL, account TEXT NOT NULL, src TEXT NOT NULL, name TEXT NOT NULL,
    supply TEXT NOT NULL, createdAt TEXT, retryAt INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
    lastError TEXT, PRIMARY KEY(epoch,account,src,name))`);
  const ozCols = db.prepare('pragma table_info(oz_ship)').all().map((c) => c.name);
  for (const [name, type] of [['items', 'text'], ['demandAt', 'integer'],
    ['shipmentDate', 'text'], ['printedAt', 'integer'], ['printedBy', 'text']]) {
    if (!ozCols.includes(name)) db.exec(`alter table oz_ship add column ${name} ${type}`);
  }
  // Замки необратимых ручек. Ключ был только кабинетом (столбец acc) — теперь произвольный:
  // «take:<кабинет>» у запуска в сборку, «retire:<кабинет>:<поставка>» у списания кодов.
  db.exec('create table if not exists taking (job text primary key, at integer)');
  if (db.prepare('pragma table_info(taking)').all().some((c) => c.name === 'acc')) {
    db.exec('alter table taking rename column acc to job');
  }
  // Отметки сборки: то, что раньше было marks.json целиком в памяти и на диске.
  // Индекс по (supply, at) — под опрос телефона: он спрашивает изменившееся с прошлого раза.
  db.exec(`create table if not exists done (
    supply text, key text, who text, at integer, lost integer, bulk integer,
    primary key (supply, key)
  )`);
  const doneCols = db.prepare('pragma table_info(done)').all().map((c) => c.name);
  for (const [name, type] of [['acc', 'text'], ['login', 'text']]) {
    if (!doneCols.includes(name)) db.exec(`alter table done add column ${name} ${type}`);
  }
  db.exec('create index if not exists done_supply_at on done (supply, at)');
  db.exec('create index if not exists done_at on done (at)');
  db.exec('create index if not exists done_acc_at on done (acc, at)');
  // Раскладка сектора по новым ячейкам — строка на скан. Склад решается в момент скана и там же
  // застывает: последующий учёт это решение не переигрывает. `ki` хранится целиком, чтобы
  // повторный скан одной вещи не считался второй; `sent` — сколько из строки уже уехало
  // документом: у немаркированного qty копится, и учёта может хватить не на всё сразу.
  db.exec(`create table if not exists spread (
    id integer primary key,
    src text, dst text, acc text, store text,
    goodId text, goodType text, sku text, name text,
    marked integer, ki text, scan text,
    qty integer default 1, sent integer default 0, extra integer default 0,
    srcSlot text,
    login text, who text, at integer, docId text, docAt integer
  )`);
  if (!db.prepare('pragma table_info(spread)').all().some((c) => c.name === 'srcSlot')) {
    db.exec('alter table spread add column srcSlot text');
  }
  // Одну вещь с кодом ЧЗ дважды не разложить: среди неуехавшего код уникален — тот же приём,
  // что `ki unique` в реестре. Уехавшую можно переложить дальше, но только из той ячейки, куда
  // она уехала: это сверяет `dupCode`, и ради его выборки стоит второй индекс — по всем строкам,
  // а не по неуехавшим.
  db.exec('create unique index if not exists spread_ki on spread (ki) where ki is not null and sent = 0');
  db.exec('create index if not exists spread_ki_all on spread (ki)');
  db.exec('create index if not exists spread_src on spread (src, at)');
  // Задание на перемещение: один товар со всех ячеек, где он числится, в одну. Строки его сканов
  // лежат в той же `spread` (источник — ячейка, где стоит человек), помечены `task`, и в секторную
  // раскладку не входят: у неё ключ документа — сектор, у задания — само задание.
  db.exec(`create table if not exists mv_task (
    id integer primary key, goodId text, goodType text, sku text, name text, marked integer,
    dst text, qty integer, login text, who text, at integer, closedAt integer, goods_json text
  )`);
  if (!db.prepare('pragma table_info(mv_task)').all().some((c) => c.name === 'goods_json')) {
    db.exec('alter table mv_task add column goods_json text');
  }
  if (!db.prepare('pragma table_info(spread)').all().some((c) => c.name === 'task')) {
    db.exec('alter table spread add column task integer');
  }
  db.exec('create index if not exists spread_task on spread (task)');
  db.exec(`create table if not exists warehouse_pending (
    key text primary key, plan text not null
  );
  create table if not exists slot_work (
    key text primary key, scope text not null, payload text not null, state text not null, at integer
  );`);
  if (!db.prepare('pragma table_info(slot_work)').all().some((c) => c.name === 'at')) {
    db.exec('alter table slot_work add column at integer');
  }
  db.exec('create index if not exists slot_work_at on slot_work (state, at)');
  db.exec('create index if not exists spread_at on spread (at)');
  db.exec('create index if not exists inv_check_at on inv_check (at)');
  db.exec('create index if not exists inv_scan_at on inv_scan (at)');
  db.exec('create index if not exists mark_history_replaced on mark_history (replacedAt)');
  await importMarks(db);
  // Учётки. Пин был один на роль, поэтому все сборщики для сервера были одним человеком,
  // а имя в отметках они вводили сами — и два Ивана становились неразличимы. Теперь имя
  // приходит из учётки, а не с телефона.
  db.exec(`create table if not exists user (
    login text primary key,
    name text, role text, hash text,
    disabled integer default 0, createdAt integer, sid text
  )`);
  if (!db.prepare('pragma table_info(user)').all().some((c) => c.name === 'sid')) {
    db.exec('alter table user add column sid text');
  }
  db.exec(`create table if not exists client_error (
    id integer primary key,
    at integer not null,
    login text, who text, role text,
    account text, platform text, tab text, supply text,
    source text not null, message text not null, detail text, ua text
  )`);
  db.exec('create index if not exists client_error_at on client_error (at desc)');
  seedAdmin(db);
  return db;
}

// Первый админ должен откуда-то взяться: пустая таблица и экран «Сотрудники», доступный
// только своим, заперли бы систему. Заводим его из того же APP_PIN_LEAD, что был раньше —
// новой настройки в .env не появляется, а пароль потом меняется с экрана.
// Это же и единственный путь назад, если админ забыл пароль: восстановления по почте нет,
// а роли и пароли раздаёт только админ. Поэтому смотрим не «есть ли хоть кто-то»,
// а «есть ли живой админ»: нет — значит людьми двигать нечем, и admin заводится заново
// с паролем из .env. На складе это делает тот, у кого доступ к серверу, то есть владелец.
// Логин учётки из .env. Она же и путь назад, поэтому дальше её роль никому не подвинуть.
const ROOT_LOGIN = 'admin';

// Удаление учётки необратимо, поэтому у него ровно те же два запрета, что у разжалования,
// плюс роль: последний админ, стерев себя, запер бы «Сотрудников» вместе со всеми, а учётка
// из .env — путь назад, и её нельзя убрать по той же причине, по которой её не выключить.
// Историю удаление не рвёт: имя и логин лежат в отметках и сканах текстом, а не ссылкой.
export const mayDelete = (login, me) => me.role === 'admin'
  && login !== me.login && login !== ROOT_LOGIN;

function seedAdmin(db) {
  if (db.prepare("select count(*) n from user where role = 'admin' and disabled = 0").get().n) return;
  const pass = process.env.APP_PIN_LEAD;
  if (!pass) return console.warn('! нет ни одного админа и нет APP_PIN_LEAD — раздавать роли будет некому');
  // Имя перезаписываем вместе с ролью: учётка с прошлых версий называется «Старший», и в списке
  // сотрудников она читалась бы как «Старший · админ».
  db.prepare(`insert into user (login, name, role, hash, disabled, createdAt) values (?, ?, ?, ?, 0, ?)
              on conflict(login) do update set
                hash = excluded.hash, name = excluded.name, role = 'admin', disabled = 0, sid = null`)
    .run(ROOT_LOGIN, 'Админ', 'admin', hashPass(pass), Date.now());
  console.warn('! админов не было — учётка admin заведена (или восстановлена) с паролем из APP_PIN_LEAD');
}

// Роли выстроены лесенкой, а не матрицей прав: админ умеет всё, что старший, плюс работу
// с людьми. Поэтому везде, где раньше стояла проверка «старший», достаточно «не сборщик».
const ROLES = ['admin', 'lead', 'picker'];
const isLead = (role) => role === 'lead' || role === 'admin';

// scrypt из stdlib: библиотека под bcrypt тут не нужна, а хранить пароль в открытую нельзя —
// склад работает под своими учётками, и один и тот же пароль наверняка окажется чьим-то ещё.
const hashPass = (pass, salt = randomBytes(16).toString('hex')) =>
  `${salt}:${scryptSync(String(pass), salt, 32).toString('hex')}`;

const passOk = (pass, stored) => {
  const salt = String(stored ?? '').split(':')[0];
  return Boolean(salt) && eq(hashPass(pass, salt), stored);
};

// Логин уезжает внутрь подписанной куки, где разделитель — точка, и в адрес ручек. Поэтому
// разрешаем только то, что не ломает ни то, ни другое.
const okLogin = (s) => /^[a-zA-Z0-9_-]{3,20}$/.test(String(s ?? ''));

const findUser = async (login) =>
  (await getDb()).prepare('select * from user where login = ?').get(String(login ?? '')) ?? null;

// Код идентификации — это то, что понимает МойСклад: в его документах вывода из оборота
// (entity/retireorder, поле trackingCodes[].cis) лежат ровно такие 31 знак, наш код найден
// там байт-в-байт. А боевой WB хранит ПОЛНЫЙ DataMatrix, вместе с криптохвостом (91.., 92..):
// 85 знаков против наших 31. Поэтому хвост режем для одного адресата, но сам скан храним
// целиком — обратно крипточасть не восстановить, вещь уже уехала. [замер 07.08.2026]
export function stripChz(code) {
  if (!/^01\d{14}21/.test(code)) return code;
  const gs = code.indexOf('\u001d');
  if (gs !== -1) return code.slice(0, gs);
  return code.slice(0, 31); // GS теряется при вводе со сканера — серийник 13 символов
}

export const gtinOf = (ki) => (/^01(\d{14})21/.exec(ki)?.[1] ?? null);

// Что осталось после раскладки — уже не спасти: молча записанный мусор уедет в WB и в Честный
// знак, и заметят это не здесь. Лучше попросить отсканировать заново.
export const readableKi = (ki) => /^[\x21-\x7e]+$/.test(ki);

// Код уезжает в WB на конкретное задание — там связка «код ↔ задание», в отличие от МойСклада,
// где коды лежат списком на товар. Пакетного метода для FBS нет (POST .../meta/sgtin → 404),
// поэтому один PUT на вещь, в момент скана: окно записи закрывается передачей поставки
// в доставку, после неё WB отвечает 409 и досбор невозможен. [факт, песочница 07.08.2026]
async function sendSgtin(orderId, scan, ki) {
  // Без крипточасти код неполный — WB его примет (он почти ничего не валидирует), но проверку
  // подлинности такой код не пройдёт, а мы будем думать, что отправили.
  if (scan === ki) return { ok: false, skipped: true };
  // Тот же барьер, что у запуска в сборку и передачи в доставку: пишем в бой только по решению
  // владельца — WB_WRITE=1.
  if (!mayWriteProd()) return { ok: false, skipped: true };
  try {
    await wb(`/api/v3/orders/${orderId}/meta/sgtin`, 'PUT', { sgtins: [scan] });
    // String, а не Number: колонка теперь текстовая, и поиск числом по ней не находит ничего
    // молча — досыл после этого гонял бы один и тот же код вечно.
    (await getDb()).prepare("update mark set wbAt = ? where src = 'wb' and orderId = ? and scan = ?")
      .run(Date.now(), String(orderId), scan);
    return { ok: true };
  } catch (e) {
    // Скан уже засчитан, код уже в реестре: упавший WB не повод терять работу сборщика.
    // Неотправленное видно по wbAt = null, отсюда же берётся список на досыл.
    console.error(`код в WB не ушёл (задание ${orderId}): ${e.message}`);
    return { ok: false, error: e.message };
  }
}

// Какому заданию принадлежит код. Телефон присылает «любое несобранное задание группы» —
// для маркированной вещи это верно только до первого скана: дальше задание у кода одно,
// на вещи напечатан стикер именно его. Разойтись эти двое могут, когда с задания сняли
// отметку — телефон видит его несобранным и предлагает другое, а код остаётся за прежним.
// Верим реестру: собранное задание значит «эту вещь уже собрали» (null), несобранное —
// что отметку сняли и её надо вернуть тому же заданию, а не отдавать код чужому.
export const kiOwner = (owner, sent, ownerDone) =>
  owner == null ? String(sent) : ownerDone ? null : owner;

// Код на задании держится за вещью, а не за заданием: отметку сняли — вещь на полке, и её код
// уступает место коду той вещи, что сборщик держит сейчас. Запирает задание только код собранной.
export const kiClash = (had, ki, done) => !!had && had !== ki && done;

async function saveKi(req, res) {
  const { supply, orderId, sku, ki: raw, group, replace } = JSON.parse((await readBody(req))?.toString() || '{}');
  if (!orderId || !raw) return json(res, 400, { error: 'нужны orderId и код' });
  // Клиент уже снял служебный префикс сканера, здесь снимаем раскладку — дальше это ровно то,
  // что напечатано в DataMatrix. Отсюда и КИ для МойСклада, и полный код для WB.
  const scan = fromRuLayout(raw);
  const ki = stripChz(scan);
  const gtin = gtinOf(ki);
  if (!gtin) return json(res, 400, { error: 'это не код Честного знака' });
  if (ki.length !== 31 || !readableKi(ki)) return json(res, 400, { error: 'Код прочитался с ошибкой — отсканируй ещё раз' });
  // Поставку уже передали в доставку — код записывать некуда: WB на PUT .../meta/sgtin отвечает
  // 409, досыл такой код не лечит, а вещь уедет в коробе с кодом, которого нет ни в одной системе.
  // Про закрытие сборщик узнаёт опросом, но между опросом и сканом есть секунды, а при открытой
  // камере он в это время смотрит в неё, а не в ленту.
  if (await isClosed(ck(supply))) {
    return json(res, 409, { error: 'Поставка уже передана в доставку — код в WB не уйдёт. Обнови ленту' });
  }
  const d = await getDb();
  // Источник — площадка кабинета, а не поле запроса: он входит в ключ реестра и отметки.
  const src = platformOf();

  const busy = d.prepare('select orderId, supply, src from mark where ki = ?').get(ki);
  // Код из чужой поставки — всегда повтор: отметку по ключу её задания класть в эту поставку
  // нельзя, там она осталась бы мусором, а вещь так и не отметилась бы.
  const busyDone = !!busy && (busy.supply !== sup(supply) || await hasDone(supply, markKey(busy.orderId, busy.src)));
  const target = kiOwner(busy?.orderId, orderId, busyDone);
  if(newOrdersEnabled() && target!==null) assertNewUnitIds([target]);
  if (target === null) {
    // Код на единице товара один, и его задание отмечено собранным: повтор значит только одно.
    return json(res, 409, { error: 'Эта вещь уже собрана — бери следующую' });
  }
  if (newOrdersEnabled()) {
    const fact = currentNewOrderContext()?.facts.find(f => f.id === String(target).split('#')[0]);
    let codes = fact?.order?.skus ?? [];
    if (src === 'oz') {
      const products = fact?.products ?? [];
      const ids = products.filter(p => !String(target).includes('#') || String(p.product_id) === String(target).split('#')[1]).map(p => p.product_id);
      const catalog = await ozBarcodes(ids);
      codes = ids.flatMap(id => catalog.get(id) ?? []);
    }
    const matchesSku = codes.some(code => pad14(code) === pad14(sku));
    let matchesGtin = codes.some(code => pad14(code) === gtin);
    if (matchesSku && !matchesGtin) {
      // Штрихкод маркетплейса и GTIN ЧЗ могут различаться у одной модификации.
      // Связь подтверждает справочник; неоднозначный код не разрешает сборку.
      const goods = await findGoods([sku, gtin]);
      const item = goods.get(pad14(sku)), markedItem = goods.get(gtin);
      matchesGtin = !!item && !!markedItem && item.type === markedItem.type && item.id === markedItem.id;
    }
    if (!matchesSku || !matchesGtin) {
      return json(res, 400, { error: 'Код ЧЗ или штрихкод не относится к товару этого задания — проверьте вещь' });
    }
  }
  // Два скана подряд успевали выбрать одно задание — второй код затирал первый, и вещь уезжала
  // с кодом, которого нигде больше не связать с заданием: в МойСкладе и WB orderId к коду нет.
  // Отметка на задании и значит «первый скан прошёл», поэтому такой отказ окончателен.
  const had = d.prepare('select * from mark where src = ? and orderId = ?').get(src, target);
  const clash = !!had?.ki && had.ki !== ki;
  if (kiClash(had?.ki, ki, await hasDone(supply, markKey(target, src)))) {
    return json(res, 409, { error: 'У этого задания уже есть код — сканируй ещё раз' });
  }
  // Отметку с задания сняли, а код в реестре остался — и дальше два разных случая, которые
  // сервер не различает. Либо вещь вернули на полку и сборщик держит другую: код должен перейти
  // к ней, иначе задание заперто навсегда — freeOrder детерминированно отдаёт то же самое, и
  // каждый следующий скан полки получает тот же отказ. Либо на полке лишняя вещь, задания на
  // которую в этой поставке нет вовсе (боевой случай 01.09.2026: две пары джинсов в A-672,
  // задание одно, второе лежало в новых) — тогда замена затёрла бы код собранной вещи.
  // Различает их только человек у полки, поэтому спрашиваем, а не решаем молча.
  if (clash && !replace) {
    return json(res, 409, {
      clash: { ki: had.ki, who: had.who, at: had.at },
      error: 'На задании записан код другой вещи',
    });
  }
  if(clash && src==='wb' && had.scan!==had.ki) {
    if(!had.wbAt) return json(res,409,{error:'Прежний код ещё не подтверждён в WB — сначала выполни досыл и сверку'});
    await verifyNewOrderWrite({request:{body:{sgtins:[had.scan]}},spec:{action:'wb.order.marking'},ids:[String(target)]});
    const completed=await hasDone(supply,markKey(target,src));
    const current=d.prepare("select ki, scan, at from mark where src='wb' and orderId=?").get(target);
    if(current?.ki!==had.ki || current?.scan!==had.scan || current?.at!==had.at
      || completed) return json(res,409,{error:'Задание изменилось во время проверки — обнови ленту'});
  }
  const curAcc = accStore.getStore() ?? (src === 'oz' ? 'oz' : (accId() || null));
  const curLogin = meStore.getStore()?.login ?? null;
  const mine = { who: meName(), at: Date.now(), acc: curAcc, login: curLogin };
  d.exec('BEGIN IMMEDIATE');
  try {
    const current=d.prepare('select ki,scan,at from mark where src=? and orderId=?').get(src,String(target));
    if(current?.ki!==had?.ki || current?.scan!==had?.scan || current?.at!==had?.at) {
      d.exec('ROLLBACK');
      return json(res,409,{error:'Код задания уже изменён другим сканом — обнови ленту'});
    }
    if(clash) d.prepare(`insert into mark_history(src,orderId,supply,ki,scan,who,at,wbAt,replacedAt,replacedBy)
      values(?,?,?,?,?,?,?,?,?,?)`).run(src,String(target),had.supply,had.ki,had.scan,had.who,had.at,had.wbAt,Date.now(),meName());
    // Ключ реестра составной, поэтому и conflict по паре: с одним `orderId` SQLite отвечает
    // «ON CONFLICT clause does not match any PRIMARY KEY», то есть скан падал бы целиком.
    d.prepare(`insert into mark (src, orderId, supply, sku, gtin, ki, scan, who, at, acc, login)
               values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               on conflict(src, orderId) do update set ki = excluded.ki, gtin = excluded.gtin,
               scan = excluded.scan, who = excluded.who, at = excluded.at, wbAt = null,
               acc = coalesce(excluded.acc, mark.acc), login = coalesce(excluded.login, mark.login)`)
      .run(src, String(target), String(supply ?? ''), String(sku ?? ''), gtin, ki, scan,
        meName(), Date.now(), curAcc, curLogin);
    writeDone(d, supply, [markKey(target, src)], mine);
    d.exec('COMMIT');
  } catch(e) {d.exec('ROLLBACK');throw e;}
  // Хвост доезжает не всегда: камера отдаёт содержимое DataMatrix целиком, а bluetooth-сканер
  // печатает его как клавиатура, и разделитель GS по дороге может потеряться. Пишем в лог,
  // чтобы на боевой смене стало видно, каким путём код пришёл без хвоста.
  if (scan === ki) console.warn(`код без криптохвоста: задание ${target}, в WB такой не отправить`);
  // Отметку ставим здесь же. Раньше её делал телефон следующим запросом, и если он не доходил,
  // код оставался занят при неотмеченном задании: повторный скан отвечал «уже собрана», а вещь
  // повисала без выхода.
  await touchLock(sup(supply), group, meStore.getStore().login);
  // orderId возвращаем всегда: телефон мог выбрать не то задание, а стикер он печатает по нему.
  // noTail — та же беда, что в логе выше, но сказать о ней надо сборщику: он один стоит у вещи
  // и может отсканировать её заново. Досыл такой код не лечит, sendSgtin его не отправит никогда.
  json(res, 200, { orderId: target, ki, gtin, done: mine, ...(scan === ki && { noTail: true }) });
  // Отвечаем телефону раньше, чем идём в WB: сборщик не должен ждать чужой сервер, а зависший
  // или упавший WB не должен останавливать смену. Результат отправки виден в столбце wbAt.
  // У Ozon код уходит не сам по себе, а полным набором на отправление перед ship: отметка
  // последней штуки и собирает отправление. До этого код лежит в реестре с пустым wbAt.
  if (src === 'wb') sendSgtin(target, scan, ki);
  else ozShip(supply, String(target).split('#')[0]).catch((e) => console.error(`ship после скана: ${e.message}`));
}

// Стикер дописывается в ту же строку: сама картинка не хранится, её всегда отдаст WB.
async function saveSticker(req, res) {
  const { orderId, supply, sku, partA, partB, barcode } = JSON.parse((await readBody(req))?.toString() || '{}');
  if (!orderId) return json(res, 400, { error: 'нужен orderId' });
  if(newOrdersEnabled()) assertNewUnitIds([orderId]);
  const d = await getDb();
  // Имя ставим только на новой строке, а при повторе дописываем лишь пустое (`coalesce`):
  // строку могло завести сканом кода, и тогда вещь собрал тот, кто её сканировал. Печать
  // этикеток — не сборка: полку перепечатывают кнопкой «Этикетки», в том числе не своей рукой,
  // и авторство собранного уезжало бы к тому, кто последним нажал на печать.
  const stAcc = accStore.getStore() ?? (platformOf() === 'oz' ? 'oz' : (accId() || null));
  const stLogin = meStore.getStore()?.login ?? null;
  d.prepare(`insert into mark (src, orderId, supply, sku, stickerA, stickerB, stickerBarcode, who, at, acc, login)
             values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             on conflict(src, orderId) do update set stickerA = excluded.stickerA,
             stickerB = excluded.stickerB, stickerBarcode = excluded.stickerBarcode,
             who = coalesce(mark.who, excluded.who),
             acc = coalesce(mark.acc, excluded.acc),
             login = coalesce(mark.login, excluded.login)`)
    .run(platformOf(), String(orderId), String(supply ?? ''), String(sku ?? ''), partA ?? null, partB ?? null, barcode ?? null,
      meName(), Date.now(), stAcc, stLogin);
  res.writeHead(204);
  res.end();
}

// Имя сборщика вводится с телефона и ничем не проверяется, а Excel исполняет ячейку, начатую
// с = + - @, даже в кавычках. Ведущий апостроф делает её текстом.
// Он же спасает ведущий ноль у целиком числовых значений: Excel, Numbers и Google Таблицы
// открывают «0610» как 610, и в stickerB этот ноль обратно уже ничем не вывести — сколько
// его было, из самого числа не следует. [проверено 07.08.2026 на боевой выгрузке]
// Только целиком числовые: у ki первые знаки тоже «01», но там есть буквы, Excel его
// в число не превращает, и апостроф лишь мешал бы машинному чтению кода.
export const csvCell = (v) => {
  const s = String(v ?? '');
  const quote = /^[=+\-@]/.test(s) || /^0\d+$/.test(s);
  return `"${(quote ? `'${s}` : s).replace(/"/g, '""')}"`;
};

// Путь назад: после переезда marks.json больше не пишется, и откат кода без выгрузки потерял бы
// всё, что смена наработала в базе. Отдаём ровно тот формат, который читает прежний сервер.
async function marksJson(res) {
  const all = {};
  for (const r of (await getDb()).prepare('select supply, key, who, at, lost, bulk from done order by at').all()) {
    const [key, m] = markRow(r);
    (all[r.supply] ??= {})[key] = m;
  }
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-disposition': 'attachment; filename="marks.json"',
  });
  res.end(JSON.stringify(all));
}

async function marksCsv(res, supply) {
  const d = await getDb();
  const rows = supply
    ? d.prepare('select * from mark where supply = ? order by at').all(supply)
    : d.prepare('select * from mark order by at').all();
  // Столбец ki — это код идентификации, ровно в том виде, в каком его ждёт МойСклад. Полный
  // скан в выгрузку не кладём: в нём разделители GS, они бы поломали CSV. Пустой wbAt значит
  // «в WB ещё не ушло» — по нему видно, что досылать.
  const head = ['orderId', 'supply', 'sku', 'gtin', 'ki', 'stickerA', 'stickerB', 'stickerBarcode', 'who', 'at', 'wbAt'];
  const time = (v) => (v ? new Date(v).toISOString() : '');
  const body = rows.map((r) => head.map((k) => csvCell(k === 'at' || k === 'wbAt' ? time(r[k]) : r[k])).join(';'));
  res.writeHead(200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="marks.csv"`,
  });
  // BOM — иначе Excel открывает кириллицу кракозябрами.
  res.end('\uFEFF' + [head.join(';'), ...body].join('\n'));
}

// Реестр глазами, а не файлом. Ищут в нём всегда одну вещь: код с этикетки, номер задания
// из кабинета WB или баркод с коробки, — и ради этого старший качал CSV и открывал его
// на телефоне в чужой программе. Отдаём страницами: реестр растёт со всеми сменами сразу,
// целиком его на телефон не отдать.
const MARKS_PAGE = 50;

// Название товара в реестре не хранится, поэтому поиск по нему идёт в МойСклад и возвращается
// баркодами: их и ищем в своей таблице. Тысяча — потолок страницы у МойСклада, и он тут не
// прихоть: на «штаны» в справочнике сотни позиций, и с сотней в лимите нужный товар в ответ
// не попадал вовсе — поиск молча отвечал «ничего не нашлось» на верное слово. Упавший МойСклад
// поиск не роняет: он просто теряет разрез по названию.
async function skusByName(name) {
  try {
    const { rows = [] } = await ms(`/entity/assortment?limit=1000&filter=${encodeURIComponent(`name~${name}`)}`);
    return rows.flatMap((r) => (r.barcodes ?? []).map((b) => String(Object.values(b)[0])));
  } catch (e) {
    console.error(`реестр: поиск по названию не вышел — ${e.message}`);
    return [];
  }
}

function extractOzLabelBarcodes(details) {
  if (!details || typeof details !== 'object') return [];
  const raw = [
    details.scanit,
    details.barcodes?.upper_barcode,
    details.barcodes?.lower_barcode,
  ];
  const out = [];
  for (const v of raw) {
    const s = typeof v === 'string' ? v.trim() : '';
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function saveOzShipBarcodes(d, posting, codes) {
  if (!posting || !codes?.length) return;
  const row = d.prepare('select codes from oz_label_barcode where posting = ?').get(posting);
  let prev = [];
  try { prev = JSON.parse(row?.codes || '[]'); } catch { /* legacy */ }
  const prevArr = Array.isArray(prev) ? prev : [];
  const merged = [...new Set([...prevArr, ...codes])];
  if (!row || merged.length !== prevArr.length) {
    d.prepare(`insert into oz_label_barcode (posting, codes, at) values (?, ?, ?)
      on conflict(posting) do update set codes = excluded.codes, at = excluded.at`)
      .run(posting, JSON.stringify(merged), Date.now());
  }
}

function ozReadAccount() {
  if (!process.env.OZON_CLIENT_ID || !process.env.OZON_API_KEY) return null;
  return accounts().find((a) => a.platform === 'oz')?.id ?? null;
}

function withOzReadAcc(fn) {
  const id = ozReadAccount();
  if (!id) return Promise.resolve(null);
  return accStore.run(id, fn);
}

const isOzLabelBarcodeQuery = (q) => /^ii\d{11}$/i.test(q) || /^\d{15}$/.test(q) || /^%[\d%]{8,}$/.test(q);

function ozShipBarcodesForPostings(d, postings) {
  const uniq = [...new Set(postings.filter(Boolean))];
  const byPosting = new Map();
  if (!uniq.length) return byPosting;
  const rows = d.prepare(`select posting, codes from oz_label_barcode
    where posting in (${uniq.map(() => '?').join(',')})`).all(...uniq);
  for (const r of rows) {
    let arr = [];
    try { arr = JSON.parse(r.codes || '[]'); } catch { /* legacy */ }
    if (Array.isArray(arr) && arr.length) byPosting.set(r.posting, arr);
  }
  return byPosting;
}

function ozLabelsForPostings(d, postings) {
  const uniq = [...new Set(postings.filter(Boolean))];
  const byPosting = new Map();
  if (!uniq.length) return byPosting;
  const rows = d.prepare(`select posting, child, pages, apiNumber from oz_label_document
    where active = 1 and posting in (${uniq.map(() => '?').join(',')}) order by child, hash`).all(...uniq);
  for (const r of rows) {
    let pages = [];
    try { pages = JSON.parse(r.pages || '[]'); } catch { /* legacy */ }
    const list = byPosting.get(r.posting) ?? [];
    const seen = new Set(list.map((x) => `${x.child}|${x.number ?? ''}`));
    const entries = Array.isArray(pages) && pages.length
      ? pages.map((pg) => ({
          child: r.child,
          number: pg?.number ?? r.apiNumber ?? null,
          last4: pg?.last4 ?? (r.apiNumber ? r.apiNumber.slice(-4) : null),
        }))
      : [{ child: r.child, number: r.apiNumber ?? null, last4: r.apiNumber ? r.apiNumber.slice(-4) : null }];
    for (const e of entries) {
      const k = `${e.child}|${e.number ?? ''}`;
      if (seen.has(k)) continue;
      seen.add(k);
      list.push(e);
    }
    byPosting.set(r.posting, list);
  }
  return byPosting;
}

function findOzPostingsByQuery(d, q, escLike) {
  const ql = q.toLowerCase();
  const likeArg = `%${escLike}%`;
  const matched = new Set();
  const labelRows = d.prepare(`select posting, child, apiNumber, pages from oz_label_document
    where active = 1 and (posting like ? escape '\\' or child like ? escape '\\'
      or apiNumber like ? escape '\\' or pages like ? escape '\\')`)
    .all(likeArg, likeArg, likeArg, likeArg);
  for (const r of labelRows) {
    if (String(r.posting ?? '').toLowerCase().includes(ql)
      || String(r.child ?? '').toLowerCase().includes(ql)
      || String(r.apiNumber ?? '').toLowerCase().includes(ql)) {
      matched.add(r.posting);
      continue;
    }
    let pages = [];
    try { pages = JSON.parse(r.pages || '[]'); } catch { /* legacy */ }
    if (Array.isArray(pages) && pages.some((pg) =>
      String(pg?.number ?? '').toLowerCase().includes(ql)
      || String(pg?.last4 ?? '').toLowerCase().includes(ql))) {
      matched.add(r.posting);
    }
  }
  const shipRows = d.prepare(`select posting, result from oz_ship
    where result is not null and err is null
      and (posting like ? escape '\\' or result like ? escape '\\')`)
    .all(likeArg, likeArg);
  for (const r of shipRows) {
    if (String(r.posting ?? '').toLowerCase().includes(ql)) {
      matched.add(r.posting);
      continue;
    }
    let children = [];
    try { children = JSON.parse(r.result || '[]'); } catch { /* legacy */ }
    if (Array.isArray(children) && children.some((c) => String(c ?? '').toLowerCase().includes(ql))) {
      matched.add(r.posting);
    }
  }
  const barcodeRows = d.prepare(`select posting, codes from oz_label_barcode
    where posting like ? escape '\\' or codes like ? escape '\\'`).all(likeArg, likeArg);
  for (const r of barcodeRows) {
    if (String(r.posting ?? '').toLowerCase().includes(ql)) {
      matched.add(r.posting);
      continue;
    }
    let codes = [];
    try { codes = JSON.parse(r.codes || '[]'); } catch { /* legacy */ }
    if (Array.isArray(codes) && codes.some((c) => String(c ?? '').toLowerCase().includes(ql))) {
      matched.add(r.posting);
    }
  }
  return [...matched];
}

async function marksList(res, p) {
  const d = await getDb();
  const where = [];
  const args = [];
  const supply = sup(p.get('supply'));
  if (supply) { where.push('supply = ?'); args.push(supply); }
  // Одно поле поиска на всю строку: старший смотрит на неё разными глазами — с этикетки
  // у него код и номер стикера (WB или Ozon), номер задания, баркод, имя человека и название вещи.
  const rawQ = (p.get('q') ?? '').trim();
  const q = /^01\d{14}21/.test(rawQ)
    ? stripChz(fromRuLayout(rawQ))
    : /^[шШ]{2}\d{11}$/.test(rawQ)
      ? fromRuLayout(rawQ).toLowerCase()
      : /^ii\d{11}$/i.test(rawQ)
        ? rawQ.toLowerCase()
        : rawQ;
  const isChzQ = /^01\d{14}21/.test(q);
  const isOzBarcodeQ = isOzLabelBarcodeQuery(q);
  let ozMatchedPostings = [];
  const liveOzBarcodes = new Map();
  if (q) {
    const escLike = q.replace(/[\\%_]/g, '\\$&');
    const like = ['ki', 'orderId', 'sku', 'stickerBarcode', 'stickerA', 'stickerB', 'who']
      .map((c) => `${c} like ? escape '\\'`);
    ozMatchedPostings = findOzPostingsByQuery(d, q, escLike);
    // Если штрихкод этикетки Ozon не сохранён локально (например, этикетку печатали из ЛК Ozon),
    // ищем отправление напрямую в Ozon API (read-only) и кэшируем его штрихкоды в oz_ship.barcodes.
    if (isOzBarcodeQ && !ozMatchedPostings.length && ozAllowed('/v2/posting/fbs/get-by-barcode')) {
      try {
        const found = await withOzReadAcc(() => oz('/v2/posting/fbs/get-by-barcode', { barcode: q }));
        const postings = [...new Set([found?.posting_number, found?.parent_posting_number].filter(Boolean).map(String))];
        if (postings.length) {
          const codes = [...new Set([q, ...extractOzLabelBarcodes(found)])];
          for (const posting of postings) {
            saveOzShipBarcodes(d, posting, codes);
            liveOzBarcodes.set(posting, codes);
          }
          ozMatchedPostings = postings;
        }
      } catch { /* 404 или сбой Ozon не ломают локальный поиск */ }
    }
    if (ozMatchedPostings.length) {
      like.push(`(src = 'oz' and (case when instr(orderId, '#') > 0 then substr(orderId, 1, instr(orderId, '#') - 1) else orderId end) in (${ozMatchedPostings.map(() => '?').join(',')}))`);
    }
    // Названия товара в реестре нет вовсе — оно живёт в МойСкладе, — поэтому по имени ищем
    // там и приводим находку к тем же sku. Для кода ЧЗ и штрихкодов этикеток в МС не ходим.
    const skus = /[a-zа-яё]/i.test(q) && !isChzQ && !isOzBarcodeQ ? await skusByName(q) : [];
    if (skus.length) like.push(`sku in (${skus.map(() => '?').join(',')})`);
    where.push(`(${like.join(' or ')})`);
    args.push(...Array(7).fill(`%${escLike}%`), ...ozMatchedPostings, ...skus);
  }
  // Те же два разреза, что у кнопки досыла: что не ушло в WB и что уйдёт испорченным.
  const only = p.get('only');
  if (only === 'wait') where.push('ki is not null and wbAt is null');
  if (only === 'notail') where.push('ki is not null and (scan is null or scan = ki)');
  const cond = where.length ? ` where ${where.join(' and ')}` : '';
  const offset = Math.max(0, Number(p.get('offset')) || 0);
  const rows = d.prepare(`select orderId, supply, src, sku, ki, scan, stickerA, stickerB, stickerBarcode,
                          who, at, wbAt from mark${cond}
                          order by at desc, orderId desc limit ${MARKS_PAGE} offset ?`).all(...args, offset);
  let total = d.prepare(`select count(*) n from mark${cond}`).get(...args).n;
  // Немаркированные отправления Ozon не попадают в mark, но должны находиться по этикетке или номеру.
  let extraOzRows = [];
  if (q && !only && ozMatchedPostings.length) {
    const markedPostings = new Set(d.prepare(
      `select distinct (case when instr(orderId, '#') > 0 then substr(orderId, 1, instr(orderId, '#') - 1) else orderId end) p
       from mark where src = 'oz' and (case when instr(orderId, '#') > 0 then substr(orderId, 1, instr(orderId, '#') - 1) else orderId end) in (${ozMatchedPostings.map(() => '?').join(',')})`,
    ).all(...ozMatchedPostings).map((r) => r.p));
    const unmarked = ozMatchedPostings.filter((posting) => !markedPostings.has(posting));
    if (unmarked.length) {
      const shipCond = supply ? ' and supply = ?' : '';
      const shipRows = d.prepare(`select posting, supply, at, items, printedBy from oz_ship
        where result is not null and err is null and posting in (${unmarked.map(() => '?').join(',')})${shipCond}
        order by at desc`).all(...unmarked, ...(supply ? [supply] : []));
      total += shipRows.length;
      if (!offset) {
        extraOzRows = shipRows.map((sr) => {
          let items = [];
          try { items = JSON.parse(sr.items ?? '[]'); } catch { /* legacy */ }
          const ozName = Array.isArray(items)
            ? items.map((it) => it?.name || it?.offer_id).filter(Boolean).join(', ')
            : '';
          return {
            orderId: sr.posting,
            supply: sr.supply,
            src: 'oz',
            sku: '',
            ki: null,
            scan: null,
            stickerA: null,
            stickerB: null,
            stickerBarcode: null,
            who: sr.printedBy ?? null,
            at: sr.at,
            wbAt: null,
            ...(ozName && { ozName }),
          };
        });
      }
    }
  }
  const combinedRows = extraOzRows.length
    ? [...rows, ...extraOzRows].sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
    : rows;
  const ozPostingsInPage = [...new Set(combinedRows
    .filter((r) => r.src === 'oz')
    .map((r) => String(r.orderId ?? '').split('#')[0])
    .filter(Boolean))];
  const ozLabelsMap = ozLabelsForPostings(d, ozPostingsInPage);
  const ozBarcodesMap = ozShipBarcodesForPostings(d, ozPostingsInPage);
  for (const [posting, codes] of liveOzBarcodes) {
    ozBarcodesMap.set(posting, [...new Set([...(ozBarcodesMap.get(posting) ?? []), ...codes])]);
  }
  // При целевом поиске (например, по ЧЗ) догружаем и кэшируем штрихкоды этикеток Ozon,
  // если в БД их ещё не было (для ≤ 5 отправлений, чтобы не перегружать Ozon API).
  if (q && !offset && ozAllowed('/v3/posting/fbs/get')) {
    const missingMeta = ozPostingsInPage.filter((posting) => {
      const hasLabelNum = (ozLabelsMap.get(posting) ?? []).some((l) => l.number);
      const hasCodes = (ozBarcodesMap.get(posting) ?? []).length > 0;
      return !hasLabelNum && !hasCodes;
    });
    if (missingMeta.length > 0 && missingMeta.length <= 5) {
      await withOzReadAcc(async () => {
        await Promise.allSettled(missingMeta.map(async (posting) => {
          const details = await oz('/v3/posting/fbs/get', {
            posting_number: posting,
            with: { barcodes: true, analytics_data: false, financial_data: false },
          });
          const codes = extractOzLabelBarcodes(details);
          if (codes.length) {
            saveOzShipBarcodes(d, posting, codes);
            ozBarcodesMap.set(posting, codes);
          }
        }));
      });
    }
  }
  // Названия — только для показанных строк: полсотни sku это один запрос к МойСкладу, а дальше
  // они лежат в общем кэше с итогами. Упасть на этом реестр не имеет права: строка без названия
  // читается, отсутствие строки — нет.
  const names = {};
  try {
    await loadCats(combinedRows.map((r) => r.sku).filter(Boolean));
    for (const r of combinedRows) {
      if (!r.sku) continue;
      const nm = skuCache.get(skuKey(r.sku))?.name;
      if (nm) names[r.sku] = nm;
    }
  } catch (e) {
    console.error(`реестр без названий: ${e.message}`);
  }
  // Список поставок нужен селектору, и на второй странице он тот же самый.
  const supplies = offset ? undefined : d.prepare(`select supply, count(*) n from mark
    where supply is not null and supply <> '' group by supply order by max(at) desc limit 60`).all();
  // Скан целиком наружу не отдаём: это тот же код плюс крипточаст, на экране от него толку нет,
  // а нужен от него ровно один признак — доехал хвост или нет.
  json(res, 200, {
    total,
    page: MARKS_PAGE,
    supplies,
    names,
    rows: combinedRows.map(({ scan, ...r }) => {
      const postingBase = String(r.orderId ?? '').split('#')[0];
      const ozLabels = r.src === 'oz' ? (ozLabelsMap.get(postingBase) ?? []) : undefined;
      const ozBarcodes = r.src === 'oz' ? (ozBarcodesMap.get(postingBase) ?? []) : undefined;
      return {
        ...r,
        tail: Boolean(scan && scan !== r.ki),
        ...(ozLabels?.length ? { ozLabels } : {}),
        ...(ozBarcodes?.length ? { ozBarcodes } : {}),
      };
    }),
  });
}

async function marksCode(res, p) {
  const orderId = String(p.get('orderId') ?? '').trim();
  if (!orderId) return json(res, 400, { error: 'Нужен orderId' });
  const d = await getDb();
  const row = d.prepare(`select orderId, supply, src, sku, ki, scan, who, at from mark where orderId = ?`).get(orderId);
  if (!row) return json(res, 404, { error: 'Запись не найдена' });
  if (!row.scan && !row.ki) return json(res, 404, { error: 'Код маркировки для этой строки не сохранён' });
  try { await loadCats([row.sku]); } catch { /* имя товара опционально */ }
  const name = skuCache.get(skuKey(row.sku))?.name ?? '';
  return json(res, 200, {
    orderId: row.orderId,
    supply: row.supply,
    src: row.src,
    sku: row.sku,
    name,
    ki: row.ki,
    scan: row.scan || row.ki,
    tail: Boolean(row.scan && row.scan !== row.ki),
    who: row.who,
    at: row.at,
  });
}

// Итоги работы. Своего учёта заводить не надо: в marks.json лежит вся история отметок — кто,
// когда и что не нашёл, — а коды ЧЗ считаются из реестра. Раньше сводка считалась на телефоне
// и только по открытой поставке: ни вчерашнюю смену, ни чужую поставку ею было не увидеть.
// Только старший: это мониторинг работы смены, а не собственная цифра сборщика.

// Промежуток длиннее — уже не работа, а перерыв. Без этой отсечки темп считался бы «от первой
// отметки до последней», и обед с пересменкой размывали бы его до нуля. Пятнадцать, а не десять
// (27.08.2026): между сканами человек ещё стоит у полки и клеит этикетки, и десятиминутный
// порог резал эту работу из знаменателя — темп выходил выше настоящего.
const IDLE = 15 * 60_000;

// Границы периода — московские, а не UTC: смена на складе идёт по часам на стене.
const dayStart = (s, def) => {
  const str = String(s ?? '');
  const t = /^\d{4}-\d{2}-\d{2}$/.test(str) ? Date.parse(`${str}T00:00:00+03:00`) : Date.parse(`${str}T00:00:00`);
  return Number.isNaN(t) ? def : t;
};
const dayKey = (t) => new Date(t).toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });

// Промежутки между соседними отметками, кроме перерывов: их сумма и сколько их набралось.
// Считать надо и то и другое: вещей n, а промежутков n−1, и делить вещи на чужой знаменатель
// нельзя — заглянувший на минуту сборщик выходил бы вдвое быстрее того, кто отработал смену.
// То же самое считается отдельно по видам работы (`ki` — вещь со сканом кода, `bc` — обычный
// штрихкод): промежуток приписывается той отметке, к которой он привёл. Взять времена одного
// вида и мерить темп по ним нельзя — сборщик перемежает маркированный товар с обычным,
// и чужие промежутки растянули бы каждый вид вдвое.
export const activeSpan = (times) => times.sort((a, b) => a.at - b.at).reduce((acc, t, i) => {
  const gap = i ? t.at - times[i - 1].at : IDLE;
  if (gap >= IDLE) return acc;
  acc.ms += gap;
  acc.n++;
  const k = (acc[t.kind] ??= { ms: 0, n: 0 });
  k.ms += gap;
  k.n++;
  return acc;
}, { ms: 0, n: 0 });

// Категория товара — группа МойСклада, её последний сегмент: «ACCOUNT_A/Одежда/Куртки» → «Куртки».
// В пути лежат ещё бренд и раздел, но сложность сборки видно по типу вещи: куртка объёмная,
// футболка нет. Путь берётся у товара — у модификации его нет вовсе, отсюда expand=product.
// Кэш вечный и общий на все итоги: группу товара меняют разве что руками, а спрашивать про
// сотни sku на каждый показ сводки — это лишние секунды и запросы к чужому API.
// Название лежит в той же строке ассортимента, что и путь, поэтому кэш один на оба: реестру
// нужно имя, итогам — категория, а запрос к МойСкладу и там и там один и тот же.
const skuCache = new Map(); // профиль|sku (баркод WB) → { cat, name }, пустые — товар не нашёлся
const skuKey = (sku) => `${msRef()?.profile ?? '1'}|${sku}`;
export const catOf = (path) => String(path ?? '').split('/').pop().trim();

async function loadCats(skus) {
  const need = [...new Set(skus)].filter((s) => s && !skuCache.has(skuKey(s)));
  // Сотней баркодов в фильтре МойСклад отвечает за те же 0.4 с, что и четырьмя [замер 17.08.2026].
  for (let i = 0; i < need.length; i += 100) {
    const part = need.slice(i, i + 100);
    const filter = part.map((c) => `barcode=${c}`).join(';');
    const { rows = [] } = await ms(`/entity/assortment?limit=100&expand=product&filter=${encodeURIComponent(filter)}`);
    for (const r of rows) {
      const cat = catOf(r.product?.pathName ?? r.pathName);
      const info = { cat, name: r.name ?? '' };
      for (const b of r.barcodes ?? []) setCached(skuCache, skuKey(String(Object.values(b)[0])), info, 10000);
    }
    // Ненайденное помечаем пустым: иначе каждый показ итогов заново спрашивал бы про те же sku.
    for (const s of part) if (!skuCache.has(skuKey(s))) setCached(skuCache, skuKey(s), { cat: '', name: '' }, 10000);
  }
}

async function refreshWbSuppliesMeta(accFilter) {
  if (accFilter === 'oz') return;
  const wbAccs = accounts().filter((a) => a.platform === 'wb'
    && (accFilter === 'all' || accFilter === 'wb' || accFilter === 'wb:unknown' || a.id === accFilter));
  const list = wbAccs.length ? wbAccs.map((a) => a.id) : (process.env.WB_TOKEN || isSandbox() ? [accId() || '1'] : []);
  for (const id of list) {
    try {
      await runAs(id, () => allSupplies({ includeUnconfirmed: true }));
    } catch (e) {
      console.error(`итоги: не обновили поставки WB (${id}): ${e.message}`);
    }
  }
}

async function loadCatsByAcc(acc, skus) {
  const target = acc === 'oz' ? OZ_MS : (acc === '2' ? '2' : '1');
  if (!msRef(target)) return;
  await runMsAcc(target, () => loadCats(skus));
}

function getCatForAcc(sku, acc) {
  if (!sku) return '';
  const target = acc === 'oz' ? OZ_MS : (acc === '2' ? '2' : '1');
  const profile = msRef(target)?.profile ?? '1';
  return skuCache.get(`${profile}|${sku}`)?.cat ?? '';
}

function getNameForAcc(sku, acc) {
  if (!sku) return '';
  const target = acc === 'oz' ? OZ_MS : (acc === '2' ? '2' : '1');
  const profile = msRef(target)?.profile ?? '1';
  return skuCache.get(`${profile}|${sku}`)?.name ?? '';
}

function storeToAccMap() {
  const map = new Map();
  for (const id of ['1', '2']) {
    const store = msRef(id)?.store;
    if (store) map.set(String(store), id);
  }
  return map;
}

async function computeStatsPayload(q) {
  const period = parsePeriod(q);
  const accFilter = normalizeAccFilter(q.get('acc'));
  const includeCats = q.get('cats') === '1';
  const refresh = q.get('refresh') === '1';
  const personKey = String(q.get('person') ?? '').trim();
  const isV2 = q.get('mode') === 'v2' || q.has('acc') || q.has('person');

  if (refresh) {
    if (includeCats) skuCache.clear();
    await refreshWbSuppliesMeta(accFilter);
  }

  const d = await getDb();
  let suppliesRefreshedAt = null;
  try {
    const row = d.prepare('select max(updatedAt) ts from supply_meta').get();
    suppliesRefreshedAt = row?.ts ? Number(row.ts) : null;
  } catch {
    // Игнорируем.
  }

  const accList = [
    ...ACCOUNT_NAMES.filter((a) => a.platform === 'wb')
      .map((a) => ACCOUNT_META[a.id] ?? { id: a.id, platform: 'wb', name: a.name, short: a.name, cls: 'acc-u' }),
    ACCOUNT_META.oz,
  ];
  const data = await buildStats(d, {
    ...period,
    accFilter,
    includeCats,
    activeSpan,
    extraWbOwners: listWbSupplyOwners(),
    loadCatsByAcc,
    getCat: getCatForAcc,
    getName: getNameForAcc,
    listSlotWarehouseOps,
    storeToAcc: storeToAccMap(),
    accountsList: accList,
    suppliesRefreshedAt,
    personKey,
    personDay: String(q.get('day') ?? '').trim(),
    evType: String(q.get('evType') ?? 'all').trim(),
    evQ: String(q.get('evQ') ?? ''),
    evDir: q.get('evDir') === 'asc' ? 'asc' : 'desc',
    evOffset: Number(q.get('evOffset')) || 0,
    evLimit: Number(q.get('evLimit')) || 200,
  });

  // Совместимость со старым контрактом GET /assembly/stats (без mode=v2 и acc):
  // верхнеуровневые total/people/supplies/days/cats отражают активную платформу кабинета.
  if (!isV2) {
    const slice = platformOf() === 'oz' ? data.oz : data.wb;
    return {
      ...data,
      total: slice.total,
      people: slice.people,
      supplies: slice.supplies,
      days: slice.days,
      cats: slice.cats,
    };
  }
  return data;
}

async function stats(res, q) {
  const data = await computeStatsPayload(q);
  json(res, 200, data);
}

async function statsCsv(res, q) {
  const tab = String(q.get('tab') ?? 'summary');
  const hideDisabled = q.get('hideDisabled') === '1';
  const personKey = String(q.get('person') ?? '').trim();
  const params = new URLSearchParams(q);
  if (tab === 'wb_cats' || tab === 'oz_cats') params.set('cats', '1');
  if (tab === 'person_events') {
    params.set('evOffset', '0');
    params.set('evLimit', '50000');
  }
  params.set('mode', 'v2');
  const data = await computeStatsPayload(params);
  const { filename, content } = buildStatsCsv(data, { tab, hideDisabled, csvCell, personKey });
  res.writeHead(200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="${filename}"`,
    'cache-control': 'no-store',
  });
  res.end(content);
}

// Группа = товар в конкретной ячейке. Пока её кто-то разбирает, остальным она закрыта: двое
// у одной полки мешают друг другу. Замок протухает сам — иначе ушедший на обед сборщик
// заблокировал бы ячейку до вечера.
const LOCK_TTL = 15 * 60_000;

// В замке два поля: логин, по которому сравниваем, и имя, которое показываем. Раньше ключом
// было имя, и два «Ивана» в разных учётках были для сервера одним человеком: полка одного
// выглядела своей у другого — ровно то, от чего замок и защищает. В базе логин лежит как
// `login`, наружу уходит как `by`: так его читает телефон.
const lockRow = (r) => [r.grp, { by: r.login, who: r.who, at: r.at }];

// Протухшие снимаем прямо здесь: отдельного уборщика заводить не за чем, эта ручка идёт
// в каждом опросе телефона.
async function liveLocks(supplyId) {
  const d = await getDb();
  d.prepare('delete from shelf_lock where at <= ?').run(Date.now() - LOCK_TTL);
  return Object.fromEntries(d.prepare('select * from shelf_lock where supply = ?').all(supplyId).map(lockRow));
}

// Для ленты и опроса: недоступная база не должна гасить их целиком — отметки лежат отдельно
// и живы. Отдаём null, а не пустой список: пустой телефон понял бы как «все полки свободны»
// и отправил бы двоих к одному стеллажу. На null он оставляет последнюю известную картину.
const locksOrNull = async (supplyId) => liveLocks(supplyId).catch((e) => {
  console.error(`замки поставки ${supplyId} не прочитались: ${e.message}`);
  return null;
});

async function lock(req, res, release) {
  // Приводим к строке на входе: node:sqlite кладёт число в текстовую колонку как «123.0»,
  // и такой замок потом не найдётся ни одним запросом. Телефон шлёт строки, но проверка стоит
  // копейку, а разъехавшийся ключ ловится только глазами на складе.
  const b = JSON.parse((await readBody(req))?.toString() || '{}');
  const supply = b.supply === undefined || b.supply === null ? '' : String(b.supply);
  const group = b.group === undefined || b.group === null ? '' : String(b.group);
  const me = meStore.getStore();
  if (!supply || !group) return json(res, 400, { error: 'нужны supply и group' });
  const d = await getDb();
  d.prepare('delete from shelf_lock where at <= ?').run(Date.now() - LOCK_TTL);
  // Берём полку одним запросом, а не «посмотреть и записать»: двое, нажавшие на одну карточку
  // в один момент, оба увидели бы её свободной. Условие пропускает свой замок, чужой живой
  // оставляет как есть — тогда changes нулевой, и мы отвечаем, кто её собирает.
  const done = release
    ? d.prepare('delete from shelf_lock where supply = ? and grp = ? and login = ?').run(supply, group, me.login)
    : d.prepare(`insert into shelf_lock (supply, grp, login, who, at) values (?, ?, ?, ?, ?)
                 on conflict(supply, grp) do update set who = excluded.who, at = excluded.at
                 where shelf_lock.login = excluded.login`).run(supply, group, me.login, meName(), Date.now());
  if (!done.changes) {
    const cur = d.prepare('select who from shelf_lock where supply = ? and grp = ?').get(supply, group);
    if (cur) return json(res, 409, { error: `Занято: собирает ${cur.who}`, locks: await liveLocks(supply) });
  }
  json(res, 200, { locks: await liveLocks(supply) });
}

// Скан внутри группы — та же активность: продлеваем замок, чтобы он не протух посреди работы.
// Свободную полку берём этим же запросом, чужую не трогаем.
// Ошибку глушим намеренно: продление стоит между записью отметки и ответом телефону, а замок —
// вещь вспомогательная. Пока он жил в памяти, уронить ответ он не мог; с базой мог бы, и тогда
// сборщик видел бы ошибку на сохранённом коде и не получал бы кнопку стикера.
async function touchLock(supplyId, group, by) {
  if (!group) return;
  supplyId = String(supplyId ?? '');
  group = String(group);
  try {
    (await getDb()).prepare(`insert into shelf_lock (supply, grp, login, who, at) values (?, ?, ?, ?, ?)
      on conflict(supply, grp) do update set who = excluded.who, at = excluded.at
      where shelf_lock.login = excluded.login`).run(supplyId, group, by, meName(), Date.now());
  } catch (e) {
    console.error(`замок полки «${group}» не продлился: ${e.message}`);
  }
}

// Открытая на телефоне «Сборка» — тоже активность: сборщик может разбирать полку дольше
// пятнадцати минут и не отходить от неё, а замок протухал молча. При погасшем экране опрос
// не идёт, поэтому ушедший на обед полку всё равно отпустит.
// Продлеваем ровно ту полку, которую телефон держит открытой: раньше опрос продлевал все замки
// имени, и полка, взятая мимоходом, висела до конца смены. Замок не создаём — иначе опрос
// воскрешал бы только что отпущенную полку.
async function touchMine(supplyId, by, group) {
  if (!by || !group) return;
  try {
    (await getDb()).prepare('update shelf_lock set at = ? where supply = ? and grp = ? and login = ?')
      .run(Date.now(), supplyId, group, by);
  } catch (e) {
    console.error(`замок полки «${group}» не продлился опросом: ${e.message}`);
  }
}

// Полка без маркировки отмечается целиком одним сканом, поэтому заданий может быть много.
// Пустые и повторы отсекаем здесь: телефон шлёт то, что у него в ленте.
export const markIds = (body) => [...new Set([body.orderIds, body.orderId].flat()
  .filter((v) => v !== undefined && v !== null && v !== ''))];

async function mark(req, res) {
  const body = JSON.parse((await readBody(req))?.toString() || '{}');
  const { supply, undo, group, lost } = body;
  const ids = markIds(body);
  const who = meName();
  if (!supply || !ids.length) return json(res, 400, { error: 'нужны supply и orderId' });
  const keys = markKeys(ids, platformOf());
  // «Не нашли» живёт в той же отметке: задание закрыто для всех точно так же, как собранное,
  // отличается только тем, что вещь не в коробке, а в списании недостачи.
  // Пачка (кнопка «Все») помечается там же: полка немаркированного товара уходит одним сканом,
  // и в итогах такая вещь стоит рядом с отсканированной поштучно, хотя работы за ней меньше.
  if (undo) await delDone(supply, keys);
  else {
    const curAcc = accStore.getStore() ?? (platformOf() === 'oz' ? 'oz' : (accId() || null));
    const curLogin = meStore.getStore()?.login ?? null;
    await setDone(supply, keys, {
      who, at: Date.now(), acc: curAcc, login: curLogin,
      ...(lost && { lost: 1 }), ...(ids.length > 1 && { bulk: 1 }),
    });
  }
  await touchLock(supply, group, meStore.getStore().login);
  json(res, 200, { done: await oneDone(supply, keys[0]) });
  // У Ozon отметка последней штуки собирает отправление — после ответа телефону, как отправка
  // кода в WB. Снятая отметка и «Нет» ничего не собирают: ship целиком им противопоказан.
  if (platformOf() === 'oz' && !undo && !lost) {
    for (const p of new Set(ids.map((id) => String(id).split('#')[0]))) {
      ozShip(supply, p).catch((e) => console.error(`ship после отметки: ${e.message}`));
    }
  }
}

// QR поставки печатают для водителя. WB отдаёт его только у закрытой поставки: до передачи
// в доставку — 409 SupplyNotClosed, а без type — 400. [факт, песочница 06.08.2026]
// svg — тот же QR вектором: на печать он идёт куда чище, чем ужатый растр (см. static/index.html).
// width/height ручка не понимает, отдаёт всегда 580×400 [проверено 10.08.2026].
const supplyBarcode = (id, type) => wb(`/api/v3/supplies/${id}/barcode?type=${type === 'svg' ? 'svg' : 'png'}`);

// Короба поставки. ШК самой поставки годится для СЦ и склада WB, а ПВЗ принимает только
// коробами: у каждого свой QR, его клеят на короб и по нему идёт поштучная приёмка.
// Стикеры отдаются и у закрытой поставки [проверено, песочница 13.08.2026] — допечатать можно.
const trbxStickers = async (supply) => {
  const trbxes = await supplyBoxes(supply);
  if (!trbxes.length) return { stickers: [] };
  // svg, как и QR поставки: вектор рисуется сразу в нужном размере, ужатый растр рвёт модули.
  return wb(`/api/v3/supplies/${supply}/trbx/stickers?type=svg`, 'POST',
    { trbxIds: trbxes.map((t) => t.id) });
};
async function supplyBoxes(supply) {
  const result = await wb(`/api/v3/supplies/${supply}/trbx`);
  if (!Array.isArray(result?.trbxes) || result.trbxes.some(t => !t?.id)
    || new Set(result.trbxes.map(t => t.id)).size !== result.trbxes.length) throw new Error('WB не подтвердил состав коробов — создание и передача остановлены');
  return result.trbxes;
}

// Что после передачи уже не починить. Окно записи кодов закрывается вместе с поставкой —
// PUT .../meta/sgtin отвечает 409, а кнопки досыла у закрытой поставки нет вовсе. Вещь без
// этикетки на приёмке не примут, а напечатать её задним числом некуда: она уже в коробе.
// Ненайденное в счёт не идёт — этих вещей в коробке нет.
async function deliverRisk(supply) {
  const d = await getDb();
  const ctx = currentNewOrderContext();
  // Отменённую вещь вынимают из коробки: её код и этикетка больше не нужны для доставки.
  // Допуск подтверждает отмену либо штатный перенос ненайденного из исходной поставки.
  const excluded = new Set(ctx?.aggregate?.kind === 'wb.deliver'
    ? [...ctx.facts.filter(confirmedWbCancellation).map(f => f.id),...(ctx.aggregate.movedIds??[])] : []);
  const noWb = d.prepare('select orderId from mark where supply = ? and ki is not null and wbAt is null')
    .all(supply).filter(r => !excluded.has(r.orderId)).length;
  const printed = new Set(d.prepare('select orderId from mark where supply = ? and stickerA is not null')
    .all(supply).map((r) => r.orderId));
  const marks = Object.entries(await doneOf(supply)).filter(([key]) => !excluded.has(key.slice(key.indexOf(':') + 1)));
  // Номер строкой: в реестре он текст, и Number промахивался бы мимо всех — старший видел бы
  // «вся поставка собрана без этикеток» и не смог бы передать её в доставку без force.
  const noSticker = marks.filter(([k, m]) => !m?.lost && !printed.has(k.slice(k.indexOf(':') + 1))).length;
  return { noWb, noSticker };
}

// Переданные в доставку. Телефоны узнают о закрытии только отсюда: сносить кэш состава мало —
// опрос тогда отдавал stamp: null, а на null фронт ленту не перезагружает, и сборщик,
// дочищавший полку, получал отметку и стикер молча, теряя код (после передачи
// PUT .../meta/sgtin отвечает 409). Спрашивать WB на каждом опросе нельзя — это запрос
// с телефона каждые пять секунд.
// Лежит в базе: перезапуск сервера посреди смены забывал закрытие, и телефон, оставшийся
// на переданной поставке, снова получал stamp: null — ровно та беда, от которой это заведено.
// Через сутки запись не нужна: с закрытой поставки телефоны давно ушли.
const CLOSED_KEEP = 86_400_000;

const markClosed = async (key) => {
  const d = await getDb();
  const now = Date.now();
  d.prepare('delete from closed_supply where at <= ?').run(now - CLOSED_KEEP);
  d.prepare('insert into closed_supply (key, at) values (?, ?) on conflict(key) do nothing').run(key, now);
  const idx = String(key ?? '').indexOf('|');
  if (idx > 0) {
    const acc = key.slice(0, idx);
    const supply = key.slice(idx + 1);
    if (acc === '1' || acc === '2') await saveSupplyMeta([{ id: supply, done: true }], 'wb', acc);
  }
};

const isClosed = async (key) =>
  !!(await getDb()).prepare('select 1 from closed_supply where key = ?').get(key);

// Конец смены: поставка уходит в доставку, дальше её состав уже не поменять.
async function deliver(req, res) {
  // Тот же барьер, что у запуска в сборку: закрытие необратимо, в боевой кабинет — не отсюда.
  if (!mayWriteProd()) {
    return json(res, 405, { error: 'передача в доставку пишет в WB — нужен WB_SANDBOX=1 или WB_WRITE=1' });
  }
  const { supply, boxes, force } = JSON.parse((await readBody(req))?.toString() || '{}');
  if (!supply) return json(res, 400, { error: 'нужна поставка' });
  const want = boxes === undefined ? 0 : Number(boxes);
  if (!Number.isSafeInteger(want) || want < 0 || want > 100) return json(res, 400, { error: 'число коробов — целое от 0 до 100' });
  // Промах по id закрыл бы чужую поставку, а обратно её не открыть.
  const sup = (await openSupplies()).find((s) => s.id === supply);
  if (!sup) return json(res, 400, { error: `поставка ${supply} не найдена среди открытых` });
  // Несобранное старший видит на своём экране, а эти два числа — нет: они лежат в реестре.
  // Отбиваем один раз и говорим числами, дальше решает человек.
  if (!force) {
    const risk = await deliverRisk(supply);
    if (risk.noWb || risk.noSticker) return json(res, 409, { needForce: true, ...risk });
  }
  // Короба заводим до передачи: у закрытой поставки WB отвечает 409 FailedToAddSupplyTrbx.
  // Дозаводим только недостающие — иначе повтор после оборванной передачи удвоил бы их число,
  // а лишний короб с уже наклеенным QR на складе не отличить от настоящего.
  if (want) {
    const have = (await supplyBoxes(supply)).length;
    // Коробов WB не даёт больше, чем заданий в поставке [проверено, песочница 13.08.2026:
    // 8 заданий — потолок 9 коробов, 1 задание — 2]. Своё сообщение вместо «Failed to add box»:
    // по нему не понять ни причины, ни того, что поставка ещё не передана.
    if (want > have) {
      await wb(`/api/v3/supplies/${supply}/trbx`, 'POST', { amount: want - have })
        .catch(() => { throw new Error(`WB не принял ${want} коробов — их не может быть больше, чем заданий в поставке. Поставка не передана`); });
    }
  }
  await wb(`/api/v3/supplies/${supply}/deliver`, 'PATCH');
  ordersCache.delete(ck(supply));
  // Ошибку глушим: поставка уже необратимо передана, и вылет отсюда отменил бы ответ с QR.
  // Цена глушения — телефоны не узнают о закрытии до перезагрузки ленты; цена вылета — старший
  // не получит QR у закрытой поставки, а печатать его придётся отдельной кнопкой.
  await markClosed(ck(supply)).catch((e) => console.error(`закрытие ${supply} не записано: ${e.message}`));
  // Пишем сразу за закрытием, до QR: поставка уже необратимо передана, а строкой ниже есть
  // из чего вылететь, и тогда в логе не осталось бы даже следа, что её закрыли.
  console.log(`передача в доставку «${sup.name}» (${supply})${want ? `, коробов ${want}` : ''} — ${meLogin()}`);
  // Поставка уже закрыта: не отдался QR — это отдельная беда, а не провал передачи.
  // Вектором — печатается он тем же путём, что и «QR водителю».
  const qr = await (want ? trbxStickers(supply) : supplyBarcode(supply, 'svg'))
    .catch((e) => ({ qrError: e.message }));
  json(res, 200, { delivered: true, ...qr });
}

// Что не ушло в WB, видно по пустому wbAt: сеть моргнула, WB ответил ошибкой, барьер стоял.
// Пересканировать вещь можно не всегда — код на ней читается не с первого раза, а после
// отгрузки вещи уже нет на складе. Поэтому досыл отдельным действием по всей поставке,
// а не «отсканируй заново». Окно закрывается передачей в доставку: после неё WB отвечает 409.
// Полсотни кодов за нажатие — примерно десять секунд очереди к WB.
const RESEND_BATCH = 50;

async function resend(req, res) {
  if (!mayWriteProd()) {
    return json(res, 405, { error: 'отправка кодов пишет в WB — нужен WB_SANDBOX=1 или WB_WRITE=1' });
  }
  const { supply } = JSON.parse((await readBody(req))?.toString() || '{}');
  if (!supply) return json(res, 400, { error: 'нужна поставка' });
  const d = await getDb();
  const context = currentNewOrderContext();
  const pendingRows = () => d.prepare(`select orderId, scan, ki from mark
    where supply = ? and src = 'wb' and ki is not null and wbAt is null order by at, orderId`).all(supply);
  // Отмена исключается только у своего исходного заказа. Чужая строка реестра —
  // расхождение данных, при котором не отправляем даже соседние активные коды.
  if (context?.aggregate?.kind === 'wb.active' && pendingRows().some((r) => !context.ids.includes(r.orderId))) {
    return json(res, 423, { error: 'FBS: код реестра относится к заказу вне исходного состава поставки — нужна сверка' });
  }
  const excluded = new Set(context?.aggregate?.kind === 'wb.active'
    ? [...context.facts.filter(confirmedWbCancellation).map((f) => f.id), ...(context.aggregate.movedIds ?? [])] : []);
  const waiting = () => pendingRows().filter((row) => !excluded.has(row.orderId));
  const left = () => waiting().length;
  // Пачкой, а не всей поставкой разом: вызовы WB идут общей очередью на все телефоны, и досыл
  // трёхсот кодов встал бы поперёк сканов всей смены минут на пять, а сам запрос к тому времени
  // оборвал бы обратный прокси. Полсотни — это около десяти секунд; сколько осталось, видно
  // в ответе, кнопка жмётся ещё раз.
  // Подтверждённые отмены и перенесённые ненайденные не занимают лимит активной поставки.
  const rows = waiting();
  // Код без крипточаста WB примет, но проверку подлинности он не пройдёт, а мы будем думать,
  // что отправили. Такие считаем отдельно: их не досылать надо, а искать вещь и сканировать.
  const can = rows.filter((row) => row.scan && row.scan !== row.ki).slice(0, RESEND_BATCH);
  const noTail = rows.filter((row) => !row.scan || row.scan === row.ki).length;
  const was = left();
  // Последовательно: вызовы WB и так идут одной очередью, а параллельный залп только
  // растянул бы её и словил лимитер.
  const errors = [];
  for (const r of can) {
    const out = await sendSgtin(r.orderId, r.scan, r.ki);
    if (out && !out.ok && out.error && errors.length < 5) {
      errors.push({ orderId: String(r.orderId), error: out.error });
    }
  }
  const now = left();
  console.log(`досыл кодов «${supply}»: отправлено ${was - now} из ${can.length}, осталось ${now}, без хвоста ${noTail}`);
  json(res, 200, {
    tried: can.length, sent: was - now, noTail, left: now,
    ...(errors.length && { errors }),
    ...(context?.aggregate?.kind === 'wb.active' && { skippedCancelled: context.facts.filter(confirmedWbCancellation).length }),
  });
}

// МойСклад ждёт «2026-08-07 12:32:00.000» — ISO он не принимает.
const msTime = (d) => new Date(d).toLocaleString('sv-SE', { timeZone: 'Europe/Moscow' }).replace('T', ' ') + '.000';

// Имя документа обязано быть уникальным внутри своего типа: сквозной нумерации у аккаунта нет
// (`globalOperationNumbering: false`), и дубль отбивается 412 с кодом 3006 «нарушено ограничение
// уникальности параметра name» (проверено 27.08.2026 попыткой завести перемещение с чужим именем).
// А наши кнопки заводят по документу на затронутый склад и жмутся по нескольку раз за смену,
// поэтому имени мало даты и сути: склад различает документы одной сборки, время — заходы одного
// дня. Без этого второй документ не сохранялся вовсе, и это не «часть не доехала» — первый уже
// создан, строки отмечены уехавшими, а ручка отвечает 502.
// Начало имени оставлено прежним («27.08 недостача Зона В …»), чтобы склад по-прежнему находил
// свои документы поиском по сути.
// Ключ намерения для документов ячейки. Пока имя документа совпадало у повторов, второе
// нажатие отбивалось 412-м — и это случайно защищало от двойного проведения: ответ обрывается,
// человек жмёт снова, а перемещение проводится сразу и двигает вещи. Уникальное имя эту защиту
// сняло, поэтому она поставлена явно: ключ складывается из пары ячеек и самого состава, и повтор
// того же намерения находит готовый документ, а не заводит второй. Другой состав — другая
// работа, у неё свой ключ и свой документ. Ровно тот же приём, что у раскладки, только ключом
// там служит id самой старой неуехавшей строки.
export const intentCode = (kind, place, list) => `${kind}:${place}:${createHash('sha1')
  .update(list.map((i) => `${i.id}x${Number(i.qty)}`).sort().join(','))
  .digest('hex').slice(0, 12)}`;

export const docName = (what, accName, at = new Date()) => [
  `${at.toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' }).slice(0, 5)} ${what}`,
  accName,
  at.toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow', hour12: false }),
].filter(Boolean).join(' ');

// Пять минут: столько с запасом идут разбор состава поставки и запросы к МойСкладу. Замок
// снимается в finally — в отличие от запуска в сборку, повтор здесь безопасен по построению
// (документ дочитывается и дописывается, дубля не выйдет), и держать его до TTL значило бы
// запирать кнопку после первой же сетевой ошибки.
const RETIRE_TTL = 5 * 60_000;

// Коды маркировки уезжают в МойСклад одним документом на поставку — «Вывод из оборота»
// (entity/retireorder), тем же шаблоном, каким склад заводит его руками: DISTANCE / UTD /
// LP_CLOTHES, имя документа = имя поставки. Иначе каждую вещь сканируют дважды: один раз
// нам, второй раз руками в МойСклад.
// Кнопкой старшего, а не автоматом при передаче в доставку: у МойСклада нет ни песочницы,
// ни токена «только чтение», поэтому документ появляется по решению человека. Зато он
// обратим — его можно удалить, в отличие от закрытой поставки WB.
async function retire(req, res) {
  if (platformOf() === 'oz') return json(res, 409, { error: 'Выберите партию Ozon в списке партий. Вывод кодов по целому дню закрыт' });
  const { supply } = JSON.parse((await readBody(req))?.toString() || '{}');
  if (!supply) return json(res, 400, { error: 'нужна поставка' });
  // Замок первым делом, до любого похода в WB и МойСклад. Между чтением существующего документа
  // и созданием нового лежат секунды и несколько сетевых вызовов: два одновременных нажатия
  // расходятся в этой щели и заводят два «Вывода из оборота» с одними и теми же КИЗ, а удалить
  // их нельзя вовсе — МойСклад отвечает 405 с кодом 1010, и они уходят в отчётность по маркировке.
  const job = `retire:${accId()}:${supply}`;
  const busy = await lockOn(job, RETIRE_TTL);
  if (busy) {
    return json(res, 409, { error: `Списание кодов этой поставки уже идёт (${busy} с). `
      + 'Дождись ответа: второй «Вывод из оборота» с теми же кодами удалить нельзя.' });
  }
  try { return await retireDoc(res, supply); } finally { await lockOff(job); }
}

async function retireDoc(res, supply) {
  // Ищем среди всех, а не открытых: коды списывают и после того, как поставку увезли.
  const all = await allSupplies();
  const sup = all.find((s) => s.id === supply);
  if (!sup) return json(res, 400, { error: `поставка ${supply} не найдена` });
  await reconcileWbDocuments('retireorder',sup.name);
  const rows = (await getDb())
    .prepare("select orderId, ki, sku from mark where supply = ? and src = 'wb' and ki is not null order by at")
    .all(supply);
  if (!rows.length) return json(res, 400, { error: 'по этой поставке нет ни одного кода' });
  // Заказ отменяют, когда вещь уже собрана: сборщику написано «вынуть из коробки», вещь
  // возвращается на полку — а её код уехал бы в документ, который не удалить вовсе. Признак
  // отмены даёт withStatus, состав берём из того же кэша, что и списание недостачи.
  // Строками: номера заданий приходят от WB числами, а в реестре лежат текстом, и Set чисел
  // не совпал бы ни с одной строкой — коды отменённых заданий уехали бы в документ, который
  // приложением не отменить.
  const retireContext=currentNewOrderContext();
  const moved = new Set(retireContext?.aggregate?.kind==='wb.retire' ? retireContext.aggregate.movedIds??[] : []);
  const cancelled = new Set(retireContext?.aggregate?.kind==='wb.retire'
    ? retireContext.facts.filter(confirmedWbCancellation).map(f=>f.id)
    : (await supplyOrdersCached(sup)).filter((o) => o.cancel).map((o) => String(o.id)));
  if(retireContext?.aggregate?.kind==='wb.retire' && rows.some(r=>!retireContext.ids.includes(r.orderId))) {
    throw new Error('FBS: код не принадлежит исходному составу поставки');
  }
  // Документ на эту поставку уже может быть: смена докладывает задания и собирает их после
  // первого списания. Удалить и пересоздать его нельзя — МойСклад не удаляет retireorder
  // вовсе (405, код 1010), он уходит в отчётность по маркировке. Поэтому дописываем недостающее,
  // а не отбиваем повтор: иначе коды доложенных вещей не попали бы никуда. Заодно кнопка
  // становится идемпотентной — жать её можно сколько угодно, дубль не пройдёт по построению.
  const filter = `name=${encodeURIComponent(sup.name)}`;
  const same = (await ms(`/entity/retireorder?filter=${filter}`)).rows?.[0] ?? null;
  if(newOrdersEnabled() && same) assertNewResource('ms.retireorder',same.id);
  const had = new Set();
  if (same) {
    for (const p of await documentRows('retireorder', same.id)) {
      for (const t of p.trackingCodes ?? []) had.add(t.cis);
    }
  }
  // Товар берём из той же карты, что рисует ячейки: ссылка на позицию МойСклада уже там.
  const { map } = await slotsFor(sup);
  const byHref = new Map();
  const lost = [];
  let skipped = 0;
  for (const r of rows) {
    if (had.has(r.ki)) continue;
    if (moved.has(r.orderId)) continue;
    if (cancelled.has(r.orderId)) { skipped++; continue; }
    const info = map.get(pad14(r.sku));
    // Товара нет в отгрузке — значит и позиции документа из него не собрать. Такие коды
    // называем поимённо: списать их придётся руками, молча потерять нельзя.
    if (!info?.href) { lost.push(r.ki); continue; }
    const g = byHref.get(info.href) ?? { title: info.title, codes: [] };
    g.codes.push(r.ki);
    byHref.set(info.href, g);
  }
  // Всё уже списано — это не ошибка, а обычный ответ на повторное нажатие.
  if (same && !byHref.size && !lost.length) {
    return json(res, 200, { id: same.id, name: same.name, added: 0, already: had.size, goods: 0, lost: [], cancelled: skipped });
  }
  if (!byHref.size) {
    return json(res, 400, {
      error: skipped
        ? `все коды принадлежат отменённым заданиям (${skipped}) — списывать нечего`
        : 'ни один код не сошёлся с товарами отгрузки',
    });
  }
  const positions = [...byHref].map(([href, g]) => ({
    assortment: { meta: { href, type: href.split('/').at(-2), mediaType: 'application/json' } },
    quantity: g.codes.length,
    // type обязателен: без него МойСклад отвечает 412 «поле type не может быть пустым».
    // trackingcode — это код на единицу товара, тот же, что склад сканирует руками.
    trackingCodes: g.codes.map((cis) => ({ cis, type: 'trackingcode' })),
  }));
  const added = [...byHref.values()].reduce((a, g) => a + g.codes.length, 0);
  if (same) {
    await ms(`/entity/retireorder/${same.id}/positions`, positions);
    console.log(`вывод из оборота «${sup.name}»: дописано ${added} кодов, было ${had.size}, пропущено отменённых ${skipped} — ${meLogin()}`);
    return json(res, 200, { id: same.id, name: same.name, added, already: had.size, goods: byHref.size, lost, cancelled: skipped });
  }
  // Юрлицо — то же, что у отгрузки этого кабинета. Раньше бралась первая организация из списка,
  // а первая в МойСкладе — «ООО «Склад-Демо»», к WB отношения не имеющая: документы 07.08.2026 ушли
  // не на то юрлицо, а вывод из оборота идёт в отчётность по маркировке.
  const ref = msRef(accId());
  if (!ref) return json(res, 502, { error: `кабинет ${accId()}: юрлицо МойСклада не задано` });
  const body = {
    organization: msMeta(`organization/${ref.org}`),
    name: sup.name,
    moment: msTime(Date.now()),
    // Тип и основание — те же, что склад ставит руками во всех своих документах: вещи уехали
    // покупателю, а не в утиль. Прежние DESTRUCTION / CERTIFICATE_OF_DESTRUCTION склад
    // переправлял за нами руками (проверено 04.09.2026 на боевых документах).
    retireOrderType: 'DISTANCE',
    supportingTransaction: 'UTD',
    supportingTransactionNumber: sup.name,
    supportingTransactionDate: msTime(Date.now()).slice(0, 10) + ' 00:00:00.000',
    trackingType: 'LP_CLOTHES',
    positions,
  };
  const doc = await ms('/entity/retireorder',newOrdersEnabled()?rejectedNewDocumentBody('retireorder',body):body);
  console.log(`вывод из оборота «${sup.name}»: ${added} кодов, ${byHref.size} товаров, пропущено отменённых ${skipped} — ${meLogin()}`);
  json(res, 200, { id: doc.id, name: doc.name, added, already: 0, goods: byHref.size, lost, cancelled: skipped });
}

// Вещь, которой не оказалось на полке. Сборщик помечает задание «не нашли» — оно закрывается
// для всех, чтобы соседи не искали её второй раз, — а старший списывает набравшееся одним
// документом. Отметка лежит там же, где отметки сборки, и отличается от них полем lost:
// закрыто задание в обоих случаях, но в счёт собранного ненайденное не идёт.
export const lostIds = (bySupply) => Object.entries(bySupply ?? {})
  .filter(([, m]) => m?.lost)
  .map(([k]) => Number(k.split(':')[1]));

// Документ на поставку уже может быть: ненайденное копится всю смену, и кнопку жмут не раз.
// Дописываем разницу между помеченным и тем, что в документе уже лежит: второй документ на ту же
// поставку списал бы те же вещи повторно, а отбить повтор нельзя — недостача за день растёт.
export function lossPositions(need, had) {
  const out = [];
  for (const [key, n] of need) {
    const quantity = n.qty - (had.get(key) ?? 0);
    if (quantity > 0) out.push({ assortment: msMeta(key), quantity, price: n.price });
  }
  return out;
}

// Отгрузка проведена на весь состав поставки — вместе с вещами, которых на полке не нашли.
// Их списывал ещё и документ недостачи, то есть одна и та же вещь уходила со склада дважды
// (замер 17.08.2026: 11 списаний на 154 шт., из них 90 проведено поверх проведённых отгрузок).
// Поэтому ровно то, что легло в списание, убавляем в отгрузке — и только что добавленное,
// а не всю недостачу: кнопку жмут по нескольку раз за смену, и второй раз убавил бы повторно.
// Что именно убавить в позициях отгрузки. Один товар лежит в нескольких ячейках, и позиций
// у него в отгрузке столько же — снимаем подряд, пока не наберём нужное. Не хватило (позиции
// правили руками) — возвращаем остаток числом, а не молчим: на него занижен склад.
export function cutPlan(need, rows) {
  const key = (href) => href.split('/').slice(-2).join('/');
  const out = [];
  let left = 0;
  for (const p of need) {
    let want = p.quantity;
    for (const r of rows.filter((r) => key(r.assortment.meta.href) === key(p.assortment.meta.href))) {
      if (want <= 0) break;
      const have = Number(r.quantity) || 0;
      const take = Math.min(want, have);
      if (!take) continue;
      // Позиция целиком уходит удалением: quantity 0 МойСклад не принимает вовсе (412).
      out.push({ id: r.id, take, rest: have - take });
      want -= take;
    }
    left += want;
  }
  return { out, left };
}

async function documentRows(type,id,expand) {
  return readPagedRows(ms, `/entity/${type}/${id}/positions${expand ? `?expand=${expand}` : ''}`);
}

async function uniqueLossDocument(type,name) {
  const page=await ms(`/entity/${type}?filter=name=${encodeURIComponent(name)}`);
  if(!Array.isArray(page.rows) || page.rows.length>1 || (page.meta?.size!==undefined && page.meta.size!==page.rows.length)
    || page.rows.some(d=>d.name!==name)) throw new Error('неоднозначный документ поставки — нужна сверка');
  return page.rows[0]??null;
}

async function prepareDemandCut(name, positions, original=null, missing=null) {
  const doc = await uniqueLossDocument('demand',name);
  if(newOrdersEnabled() && doc) assertNewResource('ms.demand',doc.id);
  if (!doc) throw new Error('отгрузки с таким именем нет — списание не начато');
  const rows = await documentRows('demand',doc.id);
  let toCut=positions;
  if(original) {
    const current=new Map();
    for(const row of rows) {
      const key=row.assortment?.meta?.href?.split('?')[0].split('/').slice(-2).join('/');
      if(!row.id || !Number.isSafeInteger(row.quantity) || row.quantity<=0 || !original.has(key)) throw new Error('посторонние или некорректные позиции отгрузки — нужна сверка');
      current.set(key,(current.get(key)??0)+row.quantity);
    }
    if(new Set(rows.map(r=>r.id)).size!==rows.length) throw new Error('повтор позиций отгрузки — нужна сверка');
    toCut=[];
    for(const [key,n] of original) {
      const target=n.qty-(missing.get(key)?.qty??0), have=current.get(key)??0;
      if(target<0 || have<target || have>n.qty) throw new Error('состав отгрузки не соответствует найденному товару — нужна сверка');
      if(have>target) toCut.push({assortment:msMeta(key),quantity:have-target});
    }
  }
  const total=toCut.reduce((n,p)=>n+p.quantity,0);
  const { out, left } = cutPlan(toCut, rows);
  if(left) throw new Error(`в отгрузке не хватает ${left} шт. — нужна сверка`);
  return {doc:doc.id,total,out:out.map(p=>({...p,before:p.rest+p.take})),
    ...(original?{snapshot:rows.map(r=>({id:r.id,quantity:r.quantity,href:r.assortment.meta.href}))}:{})};
}

async function cutDemand(plan) {
  let cut = 0;
  for (const p of plan.out) {
    const rows=await documentRows('demand',plan.doc);
    if(plan.snapshot) {
      if(new Set(rows.map(r=>r.id)).size!==rows.length || rows.some(r=>!plan.snapshot.some(s=>s.id===r.id))) throw new Error('состав отгрузки изменён извне — нужна сверка');
      for(const saved of plan.snapshot) {
        const row=rows.find(r=>r.id===saved.id), change=plan.out.find(p=>p.id===saved.id);
        const quantity=row?Number(row.quantity):0;
        if((row && row.assortment?.meta?.href!==saved.href) || (change
          ? quantity!==change.before && quantity!==change.rest : quantity!==saved.quantity)) throw new Error('позиции отгрузки изменены извне — нужна сверка');
      }
    }
    const current=rows.find(row=>row.id===p.id);
    const quantity=current?Number(current.quantity):0;
    if(quantity!==p.rest && quantity!==p.before) throw new Error('позиции отгрузки изменены извне — нужна сверка');
    // Повторяется фиксированное конечное количество, а не вычитание из нового остатка.
    // Даже при потерянном ответе журнал допуска подтверждает прежнюю попытку чтением.
    const path = `/entity/demand/${plan.doc}/positions/${p.id}`;
    if (quantity!==p.rest || newOrdersEnabled()) {
      await demandCutStore.run({doc:plan.doc,...p},()=>p.rest
        ? ms(path, { quantity: p.rest }, 'PUT') : ms(path, undefined, 'DELETE'));
    }
    cut += p.take;
  }
  if(plan.out.length) {
    const final=await documentRows('demand',plan.doc);
    if(plan.out.some(p=>Number(final.find(r=>r.id===p.id)?.quantity??0)!==p.rest)) throw new Error('конечное количество отгрузки не подтверждено — нужна сверка');
  }
  return { cut, left:0 };
}

// Имя поставки, куда уезжает ненайденное. Хвост в имени, а не отдельное хранилище: связь
// с исходной поставкой видна и в кабинете WB, где эти заказы отменяют.
const cancelName = (sup) => `${sup.name} (отмена)`;

// Ненайденное уезжает из поставки в отдельную «<имя> (отмена)»: эти заказы старший потом
// отменяет в кабинете WB, и собранные в одну поставку они находятся списком, а не
// переписыванием номеров глазами из ленты. Заодно основная поставка передаётся в доставку
// без предупреждения о несобранном — в коробе этих вещей и нет.
// Тем же PATCH, которым задание в поставку кладут: метода «убрать задание из поставки» у WB
// не существует вовсе. Работает, только пока исходная поставка открыта, — поэтому кнопка
// и жмётся перед передачей в доставку.
// Идёт после документа: недостачу writeOff считает по составу поставок, и уехавшее вперёд
// списания осталось бы несписанным.
async function moveLost(sup, away, ids) {
  if (!ids.length) return {};
  if(newOrdersEnabled() && !currentNewOrderContext()?.cancellationIds) {
    return withNewOrderCancellation(ids, () => moveLost(sup, away, ids));
  }
  // Списывают недостачу и после того, как поставку увезли, а состав закрытой не поменять.
  // Говорим об этом вслух: заказы остались в общей куче, и отменять их придётся по номерам.
  if (sup.done) return { moved: 0, whyMove: 'поставка уже передана в доставку — заказы остались в ней' };
  if (!mayWriteProd()) return { moved: 0, whyMove: 'перенос пишет в WB — нужен WB_SANDBOX=1 или WB_WRITE=1' };
  const to = away ?? await wb('/api/v3/supplies', 'POST', { name: cancelName(sup) });
  let moved = 0, kept = 0;
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    try {
      await wb(`/api/marketplace/v3/supplies/${to.id}/orders`, 'PATCH', { orders: batch });
      moved += batch.length;
    } catch (e) {
      // Пачку WB принимает частично: 409 перечисляет непринятых, остальные переезжают.
      // Не принимает отменённое покупателем — такое задание отменять уже и не надо.
      const no = Array.isArray(e.data) ? e.data.length : batch.length;
      moved += batch.length - no;
      kept += no;
      console.error(`перенос в «${cancelName(sup)}»: ${no} из ${batch.length} не принято — ${e.message}`);
    }
  }
  // Состав изменился у обеих: без сброса телефоны держали бы ненайденное в ленте до протухания
  // кэша, а сброс меняет версию состава — лента перезагрузится сама.
  ordersCache.delete(ck(sup.id));
  ordersCache.delete(ck(to.id));
  console.log(`перенос в «${cancelName(sup)}» (${to.id}): ${moved} заданий${kept ? `, не принято ${kept}` : ''} — ${meLogin()}`);
  return { moved, kept, to: cancelName(sup) };
}

async function writeOff(req, res) {
  const { supply } = JSON.parse((await readBody(req))?.toString() || '{}');
  if (!supply) return json(res, 400, { error: 'нужна поставка' });
  const job=`loss:${ck(supply)}`;
  if(await lockOn(job,TAKE_TTL)) return json(res,409,{error:'Списание уже выполняется — дождись результата'});
  try { return await writeOffSupply(res,supply); }
  finally { await lockOff(job); }
}

async function writeOffSupply(res,supply) {
  // Среди всех, а не открытых: недостачу списывают и после того, как поставку увезли.
  const sups = await allSupplies();
  const sup = sups.find((s) => s.id === supply);
  if (!sup) return json(res, 400, { error: `поставка ${supply} не найдена` });
  await reconcileWbDocuments('loss',sup.name);
  const ref = msRef(accId());
  if (!ref) return json(res, 502, { error: `кабинет ${accId()}: склад МойСклада не задан` });
  const ids = new Set(lostIds(await doneOf(supply)));
  if (!ids.size) return json(res, 400, { error: 'по этой поставке нет ненайденных вещей' });
  // Товар задания знает только WB: в отметке лежит один orderId.
  // Считаем по обеим поставкам — этой и «(отмена)», куда ненайденное уехало прошлым нажатием.
  // Иначе списанное первым нажатием выпадало бы из счёта, и вещь того же товара, помеченная
  // позже, не списалась бы вовсе: её съела бы разница с тем, что уже лежит в документе.
  const away = sups.find((s) => !s.done && norm(s.name) === norm(cancelName(sup)));
  const lossContext=currentNewOrderContext()?.aggregate?.kind==='wb.loss'?currentNewOrderContext():null;
  const originalOrders=lossContext?.facts.map(f=>f.order);
  const here = lossContext ? lossContext.facts.filter(f=>ids.has(Number(f.id)) && !f.cancelled && f.order.supplyId===sup.id).map(f=>f.order)
    : (await supplyOrdersCached(sup)).filter((o) => ids.has(o.id));
  const want = countSkus(originalOrders ? originalOrders.filter(o=>ids.has(Number(o.id))) : away
    ? here.concat((await supplyOrdersCached(away)).filter((o) => ids.has(o.id)))
    : here);
  const originalWant=originalOrders?countSkus(originalOrders):null;
  const goods = await findGoods([...(originalWant??want).values()].map((w) => w.sku));
  const original=originalWant?new Map():null;
  if(original) for(const [code,w] of originalWant) {
    const g=goods.get(code);
    if(!g) throw new Error(`товар исходной поставки ${w.sku} не найден — нужна сверка`);
    const key=`${g.type}/${g.id}`;
    original.set(key,{qty:(original.get(key)?.qty??0)+w.qty});
  }
  const need = new Map(); // «тип/id товара» → сколько списать и почём
  const lost = [];
  for (const [code, w] of want) {
    const g = goods.get(code);
    // Товара нет в МойСкладе — называем баркод поимённо: молча недосчитаться вещей в документе
    // хуже, чем дописать их руками.
    if (!g) { lost.push(w.sku); continue; }
    const key = `${g.type}/${g.id}`;
    const cur = need.get(key) ?? { qty: 0, price: g.buy };
    cur.qty += w.qty;
    need.set(key, cur);
  }
  const same = await uniqueLossDocument('loss',sup.name);
  if(newOrdersEnabled() && same) assertNewResource('ms.loss',same.id);
  const had = new Map();
  if (same) {
    for (const p of await documentRows('loss',same.id)) {
      const key = p.assortment?.meta?.href?.split('/').slice(-2).join('/') ?? '';
      if(!Number.isSafeInteger(p.quantity) || p.quantity<=0) throw new Error('некорректное количество списания — нужна сверка');
      had.set(key, (had.get(key) ?? 0) + p.quantity);
    }
  }
  if(lossContext && [...had].some(([key,qty])=>qty>(need.get(key)?.qty??0))) throw new Error('списание превышает текущие ненайденные — нужна сверка');
  const positions = lossPositions(need, had);
  const added = positions.reduce((a, p) => a + p.quantity, 0);
  const already = [...had.values()].reduce((a, n) => a + n, 0);
  const moving = () => (lossContext && here.length ? withNewOrders({account:accId(),platform:'wb',ids:here.map(o=>String(o.id)),
    aggregate:{kind:'wb.loss.move',id:supply}},()=>moveLost(sup,away,here.map(o=>o.id))) : moveLost(sup,away,here.map(o=>o.id)))
    .catch((e) => ({ moved: 0, whyMove: e.message }));
  const d=await getDb(), recoveryKey=ck(supply);
  const saved=d.prepare('select plan from wb_loss_pending where supply=?').get(recoveryKey);
  const finish=async (plan,doc,addedNow) => {
    try {
      // Проверяем наличие именно сохранённого состава списания до уменьшения отгрузки.
      const current=await documentRows('loss',doc.id);
      const quantities=new Map();
      for(const row of current) {
        const key=row.assortment?.meta?.href?.split('?')[0].split('/').slice(-2).join('/');
        quantities.set(key,(quantities.get(key)??0)+Number(row.quantity));
      }
      if(quantities.size!==plan.expected.length || plan.expected.some(([key,qty])=>quantities.get(key)!==qty)) throw new Error('состав списания изменился — нужна сверка');
      const result=await cutDemand(plan.cut);
      d.prepare('delete from wb_loss_pending where supply=?').run(recoveryKey);
      return json(res,200,{id:doc.id,name:doc.name,added:addedNow,already,goods:plan.positions.length,lost,...result,...await moving()});
    } catch(e) {
      return json(res,200,{id:doc.id,name:doc.name,added:addedNow,already,goods:plan.positions.length,lost,cut:0,left:plan.cut.total,
        pending:true,why:e.message,moved:0,whyMove:'Уменьшение отгрузки не завершено — повтори списание после восстановления связи'});
    }
  };
  if(saved) {
    const plan=JSON.parse(saved.plan);
    if(plan.lossIds && JSON.stringify(plan.lossIds)!==JSON.stringify([...ids].map(String).sort())) return json(res,409,{error:'Отметки изменились после начала списания — нужна сверка'});
    const rejected=newOrdersEnabled()?rejectedNewLossAttempt(same?'ms.loss.append':'ms.loss.create'):null;
    if(rejected?.status==='rejected') {
      const request=rejected.request,original=same?request.body:request.body?.positions;
      if(request.path!==(same?`/entity/loss/${same.id}/positions`:'/entity/loss')
        || JSON.stringify(original)!==JSON.stringify(plan.positions) || JSON.stringify(positions)!==JSON.stringify(plan.positions))
        return json(res,409,{error:'Состав отклонённого списания изменился — нужна сверка'});
      // Подтверждённый отказ: повторяем сохранённое тело через прежний журнал допуска.
      const doc=await ms(request.path,request.body);
      return finish(plan,same??doc,plan.positions.reduce((n,p)=>n+p.quantity,0));
    }
    if(!same) return json(res,409,{error:'Предыдущее создание списания не подтверждено — нужна сверка, повтор запрещён'});
    return finish(plan,same,0);
  }
  // Всё уже списано — обычный ответ на повторное нажатие, а не ошибка.
  if (same && !positions.length) {
    const cut=await prepareDemandCut(sup.name,[],original,need);
    if(!cut.out.length) return json(res, 200, { id: same.id, name: same.name, added: 0, already, goods: 0, lost,cut:0,left:0, ...await moving() });
    const plan={positions:[],expected:[...had],cut,lossIds:[...ids].map(String).sort()};
    d.prepare('insert into wb_loss_pending(supply,plan) values(?,?)').run(recoveryKey,JSON.stringify(plan));
    return finish(plan,same,0);
  }
  if (!positions.length) return json(res, 400, { error: 'ни одна ненайденная вещь не нашлась в МойСкладе' });
  // Отказ допуска и ошибки подготовки не означают попытку внешней записи.
  // Проверяем их до сохранения плана, который запрещает повтор при неизвестном исходе.
  if (newOrdersEnabled()) assertNewOrderSendAllowed({
    kind: 'ms', account: accId(), method: 'POST',
    path: same ? `/entity/loss/${same.id}/positions` : '/entity/loss',
    body: same ? positions : { positions },
  });
  const whoAttr = same ? null : await docWhoFor(accId(), 'loss', meName());
  const body = same ? null : {
    name: sup.name,
    moment: msTime(Date.now()),
    // Проведение двигает боевые остатки — его подтверждает человек в МойСкладе.
    applicable: false,
    organization: msMeta(`organization/${ref.orgLoss}`),
    store: msMeta(`store/${ref.store}`),
    project: msMeta(`project/${ref.projectLoss}`),
    owner: await msOwner(),
    ...(whoAttr?.attr ? { attributes: [whoAttr.attr] } : {}),
    positions,
  };
  // Сперва списание, потом убавление отгрузки: упавшее убавление оставляет то, что было
  // до сегодня (вещь списана дважды), а упавшее списание после убавления задрало бы остаток.
  const expected=new Map(had);
  for(const p of positions) {
    const key=p.assortment.meta.href.split('/').slice(-2).join('/');
    expected.set(key,(expected.get(key)??0)+p.quantity);
  }
  const plan={positions,expected:[...expected],cut:await prepareDemandCut(sup.name,positions,original,need),lossIds:[...ids].map(String).sort()};
  d.prepare('insert into wb_loss_pending(supply,plan) values(?,?)').run(recoveryKey,JSON.stringify(plan));
  if (same) {
    await ms(`/entity/loss/${same.id}/positions`, positions);
    console.log(`списание «${sup.name}»: дописано ${added} шт., было ${already} — ${meLogin()}`);
    return finish(plan,same,added);
  }
  const doc = await ms('/entity/loss', body);
  console.log(`списание «${sup.name}»: создано, ${added} шт., ${positions.length} позиций — ${meLogin()}`);
  return finish(plan,doc,added);
}

// Количество раскладывается по ячейкам, где товар лежит: сперва самые полные, чтобы сборщик шёл
// к одной полке, а не собирал пять штук с пяти мест. Остатка может не хватить (byslot отдаёт
// весь склад, а часть уже разобрана соседней сменой) — хвост уходит позицией без ячейки, ровно
// как позиция товара, которого в остатках нет вовсе.
// Ячейка с непололожительным остатком пропускается целиком. В отчёте по ячейкам они встречаются
// (28 строк на складе Альфы, 20 у Беты, замер 17.08.2026) — это пересорт, товара там
// нет. Без этого в документ уходила позиция `quantity: -1`, и МойСклад отбивал всю отгрузку
// 412-м «поле 'quantity' должно быть больше нуля»: с 15.08 так упали пять запусков из семи,
// а следом молча не выполнялось снятие резерва — оно идёт только при созданной отгрузке.
export function spread(qty, places) {
  const out = [];
  for (const p of places) {
    if (qty <= 0) break;
    if (p.stock <= 0) continue;
    out.push({ slotId: p.slotId, qty: Math.min(qty, p.stock) });
    qty -= p.stock;
  }
  if (qty > 0) out.push({ slotId: null, qty });
  return out;
}

// Отгрузка МойСклада — это состав поставки WB, разложенный по ячейкам: на боевой «06.08 бета
// вечер» сумма количеств позиций совпала с числом заданий поставки до штуки (771 и 771).
// Значит её не надо ждать от человека 4–9 минут — она собирается из того же состава сразу
// после запуска в сборку, и ячейки есть у сборщика с первой минуты.
// Проведённой (applicable: true, решение от 13.08.2026): вещи уже уехали в сборку, а до проведения
// числятся на остатках. Черновик был раньше — ждали, что человек посмотрит подобранные ячейки
// и проведёт сам, а документы копились непроведёнными.
// Считаем по заданиям, которые сами и запустили, а не по составу поставки: PATCH только что
// прошёл, и перебор /orders мог бы ещё не увидеть свежий supplyId — тогда часть вещей молча
// не попала бы в документ.
// Сколько вещей какого товара: ключ — баркод, приведённый к 14 знакам, sku — тот вид, каким
// его искать в МойСкладе. Считают одно и то же отгрузка и списание недостачи.
export function countSkus(orders) {
  const want = new Map();
  for (const o of orders) {
    const sku = String(o.skus?.[0] ?? '');
    if (!sku) continue;
    const w = want.get(pad14(sku)) ?? { sku, qty: 0 };
    w.qty += 1;
    want.set(pad14(sku), w);
  }
  return want;
}

// Товары ищем пачками: у фильтра МойСклада повтор одного поля через «;» работает как ИЛИ,
// поэтому 250 sku поставки — это три запроса, а не двести пятьдесят.
// 12-значные UPC-A часто лежат в МойСкладе как 13-значные EAN-13 с ведущим нулём.
const barcodeTerms = (code) => (/^\d{12}$/.test(code) ? [`barcode=${code}`, `barcode=0${code}`] : [`barcode=${code}`]);
const barcodeFilter = (code) => barcodeTerms(code).join(';');

async function findGoods(skus) {
  const parts = [];
  for (let i = 0; i < skus.length; i += 80) parts.push(skus.slice(i, i + 80));
  const pages = await inChunks(parts, 2, async (part) => {
    const filter = part.flatMap((s) => barcodeTerms(String(s))).join(';');
    const path = `/entity/assortment?limit=100&expand=product&filter=${encodeURIComponent(filter)}`;
    // Даже 80 баркодов могут дать больше ста строк, если баркод указан у разных товаров.
    return { rows: await readPagedRows(ms, path.replace('limit=100&', ''), { limit: 100 }) };
  });

  const goods = new Map(); // баркод к 14 → товар МойСклада
  for (const { rows = [] } of pages) {
    for (const r of rows) {
      // Цена та же, что подставляет интерфейс при добавлении позиции: сверено на шести позициях
      // боевой отгрузки, включая нулевые — там просто не заполнена цена продажи самого товара.
      const price = (r.salePrices ?? []).find((p) => p.priceType?.name === 'Цена продажи')?.value ?? 0;
      // Маркируемость лежит у товара-родителя, у модификации её нет вовсе — отсюда expand=product
      // (то же правило, что в readSlots). Нужна отбору заданий в поставку.
      const tracking = r.product?.trackingType ?? r.trackingType;
      // У товара и 13-, и 14-значный баркод, и оба ведут к нему же.
      for (const b of r.barcodes ?? []) {
        const code = pad14(Object.values(b)[0]);
        const previous = goods.get(code);
        // null сохраняет неоднозначность до конца чтения, включая следующие страницы/пачки.
        if (previous === null) continue;
        if (previous && (previous.type !== r.meta.type || previous.id !== r.id)) {
          goods.set(code, null);
          continue;
        }
        // Списание идёт по себестоимости — так стоит во всех документах недостачи склада.
        goods.set(code, {
          type: r.meta.type, id: r.id, price, buy: r.buyPrice?.value ?? 0,
          marked: tracking ? tracking !== 'NOT_TRACKED' : null,
          // Имя, ссылка и все штрихкоды — ленте Ozon: у неё нет отгрузки, откуда их берёт readSlots.
          name: r.name ?? null, href: r.meta?.href ?? null,
          barcode: itemBarcode(r),
          codes: (r.barcodes ?? []).map((x) => String(Object.values(x)[0])),
        });
      }
    }
  }
  return goods;
}

// Задания без маркировки — их собирают одним сканом кнопкой «Все», и смена вправе взять в поставку
// только их. У WB признака маркировки нет вовсе, он лежит в МойСкладе (`trackingType` товара),
// поэтому спрашиваем справочник по баркодам заданий: 206 sku на 2211 новых заданий — три запроса.
// Товар, которого в МойСкладе не нашли, сюда не попадает: «не знаем» — это не «не маркировано»,
// и маркированная вещь ушла бы в поставку мимо скана кода ЧЗ.
async function plainOrders(orders) {
  const goods = await findGoods([...countSkus(orders).values()].map((w) => w.sku));
  return orders.filter((o) => goods.get(pad14(o.skus?.[0]))?.marked === false);
}

// Разбивка очереди по маркировке: маркированную вещь сканируют по одной, немаркированную полку
// берут кнопкой «Все», и смена берёт поставку под один вид товара. Считаем оба числа отдельно,
// а не «с ЧЗ = всего минус без маркировки»: товар, которого нет в справочнике МойСклада, не то
// и не другое, и вычитание приписало бы его к ЧЗ — то есть соврало бы старшему.
async function splitMarked(orders) {
  const goods = await findGoods([...countSkus(orders).values()].map((w) => w.sku));
  let plain = 0;
  let marked = 0;
  for (const o of orders) {
    const m = goods.get(pad14(o.skus?.[0]))?.marked;
    if (m === false) plain += 1;
    else if (m === true) marked += 1;
  }
  return { plain, marked };
}

async function makeDemand(name, orders, refId = accId(), externalCode = null, agentId = null) {
  if(newOrdersEnabled()) {
    assertNewOrderIds(orders.map(o=>o.posting ?? o.id));
    // У WB имя документа совпадает с именем поставки. Принадлежность операции по-прежнему
    // проверяется журналом по id; префикс эпохи сохраняется у дневных документов Ozon.
    if(platformOf() === 'oz' && !name.startsWith(`[${newOrderActivation().activationId}] `)) name=newDocumentName(name);
  }
  const ref = msRef(refId);
  if (!ref) throw new Error(`кабинет ${refId}: юрлицо и склад МойСклада не заданы`);
  const agent = agentId ?? (platformOf() === 'oz' ? ref.agentOz : ref.agentWb);

  const want = countSkus(orders);
  if (!want.size) return null;
  const goods = await findGoods([...want.values()].map((w) => w.sku));
  const ambiguous = [...want.values()].filter(w => goods.get(pad14(w.sku)) === null).map(w => w.sku);
  if (ambiguous.length) throw new Error(`Неоднозначные штрихкоды МойСклада: ${ambiguous.slice(0, 10).join(', ')}. Полная отгрузка не создана, нужна сверка товаров; резервы не снимаются`);
  const missing = [...want.values()].filter(w => !goods.get(pad14(w.sku))).map(w => w.sku);
  if (missing.length) throw new Error(`Не найдены товары МойСклада: ${missing.slice(0, 10).join(', ')}. Полная отгрузка не создана, резервы не снимаются`);

  // Где что лежит. Тот же источник, из которого подбирает ячейки сам МойСклад по кнопке:
  // весь склад одним запросом, 952 строки за 0.2 с.
  const stock = await ms(`/report/stock/byslot/current?filter=storeId=${ref.store}`);
  if (!Array.isArray(stock)) throw new Error('МойСклад не вернул полный ответ об остатках для отгрузки');
  const byGood = new Map(); // товар → его ячейки, самые полные первыми
  for (const s of stock ?? []) byGood.set(s.assortmentId, [...(byGood.get(s.assortmentId) ?? []), s]);
  for (const list of byGood.values()) list.sort((a, b) => b.stock - a.stock);

  const positions = [];
  const lost = [];
  for (const [code, w] of want) {
    const g = goods.get(code);
    // Товара нет в МойСкладе — называем баркод поимённо: молча недосчитаться вещей в документе
    // хуже, чем дописать их руками.
    if (!g) { lost.push(w.sku); continue; }
    for (const p of spread(w.qty, byGood.get(g.id) ?? [])) {
      positions.push({
        assortment: msMeta(`${g.type}/${g.id}`),
        quantity: p.qty,
        price: g.price,
        ...(p.slotId && { slot: msMeta(`store/${ref.store}/slots/${p.slotId}`) }),
      });
    }
  }
  if (!positions.length) return { name, added: 0, goods: 0, lost };

  // Документ на эту поставку уже может быть: старший докладывает задания второй раз, а склад мог
  // завести отгрузку руками раньше нас. Дописываем в неё, а не заводим вторую: два документа на
  // одну поставку списали бы товар дважды. Дописываем ровно запущенное — задания уходят из
  // /orders/new навсегда, поэтому одно и то же в take дважды не попадёт.
  if (newOrdersEnabled() && platformOf() === 'wb' && !externalCode) await reconcileWbDocuments('demand', name);
  const same = (await ms(`/entity/demand?filter=${externalCode
    ? `externalCode=${encodeURIComponent(externalCode)}`
    : `name=${encodeURIComponent(name)}`}`)).rows?.[0] ?? null;
  const added = positions.reduce((a, p) => a + p.quantity, 0);
  if (same) {
    if(newOrdersEnabled()) assertNewResource('ms.demand',same.id);
    // Ozon-день заводится вручную после завершения сборки. externalCode переживает обрыв
    // между созданием документа и отметкой журнала — повтор не имеет права дописать всё второй раз.
    if (externalCode) return { id: same.id, name: same.name, added: 0, goods: 0, lost, existed: true };
    if (newOrdersEnabled()) {
      const bound = new Set(ownedNewResource('ms.demand', same.id, accId()) ?? []);
      const deltaOrders = orders.filter((o) => !bound.has(String(o.posting ?? o.id)));
      if (!deltaOrders.length) return { id: same.id, name: same.name, added: 0, goods: 0, lost, existed: true };
      const deltaWant = countSkus(deltaOrders);
      const deltaPositions = [];
      for (const [code, w] of deltaWant) {
        const g = goods.get(code);
        if (!g) continue;
        for (const p of spread(w.qty, byGood.get(g.id) ?? [])) {
          deltaPositions.push({
            assortment: msMeta(`${g.type}/${g.id}`),
            quantity: p.qty,
            price: g.price,
            ...(p.slotId && { slot: msMeta(`store/${ref.store}/slots/${p.slotId}`) }),
          });
        }
      }
      if (!deltaPositions.length) return { id: same.id, name: same.name, added: 0, goods: 0, lost, existed: true };
      const deltaAdded = deltaPositions.reduce((a, p) => a + p.quantity, 0);
      await ms(`/entity/demand/${same.id}/positions`, deltaPositions);
      bindNewResource('ms.demand', same.id, orders.map((o) => String(o.posting ?? o.id)));
      console.log(`отгрузка «${name}»: дописано ${deltaAdded} штук, ${deltaPositions.length} позиций`);
      return { id: same.id, name: same.name, added: deltaAdded, goods: deltaPositions.length, lost, existed: true };
    }
    await ms(`/entity/demand/${same.id}/positions`, positions);
    console.log(`отгрузка «${name}»: дописано ${added} штук, ${positions.length} позиций`);
    return { id: same.id, name: same.name, added, goods: positions.length, lost, existed: true };
  }
  const body = {
    ...(externalCode && { externalCode }),
    name,
    moment: msTime(Date.now()),
    // Проведённой, как её проводит склад (решение от 13.08.2026): вещи в поставке уже уехали
    // в сборку, и до проведения они числятся на остатках, хотя их на полке нет. Раньше был
    // черновик — ждали, что человек посмотрит подобранные ячейки и проведёт сам.
    applicable: true,
    organization: msMeta(`organization/${ref.org}`),
    store: msMeta(`store/${ref.store}`),
    agent: msMeta(`counterparty/${agent}`),
    project: msMeta(`project/${ref.project}`),
    // Как в документах склада: НДС включён в цену.
    vatEnabled: true,
    vatIncluded: true,
    positions,
  };
  const doc = await ms('/entity/demand',newOrdersEnabled()?rejectedNewDocumentBody('demand',body):body);
  console.log(`отгрузка «${name}»: создана, ${added} штук, ${positions.length} позиций`);
  return { id: doc.id, name: doc.name, added, goods: positions.length, lost, existed: false };
}

// Заказ покупателя заводит в МойСкладе интеграция — по одному на задание WB, и сразу проведённым:
// это резерв товара под заказ. Как только задание уехало в отгрузку, резерв держать нельзя —
// проведённая отгрузка спишет тот же товар со склада, и вещь окажется учтена дважды: и в резерве,
// и в расходе. Связка одна: имя заказа — это id задания WB (проверено 10.08.2026 на боевых
// заданиях обоих кабинетов). Склад для отбора не годится — интеграция кладёт заказы обоих
// кабинетов на один и тот же склад.
export async function unpostOrders(orders, lookbackDays = 7) {
  if(newOrdersEnabled()) assertNewOrderIds(orders.map(o=>String(o.name ?? o.id)));
  else assertTransportAdmission({ kind: 'ms', path: '/entity/customerorder', method: 'POST', account: accId() });
  const names = [...new Set(orders.map((o) => String(o.name ?? o.id)))];
  if (!names.length) return { done: 0, missed: 0, failed: 0, why: null, blind: 0, unresolved: [] };
  const wanted = new Set(names);
  // Повтор поля через «;» работает как ИЛИ — тем же приёмом ищутся товары отгрузки. Прежние
  // «ровно по пять имён» лечили не то: с индекса поиск уходит не от числа имён, а от того, что
  // в фильтре нет диапазона по дате. Замер 21.08.2026 на боевом: 100 имён без даты — 16.1 с,
  // те же 100 имён с created>= за двое суток — 0.7 с, а 5 имён без даты — те же 0.8 с.
  // Отсюда сотнями: тысяча заданий это 10 запросов вместо 200, то есть и время, и место
  // в лимите одновременности. Больше 150 имён время снова растёт, за ~400 — HTTP 414.
  const oldest = Math.min(...orders.map((o) => Date.parse(o.createdAt) || Infinity));
  const from = msTime((Number.isFinite(oldest) ? oldest : Date.now()) - lookbackDays * 86400_000);
  const parts = [];
  for (let i = 0; i < names.length; i += 100) parts.push(names.slice(i, i + 100));
  const filter = (part) => [`created>=${from}`, ...part.map((n) => `name=${n}`)].join(';');
  // Терпимость к частичному отказу: раньше это был inChunks, то есть Promise.all, и один
  // отбитый запрос уничтожал результат всех остальных — снятие не делалось вовсе, хотя
  // 199 пачек из 200 нашлись. Снять найденное лучше, чем не снять ничего.
  const pages = [];
  const lost = [];
  for (let i = 0; i < parts.length; i += 3) {
    const wave = await Promise.allSettled(parts.slice(i, i + 3)
      .map((part) => ms(`/entity/customerorder?limit=100&filter=${encodeURIComponent(filter(part))}`)));
    for (const w of wave) (w.status === 'fulfilled' ? pages : lost).push(w.status === 'fulfilled' ? w.value : w.reason);
  }
  if (lost.length) console.warn(`снятие проведения: поиск отбит у ${lost.length} пачек из ${parts.length} — ${lost[0]?.message}`);
  if(newOrdersEnabled() && pages.some(p=>!Array.isArray(p.rows) || Number(p.meta?.size ?? p.rows.length)>p.rows.length)) throw new Error('FBS: неполная выборка заказов МойСклада');
  // МойСклад может вернуть похожие имена или дубликаты. Чужой заказ менять нельзя.
  const rows = pages.flatMap((p) => p.rows ?? []).filter((r) => wanted.has(String(r.name)));
  const found = new Set(rows.map((r) => String(r.name)));
  // Отдельно проверяем первые пропуски без окна дат: так заказ, исключённый created>=,
  // не будет бесконечно выглядеть как задержка интеграции. Ограничение защищает МойСклад,
  // когда целая поставка ещё не появилась у интеграции.
  const absent = names.filter((n) => !found.has(n));
  if (absent.length) {
    try {
      const fallback = await ms(`/entity/customerorder?limit=100&filter=${encodeURIComponent(absent.slice(0, 10).map((n) => `name=${n}`).join(';'))}`);
      if(newOrdersEnabled() && (!Array.isArray(fallback.rows) || Number(fallback.meta?.size ?? fallback.rows.length)>fallback.rows.length)) throw new Error('FBS: неполная дополнительная выборка МойСклада');
      const beforeFallback=new Set(found);
      for (const row of fallback.rows ?? []) if (wanted.has(String(row.name)) && !(newOrdersEnabled()?beforeFallback:found).has(String(row.name))) {
        rows.push(row);
        found.add(String(row.name));
      }
      if (found.size > names.length - absent.length) console.warn(`снятие проведения: поиск без даты нашёл ${found.size - (names.length - absent.length)} заказов`);
    } catch (e) { console.warn(`снятие проведения: поиск без даты отбит — ${e.message}`); }
  }
  const counts = new Map();
  for (const row of rows) counts.set(String(row.name), (counts.get(String(row.name)) ?? 0) + 1);
  const ambiguous = new Set([...counts].filter(([, n]) => n > 1).map(([name]) => name));
  if (ambiguous.size) console.warn(`снятие проведения: ${ambiguous.size} имён с несколькими заказами — не меняю их автоматически`);
  // Legacy mode retains bulk updates. Active admission uses one durable attempt
  // per customer order below; release runs in the background after the phone response.
  let upd = rows.filter((r) => r.applicable && !ambiguous.has(String(r.name)));
  if(newOrdersEnabled()) {
    const ref=msRef(platformOf()==='oz'?OZ_MS:accId());
    const agent=platformOf()==='oz'?ref?.agentOz:ref?.agentWb;
    for(const row of upd) {
      if(row.organization?.meta?.href!==msMeta(`organization/${ref.org}`).meta.href
        || row.agent?.meta?.href!==msMeta(`counterparty/${agent}`).meta.href
        || !row.id || !row.meta?.href?.endsWith(`/customerorder/${row.id}`)) throw new Error('FBS: связь заказа МойСклада с кабинетом неоднозначна');
      bindNewResource('ms.customerorder',row.id,[String(row.name)]);
    }
  }
  const send = (part) => ms('/entity/customerorder', part.map((r) => ({ meta: r.meta, applicable: false })));
  let done = 0;
  const failed = [];
  const unresolved = new Set([...names.filter((n) => !found.has(n)), ...ambiguous]);
  const reasons={};
  if(newOrdersEnabled()) {
    const recovery=await reconcileNewReserveReleases(names);
    for(const id of recovery.confirmed) if(!ambiguous.has(id)) {unresolved.delete(id);found.add(id);}
    for(const [id,why] of Object.entries(recovery.blocked)) {unresolved.add(id);reasons[id]=why;failed.push(`${id}: ${why}`);}
    upd=upd.filter(r=>!recovery.confirmed.includes(String(r.name)) && !recovery.blocked[String(r.name)]);
    done+=recovery.confirmed.length;
  }
  // A durable claim belongs to one customer order. An uncertain outcome must not
  // poison other orders in this pass or a later, differently composed retry.
  const chunkSize=newOrdersEnabled()?1:50;
  for (let i = 0; i < upd.length; i += chunkSize) {
    const chunk = upd.slice(i, i + chunkSize);
    try {
      await send(chunk);
      done += chunk.length;
    } catch (e) {
      if(newOrdersEnabled()) {
        const recovery=await reconcileNewReserveReleases(chunk.map(r=>String(r.name)));
        for(const row of chunk) {
          const name=String(row.name);
          if(recovery.confirmed.includes(name)) {done++;continue;}
          const why=recovery.blocked[name] ?? `исход требует сверки: ${e.message}`;
          reasons[name]=why;failed.push(`${name}: ${why}`);unresolved.add(name);
        }
        continue;
      }
      // Отказ по существу (412) относится к одному документу из полусотни, а раньше он уносил
      // с собой и все следующие пачки: 18.08 из тысячи заказов так остались проведёнными 86 —
      // молча, потому что старший видел только «отгрузка создана». Разбираем пачку по одному:
      // теряется ровно виновник, а его соседи снимаются.
      console.warn(`снятие проведения: пачка отбита (${e.message}), разбираю по одному`);
      for (const one of chunk) {
        try { await send([one]); done += 1; } catch (err) {
          failed.push(`${one.name}: ${err.message}`);
          unresolved.add(String(one.name));
        }
      }
    }
  }
  if (failed.length) console.warn(`снятие проведения: не снято ${failed.length} — ${failed.slice(0, 3).join('; ')}`);
  // Ненайденное и неснятое — разные беды, но обе оставляют вещь в резерве, поэтому старшему
  // они едут одним числом: чинится и то и другое одинаково, повторным нажатием кнопки.
  const blind = lost.length ? lost.length * 100 : 0;
  return {
    done,
    missed: names.length - found.size,
    failed: failed.length + ambiguous.size,
    why: failed[0] ?? (ambiguous.size ? `несколько заказов с именем ${[...ambiguous][0]}` : null)
      ?? (lost.length ? `поиск отбит: ${lost[0]?.message}` : null),
    blind,
    unresolved: [...unresolved],
    reasons,
  };
}

let reserveBusy = false;
async function queueReserve(src, supply, orders, after = null) {
  const db = await getDb();
  if(newOrdersEnabled()) {
    assertNewOrderIds(orders.map(o=>String(o.name ?? o.id)));
    const epoch=newOrderActivation().activationId;
    const put=db.prepare(`INSERT INTO reserve_pending_v2(epoch,account,src,name,supply,createdAt,retryAt) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(epoch,account,src,name) DO NOTHING`);
    db.exec('BEGIN IMMEDIATE');
    try { for(const o of orders) put.run(epoch,accId(),src,String(o.name ?? o.id),supply,o.createdAt ?? null,Date.now());
      after?.(db); db.exec('COMMIT'); return;
    } catch(e) {db.exec('ROLLBACK'); throw e;}
  }
  const put = db.prepare(`insert into reserve_pending (src, name, supply, createdAt, retryAt)
    values (?, ?, ?, ?, ?)
    on conflict(src, name) do update set supply = excluded.supply,
      createdAt = coalesce(reserve_pending.createdAt, excluded.createdAt),
      retryAt = min(reserve_pending.retryAt, excluded.retryAt)`);
  db.exec('begin immediate');
  try {
    for (const o of orders) put.run(src, String(o.name ?? o.id), supply, o.createdAt ?? null, Date.now());
    after?.(db);
    db.exec('commit');
  } catch (e) { db.exec('rollback'); throw e; }
}

async function settleReserve(src, orders, result) {
  const db = await getDb();
  const pending = new Set(result.unresolved);
  if(newOrdersEnabled()) {
    const epoch=newOrderActivation().activationId;
    for(const o of orders) {
      const name=String(o.name ?? o.id);
      if(!pending.has(name)) db.prepare('DELETE FROM reserve_pending_v2 WHERE epoch=? AND account=? AND src=? AND name=?').run(epoch,accId(),src,name);
      else {
        const tries=db.prepare('SELECT tries FROM reserve_pending_v2 WHERE epoch=? AND account=? AND src=? AND name=?').get(epoch,accId(),src,name)?.tries ?? 0;
        const waitMs=Math.min(360,5*2**Math.min(tries,7))*60_000;
        db.prepare('UPDATE reserve_pending_v2 SET tries=tries+1,retryAt=?,lastError=? WHERE epoch=? AND account=? AND src=? AND name=?')
          .run(Date.now()+waitMs,result.reasons?.[name] ?? result.why ?? 'нужна сверка или ожидание интеграции',epoch,accId(),src,name);
      }
    }
    return;
  }
  const remove = db.prepare('delete from reserve_pending where src = ? and name = ?');
  const delay = db.prepare(`update reserve_pending set tries = tries + 1,
    retryAt = ?, lastError = ? where src = ? and name = ?`);
  for (const o of orders) {
    const name = String(o.name ?? o.id);
    if (!pending.has(name)) remove.run(src, name);
    else {
      const tries = db.prepare('select tries from reserve_pending where src = ? and name = ?').get(src, name)?.tries ?? 0;
      delay.run(Date.now() + Math.min(60, 5 * 2 ** Math.min(tries, 4)) * 60_000,
        result.why ?? 'заказ пока не найден в МойСкладе', src, name);
    }
  }
}

async function verifyWbReserveDemand(supply, orders) {
  const owned = ownedNewResource('wb.supply', supply, accId());
  if (!owned?.length || orders.some((o) => !owned.includes(String(o.name ?? o.id)))) {
    throw new Error('FBS: нет подтверждённой поставки для снятия резерва');
  }
  const sup = (await allSupplies()).find((s) => s.id === supply);
  if (!sup) throw new Error('FBS: поставка для снятия резерва не найдена');
  const docs = await ms(`/entity/demand?filter=name=${encodeURIComponent(sup.name)}`);
  if (!Array.isArray(docs?.rows) || docs.rows.length !== 1 || Number(docs.meta?.size ?? docs.rows.length) !== 1) {
    throw new Error('FBS: отгрузка поставки не найдена однозначно');
  }
  const id = docs.rows[0].id;
  const binding = ownedNewResource('ms.demand', id, accId());
  if (!binding || JSON.stringify([...binding].sort()) !== JSON.stringify([...owned].sort())) {
    throw new Error('FBS: отгрузка не принадлежит полному составу поставки');
  }
  const doc = await ms(`/entity/demand/${id}`), ref = msRef(accId());
  if (doc?.id !== id || doc.applicable !== true || doc.organization?.meta?.href !== msMeta(`organization/${ref.org}`).meta.href
    || doc.store?.meta?.href !== msMeta(`store/${ref.store}`).meta.href
    || doc.agent?.meta?.href !== msMeta(`counterparty/${ref.agentWb}`).meta.href) {
    throw new Error('FBS: отгрузка не проведена или её кабинет не подтверждён — резерв сохранён');
  }
  const aggregate = { kind: 'wb.active', purpose: 'demand', id: supply, ids: owned };
  const facts = await resolveNewOrderFacts({ account: accId(), platform: 'wb', ids: owned, aggregate });
  const releasing = new Set(orders.map((o) => String(o.name ?? o.id)));
  if (facts.some((f) => !f.complete || !f.identityVerified || !Array.isArray(f.order?.skus) || !f.order.skus.length
    || admittedOrderCreatedAt(accId(), 'wb', f.id) !== f.createdAt
    || (f.cancelled && (releasing.has(f.id) || !confirmedWbCancellation(f))))) {
    throw new Error('FBS: полный актуальный состав отгрузки не подтверждён');
  }
  const expected = countSkus(facts.map((f) => f.order)), active = countSkus(facts.filter((f) => !f.cancelled).map((f) => f.order));
  const goods = await findGoods([...expected.values()].map((w) => w.sku));
  const positionsFor = (items) => [...items].map(([code, item]) => {
    const good = goods.get(code);
    if (!good) throw new Error('FBS: товар отгрузки не сопоставлен — резерв сохранён');
    return { assortment: msMeta(`${good.type}/${good.id}`), quantity: item.qty };
  });
  const fullStamp = ozPositionStamp(positionsFor(expected), true);
  const activeStamp = ozPositionStamp(positionsFor(active), true);
  const positions = await documentRows('demand', id);
  const actual = ozPositionStamp(positions, true);
  if (actual !== fullStamp && actual !== activeStamp) {
    // Разрешаем снятие резерва с найденных заказов, если отгрузка уменьшена ровно на наше списание недостачи.
    const lostSet = new Set([...lostIds(await doneOf(supply)).map(String), ...(aggregate.movedIds ?? [])]);
    if ([...releasing].some((orderId) => lostSet.has(orderId))) {
      throw new Error('FBS: нельзя снимать резерв с ненайденного заказа после уменьшения отгрузки');
    }
    const lossDoc = lostSet.size ? await uniqueLossDocument('loss', sup.name) : null;
    const lossBinding = lossDoc ? ownedNewResource('ms.loss', lossDoc.id, accId()) : null;
    if (!lossDoc || !lossBinding || lossBinding.some((x) => !owned.includes(x))
      || lossDoc.organization?.meta?.href !== msMeta(`organization/${ref.orgLoss}`).meta.href
      || lossDoc.store?.meta?.href !== msMeta(`store/${ref.store}`).meta.href) {
      throw new Error(`FBS: позиции отгрузки${doc?.name ? ` «${doc.name}»` : ''} не совпали ни с полным исходным, ни с полным активным составом — резерв сохранён; нужна ручная сверка`);
    }
    const lossRows = await documentRows('loss', lossDoc.id);
    if (!lossRows.length || lossRows.some((r) => !Number.isSafeInteger(r.quantity) || r.quantity <= 0)) {
      throw new Error('FBS: списание недостачи не подтверждено — резерв сохранён');
    }
    const maxLost = positionsFor(countSkus(facts.filter((f) => lostSet.has(f.id)).map((f) => f.order)));
    const maxByHref = new Map(maxLost.map((p) => [p.assortment.meta.href, p.quantity]));
    const lossTotals = new Map();
    for (const r of lossRows) {
      const href = r.assortment?.meta?.href?.split('?')[0];
      if (!href) throw new Error('FBS: неверная позиция списания недостачи — резерв сохранён');
      lossTotals.set(href, (lossTotals.get(href) ?? 0) + r.quantity);
    }
    if ([...lossTotals].some(([href, qty]) => qty > (maxByHref.get(href) ?? 0))) {
      throw new Error('FBS: списание превышает ненайденные заказы поставки — резерв сохранён; нужна ручная сверка');
    }
    const combined = ozPositionStamp([...positions, ...lossRows], true);
    if (combined !== fullStamp && combined !== activeStamp) {
      throw new Error(`FBS: позиции отгрузки${doc?.name ? ` «${doc.name}»` : ''} не совпали ни с полным исходным, ни с полным активным составом — резерв сохранён; нужна ручная сверка`);
    }
  }
  return { id, applicable: true };
}

const backgroundReserveStore = new AsyncLocalStorage();

async function processReserve(src, supply, orders) {
  if (!backgroundProcessingAllowed() && !newOrderBackgroundAllowed()) return { done: 0, queued: 0, blocked: true };
  return backgroundReserveStore.run(true, async () => {
    await queueReserve(src, supply, orders);
    if (reserveBusy) return { done: 0, missed: 0, failed: 0, queued: orders.length,
      unresolved: orders.map((o) => String(o.name ?? o.id)) };
    reserveBusy = true;
    try {
      if (src === 'wb' && newOrdersEnabled()) {
        currentNewOrderContext().reserveSupply = supply;
        await verifyWbReserveDemand(supply, orders);
      }
      const result = await unpostOrders(orders, src === 'oz' ? 30 : 7);
      await settleReserve(src, orders, result);
      return result;
    } finally { reserveBusy = false; }
  });
}

async function retryReserve({ manual = false } = {}) {
  if (manual ? newOrdersEnabled() : newOrderBackgroundAllowed()) return retryNewReserves({ manual });
  if (!manual && !backgroundProcessingAllowed()) return { done: 0, queued: 0, blocked: true };
  if (manual && operationalRouteBlocked()) return { done: 0, queued: 0, blocked: true };
  if (reserveBusy) return;
  reserveBusy = true;
  try {
    const db = await getDb();
    // Не занимаем МойСклад всей очередью разом; следующий проход продолжит оставшееся.
    const rows = manual
      ? db.prepare('select src, name, supply, createdAt from reserve_pending order by retryAt limit 100').all()
      : db.prepare(`select src, name, supply, createdAt from reserve_pending
          where retryAt <= ? order by retryAt limit 100`).all(Date.now());
    if (!rows.length) return;
    const groups = new Map();
    for (const row of rows) {
      const key = `${row.src}:${row.supply}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    for (const group of groups.values()) {
      let result;
      try { result = await unpostOrders(group, group[0].src === 'oz' ? 30 : 7); }
      catch (e) {
        result = { done: 0, missed: 0, failed: group.length, why: e.message,
          unresolved: group.map((r) => r.name) };
      }
      await settleReserve(group[0].src, group, result);
      console.log(`повтор снятия резерва «${group[0].supply}»: снято ${result.done}, ожидают ${result.unresolved.length}`);
    }
  } finally { reserveBusy = false; }
}

async function verifyOzReserveDemand(batchId, orders) {
  if (!batchId) throw new Error('FBS: нет партии Ozon для снятия резерва');
  const batch = await ozBatches.get(batchId);
  const epoch = newOrderActivation().activationId;
  if (batch.account !== accId() || batch.epoch !== epoch || batch.demand?.state !== 'confirmed' || !batch.demand.documentId) {
    throw new Error('FBS: отгрузка партии Ozon не подтверждена для снятия резерва');
  }
  const members = batchPostings(batch);
  const releasing = orders.map((o) => String(o.name ?? o.id));
  if (!releasing.length || releasing.some((id) => !members.includes(id))) {
    throw new Error('FBS: отправление не входит в подтверждённую партию Ozon');
  }
  const docId = batch.demand.documentId;
  const binding = ownedNewResource('ms.demand', docId, accId(), { scope: batch.id });
  if (!binding || JSON.stringify([...binding].sort()) !== JSON.stringify(members)) {
    throw new Error('FBS: отгрузка не принадлежит полному составу партии Ozon');
  }
  const db = await getDb();
  const op = db.prepare("SELECT * FROM oz_batch_operation WHERE batch=? AND kind='demand' AND state='confirmed'").get(batch.id);
  if (!op || op.documentId !== docId) throw new Error('FBS: журнал отгрузки партии Ozon не подтверждён');
  const savedBody = JSON.parse(op.body);
  const doc = await ms(`/entity/demand/${docId}`);
  const ref = msRef(OZ_MS);
  if (doc?.id !== docId || doc.applicable !== true || doc.externalCode !== savedBody.externalCode || doc.name !== savedBody.name
    || doc.organization?.meta?.href !== msMeta(`organization/${ref.org}`).meta.href
    || doc.store?.meta?.href !== msMeta(`store/${ref.store}`).meta.href
    || doc.agent?.meta?.href !== msMeta(`counterparty/${ref.agentOz}`).meta.href) {
    throw new Error('FBS: отгрузка партии Ozon не проведена или её реквизиты изменились — резерв сохранён');
  }
  const positions = await documentRows('demand', docId);
  if (ozPositionStamp(positions, true) !== ozPositionStamp(savedBody.positions, true)) {
    const actualQty = positions.reduce((s, p) => s + Number(p.quantity ?? 0), 0);
    const expectedQty = (savedBody.positions ?? []).reduce((s, p) => s + Number(p.quantity ?? 0), 0);
    throw new Error(`FBS: товары или количества отгрузки партии Ozon «${doc.name}» (${actualQty} вместо ${expectedQty} шт.) изменились — резерв сохранён; нужна ручная сверка`);
  }
  return { id: docId, applicable: true };
}

async function isAdmittedReserveAlreadyReleased(row) {
  try {
    if (!admittedOrderCreatedAt(accId(), row.src, row.name)) return false;
    if (row.src === 'wb') {
      const st = await wbOnce('/api/v3/orders/status', 'POST', { orders: [Number(row.name)] });
      const s = Array.isArray(st?.orders) && st.orders.length === 1 ? st.orders[0] : null;
      const fact = s && String(s.id) === row.name ? {
        platform: 'wb', complete: typeof s.supplierStatus === 'string' && typeof s.wbStatus === 'string',
        cancelled: !!cancelOf(s), providerStatus: s.supplierStatus, wbStatus: s.wbStatus,
      } : null;
      if (!confirmedWbCancellation(fact)) return false;
    } else if (row.src === 'oz') {
      const p = await ozOnce('/v3/posting/fbs/get', { posting_number: row.name, with: { analytics_data: false, financial_data: false } });
      if (p?.posting_number !== row.name || !['cancelled', 'returned'].includes(p.status)) return false;
    } else return false;
    const msRead = async (p) => {
      const r = await msOnce(p, undefined, 'GET');
      if (!r.ok) throw new Error(`MS ${r.status}`);
      return r.json();
    };
    const found = await msRead(`/entity/customerorder?limit=2&filter=${encodeURIComponent(`name=${row.name}`)}`);
    const matches = Array.isArray(found?.rows) ? found.rows.filter((r) => String(r.name) === row.name) : [];
    if (matches.length !== 1 || Number(found.meta?.size ?? matches.length) > found.rows.length) return false;
    const ref = msRef(row.src === 'oz' ? OZ_MS : accId());
    const agent = row.src === 'oz' ? ref?.agentOz : ref?.agentWb;
    const doc = await msRead(`/entity/customerorder/${matches[0].id}`);
    if (doc?.id !== matches[0].id || String(doc.name) !== row.name
      || doc.organization?.meta?.href !== msMeta(`organization/${ref.org}`).meta.href
      || doc.agent?.meta?.href !== msMeta(`counterparty/${agent}`).meta.href) return false;
    if (doc.applicable === false) return true;
    if (doc.applicable === true && !(Array.isArray(doc.demands) && doc.demands.length > 0)) {
      const pos = await readPagedRows(msRead, `/entity/customerorder/${doc.id}/positions`);
      if (Array.isArray(pos) && pos.length > 0 && pos.every((p) => Number(p.reserve ?? 0) === 0)) return true;
    }
    return false;
  } catch { return false; }
}

export async function retryNewReserves({ manual = false } = {}) {
  if(reserveBusy || !(manual ? newOrdersEnabled() : newOrderBackgroundAllowed())) return;
  reserveBusy=true;
  try {
    for (const a of newOrderActivation().accounts) {
      if (a.platform === 'wb' && wbTakePlans(a.id).some((p) => p.supply)) {
        await runAs(a.id, () => reconcileClosedTakes().catch((e) => console.error(`сверка закрытых запусков WB: ${e.message}`)));
      }
    }
    const db = await getDb();
    const epoch=newOrderActivation().activationId;
    const rows = manual
      ? db.prepare('SELECT * FROM reserve_pending_v2 WHERE epoch=? ORDER BY retryAt LIMIT 100').all(epoch)
      : db.prepare('SELECT * FROM reserve_pending_v2 WHERE epoch=? AND retryAt<=? ORDER BY retryAt LIMIT 100').all(epoch,Date.now());
    const groups=new Map();
    for(const r of rows) {const key=JSON.stringify([r.account,r.src,r.supply]); if(!groups.has(key)) groups.set(key,[]); groups.get(key).push(r);}
    for(const group of groups.values()) await runAs(group[0].account,async()=>{
      for(const row of group) {
        let result;
        try {
          const recovery=await reconcileNewReserveQueue({account:accId(),platform:row.src,ids:[row.name]});
          if(recovery.confirmed.includes(row.name)) result={done:1,unresolved:[]};
          else if(recovery.blocked[row.name]) result={done:0,unresolved:[row.name],why:recovery.blocked[row.name]};
          else {
            const ids=[row.name];
            const ozBatch = row.src === 'oz'
              ? db.prepare("SELECT b.id FROM oz_batch b JOIN oz_batch_operation o ON o.batch=b.id AND o.kind='demand' WHERE b.id=? AND b.account=? AND b.epoch=? AND o.state='confirmed'").get(row.supply, accId(), epoch)
              : null;
            result=await withNewOrders({account:accId(),platform:row.src,ids,
              ...(row.src==='wb' && {aggregate:{kind:'wb.reserve',id:row.supply,ids}}),
              ...(ozBatch && {aggregate:{kind:'oz.reserve',id:row.supply,ids}})},async()=>{
              if(row.src==='wb') {
                currentNewOrderContext().reserveSupply=row.supply;
                await verifyWbReserveDemand(row.supply,[row]);
              } else if(ozBatch) {
                await verifyOzReserveDemand(row.supply,[row]);
              }
              return unpostOrders([row],row.src==='oz'?30:7);
            });
          }
        }
        catch(e) {
          result = await isAdmittedReserveAlreadyReleased(row)
            ? {done:1,unresolved:[]}
            : {done:0,unresolved:[row.name],why:e.message};
        }
        await settleReserve(row.src,[row],result);
      }
    });
  } finally {reserveBusy=false;}
}

const accLabel = (id) => (accounts().find((a) => a.id === id)?.name ?? accNameOf(id)) || id;

function reservesSnapshot(db) {
  if (newOrdersEnabled()) {
    const epoch = newOrderActivation().activationId;
    const rows = db.prepare(
      'SELECT account, src, name, supply, createdAt, retryAt, tries, lastError FROM reserve_pending_v2 WHERE epoch = ? ORDER BY createdAt, name',
    ).all(epoch);
    const items = rows.map((r) => ({
      account: r.account,
      accName: accLabel(r.account),
      src: r.src,
      name: r.name,
      supply: r.supply,
      createdAt: r.createdAt,
      retryAt: r.retryAt,
      tries: r.tries,
      lastError: r.lastError,
    }));
    const pendingTakes = newOrderActivation().accounts
      .filter((a) => a.platform === 'wb')
      .flatMap((a) => wbTakePlans(a.id).map((p) => ({
        account: a.id,
        accName: accLabel(a.id),
        name: p.name,
        supply: p.supply,
        planned: p.planned.length,
        confirmed: p.confirmed.length,
        unknown: p.status === 'unknown',
      })));
    return { total: items.length, busy: !!reserveBusy, items, pendingTakes };
  }
  const rows = db.prepare(
    'SELECT src, name, supply, createdAt, retryAt, tries, lastError FROM reserve_pending ORDER BY createdAt, name',
  ).all();
  const id = accId();
  const items = rows.map((r) => ({
    account: id,
    accName: accLabel(id),
    src: r.src,
    name: r.name,
    supply: r.supply,
    createdAt: r.createdAt,
    retryAt: r.retryAt,
    tries: r.tries,
    lastError: r.lastError,
  }));
  return { total: items.length, busy: !!reserveBusy, items, pendingTakes: [] };
}

async function reservesRoute(req, res) {
  const db = await getDb();
  if (req.method === 'POST') {
    const body = JSON.parse((await readBody(req))?.toString() || '{}');
    const orderName = typeof body.orderName === 'string' && body.orderName.trim() ? body.orderName.trim() : null;
    if (newOrdersEnabled()) {
      const epoch = newOrderActivation().activationId;
      if (orderName) db.prepare('UPDATE reserve_pending_v2 SET retryAt = 0 WHERE epoch = ? AND name = ?').run(epoch, orderName);
      else db.prepare('UPDATE reserve_pending_v2 SET retryAt = 0 WHERE epoch = ?').run(epoch);
    } else if (orderName) {
      db.prepare('UPDATE reserve_pending SET retryAt = 0 WHERE name = ?').run(orderName);
    } else {
      db.prepare('UPDATE reserve_pending SET retryAt = 0').run();
    }
    await retryReserve({ manual: true });
  }
  return json(res, 200, reservesSnapshot(db));
}

const clipText = (value, max) => {
  if (value === undefined || value === null) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
};
let errorTrimCounter = 0;

async function logUserError({ login = null, who = null, role = null, account = null, platform = null,
  tab = null, supply = null, source = 'server', message, detail = null, ua = null } = {}) {
  try {
    const text = clipText(message, 1000);
    if (!text) return;
    const d = await getDb();
    const at = Date.now();
    const item = {
      at,
      login: clipText(login, 120),
      who: clipText(who, 120),
      role: clipText(role, 40),
      account: clipText(account, 40),
      platform: clipText(platform, 20),
      tab: clipText(tab, 40),
      supply: clipText(supply, 120),
      source: clipText(source, 40) ?? 'server',
      message: text,
      detail: clipText(detail, 4000),
      ua: clipText(ua, 300),
    };
    d.prepare(`insert into client_error
      (at, login, who, role, account, platform, tab, supply, source, message, detail, ua)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      item.at, item.login, item.who, item.role, item.account, item.platform,
      item.tab, item.supply, item.source, item.message, item.detail, item.ua,
    );
    if (++errorTrimCounter % 100 === 0) {
      d.prepare('delete from client_error where at < ?').run(at - 30 * 86400_000);
      d.prepare('delete from client_error where id not in (select id from client_error order by at desc, id desc limit 5000)').run();
    }
    console.error(`[UI_ERR] ${item.source} ${item.login || '-'} (${item.account || '-'}/${item.tab || '-'}): ${item.message}`);
  } catch {
    // Ошибка журналирования не должна ломать рабочий запрос.
  }
}

async function clientErrorsRoute(req, res, url, me, role) {
  if (req.method === 'POST') {
    let body;
    try { body = JSON.parse((await readBody(req))?.toString() || '{}'); }
    catch { return json(res, 400, { error: 'некорректный JSON' }); }
    const message = clipText(body?.message, 1000);
    if (!message) return json(res, 400, { error: 'нужен текст ошибки' });
    await logUserError({
      login: me?.login ?? null,
      who: me?.name ?? null,
      role,
      account: accId(),
      platform: platformOf(),
      tab: body.tab,
      supply: body.supply,
      source: body.source || 'ui',
      message,
      detail: body.detail,
      ua: req.headers['user-agent'],
    });
    res.writeHead(204);
    return res.end();
  }
  if (req.method !== 'GET') return json(res, 405, { error: 'GET или POST' });
  if (!isLead(role)) return json(res, 403, { error: 'это может только старший смены' });
  const d = await getDb();
  const sp = new URL(url, 'http://x').searchParams;
  const limit = Math.max(1, Math.min(Number(sp.get('limit')) || 150, 500));
  const q = (sp.get('q') ?? '').trim().toLowerCase();
  if (q) {
    // SQLite LIKE/LOWER не игнорирует регистр кириллицы без ICU; при лимите таблицы <= 5000 фильтрация в JS быстрая и точная.
    const matched = [];
    for (const r of d.prepare(`select id, at, login, who, role, account, platform, tab, supply, source, message, detail, ua
      from client_error order by at desc, id desc`).all()) {
      const accName = r.account ? accLabel(r.account) : null;
      const hay = [r.message, r.detail, r.who, r.login, r.supply, r.source, r.tab, r.account, accName]
        .filter(Boolean).join('\n').toLowerCase();
      if (hay.includes(q)) matched.push({ ...r, accName });
    }
    return json(res, 200, { total: matched.length, items: matched.slice(0, limit) });
  }
  const total = d.prepare('select count(*) as n from client_error').get().n;
  const items = d.prepare(`select id, at, login, who, role, account, platform, tab, supply, source, message, detail, ua
    from client_error order by at desc, id desc limit ?`).all(limit).map((r) => ({
    ...r,
    accName: r.account ? accLabel(r.account) : null,
  }));
  return json(res, 200, { total, items });
}

let reserveTimer;
export function startBackgroundProcessing() {
  if (process.env.RETURNS_DRIVE_WEBHOOK_URL) returnsCtrl.startWorker();
  if(!newOrderBackgroundAllowed()) return false;
  if(reserveTimer) return true;
  const tick=()=>retryNewReserves().catch(()=>console.error('FBS: проверка очереди резервов остановлена, требуется сверка'));
  reserveTimer=setInterval(tick,60_000); reserveTimer.unref(); tick(); return true;
}
export function stopBackgroundProcessing() {
  returnsCtrl.stopWorker();
  if(reserveTimer) clearInterval(reserveTimer);
  reserveTimer=null;
}

async function ozShippedOf(supply, cachedOnly = false) {
  const labelDb = await getDb();
  return Promise.all((supply
      ? (await getDb()).prepare(`select posting, supply, at, items, result, demandAt, shipmentDate, printedAt, printedBy from oz_ship
          where supply = ? and result is not null and err is null order by at desc limit 200`).all(supply.id)
      : (await getDb()).prepare(`select posting, supply, at, items, result, demandAt, shipmentDate, printedAt, printedBy from oz_ship
          where result is not null and err is null and at > ? order by at desc limit 100`)
        .all(Date.now() - 30 * 864e5))
      .map(async (row) => {
        let products = [];
        try { products = JSON.parse(row.items ?? '[]'); } catch { /* старый неполный журнал */ }
        const labels = ozLabelMetadata(labelDb, accId(), row.posting);
        let children = [];
        try { children = JSON.parse(row.result) ?? []; } catch { /* legacy row */ }
        for (const child of Array.isArray(children) ? children : []) if (!labels.some(l => l.child === child))
          labels.push({ child, number: null, last4: null });
        return { posting: row.posting, supply: row.supply, at: row.at,
          labels,
          cutoff: row.shipmentDate, printedAt: row.printedAt, printedBy: row.printedBy,
          demandCreated: !!row.demandAt, ...await ozDemandDisposition(row,cachedOnly), products };
      }));
}

function removedLostOf(supply,orders,marks) {
  if(platformOf()!=='wb' || !supply || !newOrdersEnabled()) return [];
  const original=ownedNewResource('wb.supply',supply,accId())??[];
  const current=new Set(orders.map(o=>String(o.id)));
  // Отметка учитывается вне ленты только при доказанной принадлежности исходной поставке.
  return original.filter(id=>!current.has(id) && marks[`wb:${id}`]?.lost).sort();
}

async function assembly(res, wanted) {
  const supplies = await openSupplies();
  const supply = pickSupply(supplies, wanted);
  const ozShipped = platformOf() === 'oz' ? await ozShippedOf(supply) : undefined;
  if(ozShipped && supply) {
    const remaining=(await getDb()).prepare(`SELECT posting,result FROM oz_ship WHERE supply=?
      AND demandAt IS NULL AND result IS NOT NULL AND err IS NULL`).all(supply.id);
    const states=await Promise.all(remaining.map(row=>ozDemandDisposition(row,true)));
    supply.pendingDemand=states.some(x=>x.demandRequired===true);
    supply.unknownDemand=states.filter(x=>x.demandRequired===null).length;
    supply.excludedDemand=states.filter(x=>x.demandRequired===false).length;
  }
  let orders = [];
  let slots = { map: new Map(), demand: null, error: null };
  if (supply) ({ orders, slots } = await placedOrders(supply));
  const marks=supply?await doneOf(supply.id):{};
  json(res, 200, {
    supply: supply && { id: supply.id, name: supply.name },
    supplies: supplies.map((s) => ({ id: s.id, name: s.name, ...(s.id.startsWith('oz:') && {
      postings: s.postings, units: s.units, cutoff: s.cutoff, sent: s.sent ?? 0, pendingDemand: !!s.pendingDemand,
      unknownDemand: s.unknownDemand ?? 0, excludedDemand: s.excludedDemand ?? 0,
    }) })),
    ozWrite: platformOf() === 'oz' ? process.env.OZON_WRITE === '1' : undefined,
    ozShipped,
    orders,
    // Сколько заданий получили ячейку — по нулю сразу видно, что отгрузки в МойСкладе нет.
    withSlot: orders.filter((o) => o.slot).length,
    stamp: stampOf(orders),
    // Упавший МойСклад и незаведённая отгрузка выглядели на телефоне одинаково — «ячеек нет».
    // Теперь видно, что именно случилось, и заметна частичная потеря: 306 ячеек из 999.
    demand: slots.demand,
    slotsError: slots.error,
    done: marks,
    removedLost: removedLostOf(supply?.id,orders,marks),
    locks: supply ? await locksOrNull(supply.id) : {},
  });
}

// Этикетка на коробку: поиск по всему ассортименту МойСклада. Отдельная ручка, а не /ms/*:
// прокси открыт только старшему, потому что токен МойСклада полный, а коробки клеит вся смена.
// Наружу уходит ровно то, что стоит на этикетке, — ни цен, ни остатков, ни контрагентов.
// Артикул и «кол-во в короб» у модификаций свои не заводят: они лежат в товаре-родителе,
// и шаблон «На коробку 60_40_40» берёт их именно оттуда (разобрано 11.08.2026 на «Брюках
// классических»), поэтому expand=product обязателен.
const BOX_ATTR = 'Кол-во едениц в короб'; // имя доп. поля в МойСкладе, опечатка их
export const labelItem = (r) => ({
  id: r.id,
  name: r.name,
  marked: (r.product?.trackingType ?? r.trackingType) ? (r.product?.trackingType ?? r.trackingType) !== 'NOT_TRACKED' : null,
  article: r.article ?? r.product?.article ?? '',
  // GTIN ищем по всему списку, а не в первой строке: у 654 модификаций из 4756 первым лежит
  // code128 (внутренний код WB вроде 2038…), а GTIN вторым — и этикетка выходила без штрихкода
  // вовсе, ни полос, ни цифр (замер 14.08.2026). Порядок ean13 → gtin, потому что на коробку
  // печатают именно их, а не код WB.
  barcode: r.barcodes?.find((b) => b.ean13)?.ean13 ?? r.barcodes?.find((b) => b.gtin)?.gtin ?? '',
  box: (r.product?.attributes ?? r.attributes ?? []).find((a) => a.name === BOX_ATTR)?.value ?? '',
});

async function labelSearch(res, q, { withStock = false } = {}) {
  const s = (q ?? '').trim();
  if (s.length < 2) return json(res, 400, { error: 'нужно хотя бы два знака' });
  // Скан — это точный поиск по штрихкоду, набранное руками — по названию. Параметр search=
  // у ассортимента не работает вовсе: отдаёт весь справочник целиком, как будто его нет
  // (проверено 11.08.2026 — 4743 строки на любой запрос). Поэтому только filter.
  if (/^(https?:\/\/|t\.me\/)/i.test(s)) return json(res, 200, { items: [] });
  const isBarcode = /^\d{8,14}$/.test(s);
  const filter = isBarcode ? barcodeFilter(s) : `name~${s}`;
  const profiles = [];
  const seenProfiles = new Set();
  for (const acc of [accId(), ...msStores().map((st) => st.acc)]) {
    const ref = msRef(acc);
    if (!ref || seenProfiles.has(ref.profile)) continue;
    if (acc !== accId() && !ref.token?.()) continue;
    seenProfiles.add(ref.profile);
    profiles.push(acc);
  }
  const pages = await Promise.all(profiles.map((acc) =>
    runMsAcc(acc, () => ms(`/entity/assortment?limit=20&expand=product&filter=${encodeURIComponent(filter)}`))));
  const items = [];
  const byKey = new Map();
  for (let pi = 0; pi < profiles.length; pi++) {
    const prof = msRef(profiles[pi])?.profile ?? profiles[pi];
    const sameProfileAccs = accounts().filter((a) => (msRef(a.id)?.profile ?? a.id) === prof).map((a) => a.id);
    const seenInProfile = new Set();
    for (const r of pages[pi]?.rows ?? []) {
      const item = labelItem(r);
      // Для склейки карточек между профилями МС учитываем и code128, не меняя labelItem.barcode для этикеток.
      const rawBarcodes = (r.barcodes ?? []).map((b) => String(Object.values(b)[0] ?? '')).filter(Boolean);
      const matchedBarcode = isBarcode ? (rawBarcodes.find((b) => pad14(b) === pad14(s)) || item.barcode || s) : '';
      const barcodeKey = matchedBarcode ? `bar:${pad14(matchedBarcode)}` : '';
      const fullKey = `${item.barcode}|${item.article}|${item.name}`;
      const matchKey = barcodeKey && !seenInProfile.has(barcodeKey) ? barcodeKey : `${fullKey}#${prof}`;
      seenInProfile.add(barcodeKey || fullKey);
      let existing = byKey.get(matchKey) ?? (!isBarcode ? byKey.get(fullKey) : null);
      if (!existing || existing._seenProfiles.has(prof)) {
        existing = { ...item, idsByAcc: {}, _seenProfiles: new Set() };
        items.push(existing);
        if (barcodeKey && !byKey.has(barcodeKey)) byKey.set(barcodeKey, existing);
        if (!byKey.has(fullKey)) byKey.set(fullKey, existing);
      }
      if (!existing.barcode && item.barcode) existing.barcode = item.barcode;
      if (existing.marked === false && item.marked !== false) existing.marked = item.marked;
      existing._seenProfiles.add(prof);
      for (const a of sameProfileAccs) existing.idsByAcc[a] ??= item.id;
    }
  }
  const out = items.map(({ _seenProfiles, ...rest }) => rest);
  if (withStock && isBarcode && out.length === 1) {
    const it = out[0];
    try {
      const stores = msStores();
      const entries = await Promise.all(stores.map(async (st) => {
        const gid = it.idsByAcc?.[st.acc];
        if (!gid) return [st.acc, 0];
        const rows = await runMsAcc(st.acc, () =>
          ms(`/report/stock/byslot/current?filter=${encodeURIComponent(`storeId=${st.store};assortmentId=${gid}`)}`));
        return [st.acc, (Array.isArray(rows) ? rows : []).reduce((sum, r) => sum + (r.stock > 0 ? r.stock : 0), 0)];
      }));
      it.stockByAcc = Object.fromEntries(entries);
    } catch {
      // При сбое чтения остатков клиент не угадывает склад, а спросит человека.
    }
  }
  json(res, 200, { items: out });
}

// ── Ячейки склада: что где лежит, перемещение и сверка ────────────────────────────────────
// Единственный адрес вещи на складе — ячейка МойСклада, поэтому и перекладка, и пересчёт
// работают прямо по ней, а не по своему хранилищу: остатки по ячейкам держит МойСклад,
// и второй их экземпляр разошёлся бы с ним в первую же смену.
// Открыто всей смене, как этикетка на коробку: перекладывают и считают сборщики. Наружу
// уходят имена товаров и количества — ни закупочных цен, ни контрагентов.
const storeRef = () => {
  const ref = msRef(accId());
  if (!ref) throw new Error(`кабинет ${accId()}: склад МойСклада не задан`);
  return ref;
};

// Ячейки на складах обоих кабинетов называются одинаково — «1», «2», … «250», — потому что
// стеллаж физически один, а складов в МойСкладе два: по одному на кабинет. Значит и смотреть
// надо оба сразу: иначе половина того, что лежит на полке, человеку не видна вовсе.
// Кабинет без склада в MS_REF пропускаем; не заведено ни одного нумерованного токена —
// остаётся склад текущего кабинета, как было.
const msStores = () => {
  const list = accounts().filter((a) => a.platform !== 'oz' && msRef(a.id))
    .map((a) => ({ acc: a.id, accName: a.name, store: msRef(a.id).store }));
  return list.length ? list : [{ acc: accId(), accName: '', store: storeRef().store }];
};

// Ячейки склада: справочник правят руками раз в месяцы, а без кэша каждый скан и открытие
// раскладки тянули по 2 страницы (>1000 ячеек склада) и пробивали частотный лимит МойСклада.
// Кэшируем успешный ответ на 5 минут и склеиваем одновременные промахи; ошибки не кэшируются.
const storeSlotsCache = new Map(); // profile:store → { at, rows, inflight }
const STORE_SLOTS_TTL = 5 * 60_000;
const storeSlots = async (store, acc = null) => {
  const key = `${msRef(acc ?? accId())?.profile ?? '1'}:${store}`;
  const hit = storeSlotsCache.get(key) ?? {};
  if (hit.rows && Date.now() - hit.at < STORE_SLOTS_TTL) {
    return hit.rows.map((x) => ({ ...x }));
  }
  if (hit.inflight) return (await hit.inflight).map((x) => ({ ...x }));
  const read = acc ? (p) => runMsAcc(acc, () => ms(p)) : ms;
  const inflight = readPagedRows(read, `/entity/store/${store}/slots`)
    .then((rows) => {
      const clean = rows.map((x) => ({ id: x.id, name: x.name }));
      setCached(storeSlotsCache, key, { at: Date.now(), rows: clean }, 32);
      return clean;
    })
    .catch((e) => {
      const cur = storeSlotsCache.get(key);
      if (cur?.inflight === inflight) {
        if (cur.rows) storeSlotsCache.set(key, { at: cur.at, rows: cur.rows });
        else storeSlotsCache.delete(key);
      }
      throw e;
    });
  setCached(storeSlotsCache, key, { ...hit, inflight }, 32);
  return (await inflight).map((x) => ({ ...x }));
};
const slotsAll = async () => (await Promise.all(msStores().map(async (s) =>
  (await storeSlots(s.store, s.acc)).map((x) => ({ ...x, ...s }))))).flat();

// Одноимённые ячейки всех складов — то, что человек видит как одну полку.
const slotsNamed = async (name) => (await slotsAll()).filter((s) => slotKey(s.name) === slotKey(name));

// Остатки по ячейкам склада: отчёт отдаёт весь склад разом, дешевле его один раз и отфильтровать.
const stockOf = async (s, keep) => (await runMsAcc(s.acc, () => ms(`/report/stock/byslot/current?filter=storeId=${s.store}`)))
  .filter((r) => r.stock > 0 && keep(r))
  .map((r) => ({ ...r, acc: s.acc, accName: s.accName }));

// Ячейку называет человек — сканом наклейки или руками, — поэтому сверяем без регистра,
// лишних пробелов и разницы «ё/е»: на складе есть и «Приёмка 9-1», и «Не сезон».
export const slotKey = (s) => String(s ?? '').toLowerCase().replaceAll('ё', 'е').replace(/\s+/g, ' ').trim();
export const findSlot = (slots, name) => slots.find((s) => slotKey(s.name) === slotKey(name));

// Товары по id ассортимента: имя, штрихкоды и обе цены. Цена продажи — та, что подставляет
// интерфейс МойСклада в позицию перемещения (сверено на «18.08 между ячейками»), закупочная —
// та, по которой склад списывает недостачу.
async function goodsByIds(ids, acc = accId()) {
  if (!ids.length) return new Map();
  const parts = [];
  for (let i = 0; i < ids.length; i += 50) parts.push(ids.slice(i, i + 50));
  // expand=product — из-за маркировки: trackingType лежит у товара-родителя, у модификации
  // его нет вовсе. Раскладке он нужен, чтобы требовать код с этикетки там, где он есть.
  const pages = await runMsAcc(acc, () => inChunks(parts, 2, (part) =>
    ms(`/entity/assortment?limit=100&expand=product&filter=${encodeURIComponent(part.map((i) => `id=${i}`).join(';'))}`)));
  const out = new Map();
  for (const { rows } of pages) {
    if (!Array.isArray(rows)) throw new Error('МойСклад не подтвердил справочник товаров — обнови данные');
    for (const r of rows) {
      out.set(r.id, {
        id: r.id,
        type: r.meta.type,
        name: r.name,
        article: r.article ?? '',
        barcodes: (r.barcodes ?? []).map((b) => Object.values(b)[0]),
        price: (r.salePrices ?? []).find((p) => p.priceType?.name === 'Цена продажи')?.value ?? 0,
        buy: r.buyPrice?.value ?? 0,
        marked: (r.product?.trackingType ?? r.trackingType) ? (r.product?.trackingType ?? r.trackingType) !== 'NOT_TRACKED' : null,
      });
    }
  }
  return out;
}

// Ищет товар в любом доступном профиле МС по id, затем сопоставляет его в остальных профилях по штрихкоду.
async function resolveGoodAcrossStores(goodId) {
  const stores = msStores();
  const seenProfiles = new Set();
  let baseAcc = null;
  let baseGood = null;
  for (const acc of [accId(), ...stores.map((s) => s.acc)]) {
    const profile = msRef(acc)?.profile ?? acc;
    if (seenProfiles.has(profile)) continue;
    seenProfiles.add(profile);
    const g = (await goodsByIds([goodId], acc)).get(goodId);
    if (g) { baseAcc = acc; baseGood = g; break; }
  }
  if (!baseGood) return null;
  const byProfile = new Map([[msRef(baseAcc)?.profile ?? baseAcc, baseGood]]);
  for (const s of stores) {
    const profile = msRef(s.acc)?.profile ?? s.acc;
    if (byProfile.has(profile)) continue;
    if (!baseGood.barcodes?.length) { byProfile.set(profile, null); continue; }
    const found = await runMsAcc(s.acc, () => findGoods(baseGood.barcodes));
    const matched = baseGood.barcodes.map((b) => found.get(pad14(b))).find(Boolean) ?? null;
    byProfile.set(profile, matched);
  }
  const byAcc = new Map();
  for (const s of stores) {
    const g = byProfile.get(msRef(s.acc)?.profile ?? s.acc);
    if (g) byAcc.set(s.acc, g);
  }
  return { baseGood, byAcc };
}

// Пересчёт и перемещение в ячейке могут получить id товара из другого профиля МС (например,
// поиск по штрихкоду нашёл карточку Альфы, а оприходуют на Беты): переводим id на нужный склад.
async function resolveAccountGoods(rows) {
  const byAcc = byStore(rows, accId());
  const goodsByAcc = new Map(await Promise.all([...byAcc].map(async ([acc, part]) =>
    [acc, await goodsByIds([...new Set(part.map((i) => i.id))], acc)])));
  for (const row of rows) {
    const acc = row.acc ?? accId();
    const map = goodsByAcc.get(acc) ?? new Map();
    if (map.has(row.id)) continue;
    const resolved = await resolveGoodAcrossStores(row.id);
    const mapped = resolved?.byAcc.get(acc);
    if (mapped) {
      row.id = mapped.id;
      map.set(mapped.id, mapped);
      goodsByAcc.set(acc, map);
    } else if (resolved) {
      throw Object.assign(new Error(`Товар «${resolved.baseGood.name}» не найден в МойСкладе склада «${accNameOf(acc) || acc}»`), { status: 404 });
    }
  }
  return goodsByAcc;
}

// Что лежит в ячейке — из того же отчёта, откуда берёт ячейки отгрузка. Ячейки с нулём
// и минусом не показываем: минус в отчёте означает пересорт, вещи там нет.
async function slotStock(res, name) {
  const slots = await slotsNamed(name);
  if (!slots.length) return json(res, 404, { error: `ячейки «${name}» на складе нет` });
  const rows = (await Promise.all(slots.map((s) => stockOf(s, (r) => r.slotId === s.id)))).flat();
  const byAcc = new Map();
  for (const r of rows) {
    if (!byAcc.has(r.acc)) byAcc.set(r.acc, new Set());
    byAcc.get(r.acc).add(r.assortmentId);
  }
  const goodsByAcc = new Map(await Promise.all([...byAcc].map(async ([acc, ids]) => [acc, await goodsByIds([...ids], acc)])));
  json(res, 200, {
    slot: { name: slots[0].name },
    items: rows.map((r) => ({
      // Товара может не быть в справочнике вовсе — тогда честнее показать строку без имени,
      // чем потерять её: в ячейке она есть, и пересчёт должен её увидеть.
      // Цены наружу не отдаём: раздел открыт всей смене, а закупочная — не её дело.
      ...(({ price, buy, ...rest }) => rest)(goodsByAcc.get(r.acc)?.get(r.assortmentId)
        ?? { id: r.assortmentId, name: 'нет в справочнике', barcodes: [] }),
      stock: r.stock,
      // Склад ставим в строку: один и тот же товар лежит в этой полке и у Альфы,
      // и у Беты, а перекладывать и списывать его надо по своему складу.
      acc: r.acc,
      accName: r.accName,
    })),
  });
}

// Где ещё лежит этот товар. Спрашивают, когда в ячейке недосчитались: почти всегда это
// пересорт, и человеку нужно знать, куда идти смотреть, а не сразу списывать.
async function slotWhere(res, id) {
  if (!id) return json(res, 400, { error: 'нужен товар' });
  const resolved = await resolveGoodAcrossStores(id);
  const byAcc = resolved?.byAcc ?? new Map(msStores().map((s) => [s.acc, { id }]));
  const byId = new Map((await slotsAll()).map((s) => [s.id, s.name]));
  const rows = (await Promise.all(msStores().map((s) => {
    const gid = byAcc.get(s.acc)?.id;
    return gid ? stockOf(s, (r) => r.assortmentId === gid) : [];
  }))).flat();
  json(res, 200, {
    places: rows.map((r) => ({ slot: byId.get(r.slotId) ?? '—', stock: r.stock, accName: r.accName })),
  });
}

// Проверка одного товара: сканы и результат в нашей базе, исправления — явной кнопкой
// старшего, черновиками. Остальные товары в этих ячейках в документы не попадают.
async function checkPlaces(goodId, all = null) {
  all ??= await slotsAll();
  const byAcc = goodId instanceof Map ? goodId
    : (await resolveGoodAcrossStores(goodId))?.byAcc ?? new Map(msStores().map((s) => [s.acc, { id: goodId }]));
  const out = [];
  for (const s of msStores()) {
    const g = byAcc.get(s.acc);
    if (!g?.id) continue;
    const rows = await runMsAcc(s.acc, () => ms(`/report/stock/byslot/current?filter=storeId=${s.store}`));
    for (const r of rows.filter(r => r.assortmentId === g.id && r.stock !== 0)) {
      const slot = all.find(p => p.acc === s.acc && p.id === r.slotId);
      if (!slot) throw new Error('В остатках есть неизвестная ячейка — обнови справочник');
      const key = `${s.acc}:${slot.id}`;
      const old = out.find(p => p.key === key);
      if (old) old.stock += r.stock;
      else out.push({ key, slot: slot.name, slotId: slot.id, store: s.store,
        acc: s.acc, accName: s.accName, goodId: g.id, ...(g.type && { goodType: g.type }), stock: r.stock, checked: null });
    }
  }
  return out.sort((a, b) => a.slot.localeCompare(b.slot, 'ru', { numeric: true }));
}
export function inventoryCode(code) {
  const scan = fromRuLayout(String(code ?? '').trim().replace(/^\][a-zA-Z]\d/, '').replace(/^\x1d+/, ''));
  if (!scan || scan.length > 512) throw Object.assign(new Error('Нужен корректный скан'), { status: 400 });
  const barcode = gtinOf(scan);
  const ki = barcode ? stripChz(scan) : null;
  if (ki && (ki.length !== 31 || !readableKi(ki))) {
    throw Object.assign(new Error('Код ЧЗ прочитался не полностью — повтори скан'), { status: 400 });
  }
  return { scan, ki, barcode: barcode || scan };
}
async function inventoryRoute(req, res, path, q, me, role) {
  const d = await getDb();
  if (req.method === 'GET') {
    if (path === '/slot/check/list') return json(res, 200, { checks: d.prepare(
      'select id, product, who, at, finished from inv_check where login = ? or ? = 1 order by at desc limit 30'
    ).all(me.login, isLead(role) ? 1 : 0).map(r => ({ ...r, product: JSON.parse(r.product) })) });
    if (path === '/slot/check/slots') return json(res, 200, { slots: (await slotsAll())
      .map(s => ({ key: `${s.acc}:${s.id}`, name: s.name, accName: s.accName })) });
    if (path === '/slot/check') return json(res, 200, inventoryState(d, q.get('id'), isLead(role) ? null : me.login));
    return json(res, 404, { error: 'нет такого пути' });
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'GET или POST' });
  const body = JSON.parse((await readBody(req))?.toString() || '{}');
  if (path === '/slot/check/open') {
    if (typeof body.goodId !== 'string' || !/^[\w-]+$/.test(body.goodId)) return json(res, 400, { error: 'нужен товар' });
    const resolved = await resolveGoodAcrossStores(body.goodId);
    if (!resolved) return json(res, 404, { error: 'товар не найден' });
    const good = resolved.baseGood;
    if (good.marked == null) return json(res, 409, { error: 'Маркировка товара неизвестна — проверьте справочник МойСклада' });
    const { price, buy, ...product } = good;
    return json(res, 200, openInventory(d, product, await checkPlaces(resolved.byAcc), me));
  }
  if (path === '/slot/check/edit') return json(res, 200, editInventory(d, body, me.login, inventoryCode));
  if (path === '/slot/check/add') {
    const st = inventoryState(d, body.id, me.login);
    const all = await slotsAll();
    const s = all.find(s => `${s.acc}:${s.id}` === body.place);
    if (!s) return json(res, 400, { error: 'выбери ячейку и склад' });
    const resolved = await resolveGoodAcrossStores(st.goodId);
    const accGood = resolved?.byAcc.get(s.acc);
    if (resolved && !accGood) return json(res, 404, { error: `товара «${st.product.name}» нет в МойСкладе склада «${s.accName || s.acc}»` });
    const places = await checkPlaces(resolved?.byAcc ?? st.goodId, all);
    const p = places.find(p => p.key === body.place) ?? { key: body.place, slot: s.name,
      slotId: s.id, store: s.store, acc: s.acc, accName: s.accName,
      goodId: accGood?.id ?? st.goodId, ...(accGood?.type && { goodType: accGood.type }), stock: 0, checked: null };
    return json(res, 200, addInventoryPlace(d, st.id, me.login, p));
  }
  if (path === '/slot/check/correct') {
    if (!isLead(role)) return json(res, 403, { error: 'исправления оформляет старший' });
    const st = inventoryState(d, body.id, null);
    const plan = inventoryPlan(st);
    const lock = `inventory:good:${st.goodId}`;
    if (await lockOn(lock, TAKE_TTL)) return json(res, 409, { error: 'документы уже формируются — подожди' });
    try {
      // Ответ создания мог потеряться раньше, чем документ попал в inv_check.docs.
      await reconcileLegacyWarehouseOperations('inventory:', { ownPrefix: `inventory:${st.id}:` });
      for (const intent of inventoryWarehouseIntents(st.goodId, st.id)) {
        if (intent.status !== 'acknowledged' || !intent.id) return json(res, 409, {
          error: 'Прежняя проверка этого товара имеет неизвестный исход. Сначала открой её и выполни сверку; новые исправления закрыты.',
        });
        const intentAcc = intent.account ?? accId();
        const found = await runMsAcc(intentAcc, () => ms(`/entity/${intent.type}?limit=2&filter=externalCode=${encodeURIComponent(intent.code)}`));
        if (!Array.isArray(found.rows) || found.rows.length > 1 || (found.meta?.size ?? found.rows.length) !== found.rows.length
          || (found.rows[0] && (found.rows[0].id !== intent.id || typeof found.rows[0].applicable !== 'boolean'))) {
          return json(res, 409, { error: 'Не подтверждён прежний документ проверки товара — нужна сверка' });
        }
        if (found.rows[0]?.applicable === false) return json(res, 409, {
          error: `По этому товару уже есть черновик прежней проверки${found.rows[0].name ? ` «${found.rows[0].name}»` : ''}. Сначала проведи или удали его в МойСкладе, затем проверь остатки заново.`,
        });
      }
      // Две независимые проверки одного товара не должны дать два непроведённых
      // исправления одного остатка. Сперва склад разбирает предыдущие черновики.
      const stores = msStores();
      const previous = d.prepare('select id, docs from inv_check where goodId = ? and id <> ? and docs <> ?')
        .all(st.goodId, st.id, '[]');
      for (const row of previous) for (const doc of JSON.parse(row.docs)) {
        const docAcc = doc.acc ?? stores.find((s) => s.accName === doc.accName)?.acc ?? accId();
        const found = await runMsAcc(docAcc, () => ms(`/entity/${doc.type}?limit=2&filter=${encodeURIComponent(`id=${doc.id}`)}`));
        if (!Array.isArray(found.rows) || found.rows.length > 1 || (found.meta?.size ?? found.rows.length) !== found.rows.length
          || (found.rows[0] && (found.rows[0].id !== doc.id || typeof found.rows[0].applicable !== 'boolean'))) {
          return json(res, 409, { error: 'Не подтверждено состояние прежнего исправления товара — нужна сверка' });
        }
        const currentDoc = found.rows[0];
        if (currentDoc && !currentDoc.applicable) return json(res, 409, { error: `По этому товару уже есть черновик «${doc.name}». Сначала проведи или удали его в МойСкладе, затем проверь остатки заново.` });
      }
      const all = await slotsAll();
      const resolved = await resolveGoodAcrossStores(st.goodId);
      if (!resolved && !(await goodsByIds([st.goodId])).get(st.goodId)) throw new Error('товар не найден');
      const current = await checkPlaces(resolved?.byAcc ?? st.goodId, all);
      const docs = st.docs;
      // Сначала проверяем ВСЕ незаписанные части. Повтор после обрыва находит уже созданный
      // документ по неизменному ключу проверки, даже если старший успел его провести.
      const pending = [];
      for (const group of plan) {
        const groupAcc = group.acc;
        const ref = msRef(groupAcc);
        if (!ref) throw new Error(`кабинет ${groupAcc}: склад МойСклада не задан`);
        const gId = group.places[0].goodId ?? resolved?.byAcc.get(groupAcc)?.id ?? st.goodId;
        const accGood = (await goodsByIds([gId], groupAcc)).get(gId);
        if (!accGood) throw new Error(`товар не найден на складе «${group.accName || groupAcc}»`);
        const externalCode = `inventory:${st.id}:${group.key}`;
        const expected = {
          externalCode, applicable: false,
          organization: msMeta(`organization/${ref.orgLoss}`), store: msMeta(`store/${group.places[0].store}`),
          positions: group.places.map(p => ({ assortment: msMeta(`${accGood.type}/${accGood.id}`),
            quantity: p.qty, price: accGood.buy, slot: msMeta(`store/${p.store}/slots/${p.slotId}`) })),
        };
        const saved = docs.find(doc => doc.key === group.key);
        const found = await runMsAcc(groupAcc, () => ms(`/entity/${group.type}?limit=2&filter=externalCode=${encodeURIComponent(externalCode)}`));
        if (!Array.isArray(found.rows) || found.rows.length > 1 || (found.meta?.size ?? found.rows.length) !== found.rows.length) {
          return json(res, 409, { error: 'Документ проверки неоднозначен — нужна сверка' });
        }
        const was = found.rows[0];
        if (saved && was?.id !== saved.id) return json(res, 409, { error: 'Прежний документ проверки удалён или заменён — нужна сверка' });
        if (was) {
          // Проведённый человеком черновик сохраняет смысл проверки; его состав и склад неизменны.
          if (typeof was.applicable !== 'boolean') return json(res, 409, { error: 'Не подтверждено проведение документа проверки' });
          try { await runMsAcc(groupAcc, () => reconcileWarehouseCreation(group.type, was.id, { ...expected, applicable: was.applicable })); }
          catch (e) { return json(res, 409, { error: `Документ проверки изменён — нужна сверка: ${e.message}` }); }
          if (!saved) {
            docs.push({ key: group.key, type: group.type, id: was.id, name: was.name, acc: groupAcc, accName: group.accName });
            d.prepare('update inv_check set docs = ? where id = ?').run(JSON.stringify(docs), st.id);
          }
          continue;
        }
        for (const p of group.places) {
          if (!all.some(s => s.acc === p.acc && s.id === p.slotId)
            || (current.find(c => c.key === p.key)?.stock ?? 0) !== p.stock) {
            return json(res, 409, { error: `Остаток в «${p.slot}» (${p.accName}) изменился. Нужна новая проверка; уже созданные документы сохранены.` });
          }
        }
        const whoRes = await docWhoFor(groupAcc, group.type, me.name);
        if (whoRes.required && !whoRes.attr) throw new Error(`Имени «${me.name}» нет в справочнике сотрудников МойСклада`);
        const owner = await runMsAcc(groupAcc, () => msOwner());
        pending.push({ ...group, acc: groupAcc, ref, accGood, externalCode, who: whoRes.attr, owner });
      }
      for (const group of pending) {
        const doc = await runMsAcc(group.acc, () => ms(`/entity/${group.type}`, {
          name: docName(`проверка товара ${st.id.slice(0, 8)} ${group.type === 'loss' ? 'недостача' : 'излишек'}`, group.accName),
          externalCode: group.externalCode, moment: msTime(Date.now()), applicable: false,
          organization: msMeta(`organization/${group.ref.orgLoss}`), store: msMeta(`store/${group.places[0].store}`),
          project: msMeta(`project/${group.ref.projectLoss}`), owner: group.owner,
          ...(group.who ? { attributes: [group.who] } : {}),
          positions: group.places.map(p => ({ assortment: msMeta(`${group.accGood.type}/${group.accGood.id}`),
            quantity: p.qty, price: group.accGood.buy, slot: msMeta(`store/${p.store}/slots/${p.slotId}`) })),
        }));
        docs.push({ key: group.key, type: group.type, id: doc.id, name: doc.name, acc: group.acc, accName: group.accName });
        d.prepare('update inv_check set docs = ? where id = ?').run(JSON.stringify(docs), st.id);
      }
      return json(res, 200, inventoryState(d, st.id, null));
    } finally { await lockOff(lock); }
  }
  return json(res, 404, { error: 'нет такого пути' });
}

// «Сотрудник создания» обязателен и у перемещения, и у списания, но справочники у них разные
// (129 имён у перемещения, 62 у списания — разобрано 19.08.2026), поэтому имя ищется в том,
// который назвал документ. Своих имён в чужие справочники не заводим: нет имени — говорим
// об этом прямо, документ без него всё равно не сохранится (412, код 3000).
async function docWho(entity, attrId, dict, name) {
  const find = async (n) => (await ms(`/entity/customentity/${dict}?filter=${encodeURIComponent(`name=${n}`)}`)).rows?.[0];
  let row = await find(name);
  // Часто порядок «Имя Фамилия» и «Фамилия Имя» расходится с МойСкладом; пробуем по словам.
  if (!row && name) {
    const words = String(name).trim().split(/\s+/).filter(Boolean);
    if (words.length >= 2) {
      const candidates = (await ms(`/entity/customentity/${dict}?limit=20&filter=${encodeURIComponent(`name~${words[0]}`)}`)).rows ?? [];
      const key = (s) => String(s ?? '').trim().toLowerCase().replace(/ё/g, 'е').split(/\s+/).filter(Boolean).sort().join(' ');
      row = candidates.find((c) => key(c.name) === key(name));
      if (!row && words.length >= 2) {
        const reversed = (await ms(`/entity/customentity/${dict}?limit=20&filter=${encodeURIComponent(`name~${words[words.length - 1]}`)}`)).rows ?? [];
        row = reversed.find((c) => key(c.name) === key(name));
      }
    }
  }
  row ??= (await find('ADMIN')) ?? (await ms(`/entity/customentity/${dict}?limit=1`)).rows?.[0];
  if (!row) return null;
  return {
    meta: {
      href: `https://api.moysklad.ru/api/remap/1.2/entity/${entity}/metadata/attributes/${attrId}`,
      type: 'attributemetadata',
      mediaType: 'application/json',
    },
    value: { meta: row.meta },
  };
}

// Перемещение между ячейками одного склада: остатки склада оно не двигает, только адрес вещи,
// поэтому проведённое сразу — ровно так его заводит склад руками («18.08 между ячейками»).
// Юрлицо — «ООО «Склад-Демо»», как во всех складских перемещениях и списаниях этого аккаунта.
// Строки одной полки лежат на разных складах, поэтому документов выходит столько, сколько
// складов затронуто: перемещение идёт внутри склада — вещь Альфы остаётся у Альфы,
// меняется только адрес. Ячейки обеих сторон проверяем до первого документа: половина
// перемещения хуже, чем отказ целиком.
export function byStore(list, def) {
  const out = new Map();
  for (const i of list) {
    const acc = i.acc ?? def;
    if (!out.has(acc)) out.set(acc, []);
    out.get(acc).push(i);
  }
  return out;
}

async function slotMove(req, res) {
  const body = JSON.parse((await readBody(req))?.toString() || '{}');
  return slotWork(res, body, '/slot/move', (reply, work) => slotMoveWork(reply, body, work));
}

async function slotWork(res, body, path, fn) {
  const { workId } = body;
  if (workId !== undefined && (typeof workId !== 'string' || !/^[\w-]{16,80}$/.test(workId))) {
    return json(res, 400, { error: 'Нужен корректный номер складской работы', workOutcome: 'not_started' });
  }
  const d = await getDb(), scope = slotKey(body.from ?? body.slot);
  const key = workId ? `${meLogin()}:${path}:${workId}` : '';
  const payload = JSON.stringify({ path, from: body.from, to: body.to, slot: body.slot, items: body.items });
  const old = key && d.prepare('select * from slot_work where key = ?').get(key);
  if (old && old.payload !== payload) return json(res, 409, { error: 'Состав сохранённой складской работы изменился — повтори прежнее действие или начни новую работу' });
  const job = `slot:work:${scope}`;
  if (await lockOn(job, RETIRE_TTL)) return json(res, 409, { error: 'По ячейке уже формируются документы — подожди' });
  try {
    const pendings = d.prepare("select key from slot_work where scope = ? and state = 'pending' and key <> ?").all(scope, key);
    if (pendings.length && warehouseEnabled()) {
      for (const s of await slotsNamed(body.from ?? body.slot)) {
        for (const t of ['move', 'loss', 'enter']) {
          await reconcileLegacyWarehouseOperations(`slot:${t}:${s.id}:`).catch(() => {});
        }
      }
      for (const row of pendings) {
        const oldWorkId = row.key.split(':').slice(2).join(':');
        if (oldWorkId && isWarehouseWorkRejected(oldWorkId)) {
          d.prepare('delete from slot_work where key = ?').run(row.key);
        }
      }
    }
    const unknown = d.prepare("select key from slot_work where scope = ? and state = 'pending' and key <> ?").get(scope, key);
    if (unknown) return json(res, 409, { error: 'Прежняя работа по ячейке требует сверки — нельзя начинать новую запись' });
    let started = old?.state === 'pending', registered = !!old;
    const begin = () => {
      if (key && !registered) {
        d.prepare("insert into slot_work (key, scope, payload, state, at) values (?,?,?,'pending',?)").run(key, scope, payload, Date.now());
        registered = true;
      }
      started = true;
    };
    const reply = { statusCode: 200, writeHead(code) { this.statusCode = code; }, end(raw) { this.body = JSON.parse(raw); } };
    try { await fn(reply, { workId, begin }); }
    catch (e) { reply.statusCode = e.status ?? 502; reply.body = { error: e.message }; }
    if (reply.statusCode === 200 && key) {
      d.prepare("insert into slot_work (key, scope, payload, state, at) values (?,?,?,'completed',?) on conflict(key) do update set state='completed', at=excluded.at").run(key, scope, payload, Date.now());
    }
    if (reply.statusCode >= 400 && !reply.body?.docs?.length && key && workId && isWarehouseWorkRejected(workId)) {
      d.prepare("delete from slot_work where key = ? and state = 'pending'").run(key);
      started = false;
    }
    if (reply.statusCode >= 400 && !started) reply.body.workOutcome = 'not_started';
    return json(res, reply.statusCode, reply.body);
  } finally { await lockOff(job); }
}

async function slotMoveWork(res, { from, to, items }, work) {
  if (!Array.isArray(items) || !items.length || items.length > 5000) return json(res, 400, { error: 'нужны позиции перемещения' });
  const list = items.map((i) => ({ ...i })), seen = new Set();
  for (const i of list) {
    const key = `${i?.acc ?? accId()}:${i?.id}`;
    if (typeof i?.id !== 'string' || !/^[\w-]+$/.test(i.id) || !Number.isSafeInteger(Number(i.qty)) || Number(i.qty) <= 0 || seen.has(key)) {
      return json(res, 400, { error: 'проверь товар, склад и целые положительные количества без повторных строк' });
    }
    seen.add(key);
  }
  if (slotKey(from) === slotKey(to)) return json(res, 400, { error: 'ячейка та же самая' });
  const slots = await slotsAll();
  const parts = byStore(list, accId());
  const pairs = [];
  for (const [acc, part] of parts) {
    const src = slots.find((s) => s.acc === acc && slotKey(s.name) === slotKey(from));
    const dst = slots.find((s) => s.acc === acc && slotKey(s.name) === slotKey(to));
    const where = src?.accName ? ` на складе «${src.accName}»` : '';
    if (!src) return json(res, 404, { error: `ячейки «${from}» на складе нет` });
    if (!dst) return json(res, 404, { error: `ячейки «${to}»${where} нет` });
    pairs.push({ src, dst, part });
  }
  const goodsByAcc = await resolveAccountGoods(list);
  const unknown = pairs.flatMap(({ src, part }) => part.filter((i) => !goodsByAcc.get(src.acc)?.has(i.id)));
  if (unknown.length) return json(res, 502, { error: `в МойСкладе не нашлось товаров: ${unknown.length}` });
  const docs = [];
  const stamp = new Date();
  const plans = [], stocks = new Map();
  for (const { src, dst, part } of pairs) {
    const ref = msRef(src.acc);
    const goods = goodsByAcc.get(src.acc);
    const baseCode = intentCode('slot:move', `${src.id}:${dst.id}`, part);
    const code = work.workId ? `${baseCode}:work:${work.workId}` : baseCode;
    const step = await runMsAcc(src.acc, async () => {
      const whoRes = await docWhoFor(src.acc, 'move', meName());
      if (whoRes.required && !whoRes.attr) {
        return { errorStatus: 400, error: `имени «${meName()}» нет в справочнике сотрудников МойСклада — без него документ не сохранится` };
      }
      const owner = await msOwner();
      // Повтор того же намерения вещи дважды не двигает: перемещение проводится сразу, а ответ
      // может и не дойти — тогда человек жмёт кнопку ещё раз.
      await reconcileLegacyWarehouseOperations(`slot:move:${src.id}:`, {
        ownSuffix: work.workId ? `:work:${work.workId}` : '',
        ownCode: code,
      });
      if (work.workId) legacyWarehouseDocuments(`slot:move:${src.id}:`, `:work:${work.workId}`);
      const found = await ms(`/entity/move?limit=2&filter=externalCode=${encodeURIComponent(code)}`);
      if (!Array.isArray(found.rows) || found.rows.length > 1 || (found.meta?.size ?? found.rows.length) !== found.rows.length) {
        return { errorStatus: 409, error: 'Перемещение неоднозначно — нужна сверка документа' };
      }
      const was = found.rows[0];
      if (!work.workId && !was && legacyWarehouseDocuments(`${baseCode}:work:`).length) {
        return { errorStatus: 409, error: 'Похожее перемещение уже оформлено новой версией приложения. Сверь результат, обнови страницу и начни самостоятельную работу заново.' };
      }
      const name = docName(`${src.name} → ${dst.name}`, src.accName, stamp);
      const body = {
        externalCode: code,
        name,
        moment: msTime(Date.now()),
        applicable: true,
        organization: msMeta(`organization/${ref.orgLoss}`),
        sourceStore: msMeta(`store/${src.store}`),
        targetStore: msMeta(`store/${src.store}`),
        owner,
        ...(whoRes.attr ? { attributes: [whoRes.attr] } : {}),
        positions: part.map((i) => ({
          assortment: msMeta(`${goods.get(i.id).type}/${i.id}`),
          quantity: Number(i.qty),
          price: goods.get(i.id).price,
          sourceSlot: msMeta(`store/${src.store}/slots/${src.id}`),
          targetSlot: msMeta(`store/${src.store}/slots/${dst.id}`),
        })),
      };
      if (was) {
        try { await reconcileWarehouseCreation('move', was.id, body); }
        catch (e) { return { errorStatus: 409, error: `Прежнее перемещение не подтверждено — нужна сверка: ${e.message}` }; }
      } else {
        if (!stocks.has(src.store)) {
          const rows = await ms(`/report/stock/byslot/current?filter=storeId=${src.store}`);
          if (!Array.isArray(rows) || rows.some(r => !Number.isFinite(r.stock))) throw new Error('нет полного ответа об остатках перед перемещением');
          stocks.set(src.store, rows);
        }
        const rows = stocks.get(src.store).filter(r => r.slotId === src.id);
        if (part.some(i => rows.filter(r => r.assortmentId === i.id).reduce((n, r) => n + r.stock, 0) < Number(i.qty))) {
          return { errorStatus: 409, error: 'Остатки исходной ячейки изменились или товара недостаточно — откройте ячейку заново' };
        }
      }
      return { body, was };
    });
    if (step.error) return json(res, step.errorStatus, step.errorStatus === 400 ? { error: step.error } : { error: step.error, docs });
    plans.push({ src, part, body: step.body, was: step.was });
  }
  for (const { src, part, body, was } of plans) {
    if (!was) work.begin();
    const doc = was ?? await runMsAcc(src.acc, () => ms('/entity/move', body));
    const qty = part.reduce((a, i) => a + Number(i.qty), 0);
    console.log(`перемещение «${doc.name}»${src.accName ? ` (${src.accName})` : ''}: ${qty} шт., ${part.length} позиций — ${meLogin()}`);
    docs.push({ id: doc.id, name: doc.name, accName: src.accName, qty, goods: part.length, ...(was && { already: true }) });
  }
  json(res, 200, {
    name: docs[0].name,
    docs,
    qty: docs.reduce((a, d) => a + d.qty, 0),
    goods: list.length,
  });
}

// Оба расхождения пересчёта оформляются черновиками по складам. Старый /slot/loss
// оставлен для клиентов, которые передают уже посчитанную недостачу.
async function slotCorrections(req, res, counts = false) {
  const body = JSON.parse((await readBody(req))?.toString() || '{}');
  return slotWork(res, body, counts ? '/slot/count' : '/slot/loss',
    (reply, work) => slotCorrectionsWork(reply, body, counts, work));
}

async function slotCorrectionsWork(res, { slot: slotName, items, force = false }, counts, work) {
  if (!Array.isArray(items) || !items.length || items.length > 5000) return json(res, 400, { error: 'нужны позиции пересчёта' });
  const seen = new Set();
  const list = [];
  for (const i of items) {
    const acc = i?.acc ?? accId();
    const key = `${acc}:${i?.id}`;
    if (typeof i?.id !== 'string' || !/^[\w-]+$/.test(i.id) || typeof acc !== 'string'
      || seen.has(key) || (counts
        ? !Number.isSafeInteger(i.stock) || i.stock < 0 || !Number.isSafeInteger(i.counted) || i.counted < 0
        : !Number.isSafeInteger(Number(i.qty)) || Number(i.qty) <= 0)) {
      return json(res, 400, { error: 'проверь товар, склад и целые количества без повторных строк' });
    }
    seen.add(key);
    const diff = counts ? i.counted - i.stock : -Number(i.qty);
    if (diff) list.push({ ...i, acc, qty: Math.abs(diff), type: diff > 0 ? 'enter' : 'loss' });
  }
  if (!list.length) return json(res, 200, { docs: [], qty: 0, goods: 0, loss: 0, entered: 0 });
  const goodsByAcc = await resolveAccountGoods(list);
  if (list.some(i => !goodsByAcc.get(i.acc)?.has(i.id))) return json(res, 502, { error: 'часть товаров не найдена в МойСкладе' });
  const slots = await slotsNamed(slotName);
  if (!slots.length) return json(res, 404, { error: `ячейки «${slotName}» на складе нет` });
  const parts = [];
  for (const [acc, rows] of byStore(list, accId())) {
    const slot = slots.find(s => s.acc === acc);
    if (!slot) return json(res, 404, { error: `ячейки «${slotName}» на этом складе нет` });
    for (const type of ['loss', 'enter']) {
      const part = rows.filter(i => i.type === type);
      if (part.length) {
        const code = intentCode(`slot:${type}`, slot.id, part);
        parts.push({ slot, type, part, code: work.workId ? `${code}:work:${work.workId}` : code });
      }
    }
  }
  const lock = `slot:count:${slotKey(slotName)}`;
  if (await lockOn(lock, RETIRE_TTL)) return json(res, 409, { error: 'документы ячейки уже формируются — подожди' });
  const docs = [];
  try {
    // Проверяем все новые части до первой записи. Уже созданные документы восстанавливаем
    // раньше проверки остатка: после обрыва человек мог успеть провести первый черновик.
    const pending = [];
    for (const group of parts) {
      const { slot, type, part, code } = group;
      const ref = msRef(slot.acc);
      const goods = goodsByAcc.get(slot.acc);
      const found = await runMsAcc(slot.acc, () => ms(`/entity/${type}?limit=2&filter=externalCode=${encodeURIComponent(code)}`));
      if (!Array.isArray(found.rows) || found.rows.length > 1 || (found.meta?.size ?? found.rows.length) !== found.rows.length) {
        throw new Error('неоднозначный ответ поиска документов пересчёта — нужна сверка');
      }
      const was = found.rows[0];
      if (was) {
        if (typeof was.applicable !== 'boolean') return json(res, 409, { error: 'Не подтверждено проведение прежнего документа пересчёта', docs });
        try {
          await runMsAcc(slot.acc, () => reconcileWarehouseCreation(type, was.id, {
            externalCode: code, applicable: was.applicable,
            organization: msMeta(`organization/${ref.orgLoss}`), store: msMeta(`store/${slot.store}`),
            positions: part.map(i => ({ assortment: msMeta(`${goods.get(i.id).type}/${i.id}`),
              quantity: i.qty, price: goods.get(i.id).buy, slot: msMeta(`store/${slot.store}/slots/${slot.id}`) })),
          }));
        } catch (e) { return json(res, 409, { error: `Прежний документ пересчёта изменён — нужна сверка: ${e.message}`, docs }); }
        if (counts) {
          const positions = await runMsAcc(slot.acc, () => documentRows(type, was.id));
          const signature = p => JSON.stringify([p.assortment?.meta?.href?.split('?')[0], p.slot?.meta?.href, p.quantity]);
          const expected = part.map(i => ({ assortment: msMeta(`${goods.get(i.id).type}/${i.id}`),
            quantity: i.qty, price: goods.get(i.id).buy, slot: msMeta(`store/${slot.store}/slots/${slot.id}`) }));
          if (JSON.stringify(positions.map(signature).sort()) !== JSON.stringify(expected.map(signature).sort())) {
            return json(res, 409, { error: `Состав документа «${was.name}» изменён. Сверь его в МойСкладе перед повтором пересчёта.`, docs });
          }
        }
        docs.push({ id: was.id, name: was.name, type, accName: slot.accName,
          qty: part.reduce((n, i) => n + i.qty, 0), goods: part.length, already: true });
      } else pending.push(group);
    }
    // Чистое чтение уже созданных частей допустимо; новые POST требуют разбора иных черновиков.
    if (pending.length) for (const slot of slots) for (const type of ['loss', 'enter']) {
      const ownCode = !work.workId ? parts.find(part => part.slot.id === slot.id && part.type === type)?.code ?? '' : '';
      const err = await runMsAcc(slot.acc, async () => {
        await reconcileLegacyWarehouseOperations(`slot:${type}:${slot.id}:`, {
          ownSuffix: work.workId ? `:work:${work.workId}` : '',
          ownCode,
        });
        for (const previous of legacyWarehouseDocuments(`slot:${type}:${slot.id}:`, work.workId ? `:work:${work.workId}` : '', ownCode)) {
          const found = await ms(`/entity/${type}?limit=2&filter=id=${encodeURIComponent(previous.id)}`);
          if (!Array.isArray(found.rows) || found.rows.length > 1 || (found.meta?.size ?? found.rows.length) !== found.rows.length
            || (found.rows[0] && typeof found.rows[0].applicable !== 'boolean')) {
            return { errorStatus: 409, body: { error: 'Не подтверждено состояние прежнего пересчёта — нужна сверка', docs } };
          }
          if (found.rows[0]?.applicable === false && !force) return {
            errorStatus: 409,
            body: { canForce: true, error: `По ячейке уже есть черновик пересчёта${found.rows[0].name ? ` «${found.rows[0].name}»` : ''}. Продолжить с созданием нового черновика?`, docs },
          };
        }
        return null;
      });
      if (err) return json(res, err.errorStatus, err.body);
    }
    const currentByStore = new Map();
    for (const group of pending) {
      const { slot, type, part } = group;
      const checkErr = await runMsAcc(slot.acc, async () => {
        if (counts) {
          if (!currentByStore.has(slot.store)) {
            const rows = await ms(`/report/stock/byslot/current?filter=storeId=${slot.store}`);
            if (!Array.isArray(rows)) throw new Error('нет полного ответа об остатках ячейки');
            const current = new Map();
            for (const r of rows.filter(r => r.slotId === slot.id)) {
              if (!Number.isFinite(r.stock)) throw new Error('неверный ответ об остатках ячейки');
              current.set(r.assortmentId, (current.get(r.assortmentId) ?? 0) + r.stock);
            }
            currentByStore.set(slot.store, current);
          }
          if (part.some(i => (currentByStore.get(slot.store).get(i.id) ?? 0) !== i.stock)) {
            return { errorStatus: 409, error: `Остатки в «${slot.name}» (${slot.accName}) изменились. Открой ячейку заново и повтори пересчёт; уже созданные документы сохранены.` };
          }
        }
        const whoRes = await docWhoFor(slot.acc, type, meName());
        if (whoRes.required && !whoRes.attr) {
          return { errorStatus: 400, error: `имени «${meName()}» нет в справочнике сотрудников МойСклада — без него документ не сохранится` };
        }
        group.who = whoRes.attr;
        group.owner = await msOwner();
        return null;
      });
      if (checkErr) return json(res, checkErr.errorStatus, { error: checkErr.error, docs });
    }
    const stamp = new Date();
    for (const { slot, type, part, code, who, owner } of pending) {
      const ref = msRef(slot.acc);
      const goods = goodsByAcc.get(slot.acc);
      work.begin();
      const doc = await runMsAcc(slot.acc, () => ms(`/entity/${type}`, {
        externalCode: code,
        name: docName(`${type === 'loss' ? 'недостача' : 'излишек'} ${slot.name}`, slot.accName, stamp),
        moment: msTime(Date.now()), applicable: false,
        organization: msMeta(`organization/${ref.orgLoss}`), store: msMeta(`store/${slot.store}`),
        project: msMeta(`project/${ref.projectLoss}`), owner,
        ...(who ? { attributes: [who] } : {}),
        positions: part.map(i => ({ assortment: msMeta(`${goods.get(i.id).type}/${i.id}`),
          quantity: i.qty, price: goods.get(i.id).buy,
          slot: msMeta(`store/${slot.store}/slots/${slot.id}`) })),
      }));
      const qty = part.reduce((n, i) => n + i.qty, 0);
      console.log(`пересчёт «${doc.name}»: ${qty} шт., ${part.length} позиций — ${meLogin()}`);
      docs.push({ id: doc.id, name: doc.name, type, accName: slot.accName, qty, goods: part.length });
    }
    return json(res, 200, { name: docs[0]?.name, docs,
      qty: docs.reduce((n, d) => n + d.qty, 0), goods: list.length,
      loss: docs.filter(d => d.type === 'loss').reduce((n, d) => n + d.qty, 0),
      entered: docs.filter(d => d.type === 'enter').reduce((n, d) => n + d.qty, 0) });
  } catch (e) {
    return json(res, e.status ?? 502, { error: e.message, docs });
  } finally {
    await lockOff(lock);
  }
}

// ── Раскладка сектора по ячейкам ──────────────────────────────────────────────────────────
// Старые «ячейки» на деле сектора: в одной зоне вперемешку лежат сотни вещей, и сборщик ищет
// среди них. Склад размечают заново — внутри сектора появляются настоящие ячейки, — то есть
// переезд это дробление 1→N, и карты «старое имя → новое» заранее не существует: она рождается
// в момент раскладки. Поэтому каждый скан пишется в базу сразу и наружу не ходит вовсе,
// а документы МойСклада собираются в конце одной кнопкой: оборванная связь, севший телефон
// и перезапуск сервера не стоят ни одной вещи.
// Позиция перемещения несёт свою пару «откуда/куда» (проверено на боевых документах: 279 позиций,
// 40 разных ячеек с обеих сторон), поэтому весь сектор уезжает двумя документами — по одному
// на склад, — в сколько бы ячеек он ни разошёлся.

const spreadCache = new Map(); // ключ сектора → { at, ctx, inflight }
const SPREAD_TTL = 60_000;

// Что лежит в секторе на обоих складах и что вообще есть в остатках. Из тех же двух отчётов
// берётся и «чей это товар», и запасное правило для вещи, которой в секторе не числится:
// отчёт отдаёт склад целиком, так что второе достаётся бесплатно.
// Одновременные промахи склеиваем в один inflight, чтобы не плодить дублирующие пачки запросов.
async function spreadCtx(src, fresh) {
  const key = slotKey(src);
  const hit = spreadCache.get(key) ?? {};
  if (!fresh && hit.ctx && Date.now() - hit.at < SPREAD_TTL) return hit.ctx;
  if (!fresh && hit.inflight) return hit.inflight;
  const load = (async () => {
    const all = await slotsAll();
    const here = all.filter((s) => slotKey(s.name) === key);
    if (!here.length) return null;
    const mine = new Map(here.map((s) => [s.id, s]));
    const rows = (await Promise.all(msStores().map((s) => stockOf(s, () => true)))).flat();
    const inSector = rows.filter((r) => mine.has(r.slotId));
    const inByAcc = new Map();
    for (const r of inSector) {
      if (!inByAcc.has(r.acc)) inByAcc.set(r.acc, new Set());
      inByAcc.get(r.acc).add(r.assortmentId);
    }
    const goods = new Map(); // «склад:товар» → товар
    const byBarRaw = new Map(); // штрихкод к 14 знакам → { conflict, byAcc: Map(acc → товар) }
    await Promise.all([...inByAcc].map(async ([acc, ids]) => {
      const gmap = await goodsByIds([...ids], acc);
      for (const [id, g] of gmap) {
        goods.set(`${acc}:${id}`, g);
        for (const b of g.barcodes) {
          const k = pad14(b);
          const entry = byBarRaw.get(k) ?? { conflict: false, byAcc: new Map() };
          const prev = entry.byAcc.get(acc);
          if (prev && prev.id !== g.id) entry.conflict = true;
          else entry.byAcc.set(acc, g);
          byBarRaw.set(k, entry);
        }
      }
    }));
    const stock = new Map(); // «склад:товар» → сколько числится в секторе
    for (const r of inSector) {
      const k = `${r.acc}:${r.assortmentId}`;
      stock.set(k, (stock.get(k) ?? 0) + r.stock);
    }
    // Где товар числится вообще, по любым ячейкам: это ответ для вещи, которую по учёту держат
    // в другом секторе. Пересорт — норма: 48.8% товаров лежат больше чем в одной ячейке.
    const anywhere = new Map();
    const total = new Map(); // «склад:товар» → сколько числится на складе целиком
    for (const r of rows) {
      const set = anywhere.get(r.assortmentId) ?? new Set();
      set.add(r.acc);
      anywhere.set(r.assortmentId, set);
      const k = `${r.acc}:${r.assortmentId}`;
      total.set(k, (total.get(k) ?? 0) + r.stock);
    }
    // Где вещь числится поимённо: пересорт разбирают, глядя на конкретную ячейку, а не на склад.
    const names = new Map(all.map((s) => [s.id, s.name]));
    const where = new Map();
    for (const r of rows) {
      const list = where.get(r.assortmentId) ?? [];
      list.push({ acc: r.acc, accName: r.accName, slot: names.get(r.slotId) ?? '—', stock: r.stock });
      where.set(r.assortmentId, list);
    }
    for (const list of where.values()) list.sort((a, b) => b.stock - a.stock);
    const byBar = new Map(); // штрихкод к 14 знакам → Map(acc → товар) | null
    for (const [k, entry] of byBarRaw) byBar.set(k, entry.conflict ? null : entry.byAcc);
    const ctx = { slots: here, goods, stock, total, anywhere, where, byBar, checkedBars: new Set() };
    setCached(spreadCache, key, { at: Date.now(), ctx }, 200);
    return ctx;
  })();
  const tracked = load.catch((e) => {
    const cur = spreadCache.get(key);
    if (cur?.inflight === tracked) {
      if (cur.ctx) spreadCache.set(key, { at: cur.at, ctx: cur.ctx });
      else spreadCache.delete(key);
    }
    throw e;
  });
  setCached(spreadCache, key, { ...hit, inflight: tracked }, 200);
  const res = await tracked;
  if (res === null) {
    const cur = spreadCache.get(key);
    if (cur?.inflight === tracked) spreadCache.delete(key);
  }
  return res;
}

// Чей это товар. Порядок правил проверен на боевых остатках: «числится в этом секторе» отвечает
// однозначно в 99.7% пар «ячейка+товар», «числится вообще» добирает ещё 98.6% остального.
// Где оба правила молчат (11 артикулов на оба склада), спрашиваем человека: ошибка здесь двигает
// остаток чужого юрлица проведённым документом, и «у кого больше» тут не гадают.
export function whoseGood(goodId, ctx, accs) {
  const idFor = (a) => (goodId instanceof Map ? goodId.get(a)?.id : goodId);
  const here = accs.filter((a) => {
    const gid = idFor(a);
    return gid && (ctx.stock.get(`${a}:${gid}`) ?? 0) > 0;
  });
  if (here.length === 1) return { acc: here[0] };
  if (here.length > 1) return { ask: here };
  const any = accs.filter((a) => {
    const gid = idFor(a);
    return gid && ctx.anywhere.get(gid)?.has(a);
  });
  if (any.length === 1) return { acc: any[0], elsewhere: true };
  if (any.length > 1) return { ask: any, elsewhere: true };
  // Учёт молчит вовсе — а такую вещь мы теперь приходуем, и приход задирает остаток конкретного
  // юрлица. Гадать тут нельзя ровно по той же причине, по какой не гадаем в двух ветках выше:
  // раньше кабинет брался из куки телефона и был просто подписью в списке, а стал складом
  // боевого документа. Кабинет один — спрашивать не о чем.
  return accs.length > 1 ? { extra: true, ask: accs } : { extra: true };
}

const spreadStores = () => msStores();
const accNameOf = (acc) => spreadStores().find((s) => s.acc === acc)?.accName ?? '';

// Открыть сектор. Здесь же проверяется имя в справочнике «Сотрудник создания»: без него документ
// не сохранится вовсе, и узнать об этом на кнопке — значит узнать после часа сканов.
async function spreadOpen(req, res) {
  const { src } = JSON.parse((await readBody(req))?.toString() || '{}');
  const ctx = await spreadCtx(src);
  if (!ctx) return json(res, 404, { error: `сектора «${src}» на складе нет` });
  // Имя в справочнике «Сотрудник создания» нужно тому, кто подписывает документ, то есть
  // старшему на кнопке. Сборщику со сканером оно ни к чему — раньше проверка запирала ему
  // весь раздел, хотя он ничего в МойСклад не пишет. Старшему говорим заранее: на кнопке
  // это выяснять поздно, полка к тому времени разложена.
  let named = true;
  const seenProfiles = new Set();
  for (const s of spreadStores()) {
    const ref = msRef(s.acc);
    if (!ref?.who?.move || seenProfiles.has(ref.profile)) continue;
    seenProfiles.add(ref.profile);
    const whoRes = await docWhoFor(s.acc, 'move', meName());
    if (whoRes.required && !whoRes.attr) { named = false; break; }
  }
  const items = [];
  for (const [k, qty] of ctx.stock) {
    const [acc, goodId] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
    const g = ctx.goods.get(`${acc}:${goodId}`) ?? ctx.goods.get(goodId);
    items.push({ goodId, name: g?.name ?? 'нет в справочнике', sku: g?.barcodes?.[0] ?? '',
      marked: !!g?.marked, acc, accName: accNameOf(acc), stock: qty });
  }
  items.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  json(res, 200, {
    slot: ctx.slots[0].name, items,
    ...(!named && { unnamed: meName() }),
    ...await spreadState(ctx.slots[0].name),
  });
}

// Сектор выбирают списком, а не только сканом. Наклейки на старых секторах нет и не будет:
// поле barcode у ячеек МойСклада заполнено у двух из 2315, а печатать её на «Зону В» незачем —
// после раскладки она опустеет. Показываем ровно то, где что-то лежит: пустых новых ячеек 962,
// и в списке они были бы шумом. Одноимённые ячейки двух складов — это одна полка, поэтому
// количества складываются; сортировка по убыванию, потому что работа и есть двадцать крупных
// секторов (97.4% штук), а мелкий хвост из «А-*» и «Г-5*» идёт следом.
async function spreadSectors(res) {
  const byId = new Map((await slotsAll()).map((s) => [s.id, s.name]));
  const rows = (await Promise.all(msStores().map((s) => stockOf(s, () => true)))).flat();
  const by = new Map();
  for (const r of rows) {
    const name = byId.get(r.slotId);
    if (!name) continue;
    const cur = by.get(slotKey(name)) ?? { name, stock: 0 };
    cur.stock += r.stock;
    by.set(slotKey(name), cur);
  }
  // Заодно — сколько сканов ждёт документа по всем секторам сразу: по этому числу живёт
  // кнопка «Сформировать по всем», и отдельного запроса ради него заводить незачем.
  const d = await getDb();
  const wait = d.prepare('select coalesce(sum(qty - sent), 0) n from spread where sent < qty and task is null').get().n;
  // Имена, а не одно число: кнопка соберёт документы и по сектору, который сосед разбирает
  // прямо сейчас, и старший должен видеть это до нажатия, а не после.
  const waitSrc = d.prepare('select distinct src from spread where sent < qty and task is null order by src').all().map((r) => r.src);
  json(res, 200, {
    sectors: [...by.values()].sort((a, b) => b.stock - a.stock),
    wait, waitSrc,
  });
}

// Целевая ячейка проверяется на КАЖДОМ складе, где в секторе есть остаток: заведённая только
// у одного кабинета ячейка иначе обнаружится отказом в конце, когда полка уже разложена.
async function spreadTarget(req, res) {
  const { src, dst } = JSON.parse((await readBody(req))?.toString() || '{}');
  const ctx = await spreadCtx(src);
  if (!ctx) return json(res, 404, { error: `сектора «${src}» на складе нет` });
  if (slotKey(src) === slotKey(dst)) return json(res, 400, { error: 'ячейка та же самая' });
  const all = await slotsAll();
  // По всем складам, а не только по тем, где в секторе сейчас есть остаток: вещь может
  // приехать сюда пересортом с другого склада, и тогда ячейка нужна и там.
  const need = spreadStores().map((s) => s.acc);
  const miss = need.filter((acc) => !all.some((s) => s.acc === acc && slotKey(s.name) === slotKey(dst)));
  if (miss.length) {
    return json(res, 400, {
      error: `ячейки «${dst}» на складе «${accNameOf(miss[0])}» нет — заведите её, иначе часть раскладки не уедет`,
    });
  }
  json(res, 200, { dst: all.find((s) => slotKey(s.name) === slotKey(dst)).name });
}

// Повторный скан кода ЧЗ. Пока прежняя строка не уехала, вещь просто уже разложена — второй
// такой строке взяться неоткуда, её не пустил бы и `spread_ki`. А уехавшую переложить дальше
// можно, и это обычная работа: сектор разбирают на ячейки, потом ячейку — на соседние. Но
// законна ровно одна цепочка — человек стоит там, куда вещь уехала прошлый раз. Всё остальное
// значит, что сканируют уже разложенное: учёт сектора вчерашним документом израсходован,
// поэтому такая вещь уходила «недовезённой» в приход и задваивала остаток. На боевых данных
// так задвоилось 193 шт. по «Сектору Б-1» за 28.08.2026 — 179 приходом, 14 вторым перемещением,
// и ни один скан не отбился: прежняя проверка смотрела только неуехавшие строки.
export function dupCode(prev, src) {
  if (!prev) return null;
  if (!prev.sent) return 'here';
  return slotKey(src) === slotKey(prev.dst) ? null : 'gone';
}

// Скан вещи. В МойСклад не ходит вовсе — всё из кэша сектора, — и пишет в базу до ответа
// телефону: это и есть «ноль потерянных данных».
// Скан вещи общий у раскладки сектора и у задания на перемещение: тело разбирает ручка, ядро одно.
// `task` помечает строку заданием, `only` — какой товар в нём ждут: чужой отбивается.
const spreadScan = async (req, res) => scanRow(JSON.parse((await readBody(req))?.toString() || '{}'), res);

async function scanRow(body, res) {
  const { src, dst, code, acc: pick, from, enter, qty, task = null, only } = body;
  if (!src || !dst || !code) return json(res, 400, { error: 'нужны сектор, ячейка и код' });
  const ctx = await spreadCtx(src);
  if (!ctx) return json(res, 404, { error: `сектора «${src}» на складе нет` });
  const raw = fromRuLayout(String(code));
  const ki = stripChz(raw);
  const gtin = gtinOf(ki);
  if (gtin && (ki.length !== 31 || !readableKi(ki))) return json(res, 400, { error: 'Код прочитался с ошибкой — отсканируй ещё раз' });
  const bar = pad14(gtin || raw);
  let byAcc = ctx.byBar.get(bar);
  if (byAcc === null) return json(res, 409, { error: 'Штрихкод относится к нескольким товарам МойСклада — нужна сверка справочника' });
  const stores = spreadStores();
  const accs = stores.map((s) => s.acc);
  const missingProfiles = new Set();
  for (const s of stores) {
    if (!byAcc?.has(s.acc)) missingProfiles.add(msRef(s.acc)?.profile ?? s.acc);
  }
  // В одном профиле МС (или когда выбранный склад уже в кэше сектора) лишний поход в МС не нужен.
  const needFetch = !byAcc || (missingProfiles.size > 0 && !(pick && byAcc.has(String(pick))) && !ctx.checkedBars?.has(bar));
  if (needFetch) {
    if (/^(https?:\/\/|t\.me\/)/i.test(raw)) return json(res, 400, { error: 'Сканирован QR-код со ссылкой, а не штрихкод товара или ЧЗ' });
    const fetchedByProfile = new Map();
    for (const s of stores) {
      const prof = msRef(s.acc)?.profile ?? s.acc;
      if (byAcc?.has(s.acc) || fetchedByProfile.has(prof)) continue;
      const found = await runMsAcc(s.acc, () => ms(`/entity/assortment?limit=2&expand=product&filter=${encodeURIComponent(barcodeFilter(gtin || raw))}`));
      const { rows } = found;
      if (!Array.isArray(rows) || rows.length > 1 || (found.meta?.size ?? rows.length) !== rows.length) {
        return json(res, 409, { error: 'Не подтверждён однозначный товар по штрихкоду — нужна сверка справочника' });
      }
      const r = rows[0];
      fetchedByProfile.set(prof, r ? {
        id: r.id, type: r.meta.type, name: r.name, article: r.article ?? '',
        barcodes: (r.barcodes ?? []).map((b) => Object.values(b)[0]),
        marked: (r.product?.trackingType ?? r.trackingType) ? (r.product?.trackingType ?? r.trackingType) !== 'NOT_TRACKED' : null,
        price: (r.salePrices ?? []).find((p) => p.priceType?.name === 'Цена продажи')?.value ?? 0,
      } : null);
    }
    const merged = new Map(byAcc ?? []);
    for (const s of stores) {
      if (merged.has(s.acc)) continue;
      const g = fetchedByProfile.get(msRef(s.acc)?.profile ?? s.acc);
      if (g) {
        merged.set(s.acc, g);
        ctx.goods.set(`${s.acc}:${g.id}`, g);
      }
    }
    ctx.checkedBars?.add(bar);
    if (merged.size) {
      ctx.byBar.set(bar, merged);
      byAcc = merged;
    }
  }
  if (!byAcc?.size) return json(res, 404, { error: `товара по коду ${gtin || raw} в МойСкладе нет` });
  const sampleGood = [...byAcc.values()][0];
  const expectedIdFor = (a) => (only && typeof only === 'object' ? only[a] : only);
  if (only && ![...byAcc].some(([a, g]) => g.id === expectedIdFor(a))) {
    return json(res, 400, { error: `${sampleGood.name}: это не тот товар, в задании другой` });
  }
  if (sampleGood.marked == null) return json(res, 409, { error: 'Маркировка товара неизвестна — проверьте справочник МойСклада' });
  // У маркируемой вещи принимается только код с этикетки: иначе на пачке одинаковых штрихкодов
  // повтор не отличить от следующей вещи, и количество разъедется молча.
  if (sampleGood.marked && !gtin) {
    return json(res, 400, { error: `${sampleGood.name}: вещь маркируемая — сканируй код с этикетки` });
  }
  const whose = pick ? { acc: String(pick) } : whoseGood(byAcc, ctx, accs);
  if (whose.ask) {
    return json(res, 409, {
      need: 'store',
      name: sampleGood.name,
      // Показываем оба числа: у вещи из другого сектора остаток сектора всегда ноль,
      // и выбирать человеку было бы не по чему.
      options: whose.ask.map((a) => {
        const gid = byAcc.get(a)?.id;
        return {
          acc: a, accName: accNameOf(a),
          stock: gid ? (ctx.stock.get(`${a}:${gid}`) ?? 0) : 0,
          total: gid ? (ctx.total.get(`${a}:${gid}`) ?? 0) : 0,
        };
      }),
    });
  }
  const acc = whose.acc ?? accId();
  const good = byAcc.get(acc);
  if (!good) return json(res, 404, { error: `товара «${sampleGood.name}» по коду ${gtin || raw} нет в МойСкладе склада «${accNameOf(acc) || acc}»` });
  if (only && good.id !== expectedIdFor(acc)) return json(res, 400, { error: `${good.name}: это не тот товар, в задании другой` });
  if (good.marked == null) return json(res, 409, { error: 'Маркировка товара неизвестна — проверьте справочник МойСклада' });
  if (good.marked && !gtin) return json(res, 400, { error: `${good.name}: вещь маркируемая — сканируй код с этикетки` });
  const store = stores.find((s) => s.acc === acc)?.store ?? '';
  // Вещь физически здесь, а по учёту в другой ячейке — это пересорт, и он частый: 48.8% товаров
  // числятся больше чем в одном месте. Сами такую вещь не переписываем: документ снял бы остаток
  // с полки, которую никто не проверял. Показываем, где она числится, и спрашиваем.
  let srcSlot = null;
  const d = await getDb();
  const sector = ctx.slots[0].name;
  // Смотрим сам учёт, а не признак из правила: когда человек отвечает на вопрос о складе,
  // правило уже не считается, и пересорт иначе терялся бы вместе с ним.
  // И учёт сектора расходуется сканами: 258 свитеров учтено — 259-й лежит на полке физически,
  // а уехать перемещением ему неоткуда. Раньше вопрос задавался только по «числится в секторе
  // вовсе», поэтому такая строка молча вставала в перемещение, а на кнопке отвечала «столько
  // не числится»: оприходовать её было нечем, снималась она только «×». Вычитаем отобранное
  // всей сменой и только то, что идёт из самого сектора: у пересорта свой источник и свой учёт.
  const stock = ctx.stock.get(`${acc}:${good.id}`) ?? 0;
  const taken0 = d.prepare(`select coalesce(sum(qty - sent), 0) n from spread
                            where src = ? and goodId = ? and acc = ? and extra = 0 and srcSlot is null`)
    .get(sector, good.id, acc).n;
  const inSector = stock - taken0 > 0;
  // Приход — это «вещь физически здесь, а учёт про неё не знает». Сам собой он выходит там,
  // где товар не числится нигде; а где числится в соседней ячейке, выбор между пересортом
  // и приходом делает человек: учёт соседней полки может быть верным, и тогда эта вещь —
  // неучтённый излишек, который списанием оттуда мы бы спрятали.
  // «Нигде не числится» смотрим по самому учёту выбранного склада, а не по признаку из правила:
  // после ответа человека про склад `whose` это уже `{ acc }`, и признак терялся бы вместе с ним —
  // вещь пошла бы в вопрос «откуда списывать» с заведомо пустым списком ячеек.
  const nowhere = !ctx.anywhere.get(good.id)?.has(acc);
  let asEnter = nowhere;
  if (!inSector && !nowhere) {
    // Сам сектор в списке «откуда» не показываем: спрашиваем ровно тогда, когда его учёт
    // кончился, и «Б-4 · 258 шт.» было бы неправдой — документ снова упёрся бы в тот же ноль.
    const places = (ctx.where.get(good.id) ?? [])
      .filter((p) => p.acc === acc && ![slotKey(dst), slotKey(sector)].includes(slotKey(p.slot)));
    if (!from && !enter) {
      return json(res, 409, {
        need: 'from', name: good.name, acc, accName: accNameOf(acc), stock, taken: taken0,
        options: places.map((p) => ({ slot: p.slot, stock: p.stock })),
      });
    }
    if (enter) asEnter = true;
    else {
      srcSlot = places.find((p) => slotKey(p.slot) === slotKey(from))?.slot ?? null;
      if (!srcSlot) return json(res, 400, { error: `в ячейке «${from}» этот товар не числится` });
    }
  }
  const now = Date.now();
  const me = meStore.getStore() ?? {};
  // Между внешним чтением и записью сосед мог добрать или закрыть задание.
  const taskTransaction = task !== null;
  let scanCommitted = false;
  if (taskTransaction) d.exec('BEGIN IMMEDIATE');
  try {
    if (taskTransaction) {
      const current = taskRow(d, task);
      if (!current) return json(res, 404, { error: 'задания нет' });
      if (current.closedAt) return json(res, 409, { error: 'Задание закрыто' });
      if (taskGoodId(current, acc) !== good.id || current.dst !== String(dst)) return json(res, 409, { error: 'Задание изменилось — обнови ленту' });
      const count = d.prepare('select coalesce(sum(qty), 0) n from spread where task = ?').get(task).n;
      const add = gtin ? 1 : Math.max(1, Number(qty) || 1);
      if (!Number.isSafeInteger(add)) return json(res, 400, { error: 'нужно целое количество' });
      if (count + add > current.qty) return json(res, 409, { error: `Задание набрано: ${count} из ${current.qty}` });
    }
    if (gtin) {
      const prev = d.prepare('select dst, who, at, sent from spread where ki = ? order by at desc limit 1').get(ki);
      const dup = dupCode(prev, sector);
      if (dup) {
        const when = new Date(prev.at);
        return json(res, 409, { error: dup === 'here'
          ? `Эта вещь уже разложена: ${prev.dst}, ${prev.who}, ${when.toLocaleTimeString('ru-RU', { timeStyle: 'short' })}`
          : `Эта вещь уже уехала в ${prev.dst} — ${when.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}, ${prev.who}.`
            + ` Перекладываешь дальше — открой «${prev.dst}».` });
      }
      d.prepare(`insert into spread (src, dst, acc, store, goodId, goodType, sku, name, marked, ki, scan,
                 qty, extra, srcSlot, login, who, at, task) values (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 1, ?, ?, ?, ?, ?, ?)`)
        .run(ctx.slots[0].name, String(dst), acc, store, good.id, good.type, good.barcodes[0] ?? '',
          good.name, ki, raw, asEnter ? 1 : 0, srcSlot, me.login ?? '', meName(), now, task);
    } else {
      // Немаркированное копится в одну строку на человека и ячейку: двое в секторе не затирают
      // друг друга, и видно, кто сколько положил.
      const add = Math.max(1, Number(qty) || 1);
      const cur = d.prepare(`select id from spread where src = ? and dst = ? and goodId = ? and acc = ?
                             and login = ? and ki is null and sent = 0
                             and coalesce(srcSlot, '') = ? and extra = ? and coalesce(task, 0) = ?`)
        .get(ctx.slots[0].name, String(dst), good.id, acc, me.login ?? '', srcSlot ?? '', asEnter ? 1 : 0, task ?? 0);
      if (cur) d.prepare('update spread set qty = qty + ?, at = ? where id = ?').run(add, now, cur.id);
      else {
        d.prepare(`insert into spread (src, dst, acc, store, goodId, goodType, sku, name, marked, qty,
                   extra, srcSlot, login, who, at, task) values (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`)
          .run(ctx.slots[0].name, String(dst), acc, store, good.id, good.type, good.barcodes[0] ?? '',
            good.name, add, asEnter ? 1 : 0, srcSlot, me.login ?? '', meName(), now, task);
      }
    }
    if (taskTransaction) d.exec('COMMIT');
    scanCommitted = true;
  } finally {
    if (taskTransaction && !scanCommitted) d.exec('ROLLBACK');
  }
  // Сколько этой вещи отобрано в секторе прямо сейчас: без излишков и без того, что уже уехало
  // документом, — иначе число рядом с учётом не сходится ни с чем.
  const taken = d.prepare(`select coalesce(sum(qty - sent), 0) n from spread
                           where src = ? and goodId = ? and acc = ? and extra = 0`)
    .get(ctx.slots[0].name, good.id, acc).n;
  json(res, 200, {
    name: good.name, marked: !!good.marked, acc, accName: accNameOf(acc), dst,
    taken, stock: ctx.stock.get(`${acc}:${good.id}`) ?? 0,
    ...(asEnter && { extra: true }),
    // «Нигде не числится» говорим отдельно: приход по решению человека — обычная работа,
    // а вещь, которой учёт не знает вовсе, стоит увидеть тому, кто с ней стоит.
    ...(nowhere && { nowhere: true }),
    ...(srcSlot && { srcSlot }),
  });
}

// Что уже разложено в секторе — и то, что телефон рисует на экране, и прогресс против учёта.
// Числа считаются в базе, а строк отдаётся последняя сотня: сектор на тысячу сканов иначе
// уезжал бы телефону целиком каждые пять секунд, и это на каждом телефоне смены.
const SPREAD_ROWS = 100;

async function spreadState(src) {
  const d = await getDb();
  const rows = d.prepare(`select id, dst, acc, goodId, name, sku, marked, qty, sent,
                    extra, srcSlot, who, login, at, docId from spread where src = ? and task is null
                    order by at desc limit ${SPREAD_ROWS}`).all(src);
  const sums = d.prepare(`select
      coalesce(sum(case when extra = 0 then qty - sent else 0 end), 0) wait,
      coalesce(sum(sent), 0) sent,
      coalesce(sum(case when extra = 1 then qty - sent else 0 end), 0) extra,
      count(*) total from spread where src = ? and task is null`).get(src);
  const byDstRows = d.prepare(`select dst, sum(qty) qty from spread where src = ? and task is null
                               group by dst order by dst`).all(src);
  return {
    rows: rows.map((r) => ({ ...r, accName: accNameOf(r.acc) })),
    byDst: byDstRows.sort((a, b) => a.dst.localeCompare(b.dst, 'ru', { numeric: true })),
    wait: sums.wait, sent: sums.sent, extra: sums.extra,
    total: sums.total, shown: rows.length,
  };
}

// Свой скан снимает сам: промах виден у стеллажа сразу, и бежать за старшим значит терять смену.
// Чужую строку — только старший: сосед разбирает тот же сектор с другой стороны стеллажа,
// и вправду ли она лишняя, можно узнать только спросив его. Сравнение по логину, как у замка
// полки: тёзки в разных учётках — разные люди. Строка без логина ничья — её снимает кто угодно.
export const mayUndo = (row, me) => !row.login || row.login === me.login || isLead(me.role);

// Снять ошибочный скан. Уехавшее не снимается: его правят в МойСкладе, а не у нас — иначе наша
// база разошлась бы с проведённым документом молча.
async function spreadUndo(req, res, id, at) {
  const d = await getDb();
  const row = d.prepare('select * from spread where id = ?').get(Number(id));
  if (!row) return json(res, 404, { error: 'строки нет' });
  // Телефон шлёт время строки вместе с id: SQLite отдаёт id удалённой строки следующей вставке,
  // и тап по списку, который на телефоне устарел, снял бы чужой свежий скан.
  if (at && Number(at) !== row.at) return json(res, 409, { error: 'Строка изменилась — обнови список' });
  if (!mayUndo(row, meStore.getStore() ?? {})) {
    return json(res, 403, { error: `Это скан ${row.who || 'соседа'}, снять может только старший` });
  }
  // Пока собираются документы, строки уже прочитаны и уезжают: снятие в этот момент
  // оставило бы «уехало» больше, чем «отобрано», а удалённая строка всё равно попала бы
  // в проведённое перемещение.
  const busy = d.prepare('select at from taking where job = ?').get(row.task ? `task:${row.task}` : `spread:${slotKey(row.src)}`);
  if (busy && Date.now() - busy.at < SPREAD_LOCK_TTL) {
    return json(res, 409, { error: 'Идёт сборка документов — подожди несколько секунд' });
  }
  if (pendingWarehouseRow(d, row.id)) return json(res, 409, { error: 'Исход документа этого скана требует сверки — снимать скан нельзя' });
  // Уехавшее не трогаем, а неуехавший остаток снять можно: у пачки часть могла уехать,
  // когда учёта в секторе хватило не на всё.
  if (row.qty - row.sent <= 0) return json(res, 409, { error: 'Уже уехало документом — править в МойСкладе' });
  if (row.qty - row.sent > 1 || row.sent) d.prepare('update spread set qty = qty - 1 where id = ?').run(row.id);
  else d.prepare('delete from spread where id = ?').run(row.id);
  json(res, 200, row.task ? await taskState(row.task) : await spreadState(row.src));
}

// Сколько из каждой строки можно увезти: ровно то, что числится в секторе на её складе.
// Недостающее НЕ добираем из соседних ячеек — это главный запрет всей раскладки. Донор нашёлся
// бы у 73% строк, и документ двигал бы остаток полок, которых никто не разбирал: там осталось бы
// физически десять при учётных восьми, а расхождение поехало бы по складу дальше.
export function spreadPlan(rows, stock, sector) {
  const left = new Map(stock);
  const out = [];
  for (const r of rows) {
    const need = r.qty - r.sent;
    if (need <= 0) continue;
    // Откуда берём: обычно сам сектор, а у вещи с пересортом — та ячейка, которую человек
    // подтвердил при скане. Остаток считается по ней же, иначе документ уйдёт в минус.
    const slot = r.srcSlot || (typeof sector === 'function' ? sector(r) : sector);
    const key = `${r.acc}:${slotKey(slot)}:${r.goodId}`;
    const can = Math.min(need, left.get(key) ?? 0);
    if (can > 0) left.set(key, (left.get(key) ?? 0) - can);
    out.push({ row: r, slot, move: can, short: need - can });
  }
  return out;
}

// Сколько по каждому ключу уже засчитано уехавшим. Вычитается из содержимого документа перед
// дописыванием: `sent` и есть «эти штуки в документе уже лежат», а всё, что в документе сверх
// него, — след оборванного нажатия, который дописывать второй раз нельзя.
// Без этой поправки повтор считал разницу против ВСЕГО документа, и доложенные за смену вещи
// глохли: строка на 3 шт. уехала, сборщик доложил ещё 2 — второе нажатие видело в документе 3,
// давало add = 0, ничего не отправляло, но помечало все 5 уехавшими. Две вещи пропадали.
export function spreadDone(rows, keyOf) {
  const out = new Map();
  for (const r of rows) {
    if (!(r.sent > 0)) continue;
    const k = keyOf(r);
    out.set(k, (out.get(k) ?? 0) + r.sent);
  }
  return out;
}

// Что в документе ещё не засчитано нашими отметками: из прочитанного документа вычитается
// уже уехавшее. Отрицательного не бывает — правку документа руками считаем за «лежит».
export const spreadLeft = (had, done) => new Map([...had]
  .map(([k, n]) => [k, Math.max(0, n - (done.get(k) ?? 0))]));

// Что дописать в уже созданный документ: из каждой позиции вычитается то, что в нём уже лежит.
// Ключ — товар и пара ячеек, ровно как в самой позиции перемещения. Без этого повтор после
// обрыва отправил бы весь список заново, и проведённое перемещение задвоилось бы.
export function spreadDiff(positions, had) {
  const left = new Map(had);
  const out = [];
  for (const p of positions) {
    const k = `${p.row.goodId}|${slotKey(p.row.from)}|${slotKey(p.row.to)}`;
    const already = left.get(k) ?? 0;
    const add = Math.max(0, p.quantity - already);
    left.set(k, Math.max(0, already - p.quantity));
    if (add > 0) out.push({ ...p.body, quantity: add });
  }
  return out;
}

// Замок на сектор, а не на кабинет: сектор общий на два склада, и два старших разных кабинетов
// иначе прошли бы внутрь одновременно и завели по паре документов каждый.
const SPREAD_LOCK_TTL = 5 * 60_000;

const warehousePlanPath = plan => plan.create ? `/entity/${plan.type}` : `/entity/${plan.type}/${plan.documentId}/positions`;
const isWarehousePlanRejected = plan => plan.next === 0 && warehouseEnabled()
  && isWarehouseIntentRejected(warehousePlanPath(plan), `${plan.id}:0`);
const warehouseScanStamp = (d, jobKey) => JSON.stringify(
  jobKey.startsWith('task:')
    ? d.prepare('select id, acc, dst, qty, sent, extra, srcSlot from spread where task = ? and sent < qty order by id').all(Number(jobKey.slice(5)))
    : d.prepare('select id, acc, src, dst, qty, sent, extra, srcSlot from spread where task is null and sent < qty order by id').all()
        .filter((r) => `spread:${slotKey(r.src)}` === jobKey)
        .map(({ src, ...rest }) => rest),
);
function pendingWarehouseRow(d, id) {
  for (const row of d.prepare('select key, plan from warehouse_pending').all()) {
    const plan = JSON.parse(row.plan);
    if (!plan.credits.some(credit => credit.id === id)) continue;
    if (isWarehousePlanRejected(plan)) {
      d.prepare('delete from warehouse_pending where key = ?').run(row.key);
      continue;
    }
    return true;
  }
  return false;
}

async function checkLegacyWarehouseRows(prefix, gone, ownCode = '', { forceLegacy = false } = {}) {
  await reconcileLegacyWarehouseOperations(prefix, { ownCode });
  await reconcileLegacyWarehouseOperations(`warehouse:v2:${prefix}`, { ownCode });
  const keyOf = (id, from, to) => `${id}|${slotKey(from)}|${slotKey(to)}`;
  const signature = (map) => JSON.stringify([...map].sort(([a], [b]) => a.localeCompare(b)));
  const goodTotals = (rows, extractId, extractQty) => {
    const m = new Map();
    for (const r of rows ?? []) {
      const id = extractId(r);
      const qty = Number(extractQty(r) ?? 0);
      if (id && qty > 0) m.set(id, (m.get(id) ?? 0) + qty);
    }
    return m;
  };
  for (const legacy of legacyWarehouseDocuments(prefix)) {
    const goneForDoc = gone.filter((row) => row.docId === legacy.id);
    const credited = new Map();
    for (const row of goneForDoc) {
      const key = keyOf(row.goodId, legacy.type === 'move' ? row.srcSlot || row.src : '', row.dst);
      credited.set(key, (credited.get(key) ?? 0) + row.sent);
    }
    // Уже полностью зачтённое историческое перемещение в fbs.db не блокирует сектор,
    // даже если позже сам документ поправили руками или удалили в МойСкладе.
    if (legacy.type === 'move' && goneForDoc.length) {
      const plannedGoods = goodTotals(
        legacy.body?.positions,
        (p) => p.assortment?.id ?? p.assortment?.meta?.href?.split('?')[0].split('/').at(-1),
        (p) => p.quantity,
      );
      const creditedGoods = goodTotals(goneForDoc, (r) => r.goodId, (r) => r.sent);
      if ([...plannedGoods].every(([id, q]) => (creditedGoods.get(id) ?? 0) >= q)) continue;
    }
    const creditedSig = signature(credited);
    const cacheKey = `${legacy.type}:${legacy.id}:${creditedSig}`;
    const cached = verifiedLegacyDocs.get(cacheKey);
    if (cached && Date.now() - cached.at < (cached.forced ? 3600_000 : 5 * 60_000)) continue;
    const found = await ms(`/entity/${legacy.type}?limit=2&filter=${encodeURIComponent(`id=${legacy.id}`)}`);
    if (!Array.isArray(found?.rows) || found.rows.length > 1 || Number(found.meta?.size ?? found.rows.length) !== found.rows.length
      || (found.rows[0] && (found.rows[0].id !== legacy.id || typeof found.rows[0].applicable !== 'boolean'))) {
      throw Object.assign(new Error('Не подтверждено состояние прежнего складского документа — нужна сверка'), { status: 409 });
    }
    const currentDoc = found.rows[0];
    const docLabel = currentDoc?.name || legacy.body?.name || legacy.id;
    if (!currentDoc) {
      if (legacy.type === 'enter' || forceLegacy) {
        if (forceLegacy) setCached(verifiedLegacyDocs, cacheKey, { at: Date.now(), forced: true }, 500);
        continue;
      }
      throw Object.assign(new Error(`Прежний складской документ «${docLabel}» удалён в МойСкладе — продолжить формирование?`), {
        status: 409, canForce: true, docName: docLabel,
      });
    }
    const rows = await documentRows(legacy.type, legacy.id, 'assortment,sourceSlot,targetSlot,slot');
    const actual = new Map();
    for (const p of rows) {
      const id = p.assortment?.id ?? p.assortment?.meta?.href?.split('/').at(-1);
      const key = keyOf(id, legacy.type === 'move' ? p.sourceSlot?.name : '', legacy.type === 'move' ? p.targetSlot?.name : p.slot?.name);
      actual.set(key, (actual.get(key) ?? 0) + Number(p.quantity));
    }
    if (legacy.type === 'enter') {
      if ([...actual].some(([key, qty]) => qty > (credited.get(key) ?? 0))) {
        if (forceLegacy) {
          console.warn(`принудительно пропущено расхождение черновика прихода «${docLabel}»`);
          setCached(verifiedLegacyDocs, cacheKey, { at: Date.now(), forced: true }, 500);
          continue;
        }
        throw Object.assign(new Error(`Прежний складской документ «${docLabel}» не совпадает с зачтёнными сканами — нужна сверка`), {
          status: 409, canForce: true, docName: docLabel,
        });
      }
      await verifyWarehouseDocument('enter', legacy.id, { ...legacy.body, applicable: currentDoc.applicable, positions: rows });
    } else {
      if (signature(actual) !== creditedSig) {
        if (forceLegacy) {
          console.warn(`принудительно пропущено расхождение перемещения «${docLabel}»`);
          setCached(verifiedLegacyDocs, cacheKey, { at: Date.now(), forced: true }, 500);
          continue;
        }
        throw Object.assign(new Error(`Прежний складской документ «${docLabel}» не совпадает с зачтёнными сканами — нужна сверка`), {
          status: 409, canForce: true, docName: docLabel,
        });
      }
      await verifyWarehouseDocument(legacy.type, legacy.id, { ...legacy.body, positions: rows });
    }
    if (currentDoc.applicable === true) setCached(verifiedLegacyDocs, cacheKey, { at: Date.now() }, 500);
  }
}

async function prepareWarehouseRows(d, { key, job, type, code, body, positions, acc, credits }) {
  const found = await ms(`/entity/${type}?limit=2&filter=externalCode=${encodeURIComponent(code)}`);
  if (!Array.isArray(found.rows) || found.rows.length > 1 || (found.meta?.size ?? found.rows.length) !== found.rows.length) {
    throw Object.assign(new Error('Складской документ неоднозначен — нужна сверка'), { status: 409 });
  }
  const existing = found.rows[0];
  const before = existing ? await documentRows(type, existing.id) : [];
  if (existing) await verifyWarehouseDocument(type, existing.id, { ...body, positions: before });
  const chunks = [];
  for (let i = 0; i < positions.length; i += 1000) chunks.push(positions.slice(i, i + 1000));
  const plan = { id: randomBytes(16).toString('hex'), epoch: newOrderActivation().activationId, key, job, type, code, acc,
    documentId: existing?.id ?? null, name: existing?.name ?? body.name, added: !!existing,
    next: 0, create: !existing, chunks, body, expected: { ...body, positions: [...before, ...positions] }, credits,
    scanStamp: warehouseScanStamp(d, job) };
  d.prepare('insert into warehouse_pending values(?,?)').run(key, JSON.stringify(plan));
  return plan;
}

async function finishWarehouseRows(d, plan) {
  if (plan.epoch !== newOrderActivation().activationId) throw Object.assign(new Error('Складское намерение относится к прежнему допуску — нужна сверка'), { status: 423 });
  // Дата, состав и номер каждого POST фиксируются до записи и переживают перезапуск.
  for (; plan.next < plan.chunks.length;) {
    const create = plan.create && plan.next === 0;
    const path = create ? `/entity/${plan.type}` : `/entity/${plan.type}/${plan.documentId}/positions`;
    const body = create ? { ...plan.body, positions: plan.chunks[plan.next] } : plan.chunks[plan.next];
    const result = await withWarehouseWriteIntent(`${plan.id}:${plan.next}`, () => ms(path, body));
    if (create) plan.documentId = result.id;
    plan.next++;
    d.prepare('update warehouse_pending set plan = ? where key = ?').run(JSON.stringify(plan), plan.key);
  }
  await verifyWarehouseDocument(plan.type, plan.documentId, plan.expected);
  d.exec('begin immediate');
  try {
    const credit = d.prepare('update spread set sent = sent + ?, docId = ?, docAt = ? where id = ? and sent = ? and qty >= sent + ?');
    for (const row of plan.credits) {
      if (credit.run(row.quantity, plan.documentId, Date.now(), row.id, row.beforeSent, row.quantity).changes !== 1) {
        throw new Error('Сканы сохранённой складской операции изменились — нужна сверка');
      }
    }
    d.prepare('delete from warehouse_pending where key = ?').run(plan.key);
    d.exec('commit');
  } catch (e) { d.exec('rollback'); throw e; }
  return { id: plan.documentId, name: plan.name, accName: accNameOf(plan.acc),
    qty: plan.chunks.flat().reduce((sum, row) => sum + row.quantity, 0), goods: plan.credits.length,
    added: plan.added, ...(plan.type === 'enter' && { enter: true }) };
}

// Излишек раскладки уезжает оприходованием — тем же документом, каким склад заводит его руками
// (255 таких с проектом «Несоответствие остатков», разведано 27.08.2026): юрлицо «ООО «Склад-Демо»»,
// себестоимость в позиции, ячейка прямо в ней. Черновиком, как и списание недостачи: приход
// задирает боевой остаток, а вещь могла просто лежать в соседней ячейке — завышенный остаток
// это продажа того, чего нет, и смотрит на документ человек.
// Плана по остатку здесь нет вовсе: приход остаток создаёт, а не расходует, поэтому и «не хватило»
// не бывает — недовезённым приход бывает только там, где целевой ячейки на складе нет.
async function enterDocs(d, name, all, short, stamp, { forceLegacy = false } = {}) {
  const rows = d.prepare('select * from spread where src = ? and task is null and extra = 1 and sent < qty order by id')
    .all(name);
  if (!rows.length) return [];
  // Всё уже уехавшее по этому сектору — на поправку к содержимому документа.
  const gone = d.prepare('select * from spread where src = ? and task is null and extra = 1 and sent > 0').all(name);
  const docs = [];
  for (const [acc, part] of byStore(rows, accId())) {
    const ref = msRef(acc);
    if (!ref) throw new Error(`кабинет ${acc}: склад МойСклада не задан`);
    const doc = await runMsAcc(acc, async () => {
      const whoRes = await docWhoFor(acc, 'enter', meName());
      if (whoRes.required && !whoRes.attr) {
        throw Object.assign(new Error(`имени «${meName()}» нет в справочнике сотрудников МойСклада — документ не сохранится`), { status: 400 });
      }
      const owner = await msOwner();
      const goods = await goodsByIds([...new Set(part.map((r) => r.goodId))], acc);
      const positions = [];
      for (const r of part) {
        const dst = all.find((x) => x.acc === acc && slotKey(x.name) === slotKey(r.dst));
        if (!dst) { short.push({ name: r.name, accName: accNameOf(acc), qty: r.qty - r.sent, noSlot: r.dst }); continue; }
        positions.push({
          body: {
            assortment: msMeta(`${r.goodType}/${r.goodId}`),
            quantity: r.qty - r.sent,
            price: goods.get(r.goodId)?.buy ?? 0,
            slot: msMeta(`store/${dst.store}/slots/${dst.id}`),
          },
          quantity: r.qty - r.sent,
          // Ключ строки для дописывания: у прихода одна ячейка вместо пары, поэтому «откуда»
          // пустое — так же читает его и spreadDiff.
          row: { id: r.id, goodId: r.goodId, from: '', to: dst.name, beforeSent: r.sent },
          store: dst.store,
        });
      }
      if (!positions.length) return null;
      await lockTouch(`spread:${slotKey(name)}`);
      if (newOrdersEnabled()) {
        const code = `warehouse:v2:spread:enter:${slotKey(name)}:${acc}:${stamp.toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' })}`;
        await checkLegacyWarehouseRows(`spread:enter:${slotKey(name)}:${acc}:`, gone.filter(row => row.acc === acc), code, { forceLegacy });
        const plan = await prepareWarehouseRows(d, {
          key: `spread:${slotKey(name)}:enter:${acc}`, job: `spread:${slotKey(name)}`, type: 'enter', code, acc,
          credits: positions.map(p => ({ id: p.row.id, quantity: p.quantity, beforeSent: p.row.beforeSent })),
          positions: positions.map(p => p.body),
          body: {
            name: docName(`оприходование ${name}`, accNameOf(acc), stamp),
            externalCode: code,
            moment: msTime(Date.now()),
            applicable: false,
            organization: msMeta(`organization/${ref.orgLoss}`),
            store: msMeta(`store/${positions[0].store}`),
            project: msMeta(`project/${ref.projectLoss}`),
            owner,
            ...(whoRes.attr ? { attributes: [whoRes.attr] } : {}),
          },
        });
        const finished = await finishWarehouseRows(d, plan);
        console.log(`оприходование «${name}» (${accNameOf(acc)}): ${finished.qty} шт., ${positions.length} строк — ${meLogin()}`);
        return finished;
      }
      const code = `spread:enter:${slotKey(name)}:${acc}:${stamp.toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' })}`;
      const found = (await ms(`/entity/enter?limit=1&filter=externalCode=${encodeURIComponent(code)}`)).rows?.[0];
      const had = new Map();
      if (found) {
        for (const q of await documentRows('enter', found.id, 'assortment,slot')) {
            const k = `${q.assortment?.id}||${slotKey(q.slot?.name)}`;
            had.set(k, (had.get(k) ?? 0) + q.quantity);
        }
      }
      const done = spreadDone(gone.filter((r) => r.acc === acc), (r) => `${r.goodId}||${slotKey(r.dst)}`);
      const body = spreadDiff(positions, spreadLeft(had, done));
      let created = found;
      if (created) {
        for (let i = 0; i < body.length; i += 1000) await ms(`/entity/enter/${created.id}/positions`, body.slice(i, i + 1000));
      } else {
        created = await ms('/entity/enter', {
          name: docName(`оприходование ${name}`, accNameOf(acc), stamp),
          externalCode: code,
          moment: msTime(Date.now()),
          applicable: false,
          organization: msMeta(`organization/${ref.orgLoss}`),
          store: msMeta(`store/${positions[0].store}`),
          project: msMeta(`project/${ref.projectLoss}`),
          owner,
          ...(whoRes.attr ? { attributes: [whoRes.attr] } : {}),
          positions: body.slice(0, 1000),
        });
        for (let i = 1000; i < body.length; i += 1000) await ms(`/entity/enter/${created.id}/positions`, body.slice(i, i + 1000));
      }
      const mark = d.prepare(`update spread set sent = sent + ?, docId = ?, docAt = ?
                              where id = ? and qty - sent >= ?`);
      for (const p of positions) mark.run(p.quantity, created.id, Date.now(), p.row.id, p.quantity);
      const qty = body.reduce((a, b) => a + b.quantity, 0);
      console.log(`оприходование «${name}» (${accNameOf(acc)}): ${qty} шт., ${positions.length} строк, документ ${created.name ?? created.id} — ${meLogin()}`);
      return { id: created.id, name: created.name ?? code, accName: accNameOf(acc), qty, goods: positions.length, added: !!found, enter: true };
    });
    if (doc) docs.push(doc);
  }
  return docs;
}

// Недовезённое перемещением — это вещь, которой не хватило учёта: она лежит на полке физически,
// а числится её меньше. Перемещением ей не уехать никогда, и до этой кнопки строка была тупиком —
// её оставалось снять «×» и забыть. Помечаем такие строки приходом, тем же признаком, что ставит
// сам скан, и дальше они уезжают обычной кнопкой «Сформировать документы».
// Решает человек, а не сервер: приход и черновиком задирает остаток, когда его проведут,
// а лишний скан у стеллажа — обычное дело, и уходить в документ молча он не должен.
async function spreadEnter(req, res) {
  const { src } = JSON.parse((await readBody(req))?.toString() || '{}');
  const ctx = await spreadCtx(src, true);
  if (!ctx) return json(res, 404, { error: `сектора «${src}» на складе нет` });
  const name = ctx.slots[0].name;
  // Тот же замок, что у сборки документов: пока строки читаются и уезжают, менять им признак
  // нельзя — половина уехала бы перемещением, а половина приходом.
  const sec = await lockOn(`spread:${slotKey(name)}`, SPREAD_LOCK_TTL);
  if (sec) return json(res, 409, { error: `Документы уже собираются — идёт ${sec} с`, sec });
  try {
    const d = await getDb();
    const rows = d.prepare('select * from spread where src = ? and task is null and extra = 0 and sent < qty order by id')
      .all(name);
    if (rows.some(row => pendingWarehouseRow(d, row.id))) return json(res, 409, { error: 'Есть незавершённый документ — сначала повтори его сверку' });
    const byPlace = new Map();
    for (const [goodId, places] of ctx.where) {
      for (const p of places) byPlace.set(`${p.acc}:${slotKey(p.slot)}:${goodId}`, p.stock);
    }
    let marked = 0;
    // План считаем ровно тот же, что и кнопка документов: приходом становится только то,
    // на что учёта не хватило, — остальное уедет перемещением, как и должно.
    for (const p of spreadPlan(rows, byPlace, name)) {
      if (p.short <= 0) continue;
      marked += p.short;
      // Строка не уехала целиком — меняем признак на месте. У пачки немаркированного не уехала
      // часть: её отрезаем отдельной строкой. У маркированной qty всегда 1, поэтому копия
      // с тем же `ki` не заводится никогда — она упёрлась бы в `spread_ki`.
      if (p.short >= p.row.qty - p.row.sent) {
        d.prepare('update spread set extra = 1, srcSlot = null where id = ?').run(p.row.id);
      } else {
        d.prepare('update spread set qty = qty - ? where id = ?').run(p.short, p.row.id);
        d.prepare(`insert into spread (src, dst, acc, store, goodId, goodType, sku, name, marked,
                   qty, extra, login, who, at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`)
          .run(p.row.src, p.row.dst, p.row.acc, p.row.store, p.row.goodId, p.row.goodType,
            p.row.sku, p.row.name, p.row.marked, p.short, p.row.login, p.row.who, Date.now());
      }
    }
    if (!marked) return json(res, 400, { error: 'приходовать нечего: всё отобранное числится в секторе' });
    console.log(`раскладка «${name}»: ${marked} шт. помечено приходом — ${meLogin()}`);
    json(res, 200, { marked, ...await spreadState(name) });
  } finally {
    await lockOff(`spread:${slotKey(name)}`);
  }
}

// Секторов за смену разбирают несколько, и документы старший собирал по одному: открыть
// сектор, нажать, сменить сектор. Флаг `all` берёт секторы из самой базы, а не с экрана:
// разложить сектор мог сосед с другого телефона, и его работа обязана уехать тем же нажатием.
async function spreadMove(req, res) {
  const { src, all: every, forceLegacy = false } = JSON.parse((await readBody(req))?.toString() || '{}');
  const d = await getDb();
  const srcs = every
    ? d.prepare('select distinct src from spread where sent < qty and task is null order by src').all().map((r) => r.src)
    : [src];
  if (!srcs.length) return json(res, 400, { error: 'нечего перекладывать: всё уже уехало' });
  if (!every) {
    const one = await moveSector(srcs[0], null, d, { forceLegacy: !!forceLegacy });
    return json(res, one.status, one.body);
  }
  // Само нажатие пишется в лог отдельной строкой: документы логируются по одному, и по ним
  // не видно, что за заход это был и какие секторы в него вошли.
  console.log(`раскладка: сбор по всем секторам (${srcs.length}): ${srcs.join(', ')} — ${meLogin()}`);
  // Упавший сектор не отменяет остальные — его беда называется своей строкой, а вещи прочих
  // секторов уезжают. Ловим и брошенное: 429 или обрыв на одном секторе иначе уносил бы весь
  // заход, включая те секторы, до которых очередь ещё не дошла. Подряд, а не разом: у МойСклада
  // лимит на параллельные запросы.
  const secs = [];
  for (const name of srcs) {
    let r;
    try {
      r = await moveSector(name, null, d, { forceLegacy: !!forceLegacy });
    } catch (e) {
      r = { status: e.status ?? 502, body: { error: e.message, ...(e.canForce && { canForce: true, docName: e.docName }) } };
    }
    if (r.status !== 200) console.error(`раскладка «${name}»: не собралась — ${r.body.error}`);
    secs.push(r.status === 200
      ? { src: name, qty: r.body.qty, entered: r.body.entered, docs: r.body.docs, enters: r.body.enters, short: r.body.short }
      : { src: name, error: r.body.error, ...(r.body.canForce && { canForce: true, docName: r.body.docName }) });
  }
  const lost = secs.reduce((a, x) => a + (x.short ?? []).reduce((b, y) => b + y.qty, 0), 0);
  console.log(`раскладка: собрано по ${secs.filter((x) => !x.error).length} секторам из ${srcs.length}: `
    + `${secs.reduce((a, x) => a + (x.qty ?? 0), 0)} шт. перемещением, `
    + `${secs.reduce((a, x) => a + (x.entered ?? 0), 0)} шт. приходом`
    + `${lost ? `, не уехало ${lost} шт.` : ''} — ${meLogin()}`);
  json(res, 200, {
    secs,
    docs: secs.flatMap((s) => s.docs ?? []),
    qty: secs.reduce((a, s) => a + (s.qty ?? 0), 0),
    enters: secs.flatMap((s) => s.enters ?? []),
    entered: secs.reduce((a, s) => a + (s.entered ?? 0), 0),
    short: secs.flatMap((s) => s.short ?? []),
  });
}

// Один сектор: то же, что кнопка делала всегда. Ответ отдаётся объектом, а не в res, — из него
// же складывается сводка по всем секторам. Сама сборка документов общая с заданием
// на перемещение (`moveRows`): сектор отличается ключом, откуда берутся строки и приходом.
async function moveSector(src, who, d, { forceLegacy = false } = {}) {
  const ctx = await spreadCtx(src, true);
  if (!ctx) return { status: 404, body: { error: `сектора «${src}» на складе нет` } };
  const name = ctx.slots[0].name;
  const all = await slotsAll();
  // Остаток по ячейкам: ключ «склад + ячейка + товар». Из него же считается, сколько
  // вещей реально можно увезти и с сектора, и с ячейки, подтверждённой при пересорте.
  const byPlace = new Map();
  for (const [goodId, places] of ctx.where) {
    for (const p of places) byPlace.set(`${p.acc}:${slotKey(p.slot)}:${goodId}`, p.stock);
  }
  return moveRows({
    key: `spread:${slotKey(name)}`,
    label: `раскладка «${name}»`,
    title: `раскладка ${name}`,
    readRows: () => ({
      rows: d.prepare('select * from spread where src = ? and task is null and extra = 0 and sent < qty order by id').all(name),
      // Излишек тоже требует документа, даже когда перемещать уже нечего.
      waitEnter: d.prepare('select count(*) n from spread where src = ? and task is null and extra = 1 and sent < qty').get(name).n,
      gone: d.prepare('select * from spread where src = ? and task is null and extra = 0 and sent > 0').all(name),
    }),
    all, byPlace, goods: ctx.goods,
    sectorOf: () => name,
    // Сектор заведён не на каждом складе, а строки на него уже насканированы: молча
    // потерять их нельзя — называем числом, как и всё остальное недовезённое.
    storeOf: (acc) => all.find((s) => s.acc === acc && slotKey(s.name) === slotKey(name))?.store,
    noStore: name,
    // Приход собирается последним: перемещение проведённое и важнее, и упавший на приходе
    // запрос не должен оставлять разложенное неуехавшим.
    enters: (short, stamp) => enterDocs(d, name, all, short, stamp, { forceLegacy }),
    state: () => spreadState(name),
  }, who, d, { forceLegacy });
}

// Перемещение по строкам `spread`: по документу на затронутый склад, позиция несёт свою пару
// «откуда/куда». `job` говорит, чьи это строки: ключ замка и документа, откуда считать
// «сектор» строки, склад по кабинету и что вернуть телефону.
async function moveRows(job, _who, d, { forceLegacy = false } = {}) {
  const sec = await lockOn(job.key, SPREAD_LOCK_TTL);
  if (sec) return { status: 409, body: { error: `Документы уже собираются — идёт ${sec} с`, sec } };
  try {
    const { all, byPlace } = job;
    const recovering = d.prepare("select key, plan from warehouse_pending where json_extract(plan, '$.job') = ? order by key").all(job.key);
    if (recovering.length) {
      const plans = recovering.map(row => ({ rowKey: row.key, plan: JSON.parse(row.plan) }));
      const currentStamp = warehouseScanStamp(d, job.key);
      if (plans.every(p => isWarehousePlanRejected(p.plan)) && plans.some(p => p.plan.scanStamp !== currentStamp)) {
        for (const p of plans) d.prepare('delete from warehouse_pending where key = ?').run(p.rowKey);
      } else {
        const recovered = [];
        for (const p of plans) recovered.push(await runMsAcc(p.plan.acc, () => finishWarehouseRows(d, p.plan)));
        const docs = recovered.filter(doc => !doc.enter), enters = recovered.filter(doc => doc.enter);
        return { status: 200, body: { docs, enters, short: [],
          qty: docs.reduce((n, doc) => n + doc.qty, 0), entered: enters.reduce((n, doc) => n + doc.qty, 0),
          ...await job.state() } };
      }
    }
    // Справочники могли загружаться, пока сосед уже записал документ и зачёл эти сканы.
    const { rows, gone, waitEnter } = job.readRows();
    if (!rows.length && !waitEnter) return { status: 400, body: { error: 'нечего перекладывать: всё уже уехало' } };
    const stamp = new Date();
    const docs = [];
    const short = [];
    for (const [acc, part] of byStore(rows, accId())) {
      const ref = msRef(acc);
      if (!ref) throw new Error(`кабинет ${acc}: склад МойСклада не задан`);
      const store = job.storeOf(acc);
      if (!store) {
        for (const r of part) short.push({ name: r.name, accName: accNameOf(acc), qty: r.qty - r.sent, noSlot: job.noStore });
        continue;
      }
      const plan = spreadPlan(part, byPlace, job.sectorOf);
      const step = await runMsAcc(acc, async () => {
        const whoRes = await docWhoFor(acc, 'move', meName());
        if (whoRes.required && !whoRes.attr) {
          return { status: 400, body: { error: `имени «${meName()}» нет в справочнике сотрудников МойСклада — документ не сохранится` } };
        }
        const owner = await msOwner();
        const missing = plan.filter((p) => p.move > 0).map((p) => p.row.goodId)
          .filter((id) => !job.goods.has(`${acc}:${id}`) && !job.goods.has(id));
        const goods = missing.length ? await goodsByIds([...new Set(missing)], acc) : new Map();
        const positions = [];
        for (const p of plan) {
          if (p.short > 0) short.push({ name: p.row.name, accName: accNameOf(acc), qty: p.short, slot: p.slot });
          if (p.move <= 0) continue;
          const dst = all.find((s) => s.acc === acc && slotKey(s.name) === slotKey(p.row.dst));
          const from = all.find((s) => s.acc === acc && slotKey(s.name) === slotKey(p.slot));
          if (!dst || !from) { short.push({ name: p.row.name, accName: accNameOf(acc), qty: p.move, noSlot: dst ? p.slot : p.row.dst }); continue; }
          const g = job.goods.get(`${acc}:${p.row.goodId}`) ?? job.goods.get(p.row.goodId) ?? goods.get(p.row.goodId);
          positions.push({
            body: {
              assortment: msMeta(`${p.row.goodType}/${p.row.goodId}`),
              quantity: p.move,
              price: g?.price ?? 0,
              sourceSlot: msMeta(`store/${store}/slots/${from.id}`),
              targetSlot: msMeta(`store/${store}/slots/${dst.id}`),
            },
            quantity: p.move,
            row: { id: p.row.id, goodId: p.row.goodId, from: from.name, to: dst.name, beforeSent: p.row.sent },
          });
        }
        if (!positions.length) return null;
        await lockTouch(job.key);
        if (newOrdersEnabled()) {
          const code = `warehouse:v2:${job.key}:${acc}:${stamp.toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' })}`;
          await checkLegacyWarehouseRows(`${job.key}:${acc}:`, gone.filter(row => row.acc === acc), code, { forceLegacy });
          const writePlan = await prepareWarehouseRows(d, {
            key: `${job.key}:move:${acc}`, job: job.key, type: 'move', code, acc,
            credits: positions.map(p => ({ id: p.row.id, quantity: p.quantity, beforeSent: p.row.beforeSent })),
            positions: positions.map(p => p.body),
            body: {
              name: docName(job.title, accNameOf(acc), stamp),
              externalCode: code,
              moment: msTime(Date.now()),
              applicable: true,
              organization: msMeta(`organization/${ref.orgLoss}`),
              sourceStore: msMeta(`store/${store}`),
              targetStore: msMeta(`store/${store}`),
              owner,
              ...(whoRes.attr ? { attributes: [whoRes.attr] } : {}),
            },
          });
          const doc = await finishWarehouseRows(d, writePlan);
          console.log(`${job.label} (${accNameOf(acc)}): ${doc.qty} шт., ${positions.length} строк — ${meLogin()}`);
          return { doc };
        }
        const code = `${job.key}:${acc}:${stamp.toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' })}`;
        const found = (await ms(`/entity/move?limit=1&filter=externalCode=${encodeURIComponent(code)}`)).rows?.[0];
        const had = new Map();
        if (found) {
          for (const q of await documentRows('move', found.id, 'assortment,sourceSlot,targetSlot')) {
              const k = `${q.assortment?.id}|${slotKey(q.sourceSlot?.name)}|${slotKey(q.targetSlot?.name)}`;
              had.set(k, (had.get(k) ?? 0) + q.quantity);
          }
        }
        const done = spreadDone(gone.filter((r) => r.acc === acc),
          (r) => `${r.goodId}|${slotKey(r.srcSlot || job.sectorOf(r))}|${slotKey(r.dst)}`);
        const body = spreadDiff(positions, spreadLeft(had, done));
        let doc = found;
        if (doc) {
          for (let i = 0; i < body.length; i += 1000) await ms(`/entity/move/${doc.id}/positions`, body.slice(i, i + 1000));
        } else {
          doc = await ms('/entity/move', {
            name: docName(job.title, accNameOf(acc), stamp),
            externalCode: code,
            moment: msTime(Date.now()),
            applicable: true,
            organization: msMeta(`organization/${ref.orgLoss}`),
            sourceStore: msMeta(`store/${store}`),
            targetStore: msMeta(`store/${store}`),
            owner,
            ...(whoRes.attr ? { attributes: [whoRes.attr] } : {}),
            positions: body.slice(0, 1000),
          });
          if (!body.length) return null;
          for (let i = 1000; i < body.length; i += 1000) await ms(`/entity/move/${doc.id}/positions`, body.slice(i, i + 1000));
        }
        const mark = d.prepare(`update spread set sent = sent + ?, docId = ?, docAt = ?
                                where id = ? and qty - sent >= ?`);
        for (const p of positions) mark.run(p.quantity, doc.id, Date.now(), p.row.id, p.quantity);
        const qty = body.reduce((a, b) => a + b.quantity, 0);
        console.log(`${job.label} (${accNameOf(acc)}): ${qty} шт., ${positions.length} строк, документ ${doc.name ?? doc.id} — ${meLogin()}`);
        return { doc: { id: doc.id, name: doc.name ?? code, accName: accNameOf(acc), qty, goods: positions.length, added: !!found } };
      });
      if (step?.status) return step;
      if (step?.doc) docs.push(step.doc);
    }
    const enters = await job.enters(short, stamp);
    return { status: 200, body: {
      docs, qty: docs.reduce((a, x) => a + x.qty, 0),
      enters, entered: enters.reduce((a, x) => a + x.qty, 0),
      short, ...await job.state(),
    } };
  } catch (e) {
    if (e.canForce) return { status: e.status ?? 409, body: { error: e.message, canForce: true, docName: e.docName } };
    throw e;
  } finally {
    await lockOff(job.key);
  }
}

// ── Задание на перемещение ────────────────────────────────────────────────────────────────
// Один товар со всех ячеек, где он числится, в одну — работой всей смены, по образцу поставки:
// лента ячеек с остатком, полку берут замком, сканы общие, документы собирает старший.
// Своего хранилища сканов нет — они лежат в `spread` с меткой `task`, и вся защита раскладки
// (код ЧЗ у маркированного, учёт ячейки, повтор кода) достаётся заданию даром.
const TASK_TTL = 60_000;
const taskCache = new Map(); // id → { at, cells }

const taskRow = (d, id) => d.prepare('select * from mv_task where id = ?').get(Number(id));
const taskGoodsMap = (t) => { try { return t?.goods_json ? JSON.parse(t.goods_json) : null; } catch { return null; } };
const taskGoodId = (t, acc) => taskGoodsMap(t)?.[acc]?.id ?? t.goodId;

// Где товар числится, по обоим складам: это и есть лента задания, ячейка = полка. Самые полные
// первыми, как их подбирает отгрузка. Приёмник в источники не попадает.
async function taskCells(t, fresh) {
  const hit = taskCache.get(t.id);
  if (!fresh && hit && Date.now() - hit.at < TASK_TTL) return hit.cells;
  const byId = new Map((await slotsAll()).map((s) => [s.id, s.name]));
  const rows = (await Promise.all(msStores().map((s) => {
    const gid = taskGoodId(t, s.acc);
    return gid ? stockOf(s, (r) => r.assortmentId === gid) : [];
  }))).flat();
  const cells = rows.filter((r) => byId.has(r.slotId))
    .map((r) => ({ slot: byId.get(r.slotId), acc: r.acc, accName: r.accName, stock: r.stock }))
    .filter((c) => slotKey(c.slot) !== slotKey(t.dst))
    .sort((a, b) => b.stock - a.stock);
  setCached(taskCache, t.id, { at: Date.now(), cells }, 500);
  return cells;
}

async function taskState(id, fresh) {
  const d = await getDb();
  const t = taskRow(d, id);
  if (!t) return null;
  const cells = await taskCells(t, fresh);
  const taken = new Map(d.prepare('select src, acc, sum(qty) n from spread where task = ? group by src, acc').all(t.id)
    .map((r) => [`${r.acc}:${slotKey(r.src)}`, r.n]));
  const sums = d.prepare(`select coalesce(sum(qty), 0) taken, coalesce(sum(sent), 0) sent, count(*) total
                          from spread where task = ?`).get(t.id);
  const rows = d.prepare(`select id, src, dst, acc, name, qty, sent, srcSlot, who, login, at
                          from spread where task = ? order by at desc limit ${SPREAD_ROWS}`).all(t.id);
  return {
    task: t,
    cells: cells.map((c) => ({ ...c, taken: taken.get(`${c.acc}:${slotKey(c.slot)}`) ?? 0 })),
    stock: cells.reduce((a, c) => a + c.stock, 0),
    taken: sums.taken, sent: sums.sent, wait: sums.taken - sums.sent, total: sums.total, shown: rows.length,
    rows: rows.map((r) => ({ ...r, accName: accNameOf(r.acc) })),
    locks: await locksOrNull(`task:${t.id}`),
  };
}

// Открытые задания с прогрессом — список на входе в режим.
const taskList = async () => (await getDb()).prepare(`select t.*,
    coalesce((select sum(qty) from spread where task = t.id), 0) taken,
    coalesce((select sum(sent) from spread where task = t.id), 0) sent
  from mv_task t where closedAt is null order by at desc`).all();

async function taskCreate(req, res) {
  const { goodId, dst, qty } = JSON.parse((await readBody(req))?.toString() || '{}');
  const n = Number(qty);
  if (!goodId || !dst || !Number.isSafeInteger(n) || n <= 0) return json(res, 400, { error: 'нужны товар, ячейка и целое положительное количество' });
  const resolved = await resolveGoodAcrossStores(String(goodId));
  if (!resolved) return json(res, 404, { error: 'товара нет в МойСкладе' });
  const good = resolved.baseGood;
  if (good.marked == null) return json(res, 409, { error: 'Маркировка товара неизвестна — проверьте справочник МойСклада' });
  const all = await slotsAll();
  const to = all.find((s) => slotKey(s.name) === slotKey(dst));
  if (!to) return json(res, 400, { error: `ячейки «${dst}» на складе нет` });
  const goodsJson = JSON.stringify(Object.fromEntries([...resolved.byAcc].map(([a, g]) => [a, { id: g.id, type: g.type }])));
  const probe = { id: 0, goodId: good.id, goods_json: goodsJson, dst: to.name };
  const cells = await taskCells(probe, true);
  taskCache.delete(0);
  if (!cells.length) return json(res, 400, { error: `${good.name}: нигде не числится, кроме «${to.name}»` });
  // Приёмник нужен на каждом складе, откуда товар поедет: иначе отказ обнаружится в конце,
  // когда полки уже разобраны.
  const miss = [...new Set(cells.map((c) => c.acc))]
    .filter((acc) => !all.some((s) => s.acc === acc && slotKey(s.name) === slotKey(dst)));
  if (miss.length) return json(res, 400, { error: `ячейки «${to.name}» на складе «${accNameOf(miss[0])}» нет — заведите её` });
  const me = meStore.getStore() ?? {};
  const d = await getDb();
  const { lastInsertRowid: id } = d.prepare(`insert into mv_task (goodId, goodType, sku, name, marked, dst, qty, login, who, at, goods_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(good.id, good.type, good.barcodes[0] ?? '', good.name, good.marked ? 1 : 0, to.name, n, me.login ?? '', meName(), Date.now(), goodsJson);
  console.log(`перемещение #${id}: ${good.name} → ${to.name}, ${n} шт. — ${meLogin()}`);
  json(res, 200, await taskState(id));
}

async function taskScan(req, res) {
  const b = JSON.parse((await readBody(req))?.toString() || '{}');
  const d = await getDb();
  const t = taskRow(d, b.id);
  if (!t) return json(res, 404, { error: 'задания нет' });
  if (t.closedAt) return json(res, 409, { error: 'Задание закрыто' });
  const taken = d.prepare('select coalesce(sum(qty), 0) n from spread where task = ?').get(t.id).n;
  if (taken >= t.qty) return json(res, 409, { error: `Задание набрано: ${taken} из ${t.qty}` });
  const gmap = taskGoodsMap(t);
  const only = gmap ? Object.fromEntries(Object.entries(gmap).map(([a, g]) => [a, g.id])) : t.goodId;
  // Склад приходит с полки ленты — она заведена на пару «ячейка + склад», и вопрос «чей товар»
  // здесь не задаётся никогда.
  return scanRow({ src: b.src, dst: t.dst, code: b.code, acc: b.acc, task: t.id, only,
    qty: Math.min(Math.max(1, Number(b.qty) || 1), t.qty - taken) }, res);
}

async function taskMove(req, res) {
  const { id } = JSON.parse((await readBody(req))?.toString() || '{}');
  const d = await getDb();
  const t = taskRow(d, id);
  if (!t) return json(res, 404, { error: 'задания нет' });
  // Остаток свежий: прошлое нажатие уже увезло часть, и план считается против того, что осталось.
  const cells = await taskCells(t, true);
  const taskGoods = new Map();
  await Promise.all(msStores().map(async (s) => {
    const gid = taskGoodId(t, s.acc);
    if (!gid) return;
    const loaded = await goodsByIds([gid], s.acc);
    for (const [k, g] of loaded) taskGoods.set(`${s.acc}:${k}`, g);
  }));
  const r = await moveRows({
    key: `task:${t.id}`,
    label: `перемещение #${t.id} «${t.name}»`,
    title: `перемещение ${t.name} → ${t.dst}`,
    readRows: () => ({
      rows: d.prepare('select * from spread where task = ? and sent < qty order by id').all(t.id),
      waitEnter: 0,
      gone: d.prepare('select * from spread where task = ? and sent > 0').all(t.id),
    }),
    all: await slotsAll(),
    byPlace: new Map(cells.map((c) => [`${c.acc}:${slotKey(c.slot)}:${taskGoodId(t, c.acc)}`, c.stock])),
    goods: taskGoods,
    sectorOf: (row) => row.src,
    storeOf: (acc) => msStores().find((s) => s.acc === acc)?.store,
    noStore: '',
    // Прихода у задания нет: чего в ячейке не числится, то остаётся расхождением и называется числом.
    enters: async () => [],
    state: () => taskState(t.id, true),
  }, null, d);
  json(res, r.status, r.body);
}

// Закрыть можно и с неуехавшими сканами, но только сказав об этом: `force` со второго раза.
async function taskClose(req, res) {
  const { id, force } = JSON.parse((await readBody(req))?.toString() || '{}');
  const d = await getDb();
  const t = taskRow(d, id);
  if (!t) return json(res, 404, { error: 'задания нет' });
  if (d.prepare("select key from warehouse_pending where json_extract(plan, '$.job') = ?").get(`task:${t.id}`)) {
    return json(res, 409, { error: 'Есть незавершённый документ задания — сначала нужна сверка' });
  }
  const wait = d.prepare('select coalesce(sum(qty - sent), 0) n from spread where task = ?').get(t.id).n;
  if (wait && !force) return json(res, 409, { error: `Не уехало ${wait} шт. — сперва «Сформировать»`, wait });
  d.prepare('update mv_task set closedAt = ? where id = ?').run(Date.now(), t.id);
  taskCache.delete(t.id);
  console.log(`перемещение #${t.id} «${t.name}» закрыто${wait ? `, не уехало ${wait} шт.` : ''} — ${meLogin()}`);
  json(res, 200, { ok: true });
}

// Идёт ли запуск в сборку прямо сейчас — второй такой запрос отбивается. Замок лежит в базе
// и подписан кабинетом: раньше он был один на сервер, и пока старший Альфы заводил
// поставку, старший Беты получал 409 про чужой запуск.
// Перезапуск замок переживает намеренно: после обрыва поставка в WB чаще всего уже заведена
// (она создаётся раньше самой долгой части — отгрузки и снятия резерва), и повторное нажатие
// завело бы вторую теми же заданиями. Десять минут — с запасом: замер на боевом запуске
// в 2137 заданий — 22 пачки PATCH за 43 секунды плюс отгрузка. Дольше держать нельзя, иначе
// упавший посреди запуска сервер запирает кабинет на всю смену, а снять замок нечем.
// Сорок минут, а не десять: замер 20.08.2026 на боевом — запуск в 1303 задания шёл 25 минут,
// из них 99% это снятие резерва. Замок протухал посреди работы, второй запуск проходил внутрь,
// два снятия делили лимит одновременности МойСклада пополам, и второе умирало целиком
// (1036 заказов остались в резерве). Дольше держать по-прежнему нельзя: упавший посреди
// запуска сервер запирает кабинет на это время, а снять замок нечем.
const TAKE_TTL = 40 * 60_000;

async function reconcileClosedTakes({ ignoreOwnLock = false } = {}) {
  if (!newOrdersEnabled() || platformOf() !== 'wb') return;
  const plans = wbTakePlans(accId()).filter((p) => p.supply);
  if (!plans.length) return;
  if (!ignoreOwnLock) {
    const busy = (await getDb()).prepare('SELECT at FROM taking WHERE job=?').get(`take:${accId()}`);
    if (busy && Date.now() - busy.at < TAKE_TTL) return;
  }
  const supplies = await allSupplies({ includeUnconfirmed: true });
  for (const plan of plans) {
    const matches = supplies.filter((s) => s.id === plan.supply);
    if (matches.length !== 1 || matches[0].done !== true) continue;
    const membership = await wbOnce(`/api/marketplace/v3/supplies/${plan.supply}/order-ids`);
    const members = Array.isArray(membership?.orderIds) ? membership.orderIds.map(String) : null;
    if (!members || !members.length || new Set(members).size !== members.length
      || members.some((id) => !plan.planned.includes(id))) continue;
    const confirmed = completeClosedWbTakePlan(accId(), plan.name, plan.supply, members);
    console.log(`закрытый запуск WB «${plan.name}» (${plan.supply}) сверен по фактическому составу: ${confirmed.length} из ${plan.planned.length}`);
  }
}

async function take(req, res) {
  // Тот же барьер, что и у прокси: /assembly/* мимо mayWrite, и без этой проверки запуск
  // в сборку ушёл бы в боевой кабинет в обход предохранителя.
  if (!mayWriteProd()) {
    return json(res, 405, { error: 'запуск в сборку пишет в WB — нужен WB_SANDBOX=1 или WB_WRITE=1' });
  }
  const body = JSON.parse((await readBody(req))?.toString() || '{}');
  if (newOrdersEnabled()) await reconcileClosedTakes({ ignoreOwnLock: true });
  const unfinished=newOrdersEnabled()?wbTakePlans(accId()):[];
  if(unfinished.length) {
    const plan=body.resumeSupply
      ? unfinished.find(p=>p.supply===body.resumeSupply)
      : body.resumeName
        ? unfinished.find(p=>p.name===body.resumeName)
        : null;
    if(!plan) {
      if(!body.resumeSupply && !body.resumeName && unfinished.length!==1) {
        return json(res,409,{error:'Несколько незавершённых запусков: состав продолжения неоднозначен',pendingTakes:unfinished});
      }
      const first=unfinished[0];
      return json(res,409,{error:`Не завершён запуск «${first.name}»: подтверждено ${first.confirmed.length} из ${first.planned.length}. Обновите раздел и нажмите «Продолжить запуск»`,pendingTakes:unfinished});
    }
    if (body.settlePartial === true) {
      if (!plan.supply) return json(res, 409, { error: 'Поставка ещё не заведена в WB — нечего завершать' });
      const membership = await wbOnce(`/api/marketplace/v3/supplies/${plan.supply}/order-ids`);
      const members = Array.isArray(membership?.orderIds) ? membership.orderIds.map(String) : null;
      if (!members || !members.length || new Set(members).size !== members.length || members.some((id) => !plan.planned.includes(id))) {
        return json(res, 409, { error: 'Состав частичного запуска в WB не подтверждён — обновите раздел' });
      }
      const confirmed = completeClosedWbTakePlan(accId(), plan.name, plan.supply, members);
      const picked = plan.orders.filter((o) => confirmed.includes(String(o.id)));
      ordersCache.delete(ck(plan.supply));
      return withNewOrders({
        account: accId(), platform: 'wb', ids: confirmed,
        aggregate: { kind: 'wb.active', purpose: 'demand', id: plan.supply, ids: confirmed },
      }, async () => {
        let demand = null;
        try {
          demand = picked.length ? await makeDemand(plan.name, picked) : null;
          slotCache.delete(ck(plan.name));
        } catch (e) {
          console.error(`отгрузка «${plan.name}»: ${e.message}`);
          demand = { error: e.message };
        }
        if (demand?.id) await queueReserve('wb', plan.supply, picked);
        json(res, 200, {
          supplyId: plan.supply, supplyName: plan.name, added: confirmed.length,
          left: Math.max(0, plan.planned.length - confirmed.length), settledPartial: true, demand,
          unposting: demand?.id ? picked.length : 0,
        });
        if (demand?.id) {
          processReserve('wb', plan.supply, picked)
            .then((u) => console.log(`заказы покупателей «${plan.name}»: снято проведение с ${u.done}, `
              + `не найдено в МойСкладе ${u.missed ?? 0}`
              + (u.failed ? `, не снято ${u.failed} — ${u.why}` : '')))
            .catch((e) => console.error(`снятие проведения «${plan.name}»: ${e.message}`));
        }
      });
    }
    return withNewOrders({account:accId(),platform:'wb',ids:plan.planned,
      aggregate:{kind:'wb.take',name:plan.name,id:plan.supply,ids:plan.planned}},
    async () => takePicked(req, res, { pool: plan.orders, picked: plan.orders, plan }));
  }
  if(body.resumeName || body.resumeSupply)return json(res,409,{error:'Этот запуск уже завершён. Обновите раздел перед новым запуском'});
  const count = Number(body.count);
  if (!Number.isInteger(count) || count < 1) return json(res, 400, { error: 'нужно целое количество' });

  const fresh = await wb('/api/v3/orders/new');
  if (!Array.isArray(fresh?.orders)) throw new Error('WB: нет полного ответа списка новых заданий');
  const fetched = fresh.orders;
  const orders = newOrdersEnabled() ? fetched.filter(eligibleCreation) : fetched;
  // Тумблер «только без маркировки»: полку немаркированного товара собирают одним сканом кнопкой
  // «Все», и смена берёт такую поставку целиком под это. Отсеиваем до создания поставки — тогда
  // и отгрузка, и снятие резерва идут по тем же заданиям, они собираются из `picked`.
  const pool = body.plain ? await plainOrders(orders) : orders;
  // «Начиная с самого старшего» — самые ранние заказы уходят в сборку первыми.
  const picked = pool.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).slice(0, count);
  if (!picked.length) return json(res, 200, { added: 0, left: 0 });
  if (newOrdersEnabled() && !currentNewOrderContext()) return withNewOrders({account:accId(),platform:'wb',ids:picked.map(o=>String(o.id))},
    () => takePicked(req,res,{pool,picked}));
  return takePicked(req,res,{pool,picked});
}

async function takePicked(req,res,{pool,picked,plan=null}) {
  if(newOrdersEnabled()) assertNewOrderIds(picked.map(o=>o.id));

  // Всегда новая поставка, доклада в открытую нет. 13.08.2026 промах в этом выборе увёл тысячу
  // заданий во вчерашнюю поставку, а вынуть их оттуда нечем: метода «убрать задание из поставки»
  // у WB не существует (404 на всех глаголах), переносить пришлось поштучно скриптом, и два
  // отменённых покупателем задания так и остались там навсегда.
  // Проверяем и закрытые поставки: совпавшее имя связало бы новую поставку с чужой отгрузкой.
  // Замок take уже удерживает кабинет. При совпадении в одну секунду ничего не создаём.
  const supplies=await allSupplies({includeUnconfirmed:true});
  const name = plan?.name ?? newSupplyName();
  if (!plan && supplyNames.get(accId())?.has(norm(name))) {
    return json(res, 409, { error: 'Поставка с таким временем уже существует. Обнови список поставок перед новым запуском.' });
  }
  if(newOrdersEnabled() && !plan) {
    plan=beginWbTakePlan(name);
    currentNewOrderContext().aggregate={kind:'wb.take',name,id:null,ids:plan.planned};
  }
  const matches=plan?supplies.filter(s=>norm(s.name)===norm(name)):[];
  if(matches.length>1 || plan?.supply && matches[0]?.id!==plan.supply) throw new Error('FBS: поставка сохранённого запуска не подтверждена однозначно');
  let supply;
  if(matches.length) {
    supply=matches[0];await reconcileWbTakeCreation(name,supply);
  } else supply=await wb('/api/v3/supplies', 'POST', { name });
  await saveSupplyMeta([{ id: supply.id, name: supply.name ?? name, done: !!supply.done }], 'wb', accId());
  let added = 0;
  // PATCH берёт до 100 заданий за раз, пауза — чтобы не словить 429 на восьмой пачке.
  if(plan) {
    const ctx=currentNewOrderContext();
    const readMembers=()=>withNewOrders({account:accId(),platform:'wb',ids:plan.planned,aggregate:ctx.aggregate},()=>{
      ctx.facts=currentNewOrderContext().facts;
      const members=ctx.aggregate.members;
      confirmWbTakePlan(name,members);
      return members;
    });
    let members=await readMembers();
    while(true) {
      const excluded = new Set(ctx.aggregate.excludedIds ?? []);
      const waiting=ctx.facts.filter(f=>!members.includes(f.id)&&!confirmedWbCancellation(f)&&!excluded.has(f.id)).map(f=>Number(f.id));
      if(!waiting.length)break;
      try {await wb(`/api/marketplace/v3/supplies/${supply.id}/orders`,'PATCH',{orders:waiting.slice(0,100)});}
      catch(e) {
        // Сверка сохраняет принятую часть даже при потерянном ответе. Саму ошибку не скрываем.
        try {await readMembers();}catch{markWbTakePlanUnknown(name);}
        ordersCache.delete(ck(supply.id));
        throw e;
      }
      const next=await readMembers();
      if(next.length<=members.length)throw new Error('FBS: WB не подтвердил добавление заданий в поставку');
      members=next;
      if(waiting.length>100)await new Promise(r=>setTimeout(r,300));
    }
    const confirmed=confirmWbTakePlan(name,members,true);
    added=confirmed.length;
    picked=ctx.facts.filter(f=>members.includes(f.id)&&!confirmedWbCancellation(f)).map(f=>f.order);
    ctx.ids=confirmed;
    ctx.aggregate={kind:'wb.active',purpose:'demand',id:supply.id,ids:confirmed};
  } else for (let i = 0; i < picked.length; i += 100) {
    const batch = picked.slice(i, i + 100).map((o) => o.id);
    await wb(`/api/marketplace/v3/supplies/${supply.id}/orders`, 'PATCH', { orders: batch });
    added += batch.length;
    if (i + 100 < picked.length) await new Promise((r) => setTimeout(r, 300));
  }
  // Состав только что изменился — телефоны должны увидеть новые задания сразу, а не через
  // полминуты жизни кэша.
  ordersCache.delete(ck(supply.id));
  // До отгрузки: задания в WB уже уехали необратимо, а отгрузка может и упасть — тогда
  // без этой строки не осталось бы записи, кто и что запустил.
  console.log(`запуск в сборку «${name}» (${supply.id}): ${added} заданий — ${meLogin()}`);
  // Отгрузку заводим сразу за заданиями: ячейки нужны сборщику с первой минуты, а руками её
  // заводят через 4–9 минут после поставки. Упасть она не имеет права — задания в WB уже уехали,
  // и вынуть их нечем; без отгрузки сборка работает, просто без ячеек.
  let demand = null;
  try {
    demand = picked.length ? await makeDemand(name, picked) : null;
    // Карта ячеек кэшируется на пять минут, а «ячеек нет» — на полминуты: без сброса лента
    // ждала бы протухания того, что уже создано.
    slotCache.delete(ck(name));
  } catch (e) {
    console.error(`отгрузка «${name}»: ${e.message}`);
    demand = { error: e.message };
  }
  // Запись о необходимости снять резерв должна пережить обрыв после ответа телефону.
  if (demand?.id) await queueReserve('wb', supply.id, picked);
  // Осталось — из того же набора, что брали: при тумблере «без маркировки» остаток маркированных
  // к этой поставке отношения не имеет.
  json(res, 200, {
    supplyId: supply.id, supplyName: name, added, left: pool.length - added, demand,
    // Сколько заказов пойдёт в снятие — телефону нужно, чтобы сказать об этом словами.
    unposting: demand?.id ? picked.length : 0,
  });

  // Резерв снимаем только после того, как товар лёг в отгрузку: без документа вещь никуда
  // не уехала, и резерв под заказ ещё нужен. И уже ПОСЛЕ ответа: снятие — это 96–99% времени
  // запуска (1036 заказов — 7 минут даже без единого повтора, 2137 — вдвое дольше), а Caddy
  // режет ответ на 900 секундах. Старший видел обрыв там, где работа шла нормально, и жал
  // «Запустить» второй раз — от второй поставки теми же заданиями спасал только замок.
  // Что не снялось, видно в логе и лечится кнопкой «Завести отгрузку и снять резерв».
  if (demand?.id) {
    processReserve('wb', supply.id, picked)
      .then((u) => console.log(`заказы покупателей «${name}»: снято проведение с ${u.done}, `
        + `не найдено в МойСкладе ${u.missed ?? 0}`
        + (u.failed ? `, не снято ${u.failed} — ${u.why}` : '')))
      .catch((e) => console.error(`снятие проведения «${name}»: ${e.message}`));
  }
}

// Отгрузка при запуске в сборку падать не должна, но падает: 15–16.08.2026 её пять раз подряд
// отбил МойСклад, и вместе с ней молча не выполнилось снятие резерва — оно идёт только при
// созданном документе. Задания к тому времени уже в поставке, вынуть их нечем, и повторить запуск
// нельзя: он завёл бы вторую поставку. Отсюда кнопка — собрать отгрузку по составу поставки
// и снять резерв. Причина тех пяти падений вылечена, но следующая будет другой, а сценарий тот же.
// Готовый документ не трогаем вовсе. Дописать в него состав поставки нельзя: при запуске в сборку
// дописывается ровно запущенное, а здесь пришли бы все задания разом — и товар списался бы дважды.
// Резерв при этом снимаем всё равно, документ он ждёт заведённым хоть нами, хоть руками склада:
// ручная отгрузка резерв не снимает, и висит он ровно так же.
async function remakeDemand(req, res) {
  const { supply } = JSON.parse((await readBody(req))?.toString() || '{}');
  if (!supply) return json(res, 400, { error: 'нужна поставка' });
  if (platformOf() === 'oz') return json(res, 409, { error: 'Оформление по дню закрыто. Нажмите «Оформить новую партию» или продолжите сохранённую партию' });
  if (newOrdersEnabled()) await reconcileClosedTakes();
  if (newOrdersEnabled() && wbTakePlans(accId()).some((p) => p.supply === supply)) {
    return json(res, 409, { error: 'Сначала продолжите незавершённый запуск поставки' });
  }
  // Среди всех, а не открытых: упавшую отгрузку замечают и после того, как поставку увезли.
  const sup = (await allSupplies()).find((s) => s.id === supply);
  if (!sup) return json(res, 400, { error: `поставка ${supply} не найдена` });

  await reconcileWbDocuments('demand', sup.name);

  const same = (await ms(`/entity/demand?filter=name=${encodeURIComponent(sup.name)}`)).rows?.[0] ?? null;
  if (newOrdersEnabled() && same) assertNewResource('ms.demand', same.id);

  const activeContext = currentNewOrderContext();
  let orders;
  let skippedCancelled = 0;
  let hasLoss = false;
  if (activeContext?.aggregate?.kind === 'wb.active') {
    const lostSet = new Set([...lostIds(await doneOf(supply)).map(String), ...(activeContext.aggregate.movedIds ?? [])]);
    hasLoss = same && lostSet.size ? !!(await uniqueLossDocument('loss', sup.name)) : false;
    orders = activeContext.facts
      .filter((f) => !f.cancelled && !(hasLoss && lostSet.has(f.id)) && !(!same && activeContext.aggregate.movedIds?.includes(f.id)))
      .map((f) => f.order);
    skippedCancelled = activeContext.facts.filter(confirmedWbCancellation).length;
    if (!orders.length && (skippedCancelled || (same && hasLoss))) {
      return json(res, 200, {
        demand: same ? { id: same.id, name: same.name, existed: true } : null,
        orders: 0, skippedCancelled, unposted: { done: 0, missed: 0, failed: 0 },
      });
    }
  } else {
    orders = await supplyOrdersCached(sup);
  }
  if (!orders.length) return json(res, 400, { error: 'в поставке нет заданий' });

  const bound = same && newOrdersEnabled() && !hasLoss ? new Set(ownedNewResource('ms.demand', same.id, accId()) ?? []) : null;
  const needAppend = !!bound && orders.some((o) => !bound.has(String(o.id)));
  const demand = (same && !needAppend)
    ? { id: same.id, name: same.name, existed: true }
    : await makeDemand(sup.name, orders);
  // Ни один товар поставки не нашёлся в МойСкладе — снимать резерв нельзя: вещь никуда не списана.
  if (!demand?.id) return json(res, 502, { error: 'отгрузку собрать не из чего: товары поставки не нашлись в МойСкладе' });
  if (newOrdersEnabled()) await verifyWbReserveDemand(supply, orders);
  await queueReserve('wb', supply, orders);
  slotCache.delete(ck(sup.name));
  // Своя ловушка: документ создан, и упавшее снятие не должно выглядеть как упавшая отгрузка —
  // иначе старший жмёт кнопку снова и снова, а второй раз она уже ничего не создаёт. Раньше
  // ловушки не было вовсе, и 429 отдавал старшему 500 без единой строки в логе.
  let unposted;
  try {
    unposted = await processReserve('wb', supply, orders);
  } catch (e) {
    console.error(`повтор снятия «${sup.name}»: ${e.message}`);
    unposted = { done: 0, missed: 0, failed: orders.length, why: e.message };
  }
  console.log(`повтор отгрузки «${sup.name}»: ${same ? 'документ уже был' : `создан, ${demand.added} штук`}`
    + `, снято проведение с ${unposted.done}, не найдено в МойСкладе ${unposted.missed}`);
  json(res, 200, { demand, unposted, orders: orders.length, ...(activeContext?.aggregate?.kind === 'wb.active' && { skippedCancelled }) });
}

// Журнал намерения сохраняется ДО записи в МойСклад. После обрыва сверяем документ
// с состояниями до/после, а не отправляем ту же пачку второй раз вслепую.
async function reconcileWbDocuments(kind,name) {
  if(!newOrdersEnabled() || platformOf()!=='wb')return;
  for(const action of [`ms.${kind}.create`,`ms.${kind}.append`]) {
    const pending=pendingNewWrites(action).filter(op=>action.endsWith('.append') || op.request.body?.name===name);
    for(const op of pending)await reconcileNewWrite(op.key);
  }
}

function ozPositionStamp(positions, quantitiesOnly = false) {
  const totals = new Map();
  for (const p of positions) {
    const href = p.assortment?.meta?.href?.split('?')[0];
    if (!href || !Number.isFinite(p.quantity) || p.quantity <= 0) throw new Error('неверная позиция отгрузки Ozon');
    // Налоговые поля МойСклад дополняет сам; сверяем переданные товар, ячейку и цену.
    const key = quantitiesOnly ? href : JSON.stringify([href, p.slot?.meta?.href?.split('?')[0] ?? null, p.price ?? 0]);
    totals.set(key, (totals.get(key) ?? 0) + p.quantity);
  }
  return JSON.stringify([...totals].sort(([a], [b]) => a.localeCompare(b)));
}

async function ozDemandPositions(id) {
  return documentRows('demand', id);
}

// Batch adapters keep marketplace identity, product mapping and reserve rules in the server.
const ozBatchEpoch = () => newOrdersEnabled() ? newOrderActivation().activationId : 'legacy-local';
const ozBatchName = b => `Ozon ${b.day.split('-').reverse().join('.')} · партия ${b.number} · ${b.account}`;
const ozBatchCode = (b, kind) => `fbs:${b.epoch}:oz:${b.account}:batch:${b.id}:${kind}`;

// Повторная проверка допуска использует тот же свежий ответ только внутри одного
// снимка отправления. Подтверждение и каждая проверка перед записью читают Ozon заново.
const ozBatchReads = new AsyncLocalStorage();
function ozBatchPosting(posting) {
  const path = '/v3/posting/fbs/get';
  const body = { posting_number: posting, with: { analytics_data: false, financial_data: false } };
  const scope = ozBatchReads.getStore();
  if (!scope) return ozOnce(path, body);
  if (scope.account !== accId()) throw new Error('Кабинет проверки отправления изменился');
  if (!scope.postings.has(posting)) scope.postings.set(posting, oz(path, body));
  return scope.postings.get(posting);
}

async function ozBatchCatalog(rows) {
  const skus = new Set();
  for (const row of rows) {
    try {
      const items = JSON.parse(row.items ?? 'null');
      ozItemTotals(items);
      for (const item of items) skus.add(Number(item.product_id));
    } catch { /* Неполный состав будет исключён проверкой самого отправления. */ }
  }
  const barcodes = await ozBarcodes([...skus]);
  const goods = await findGoods([...new Set([...skus].flatMap(sku => barcodes.get(sku) ?? []))]);
  return { barcodes, goods };
}

function ozItemTotals(items) {
  if (!Array.isArray(items) || !items.length) throw new Error('Нет сохранённого состава успешного ship — нужна сверка');
  const totals = new Map();
  for (const p of items) {
    if (!Number.isSafeInteger(Number(p.product_id)) || Number(p.product_id) <= 0
      || !Number.isSafeInteger(Number(p.quantity)) || Number(p.quantity) <= 0) throw new Error('Неполный состав ship — нужна сверка');
    totals.set(Number(p.product_id), (totals.get(Number(p.product_id)) ?? 0) + Number(p.quantity));
  }
  return JSON.stringify([...totals].sort(([a], [b]) => a - b));
}

async function ozBatchSnapshot(row, { barcodes, goods }) {
  if (!row?.result || row.err) throw new Error('Нет подтверждённой успешной сборки Ozon');
  const items = JSON.parse(row.items ?? 'null'), numbers = JSON.parse(row.result);
  const expected = ozItemTotals(items);
  if (!Array.isArray(numbers) || !numbers.length || numbers.some(n => typeof n !== 'string')
    || new Set(numbers).size !== numbers.length) throw new Error('Неизвестные номера результата ship');
  const actual = [], cancellations = [];
  for (const posting of numbers) {
    const p = await ozBatchPosting(posting);
    if (p?.posting_number !== posting || !p.status) throw new Error('Ozon не подтвердил номер и статус отправления');
    if (['cancelled','returned'].includes(p.status)) {
      cancellations.push(`${posting}: ${p.cancellation?.cancel_reason || (p.status === 'returned' ? 'Возвращено в Ozon' : 'Отменено в Ozon')}`);
      continue;
    }
    if (p.cancellation?.cancel_reason) throw new Error('Ozon сообщил причину отмены без подтверждённого статуса — нужна сверка');
    if (!['awaiting_deliver','delivering','driver_pickup','delivered'].includes(p.status) || p.substatus === 'ship_failed') {
      throw new Error('Ozon не подтвердил успешную сборку отправления');
    }
    if (!Array.isArray(p.products)) throw new Error('Ozon не вернул состав отправления');
    actual.push(...p.products.map(x => ({ product_id: x.sku, quantity: x.quantity })));
  }
  if (cancellations.length) {
    if (cancellations.length !== numbers.length) throw new Error('Отменена только часть разделённого отправления — нужна сверка кодов');
    return { cancelled: true, reason: numbers.length === 1 ? cancellations[0].slice(numbers[0].length + 2) : cancellations.join('; ') };
  }
  if (ozItemTotals(actual) !== expected) throw new Error('Состав Ozon отличается от сохранённого ship');
  if (newOrdersEnabled()) await withNewOrders({ account: accId(), platform: 'oz', ids: [row.posting] }, async () => {});
  const orders = ozUnits([{ posting_number: row.posting, products: items.map(x => ({ ...x, sku: x.product_id })) }], barcodes);
  if (new Set(orders.map(o => o.id)).size !== orders.length) throw new Error('Неоднозначные экземпляры сохранённого состава ship');
  const db = await getDb(), units = [], codes = [];
  const marks = db.prepare("SELECT orderId,ki,sku,wbAt,supply FROM mark WHERE src='oz' AND (orderId=? OR substr(orderId,1,instr(orderId,'#')-1)=?)").all(row.posting, row.posting);
  if (marks.some(m => !orders.some(o => String(o.id) === m.orderId))) throw new Error('Лишние экземпляры маркировки вне состава ship');
  for (const order of orders) {
    const ambiguous = order.skus.filter(s => goods.get(pad14(s)) === null);
    if (ambiguous.length) throw new Error(`Неоднозначный штрихкод МойСклада: ${ambiguous.join(', ')} — нужна сверка товаров`);
    const matches = order.skus.map(s => goods.get(pad14(s))).filter(Boolean);
    if (new Set(matches.map(g => `${g.type}/${g.id}`)).size > 1) throw new Error('Штрихкоды товара Ozon соответствуют разным товарам МойСклада — нужна сверка');
    const good = matches[0];
    if (!good?.href) throw new Error('Товар Ozon не найден в МойСкладе');
    if (good.marked == null) throw new Error('Маркировка товара неизвестна — требуется сверка МойСклада');
    const id = String(order.id), m = marks.find(m => m.orderId === id);
    const done = db.prepare('SELECT lost FROM done WHERE supply=? AND key=?').get(row.supply, `oz:${id}`);
    if (done?.lost) throw new Error('В отправлении есть ненайденная вещь — нужна сверка');
    if (m?.ki && (m.supply !== row.supply || !m.wbAt || !good.codes.some(c => pad14(c) === pad14(m.sku))
      || !good.codes.some(c => pad14(c) === m.ki.slice(2,16)))) throw new Error('Принадлежность кода товару или передача маркировки Ozon не подтверждена');
    if (good.marked && !m?.ki) throw new Error('У маркированной вещи нет переданного кода Ozon');
    units.push({ id, productId: order.ozSku, sku: order.skus[0], href: good.href, type: good.type,
      goodId: good.id, name: items.find(x => Number(x.product_id) === order.ozSku)?.name ?? good.name,
      article: items.find(x => Number(x.product_id) === order.ozSku)?.offer_id ?? '', marked: good.marked });
    if (m?.ki) codes.push({ orderId: id, ki: m.ki, sku: m.sku, href: good.href });
  }
  return { posting: row.posting, supply: row.supply, at: row.at, shipStamp: ozShipStamp(row),
    items, result: numbers, units: units.sort((a,b) => a.id.localeCompare(b.id)), codes: codes.sort((a,b) => a.orderId.localeCompare(b.orderId)) };
}

async function ozLegacyDocuments(kind, supply, journal = null) {
  const stem = `oz:${kind === 'demand' ? 'demand' : 'retire'}:${supply}`;
  const belongs = code => code === stem || (typeof code === 'string' && code.endsWith(`:${stem}`)
    && /^fbs:[A-Za-z0-9_-]{8,80}$/.test(code.slice(0, -(stem.length + 1))));
  if (journal?.body?.externalCode && !belongs(journal.body.externalCode)) throw new Error('Ключ старого журнала относится к другому дню — требуется ручная сверка');
  const keys = [...new Set([stem, ...(newOrdersEnabled() ? [newDocumentCode(stem)] : []),
    ...(journal?.body?.externalCode ? [journal.body.externalCode] : [])])];
  const docs = new Map();
  for (const code of keys) {
    const result = await ms(`/entity/${kind}?filter=externalCode=${encodeURIComponent(code)}`);
    if (!Array.isArray(result.rows) || result.rows.length > 1 || (result.meta?.size ?? 0) > 1) throw new Error('Неоднозначный старый документ Ozon — нужна сверка');
    for (const doc of result.rows) {
      if (!doc?.id || doc.externalCode !== code) throw new Error('МойСклад вернул другой прежний документ — требуется ручная сверка');
      docs.set(doc.id, doc);
    }
  }
  if (journal?.id && !docs.has(journal.id)) {
    const doc = await ms(`/entity/${kind}/${encodeURIComponent(journal.id)}`);
    if (doc?.id !== journal.id || !belongs(doc.externalCode)) throw new Error('Сохранённый прежний документ не найден или относится к другому дню — требуется ручная сверка');
    docs.set(doc.id, doc);
  }
  return [...docs.values()];
}

async function ozLegacyCheck(supply) {
  const db = await getDb();
  if (db.prepare('SELECT 1 FROM oz_demand_pending WHERE supply=?').get(supply)) {
    throw Object.assign(new Error('Есть незавершённая прежняя операция дня. Сначала выполните «Сверить прежнюю операцию»'), { status: 409 });
  }
  const archived = db.prepare('SELECT plan,documentId FROM oz_batch_legacy WHERE supply=?').get(supply);
  const docs = await ozLegacyDocuments('demand', supply, archived ? { ...JSON.parse(archived.plan), id: archived.documentId } : null);
  const old = db.prepare(`SELECT s.* FROM oz_ship s WHERE s.supply=? AND s.demandAt IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM oz_batch_member m WHERE m.posting=s.posting)`).all(supply);
  if (!docs.length && !old.length) return;
  if (docs.length !== 1 || !old.length || old.some(r => !r.items || r.err || !r.result)) throw new Error('Прежняя отгрузка и журнал дня не сопоставлены — нужна сверка, прошлые отправления не переоформляются');
  const totals = old.flatMap(r => { const items = JSON.parse(r.items); ozItemTotals(items); return items; });
  const orders = ozDemandOrders(old, await ozBarcodes(totals.map(p => Number(p.product_id))));
  const want = countSkus(orders), goods = await findGoods([...want.values()].map(w => w.sku));
  const expected = [...want].map(([key, w]) => {
    const g = goods.get(key); if (!g) throw new Error('Не удалось сопоставить старые товары — нужна сверка');
    return { assortment: msMeta(`${g.type}/${g.id}`), quantity: w.qty };
  });
  if (orders.some(o => !o.skus.length) || ozPositionStamp(await ozDemandPositions(docs[0].id), true) !== ozPositionStamp(expected, true)) {
    throw new Error('Прежняя отгрузка отличается от зачтённого журнала дня — нужна сверка');
  }
}

async function ozLegacyCodes(supply) {
  const codes = new Set();
  for (const doc of await ozLegacyDocuments('retireorder', supply)) {
    for (const p of await ozBatches.positions('retireorder', doc.id)) for (const code of p.trackingCodes ?? []) codes.add(code.cis);
  }
  return codes;
}

async function ozBatchBody(batch, kind) {
  const ref = msRef(OZ_MS), name = ozBatchName(batch);
  const base = { name, externalCode: ozBatchCode(batch, kind), moment: msTime(batch.createdAt), organization: msMeta(`organization/${ref.org}`) };
  if (kind === 'retireorder') {
    const byGood = new Map();
    for (const r of batch.snapshot) for (const c of r.codes) {
      if (!byGood.has(c.href)) byGood.set(c.href, []);
      byGood.get(c.href).push({ cis: c.ki, type: 'trackingcode' });
    }
    return { ...base, retireOrderType: 'DISTANCE', supportingTransaction: 'UTD', supportingTransactionNumber: name,
      ...(batch.excluded?.length && { description: `Исключены из вывода: ${batch.excluded.map(r => `${r.posting}: ${r.reason}`).join('; ')}` }),
      supportingTransactionDate: msTime(batch.createdAt).slice(0,10) + ' 00:00:00.000', trackingType: 'LP_CLOTHES',
      positions: [...byGood].map(([href, codes]) => ({ assortment: { meta: { href, type: href.split('/').at(-2), mediaType: 'application/json' } }, quantity: codes.length, trackingCodes: codes })) };
  }
  const goods = await findGoods([...new Set(batch.snapshot.flatMap(r => r.units.map(u => u.sku)))]);
  const stock = await ms(`/report/stock/byslot/current?filter=storeId=${ref.store}`);
  const wants = new Map();
  for (const r of batch.snapshot) for (const unit of r.units) {
    const good = goods.get(pad14(unit.sku));
    if (!good || good.href !== unit.href) throw new Error('Соответствие товара МойСкладу изменилось — нужна сверка');
    const w = wants.get(unit.href) ?? { unit, good, qty: 0 }; w.qty++; wants.set(unit.href, w);
  }
  const positions = [];
  for (const { unit, good, qty } of wants.values()) {
    const slots = (stock ?? []).filter(s => s.assortmentId === unit.goodId).sort((a,b) => b.stock - a.stock);
    for (const p of spread(qty, slots)) positions.push({ assortment: msMeta(`${unit.type}/${unit.goodId}`), quantity: p.qty, price: good.price,
      ...(p.slotId && { slot: msMeta(`store/${ref.store}/slots/${p.slotId}`) }) });
  }
  return { ...base, applicable: true, store: msMeta(`store/${ref.store}`), agent: msMeta(`counterparty/${ref.agentOz}`),
    project: msMeta(`project/${ref.project}`), vatEnabled: true, vatIncluded: true, positions };
}

const ozBatches = createOzBatches({ db: getDb, account: accId, epoch: ozBatchEpoch,
  author: () => ({ login: meLogin(), name: meName() }), rowStamp: ozShipStamp,
  checkLocal: (db, row) => {
    for (const unit of row.units) {
      const m = db.prepare("SELECT ki,sku,wbAt,supply FROM mark WHERE src='oz' AND orderId=?").get(unit.id);
      const code = row.codes.find(c => c.orderId === unit.id);
      if ((m?.ki ?? null) !== (code?.ki ?? null) || (code && (!m.wbAt || m.supply !== row.supply || m.sku !== code.sku))
        || db.prepare('SELECT lost FROM done WHERE supply=? AND key=?').get(row.supply, `oz:${unit.id}`)?.lost) {
        throw Object.assign(new Error('Маркировка или отметки состава изменились — нужна сверка'), { status: 409 });
      }
    }
  },
  prepareSnapshots: ozBatchCatalog,
  snapshot: (row, catalog) => ozBatchReads.run({ account: accId(), postings: new Map() }, () => ozBatchSnapshot(row, catalog)),
  legacyCheck: ozLegacyCheck, legacyCodes: ozLegacyCodes, ms,
  positionStamp: ozPositionStamp, body: ozBatchBody,
  slotName: async href => {
    const slot = await ms(new URL(href).pathname.replace('/api/remap/1.2', ''));
    if (!slot?.name) throw new Error('Не удалось прочитать название ячейки — повторите сверку');
    return slot.name;
  },
  admit: (batch, fn) => newOrdersEnabled() ? withNewOrders({ account: accId(), platform: 'oz', ids: batchPostings(batch),
    aggregate: { kind: 'oz.batch', id: batch.id, ids: batchPostings(batch), account: batch.account, activationId: batch.epoch,
      ...(batch.fullPostings && { retireOnly: true, batchIds: batch.fullPostings }) } }, fn) : fn(),
  reconcile: (kind, body, doc) => newOrdersEnabled() ? reconcileNewBatchDocument({ kind: 'ms', account: accId(), method: 'POST', path: `/entity/${kind}`, body }, doc) : undefined,
  reconcileAbsent: async (kind) => {
    if (!newOrdersEnabled()) return false;
    const action = `ms.${kind}.create`;
    const pending = pendingNewWrites(action);
    if (pending.length > 1) return false;
    if (pending.length === 1) {
      try { if ((await reconcileNewWrite(pending[0].key)) !== null) return false; }
      catch { return false; }
    }
    return hasRejectedNewBatchAttempt(action);
  },
  confirmDemand: async (batch, finish) => {
    const rows = batch.snapshot.map(r => ({ ...r, items: JSON.stringify(r.items), result: JSON.stringify(r.result) }));
    const orders = batch.snapshot.flatMap(r => r.units.map(u => ({ posting: r.posting, skus: [u.sku] })));
    const eligible = ozReservablePostings(rows, orders);
    await queueReserve('oz', batch.id, eligible, db => {
      for (const r of batch.snapshot) db.prepare('UPDATE oz_ship SET demandAt=coalesce(demandAt,?) WHERE posting=? AND supply=?')
        .run(Date.now(), r.posting, r.supply);
      finish(db);
    });
    if (eligible.length) processReserve('oz', batch.id, eligible).catch(e => console.error(`Резерв партии ${batch.number}: ${e.message}`));
  },
});

async function ozLegacyReconcile(supply) {
  const db = await getDb(), entry = db.prepare('SELECT plan FROM oz_demand_pending WHERE supply=?').get(supply);
  if (!entry) return { message: 'Незавершённого прежнего журнала нет. История сохранена' };
  const plan = JSON.parse(entry.plan);
  if (plan.supply !== supply || !Array.isArray(plan.postings) || !plan.postings.length
    || new Set(plan.postings).size !== plan.postings.length || !plan.after || !plan.before || !Array.isArray(plan.body?.positions)) {
    throw new Error('Старого журнала недостаточно — требуется ручная сверка');
  }
  const journalRows = plan.postings.map(posting => db.prepare('SELECT * FROM oz_ship WHERE posting=? AND supply=?').get(posting, supply));
  if (journalRows.some(r => !r?.items || !r.result || r.err)) throw new Error('Старого состава отправлений недостаточно — требуется ручная сверка');
  const skus = journalRows.flatMap(r => { const items=JSON.parse(r.items); ozItemTotals(items); return items.map(i=>Number(i.product_id)); });
  const orders = ozDemandOrders(journalRows, await ozBarcodes(skus));
  const want = countSkus(orders), goods = await findGoods([...want.values()].map(w=>w.sku));
  const expected = [...want].map(([key,w]) => {
    const good=goods.get(key); if(!good) throw new Error('Старый товар не сопоставлен — требуется ручная сверка');
    return {assortment:msMeta(`${good.type}/${good.id}`),quantity:w.qty};
  });
  if (orders.some(o=>!o.skus.length) || ozPositionStamp(expected,true)!==ozPositionStamp(plan.body.positions,true)) {
    throw new Error('Номера отправлений не соответствуют составу старой операции — требуется ручная сверка');
  }
  const beforePositions = JSON.parse(plan.before).map(([key,quantity]) => {
    const [href,slot,price] = JSON.parse(key);
    return {assortment:{meta:{href}},quantity,price,...(slot && {slot:{meta:{href:slot}}})};
  });
  if (ozPositionStamp([...beforePositions,...plan.body.positions]) !== plan.after) throw new Error('Старый журнал до/после неполон — требуется ручная сверка');
  const docs = await ozLegacyDocuments('demand', supply, plan);
  const ref = msRef(OZ_MS);
  if (docs.length !== 1 || (plan.id && docs[0].id !== plan.id) || docs[0].applicable !== true
    || docs[0].organization?.meta?.href !== msMeta(`organization/${ref.org}`).meta.href
    || docs[0].store?.meta?.href !== msMeta(`store/${ref.store}`).meta.href
    || ozPositionStamp(await ozDemandPositions(docs[0].id)) !== plan.after) {
    throw new Error('Прежняя операция не подтверждена полным составом документа — автоматическая запись запрещена, нужна ручная сверка');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('SELECT plan FROM oz_demand_pending WHERE supply=?').get(supply)?.plan !== entry.plan) throw new Error('Старая операция уже сверена или изменилась — обновите историю');
    for (const posting of plan.postings) {
      if (db.prepare('SELECT 1 FROM oz_batch_member WHERE posting=?').get(posting)) throw new Error('Прежний журнал пересекается с новой партией — нужна сверка');
      const row = db.prepare('SELECT * FROM oz_ship WHERE posting=? AND supply=?').get(posting, supply);
      if (!row?.items || !row.result || row.err) throw new Error('Недостаточно прежних данных отправления — нужна сверка');
      if (ozShipStamp(row) !== ozShipStamp(journalRows.find(r=>r.posting===posting))) throw new Error('Старый журнал сборки изменился во время сверки');
      db.prepare('UPDATE oz_ship SET demandAt=coalesce(demandAt,?) WHERE posting=?').run(Date.now(), posting);
    }
    db.prepare('INSERT INTO oz_batch_legacy VALUES(?,?,?,?)').run(supply, entry.plan, docs[0].id, Date.now());
    db.prepare('DELETE FROM oz_demand_pending WHERE supply=?').run(supply);
    db.exec('COMMIT');
  } catch(e) { db.exec('ROLLBACK'); throw e; }
  return { message: 'Прежняя отгрузка подтверждена, журнал сохранён. Вывод кодов и резерв прежних операций требуют отдельной сверки', documentId: docs[0].id };
}

async function ozBatchRoute(req, res, url) {
  if (platformOf() !== 'oz') return json(res, 400, { error: 'Партии доступны только в кабинете Ozon' });
  const path = url.split('?')[0];
  if (req.method === 'GET' && path === '/assembly/oz/batches') return json(res, 200, await ozBatches.list());
  if (req.method === 'GET' && path === '/assembly/oz/batches/legacy') {
    const supply = new URL(url, 'http://x').searchParams.get('supply');
    if (!/^oz:\d{4}-\d{2}-\d{2}$/.test(supply ?? '')) return json(res, 400, { error: 'Нужен день Ozon' });
    const db = await getDb();
    return json(res, 200, { supply, rows: db.prepare(`SELECT s.posting,s.at,s.items,s.demandAt,s.err,s.result,s.printedAt,s.printedBy FROM oz_ship s
      WHERE s.supply=? AND NOT EXISTS(SELECT 1 FROM oz_batch_member m WHERE m.account=? AND m.posting=s.posting)
      ORDER BY s.posting`).all(supply, accId()).map(r => {
        let items = []; try { items = JSON.parse(r.items ?? '[]'); } catch { /* original history remains in SQLite */ }
        const { result, ...history } = r;
        return { ...history, supply, items, labelReady: !!ozLabelChildren(r), labels: ozLabelMetadata(db, accId(), r.posting),
          needsReconciliation: !Array.isArray(items) || !items.length || !!r.err };
      }), reconciled: db.prepare('SELECT documentId,reconciledAt FROM oz_batch_legacy WHERE supply=?').get(supply) ?? null });
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'Нужен POST' });
  const body = JSON.parse((await readBody(req))?.toString() || '{}');
  if (path.endsWith('/preview')) return json(res, 200, await ozBatches.preview(body.supply));
  if (path.endsWith('/confirm')) return json(res, 200, await ozBatches.confirm(body.previewId));
  if (path.endsWith('/demand')) return json(res, 200, await ozBatches.execute(body.batchId, 'demand'));
  if (path.endsWith('/retire-preview')) return json(res, 200, await ozBatches.retirePreview(body.batchId));
  if (path.endsWith('/retire')) return json(res, 200, await ozBatches.execute(body.batchId, 'retireorder', body.slotToken, body.retireToken));
  if (path.endsWith('/legacy-reconcile')) return json(res, 200, await ozLegacyReconcile(body.supply));
  return json(res, 404, { error: 'Неизвестное действие партии' });
}

async function login(req, res) {
  let body;
  // Тело битое — это не наш клиент, а не повод отвечать 500 и писать стек в лог.
  try { body = JSON.parse((await readBody(req))?.toString() || '{}'); } catch { body = {}; }
  const name = String(body.login ?? '');
  // Логин проверяем до карты промахов и до базы: он идёт половиной ключа «логин|адрес», а длину
  // его задаёт клиент — тело у нас до мегабайта. Такого логина не бывает по построению (okLogin
  // стоит и на заведении учётки), поэтому ответ тот же, что у неверного пароля.
  if (!okLogin(name)) {
    await logUserError({ login: name || null, source: 'login', message: 'Неверный логин или пароль', detail: 'недопустимый формат логина', ua: req.headers['user-agent'] });
    return json(res, 401, { error: 'Неверный логин или пароль' });
  }
  const key = `${name}|${clientIp(req)}`;
  const att = attempts.get(key) ?? { fails: 0, until: 0, at: 0 };
  if (Date.now() < att.until) {
    await logUserError({ login: name || null, source: 'login', message: 'Слишком много попыток, подожди минуту', detail: `ip=${clientIp(req)}`, ua: req.headers['user-agent'] });
    return json(res, 429, { error: 'Слишком много попыток, подожди минуту' });
  }
  // Промах засчитываем ДО проверки пароля. Раньше счётчик рос после паузы в секунду, и залп
  // параллельных запросов успевал проверить все присланные пароли раньше, чем срабатывала
  // блокировка: 500 попыток проходили насквозь, а «блокировка на минуту» вставала задним числом.
  att.fails += 1;
  att.at = Date.now();
  if (att.fails >= ATTEMPT_MAX) {
    att.until = Date.now() + ATTEMPT_LOCK;
    att.fails = 0;
    console.warn(`! ${ATTEMPT_MAX} неверных входов «${name || '—'}» с ${clientIp(req)}, пауза минуту`);
  }
  // Чистим по времени последнего промаха, а не по «промахов ноль»: с прежним условием запись
  // с одним-четырьмя промахами не удалялась никогда, и перебор логинов раздувал карту вопреки
  // замыслу. Заблокированные не трогаем. Счётчик теперь живёт минуту от последнего промаха —
  // на защите это не сказывается: при блокировке он и раньше обнулялся.
  if (attempts.size >= 1000) {
    const now = Date.now();
    for (const [k, v] of attempts) {
      if (now >= v.until && now - v.at > ATTEMPT_LOCK) attempts.delete(k);
    }
  }
  if (!attempts.has(key) && attempts.size >= 5000) {
    const now = Date.now();
    let evicted = false;
    for (const [k, v] of attempts) {
      if (now >= v.until) { attempts.delete(k); evicted = true; break; }
    }
    if (!evicted) {
      await logUserError({ login: name || null, source: 'login', message: 'Слишком много попыток, подожди минуту', detail: `ip=${clientIp(req)}`, ua: req.headers['user-agent'] });
      return json(res, 429, { error: 'Слишком много попыток, подожди минуту' });
    }
  }
  attempts.set(key, att);
  const u = await findUser(name);
  // Один ответ на «нет такого» и «пароль не тот»: иначе форма подсказывает, какие логины есть.
  if (!u || u.disabled || !passOk(String(body.password ?? ''), u.hash)) {
    await new Promise((r) => setTimeout(r, 1000));
    await logUserError({
      login: u?.login ?? (name || null),
      who: u?.name ?? null,
      role: u?.role ?? null,
      source: 'login',
      message: 'Неверный логин или пароль',
      detail: u?.disabled ? 'учётка выключена' : (u ? 'неверный пароль' : 'логин не найден'),
      ua: req.headers['user-agent'],
    });
    return json(res, 401, { error: 'Неверный логин или пароль' });
  }
  attempts.delete(key);
  // Одна учётка — один активный вход. Двое под общим логином неразличимы для замков полок:
  // у обоих одно имя, поэтому чужая полка выглядит своей, и вдвоём идут к одному стеллажу —
  // ровно то, ради чего замки и делались. Новый вход вытесняет старый, а не отбивается:
  // телефон разряжается и теряется, и человек должен иметь возможность войти заново.
  const sid = randomBytes(9).toString('hex');
  (await getDb()).prepare('update user set sid = ? where login = ?').run(sid, u.login);
  res.writeHead(204, { 'set-cookie': makeCookie(isSecure(req), { ...u, sid }) });
  res.end();
}

// Сотрудников заводит старший прямо на складе: новый человек выходит в смену, а не ждёт,
// пока кто-то поправит .env и перезапустит сервер.
async function users(req, res, me) {
  const d = await getDb();
  if (req.method === 'GET') {
    return json(res, 200, {
      users: d.prepare('select login, name, role, disabled from user order by login').all(),
    });
  }
  const b = JSON.parse((await readBody(req))?.toString() || '{}');
  const login = String(b.login ?? '');
  const exists = await findUser(login);
  // Удаление заводилось ради ушедших со склада: выключенная учётка остаётся в списке навсегда,
  // и через год выбор сотрудника — это перебор бывших. Кто может стирать — в mayDelete.
  if (req.method === 'DELETE') {
    if (!exists) return json(res, 404, { error: `нет учётки «${login}»` });
    if (!mayDelete(login, me)) {
      return json(res, 403, {
        error: login === me.login ? 'себя не удалить — попроси другого админа'
          : login === ROOT_LOGIN ? `«${ROOT_LOGIN}» — учётка из .env, её не удалить`
            : 'учётки удаляет админ',
      });
    }
    d.prepare('delete from user where login = ?').run(login);
    console.log(`удалена учётка «${login}» — ${me.login}`);
    return json(res, 200, { deleted: true });
  }
  // Создание — только по явному флагу: иначе опечатка в логине при смене пароля завела бы
  // нового человека вместо правки старого, и в отметках появился бы призрак.
  if (!exists && !b.create) return json(res, 404, { error: `нет учётки «${login}»` });
  if (!okLogin(login)) return json(res, 400, { error: 'логин: 3–20 знаков, латиница, цифры, - и _' });
  if (b.role && !ROLES.includes(b.role)) return json(res, 400, { error: `роль: ${ROLES.join(', ')}` });
  if ((!exists || b.password !== undefined) && String(b.password ?? '').length < 4) {
    return json(res, 400, { error: 'пароль короче четырёх знаков' });
  }
  // Себя нельзя ни разжаловать, ни выключить: последний админ запер бы «Сотрудников»
  // вместе с собой, а другого способа раздать роли нет.
  if (login === me.login && (b.disabled || (b.role && b.role !== me.role))) {
    return json(res, 400, { error: 'себя не выключить и не разжаловать — попроси другого админа' });
  }
  // Учётка из APP_PIN_LEAD всегда админ, и это не про доверие, а про путь назад: разжаловав
  // её, второй админ запер бы систему на себе одном — вернуть роль было бы некому, а .env
  // такую учётку уже не чинит, он смотрит «есть ли живой админ».
  // Имя туда же: под ним эта учётка стоит в списке сотрудников, и «Кладовщик Вася» вместо
  // «Админ» — это спрятать путь назад, а не переименовать человека. Пароль менять можно
  // и нужно: сразу после первого входа он лежит открытым в .env.
  if (login === ROOT_LOGIN && (b.disabled || b.name !== undefined || (b.role && b.role !== 'admin'))) {
    return json(res, 403, {
      error: `«${ROOT_LOGIN}» — учётка из .env: всегда админ, её не выключить и не переименовать`,
    });
  }
  // Старшему оставлено ровно то, ради чего экран заводился: вывести нового сборщика в смену
  // прямо на складе. Роли раздаёт админ — иначе запрет обходился бы заведением второго
  // старшего, а это та же смена роли, только через дверь.
  if (me.role !== 'admin') {
    if (b.role !== undefined && b.role !== 'picker') return json(res, 403, { error: 'роли раздаёт админ' });
    if (exists && exists.role !== 'picker' && login !== me.login) {
      return json(res, 403, { error: 'учётки старших и админов ведёт админ' });
    }
  }
  if (!exists) {
    const userName = String(b.name ?? login).slice(0, 40);
    d.prepare('insert into user (login, name, role, hash, createdAt) values (?, ?, ?, ?, ?)').run(
      login, userName, b.role ?? 'picker',
      hashPass(String(b.password ?? '')), Date.now());
    console.log(`заведена учётка «${login}» (${b.role ?? 'picker'}) — ${me.login}`);
    let warning = null;
    if (warehouseEnabled()) {
      try {
        const seenProfiles = new Set();
        const missing = [];
        for (const acc of ['1', '2']) {
          const ref = msRef(acc);
          if (!ref?.token?.() || !ref.who || seenProfiles.has(ref.profile)) continue;
          seenProfiles.add(ref.profile);
          const hasInDict = async (dict) => {
            const r = await runMsAcc(acc, () => msOnce(`/entity/customentity/${dict}?filter=${encodeURIComponent(`name=${userName}`)}`, undefined, 'GET'));
            if (!r.ok) return true;
            const data = await r.json();
            return Array.isArray(data?.rows) ? data.rows.some((row) => String(row.name) === userName) : true;
          };
          const [inMove, inLoss] = await Promise.all([hasInDict(ref.who.move.dict), hasInDict(ref.who.loss.dict)]);
          if (!inMove || !inLoss) missing.push(ref.profile);
        }
        if (missing.length) {
          warning = `Учётка создана, но имени «${userName}» нет в справочнике сотрудников МойСклада — добавь его туда для складских документов`;
        }
      } catch {}
    }
    return json(res, 200, { created: true, ...(warning && { warning }) });
  }
  const set = [], val = [];
  if (b.name !== undefined) (set.push('name = ?'), val.push(String(b.name).slice(0, 40)));
  if (b.role !== undefined) (set.push('role = ?'), val.push(b.role));
  if (b.disabled !== undefined) (set.push('disabled = ?'), val.push(b.disabled ? 1 : 0));
  if (b.password !== undefined) (set.push('hash = ?'), val.push(hashPass(String(b.password))));
  // Сброс пароля и выключение отзывают прежний вход, в том числе после повторного включения.
  if (b.password !== undefined || b.disabled) set.push('sid = null');
  if (!set.length) return json(res, 400, { error: 'нечего менять' });
  d.prepare(`update user set ${set.join(', ')} where login = ?`).run(...val, login);
  console.log(`учётка «${login}» изменена (${set.map((s) => s.split(' ')[0]).join(', ')}) — ${me.login}`);
  json(res, 200, { updated: true });
}

// Кабинет из куки кладём в хранилище на всё время запроса: дальше его читают и выбор токена,
// и ключи кэшей, не таская параметр через каждую функцию.
export const handler = (req, res) => accStore.run(pickAccount(req.headers.cookie), () => handle(req, res));

const NEW_ORDER_ROUTES = new Set(['/assembly','/assembly/new','/assembly/done','/assembly/lock','/assembly/unlock',
  '/assembly/ki','/assembly/sticker','/assembly/oz/label','/assembly/oz/printed','/assembly/oz/complete','/assembly/take',
  '/assembly/deliver','/assembly/retire','/assembly/demand','/assembly/resend','/assembly/reserves',
  '/assembly/closed','/assembly/trbx','/assembly/barcode','/assembly/stats','/assembly/stats.csv','/assembly/marks','/assembly/marks/code',
  '/assembly/marks.csv','/assembly/marks.json','/wb/api/v3/orders/stickers','/label/search',
  '/assembly/oz/batches','/assembly/oz/batches/preview','/assembly/oz/batches/confirm',
  '/assembly/oz/batches/demand','/assembly/oz/batches/retire','/assembly/oz/batches/retire-preview',
  '/assembly/oz/batches/legacy-reconcile','/assembly/oz/batches/legacy']);
const newRouteAllowed = path => newOrdersEnabled() && (NEW_ORDER_ROUTES.has(path)
  || (path === '/assembly/loss' && warehouseEnabled()));


async function withNewOrderRequest(req, info, fn) {
  const {path,url,role}=info;
  if(path==='/assembly/loss' && req.method==='POST' && !isLead(role)) throw Object.assign(new Error('это может только старший смены'),{status:403});
  if (path === '/assembly/reserves') {
    if (!isLead(role)) throw Object.assign(new Error('это может только старший смены'), { status: 403 });
    return fn();
  }
  const ozLabelRequest = platformOf() === 'oz' && ((path === '/assembly/oz/label' && req.method === 'GET')
    || (path === '/assembly/oz/printed' && req.method === 'POST'));
  if (ozLabelRequest && !newOrderActivation().accounts.some(a => a.id === accId() && a.platform === 'oz')) {
    throw Object.assign(new Error('FBS: кабинет Ozon не разрешён'), { status: 423 });
  }
  // Reprinting a successful local ship never admits an order for external writes.
  if (ozLabelRequest && req.method === 'GET') return fn();
  // Batch routes build admission only from the saved, server-owned snapshot after role checks.
  // A stale day-wide client must reach the explicit rejection without admitting all day postings.
  if (path.startsWith('/assembly/oz/batches') || (platformOf()==='oz' && ['/assembly/demand','/assembly/retire'].includes(path))) return fn();
  // Read lists contain only resources of this epoch; they must never create a write context.
  if(['/assembly','/assembly/new','/assembly/closed','/assembly/stats','/assembly/stats.csv','/assembly/marks','/assembly/marks/code',
    '/assembly/marks.csv','/assembly/marks.json','/label/search'].includes(path) && req.method==='GET') return fn();
  if(path==='/assembly/done' && req.method==='GET' && platformOf()==='wb') {
    const id=new URL(url,'http://x').searchParams.get('supply');
    if(!ownedNewResource('wb.supply',id,accId())) throw Object.assign(new Error('FBS: поставка вне новой эпохи'),{status:423});
    return fn(); // Опрос отметок не создаёт допуска к внешним записям отменённых заказов.
  }
  if(path==='/assembly/take' && req.method==='POST') return fn(); // context is built from server-selected picked IDs
  const body = JSON.parse((await readBody(req))?.toString() || '{}');
  if (ozLabelRequest && Array.isArray(body.labels) && body.labels.length > 0 && body.labels.length <= 100) {
    const db = await getDb();
    const local = body.labels.every(label => {
      if (typeof label?.posting !== 'string') return false;
      const row = db.prepare('SELECT result,err,supply FROM oz_ship WHERE posting=?').get(label.posting);
      return !!ozLabelChildren(row) && row.supply === label.supply;
    });
    // Print acknowledgement changes only the saved local print state, including legacy rows.
    if (local) return fn();
  }
  const q=new URL(url,'http://x').searchParams;
  const supply=body.supply ?? q.get('supply');
  if (platformOf() === 'wb' && req.method === 'POST' && ['/assembly/demand', '/assembly/deliver', '/assembly/retire', '/assembly/loss'].includes(path)
    && wbTakePlans(accId()).some((p) => p.supply === supply)) {
    await reconcileClosedTakes();
    if (wbTakePlans(accId()).some((p) => p.supply === supply)) {
      throw Object.assign(new Error('Сначала продолжите незавершённый запуск поставки'), { status: 409 });
    }
  }
  if (warehouseEnabled() && ['/assembly/lock', '/assembly/unlock'].includes(path)
    && req.method === 'POST' && /^task:\d+$/.test(String(supply))) {
    const task = taskRow(await getDb(), String(supply).slice(5));
    if (!task || task.closedAt) throw Object.assign(new Error('Задание на перемещение не найдено или закрыто'), { status: 404 });
    return fn();
  }
  // Замок полки меняет только местное состояние: отмена одного заказа не закрывает остальные.
  // Допуск конкретных заказов проверяется отдельно при скане и внешней записи.
  if (platformOf() === 'wb' && ['/assembly/lock', '/assembly/unlock'].includes(path) && req.method === 'POST') {
    if (!ownedNewResource('wb.supply', supply, accId())) {
      throw Object.assign(new Error('FBS: поставка вне новой эпохи'), { status: 423 });
    }
    return fn();
  }
  // Shelf ownership and polling only touch local state. A day can also contain
  // cancelled or legacy shipments; admitting those would block every remaining shelf.
  // Do not create a provider-write context here: scans and ship still admit exact IDs.
  if (platformOf() === 'oz' && ((path === '/assembly/done' && req.method === 'GET')
    || (['/assembly/lock', '/assembly/unlock'].includes(path) && req.method === 'POST'))) {
    if (!newOrderActivation().accounts.some(a => a.id === accId() && a.platform === 'oz')) {
      throw Object.assign(new Error('FBS: кабинет Ozon не разрешён'), { status: 423 });
    }
    if (!/^oz:\d{4}-\d{2}-\d{2}$/.test(String(supply))) {
      throw Object.assign(new Error('Нужен день сборки Ozon'), { status: 400 });
    }
    return fn();
  }
  let ids=[...new Set([...(body.orders ?? []),...markIds(body),...(body.labels ?? []).map(x=>x.posting),...(q.has('id')?[q.get('id')]:[])].map(x=>String(x).split('#')[0]))];
  let aggregate=null;
  if(platformOf()==='wb' && supply) {
    const owned=ownedNewResource('wb.supply',supply,accId());
    if(!owned || (ids.length && ids.some(id=>!owned.includes(id)))) throw new Error('FBS: поставка вне новой эпохи');
    if(path==='/assembly/loss' && req.method==='POST') {
      ids=owned;
      aggregate={kind:'wb.loss',id:supply,ids:owned,lossIds:lostIds(await doneOf(supply)).map(String).sort()};
    } else if(['/assembly/deliver','/assembly/retire'].includes(path) && req.method==='POST') {
      ids=owned;aggregate={kind:path==='/assembly/retire'?'wb.retire':'wb.deliver',id:supply,ids:owned};
    } else if(['/assembly/resend','/assembly/demand','/assembly/barcode','/assembly/trbx'].includes(path)) {
      ids=owned;aggregate={kind:'wb.active',id:supply,ids:owned,
        purpose:path==='/assembly/resend'?'resend':path==='/assembly/demand'?'demand':'read'};
    } else if(!ids.length) { ids=owned; aggregate={kind:'wb.supply',id:supply,ids:owned}; }
  }
  if(platformOf()==='oz' && !ids.length && supply) {
    const rows=(await getDb()).prepare('SELECT posting FROM oz_ship WHERE supply=?').all(supply);
    ids=[...new Set(rows.map(r=>r.posting))];
    if(!ids.length) ids=(await ozPostings()).filter(p=>`oz:${mskDay(p.shipment_date)}`===supply).map(p=>p.posting_number);
  }
  if(platformOf()==='oz' && supply) aggregate={kind:'oz.day',id:supply};
  return withNewOrders({account:accId(),platform:platformOf(),ids,aggregate},fn);
}

// Учётку читаем из базы по логину из куки: роль и имя могли поменять посреди смены, а кука
// живёт месяц. Отключённый сотрудник перестаёт работать сразу, не дожидаясь конца сессии.
async function session(cookieHeader) {
  const s = checkAuth(cookieHeader);
  if (!s) return null;
  // Ошибку базы наружу не глушим: «сбой сервера» от листенера честнее, чем «войди заново»,
  // после которого человек вводит пароль и получает то же самое.
  const u = await findUser(s.login);
  if (!u || u.disabled) return null;
  // Сессия одна на учётку: вход с другого телефона перезаписал sid, и эта кука больше не наша.
  // Пустой sid — это свой же выход, и говорить про «другой телефон» там неправда.
  if (u.sid !== s.sid) return { gone: u.sid ? 'other' : 'out', login: u.login, name: u.name || u.login, role: u.role };
  return { login: u.login, name: u.name || u.login, role: u.role, sid: u.sid };
}

async function assertSessionWriteAllowed() {
  const me = meStore.getStore();
  // Самостоятельный worker работает по своему допуску; HTTP-запись хранит исходную сессию.
  if (!me) return;
  const current = await findUser(me.login);
  const inBgReserve = backgroundReserveStore.getStore() === true;
  if (!current || current.disabled || current.role !== me.role || (!inBgReserve && current.sid !== me.sid)) {
    throw Object.assign(new Error('Доступ или сессия изменились — войдите заново перед продолжением операции'), { status: 403 });
  }
}

const receivingCtrl = createReceivingController({
  getDb, ms, msExportPdf, msRef, msStores, runMsAcc, docWhoFor, storeSlots, msMeta, msTime,
  readPagedRows, withWarehouseWriteIntent, verifyWarehouseDocument,
  meName, meLogin, isLead, barcodeFilter, fromRuLayout, stripChz, gtinOf, readableKi,
  pad14, slotKey, readBody, json,
});
export const resetReceivingCaches = () => receivingCtrl.clearCaches();

const returnsCtrl = createReturnsController({
  getDb, getDataDir: () => DATA, ms, msRef, msStores, runMsAcc, docWhoFor, storeSlots, msMeta, msTime,
  withWarehouseWriteIntent, meName, isLead, barcodeFilter, fromRuLayout, stripChz, gtinOf, readableKi,
  slotKey, readBody, json,
});
export const resetReturnsCaches = () => returnsCtrl.clearCaches();
export const resetMsCaches = () => {
  storeSlotsCache.clear();
  spreadCache.clear();
  msQueues[1].resetRate();
  msQueues[2].resetRate();
};

const authErrorLogSeen = new Map(); // login:why → at
async function handle(req, res) {
  const url = req.url ?? '/';
  const path = url.split('?')[0];
  const route = parseProxy(url);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers.origin !== undefined) {
    // SameSite не отделяет соседние origin одного сайта, включая разные порты.
    const expected = `${isSecure(req) ? 'https' : 'http'}://${req.headers.host}`;
    if (req.headers.origin !== expected) return json(res, 403, { error: 'Запрос с другого сайта запрещён. Открой приложение по его адресу' });
  }

  if (path === '/health/ready' && req.method === 'GET') {
    try {
      const d = await getDb();
      const users=d.prepare("SELECT hash FROM user WHERE disabled=0 AND role IN ('admin','lead','picker')").all();
      if(!users.some(row=>/^[0-9a-f]{32}:[0-9a-f]{64}$/.test(row.hash ?? ''))) throw new Error('Нет рабочей учётной записи');
      if (process.env.FBS_ACTIVATION_FILE) {
        checkNewOrderStorage();
        if (warehouseEnabled()) checkWarehouseStorage();
      }
      return json(res, 200, { ready: true });
    } catch {
      return json(res, 503, { ready: false, error: 'Недоступна рабочая база или журнал приложения' });
    }
  }

  if(process.env.FBS_ACTIVATION_FILE && path==='/assembly/loss' && !warehouseEnabled()) return json(res,423,{
    error:'Списание недостачи закрыто: перенос заказов в поставку отмены ещё не подключён. Документы и остатки не изменены.'});

  // До session/getDb: даже GET старого операционного интерфейса может писать в базу или Ozon.
  if (operationalRouteBlocked(path) && !newRouteAllowed(path) && !warehouseRouteAllowed(path, req.method)) return json(res, 423, { error: 'Рабочие операции закрыты до отдельного допуска новых заказов' });

  if (path === '/login' && req.method === 'POST') return login(req, res);

  const s = await session(req.headers.cookie);
  const me = s?.gone ? null : s;
  const role = me?.role ?? null;

  if (!me && !PUBLIC.has(path)) {
    // Вытесненной сессии говорим прямо, что случилось: иначе выглядит как «выкинуло само»,
    // и человек лезет искать поломку вместо того, чтобы просто войти заново.
    const why = s?.gone === 'other' ? 'Под этой учёткой вошли с другого телефона'
      : s?.gone === 'out' ? 'Вход закончился — войди заново'
        : 'нужен вход';
    if (s?.gone && path !== '/client-errors') {
      const k = `${s.login}:${why}`;
      if (Date.now() - (authErrorLogSeen.get(k) ?? 0) > 60_000) {
        setCached(authErrorLogSeen, k, Date.now(), 200);
        await logUserError({
          login: s.login, who: s.name, role: s.role,
          account: accId(), platform: platformOf(),
          source: 'auth', message: why, detail: path, ua: req.headers['user-agent'],
        });
      }
    }
    if (route || path.startsWith('/assembly') || path.startsWith('/label') || path.startsWith('/slot')
      || path.startsWith('/spread') || path.startsWith('/task') || path.startsWith('/receiving') || path.startsWith('/returns')
      || path === '/me' || path === '/users' || path.startsWith('/client-errors')) {
      return json(res, 401, { error: why });
    }
    res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(LOGIN_PAGE);
  }

  // Дальше всё, что пишет отметки и замки, подписывается именем из учётки — см. meName().
  if (me) return meStore.run(me, () => authed(req, res, { url, path, route, me, role }));
  return authed(req, res, { url, path, route, me, role });
}

async function authed(req, res, { url, path, route, me, role, admitted = false }) {
  if(warehouseRouteAllowed(path, req.method) && !currentWarehouseContext()) {
    try { return await withWarehouseRequest({path, method:req.method, account:accId(), login:me?.login},
      () => authed(req,res,{url,path,route,me,role,admitted:true})); }
    catch(e) { return json(res,e.status ?? 502,{error:e.message}); }
  }
  if(newRouteAllowed(path) && !admitted) {
    try { return await withNewOrderRequest(req,{path,url,role},()=>authed(req,res,{url,path,route,me,role,admitted:true})); }
    catch(e) { return json(res,e.status ?? 423,{error:e.message}); }
  }
  if (path === '/assembly/guard/marking') {
    if(process.env.FBS_ACTIVATION_FILE) return json(res,423,{error:'Адресный legacy-допуск выключен для новой эпохи'});
    if (!isLead(role)) return json(res, 403, { error: 'это может только старший смены' });
    if (req.method !== 'POST') return json(res, 405, { error: 'только POST' });
    if (platformOf() !== 'wb' || !mayWriteProd()) return json(res, 405, { error: 'запись в боевой WB закрыта' });
    try {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      // Передача маркировки не означает локальную сборку/печать: старые отметки не создаём.
      await withAdmittedMarking({ account: accId(), orderId: body.orderId, sgtin: body.sgtin },
        () => wb(`/api/v3/orders/${body.orderId}/meta/sgtin`, 'PUT', { sgtins: [body.sgtin] }));
      return json(res, 200, { sent: true, repeatBlocked: true, localMarksRestored: false });
    } catch (e) {
      // В том числе при потерянном ответе запись попытки остаётся: нужен readback, не повтор.
      return json(res, e.status ?? 502, { error: 'Маркировка не подтверждена: требуется проверка допуска и результата без повтора' });
    }
  }
  if (path === '/users') {
    if (!isLead(role)) return json(res, 403, { error: 'это может только старший смены' });
    if (!['GET', 'POST', 'DELETE'].includes(req.method)) return json(res, 405, { error: 'GET, POST или DELETE' });
    return users(req, res, me);
  }

  if (path === '/me') {
    return json(res, 200, {
      role, login: me.login, name: me.name, sandbox: isSandbox(), account: accId(), accounts: accounts(),
    });
  }
  if (path === '/client-errors') {
    return await clientErrorsRoute(req, res, url, me, role);
  }

  // Этикетку на коробку клеит вся смена, поэтому роль здесь не проверяется — в отличие
  // от /ms/*, где токен даёт весь МойСклад целиком.
  if (path === '/label/search' && req.method === 'GET') {
    try {
      const sp = new URL(url, 'http://x').searchParams;
      return await labelSearch(res, sp.get('q'), { withStock: sp.get('stock') === '1' });
    } catch (e) {
      return json(res, 502, { error: e.message });
    }
  }

  // Ячейки — работа всей смены: перекладывают и считают сборщики, а не старший. Наружу
  // отсюда уходят только имена товаров и количества, поэтому роль не проверяется — в отличие
  // от /ms/*, где тем же токеном виден весь МойСклад целиком.
  if (path.startsWith('/slot') || path.startsWith('/spread') || path.startsWith('/task')) {
    try {
      const q = new URL(url, 'http://x').searchParams;
      if (path.startsWith('/slot/check')) {
        try { return await inventoryRoute(req, res, path, q, me, role); }
        catch (e) { return json(res, e.status ?? (e instanceof SyntaxError ? 400 : 502), { error: e.message }); }
      }
      // Задание на перемещение: сканируют все, заводит, формирует и закрывает старший —
      // перемещение проводится сразу и двигает боевые остатки.
      if (path === '/task/list' && req.method === 'GET') return json(res, 200, { tasks: await taskList() });
      if (path === '/task' && req.method === 'GET') {
        const st = await taskState(q.get('id'));
        if (!st) return json(res, 404, { error: 'задания нет' });
        // Открытая на телефоне полка — активность, как в «Сборке»: продлеваем ровно её.
        await touchMine(`task:${st.task.id}`, me?.login, q.get('group') ?? '');
        return json(res, 200, st);
      }
      if (path === '/task/scan' && req.method === 'POST') return await taskScan(req, res);
      if (path === '/task/undo' && req.method === 'POST') return await spreadUndo(req, res, q.get('id'), q.get('at'));
      if (['/task', '/task/move', '/task/close'].includes(path) && req.method === 'POST') {
        if (!isLead(role)) return json(res, 403, { error: 'задания на перемещение ведёт старший' });
        return path === '/task' ? await taskCreate(req, res)
          : path === '/task/move' ? await taskMove(req, res) : await taskClose(req, res);
      }
      if (path === '/slots' && req.method === 'GET') {
        // Одно имя — одна строка списка: склады называют ячейки одинаково, а склад документа
        // берётся из строки, которую перекладывают, а не отсюда.
        const uniq = new Map();
        for (const s of await slotsAll()) if (!uniq.has(slotKey(s.name))) uniq.set(slotKey(s.name), { id: s.id, name: s.name });
        return json(res, 200, {
          slots: [...uniq.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true })),
        });
      }
      if (path === '/slot' && req.method === 'GET') return await slotStock(res, q.get('name'));
      if (path === '/slot/where' && req.method === 'GET') return await slotWhere(res, q.get('id'));
      if (path === '/slot/move' && req.method === 'POST') return await slotMove(req, res);
      if (path === '/slot/loss' && req.method === 'POST') return await slotCorrections(req, res);
      if (path === '/slot/count' && req.method === 'POST') return await slotCorrections(req, res, true);
      // Раскладка сектора. Сканируют её всей сменой, как и остальные ячейки, а вот документы
      // собирает старший: перемещение проводится сразу и двигает боевые остатки — такие кнопки
      // в приложении всегда его.
      if (path === '/spread/sectors' && req.method === 'GET') return await spreadSectors(res);
      if (path === '/spread/open' && req.method === 'POST') return await spreadOpen(req, res);
      if (path === '/spread/target' && req.method === 'POST') return await spreadTarget(req, res);
      if (path === '/spread/scan' && req.method === 'POST') return await spreadScan(req, res);
      if (path === '/spread/undo' && req.method === 'POST') return await spreadUndo(req, res, q.get('id'), q.get('at'));
      if (path === '/spread' && req.method === 'GET') return json(res, 200, await spreadState(q.get('src')));
      if (path === '/spread/move' && req.method === 'POST') {
        if (!isLead(role)) return json(res, 403, { error: 'документы собирает старший' });
        return await spreadMove(req, res);
      }
      if (path === '/spread/enter' && req.method === 'POST') {
        if (!isLead(role)) return json(res, 403, { error: 'приходом помечает старший' });
        return await spreadEnter(req, res);
      }
      return json(res, 404, { error: 'нет такой ручки' });
    } catch (e) {
      return json(res, e.status ?? 502, { error: e.message });
    }
  }

  // Приёмка товара за ПК со сканером: все документы на этой фазе — строго черновики.
  if (path.startsWith('/receiving')) {
    try {
      const q = new URL(url, 'http://x').searchParams;
      return await receivingCtrl.handle(req, res, path, q, me, role);
    } catch (e) {
      const extra = {};
      if (e.wrongStore) Object.assign(extra, { wrongStore: e.wrongStore, wrongStoreName: e.wrongStoreName, foundName: e.foundName });
      if (e.notFound) Object.assign(extra, { notFound: true, code: e.code });
      if (e.conflict) Object.assign(extra, { conflict: true, code: e.code });
      if (e.moveDeleted) extra.moveDeleted = true;
      if (e.moveApplicable) extra.moveApplicable = true;
      return json(res, e.status ?? (e instanceof SyntaxError ? 400 : 502), { error: e.message, ...extra });
    }
  }

  // Раздел «Возвраты»: все документы МС (enter/move) на этой фазе — строго черновики.
  if (path.startsWith('/returns')) {
    try {
      const q = new URL(url, 'http://x').searchParams;
      return await returnsCtrl.handle(req, res, path, q, me, role);
    } catch (e) {
      const extra = {};
      if (e.wrongStore) Object.assign(extra, { wrongStore: e.wrongStore, wrongStoreName: e.wrongStoreName, foundName: e.foundName });
      if (e.notFound) Object.assign(extra, { notFound: true, code: e.code });
      if (e.conflict) Object.assign(extra, { conflict: true, code: e.code });
      if (e.duplicate) Object.assign(extra, { duplicate: true, sessionId: e.sessionId, itemId: e.itemId });
      return json(res, e.status ?? (e instanceof SyntaxError ? 400 : 502), { error: e.message, ...extra });
    }
  }

  // Кабинет у каждого телефона свой: на складе одновременно разбирают поставки обоих.
  if (path === '/account' && req.method === 'POST') {
    const { id } = JSON.parse((await readBody(req))?.toString() || '{}');
    if (!accounts().some((a) => a.id === id)) return json(res, 400, { error: 'нет такого кабинета' });
    res.writeHead(204, { 'set-cookie': accCookie(isSecure(req), id) });
    return res.end();
  }

  if (path === '/logout' && req.method === 'POST') {
    // Гасим сессию и на сервере: удалённая у телефона кука сама по себе продолжала бы
    // работать, если её кто-то успел скопировать.
    if (me) (await getDb()).prepare('update user set sid = null where login = ?').run(me.login);
    res.writeHead(204, { 'set-cookie': 'fbs_auth=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict' + (isSecure(req) ? '; Secure' : '') });
    return res.end();
  }

  if (path.startsWith('/assembly')) {
    if (path.startsWith('/assembly/oz/batches')) {
      if (!isLead(role)) return json(res, 403, { error: 'Партии оформляет только старший смены' });
      try { return await ozBatchRoute(req, res, url); }
      catch(e) { return json(res, e.status ?? 502, { error: e.message }); }
    }
    // Запуск в сборку и передача в доставку — только старший смены: и то и другое необратимо,
    // вынуть задание из поставки WB не даёт, открыть закрытую — тоже.
    // Итоги и выгрузка реестра — туда же: это работа всей смены за всё время, чужие коды
    // маркировки и чужие имена. Сборщику для сборки они не нужны ни в каком виде.
    if (['/assembly/take', '/assembly/deliver', '/assembly/retire', '/assembly/resend', '/assembly/closed',
      '/assembly/loss', '/assembly/trbx', '/assembly/stats', '/assembly/stats.csv', '/assembly/marks', '/assembly/marks/code', '/assembly/marks.csv',
      '/assembly/marks.json', '/assembly/reserves',
      '/assembly/demand'].includes(path)
      && !isLead(role)) {
      return json(res, 403, { error: 'это может только старший смены' });
    }
    try {
      if (path === '/assembly' && req.method === 'GET') {
        return await assembly(res, new URL(url, 'http://x').searchParams.get('supply'));
      }
      // Отметки отдаём отдельно и без похода в WB: телефоны опрашивают их часто, чтобы видеть,
      // что собрали соседи, а полный /assembly — это семь запросов к WB.
      if (path === '/assembly/done' && req.method === 'GET') {
        const q = new URL(url, 'http://x').searchParams;
        const id = q.get('supply');
        await touchMine(id, me.login, q.get('group'));
        // Заодно сверяем состав поставки: раньше доложенные старшим задания не появлялись
        // у сборщика, пока он сам не нажмёт «Обновить». Кэш и склейка держат это в одном
        // переборе WB на всю смену раз в минуту, сколько бы телефонов ни опрашивало.
        const closed = await isClosed(ck(id));
        // У закрытой поставки состав пересобирать незачем — телефон и так уходит с неё.
        const known = closed ? null : platformOf() === 'oz' ? ozSupplyContext(id) : ordersCache.get(ck(id))?.supply;
        const fresh = known ? await placedOrders(known, 60_000).catch(() => null) : null;
        // since=0 (или без него) — «отдай всё»: так телефон начинает и так же чинится, если
        // его картина разошлась с базой.
        const since = Number(q.get('since')) || 0;
        const marks=await doneOf(id);
        return json(res, 200, {
          done: since ? await doneSince(id, since) : marks,
          n: await doneCount(id),
          locks: await locksOrNull(id),
          ...(platformOf() === 'oz' && { ozShipped: await ozShippedOf(id ? { id } : null,true) }),
          stamp: fresh ? stampOf(fresh.orders) : null,
          ...(fresh && { removedLost: removedLostOf(id,fresh.orders,marks) }),
          ...(closed && { closed: true }),
        });
      }
      if (path === '/assembly/done' && req.method === 'POST') return await mark(req, res);
      if (path === '/assembly/lock' && req.method === 'POST') return await lock(req, res, false);
      if (path === '/assembly/unlock' && req.method === 'POST') return await lock(req, res, true);
      if (path === '/assembly/ki' && req.method === 'POST') return await saveKi(req, res);
      if (path === '/assembly/sticker' && req.method === 'POST') return await saveSticker(req, res);
      if (path === '/assembly/oz/label' && req.method === 'GET') {
        return await ozLabel(res, new URL(url, 'http://x').searchParams);
      }
      if (path === '/assembly/oz/printed' && req.method === 'POST') return await ozPrinted(req, res);
      if (path === '/assembly/oz/complete' && req.method === 'POST') return await ozComplete(req, res);
      if (path === '/assembly/stats' && req.method === 'GET') {
        return await stats(res, new URL(url, 'http://x').searchParams);
      }
      if (path === '/assembly/stats.csv' && req.method === 'GET') {
        return await statsCsv(res, new URL(url, 'http://x').searchParams);
      }
      if (path === '/assembly/marks' && req.method === 'GET') {
        return await marksList(res, new URL(url, 'http://x').searchParams);
      }
      if (path === '/assembly/marks/code' && req.method === 'GET') {
        return await marksCode(res, new URL(url, 'http://x').searchParams);
      }
      if (path === '/assembly/marks.csv' && req.method === 'GET') {
        return await marksCsv(res, new URL(url, 'http://x').searchParams.get('supply'));
      }
      if (path === '/assembly/marks.json' && req.method === 'GET') return await marksJson(res);
      if (path === '/assembly/new' && req.method === 'GET') {
        // Ответ /orders/new весит больше мегабайта. Старшему нужна голова очереди — те задания,
        // которые уйдут в сборку первыми, — и общее количество, а не все 1800 строк.
        const fresh = await wb('/api/v3/orders/new');
        if (!Array.isArray(fresh?.orders)) throw new Error('WB: нет полного ответа списка новых заданий');
        const fetched = fresh.orders;
        const orders = newOrdersEnabled() ? fetched.filter(eligibleCreation) : fetched;
        const head = orders.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).slice(0, HEAD);
        // Сколько из них без маркировки — иначе количество под тумблер набирают вслепую.
        // Упасть на этом лента новых не имеет права: справочник МойСклада к запуску в сборку
        // не обязателен, без разбивки экран просто работает как раньше.
        let split = null;
        try { split = await splitMarked(orders); } catch (e) { console.error(`разбивка новых: ${e.message}`); }
        // Сколько кодов поставки ждут досыла в WB — тем же запросом, что и очередь: экран
        // старшего открывают один раз, а число ему нужно на самой кнопке, иначе про него
        // вспоминают, только когда поставка уже уехала и досылать некуда.
        const supply = new URL(url, 'http://x').searchParams.get('supply');
        const waiting = supply ? (await getDb())
          .prepare("select orderId from mark where supply = ? and src = 'wb' and ki is not null and wbAt is null")
          .all(sup(supply)) : [];
        const wait = (await withStatus(waiting.map(r=>({id:Number(r.orderId)})))).filter(o=>!o.cancel).length;
        if (newOrdersEnabled()) {
          await reconcileClosedTakes().catch((e) => console.error(`сверка закрытых запусков WB: ${e.message}`));
        }
        const plans = newOrdersEnabled() ? wbTakePlans(accId()).map(p=>({
          name:p.name,supply:p.supply,planned:p.planned.length,confirmed:p.confirmed.length,
          remaining:p.planned.length-p.confirmed.length,unknown:p.status==='unknown',
        })) : [];
        return json(res, 200, {
          count: orders.length, plain: split?.plain ?? null, marked: split?.marked ?? null,
          supplyName: newSupplyName(),
          pendingTake: plans[0] ?? null,
          pendingTakes: plans,
          wait, shown: head.length, orders: head.map(slim),
        });
      }
      if (path === '/assembly/closed' && req.method === 'GET') {
        const days = Number(new URL(url, 'http://x').searchParams.get('days')) || 2;
        return json(res, 200, { supplies: await closedSupplies(Math.min(days, 30)) });
      }
      // Запуск в сборку идёт минуты: пятьсот заданий — это пачки PATCH, отгрузка и снятие
      // проведения с заказов. Кнопка на телефоне на это время гаснет, но перезагрузка страницы
      // её возвращает, и старший, решивший, что «зависло», заводил вторую поставку теми же
      // заданиями (13.08.2026 — две «13.08 альфа день»). Замок общий на сервере: он
      // переживает и перезагрузку, и второй телефон.
      if (path === '/assembly/take' && req.method === 'POST') {
        const job = `take:${accId()}`;
        const busy = await lockOn(job, TAKE_TTL);
        if (busy) {
          return json(res, 409, { error: `Запуск в сборку уже идёт (${busy} с). `
            + 'Дождись ответа — поставка заводится, повтор создаст вторую. '
            + 'Если приложение перезапускали, сперва посмотри список поставок: она могла завестись.' });
        }
        // В прежнем режиме без плана после ошибки сохраняем замок до TTL.
        const planned=newOrdersEnabled();
        try {
          const r = await take(req, res);
          if(!planned)await lockOff(job);
          return r;
        } finally {
          // План и журнал попыток защищают продолжение после ошибки; замок нужен лишь выполняющемуся запросу.
          if(planned)await lockOff(job);
        }
      }
      if (path === '/assembly/deliver' && req.method === 'POST') return await deliver(req, res);
      if (path === '/assembly/retire' && req.method === 'POST') return await retire(req, res);
      if (path === '/assembly/loss' && req.method === 'POST') return await writeOff(req, res);
      if (path === '/assembly/demand' && req.method === 'POST') return await remakeDemand(req, res);
      if (path === '/assembly/resend' && req.method === 'POST') return await resend(req, res);
      // Отдельной ручкой — чтобы QR закрытой поставки можно было напечатать ещё раз: в списке
      // открытых её уже нет, а водителю она нужна.
      if (path === '/assembly/barcode' && req.method === 'GET') {
        const q = new URL(url, 'http://x').searchParams;
        return json(res, 200, await supplyBarcode(q.get('supply'), q.get('type')));
      }
      // QR коробов ещё раз: короба у переданной поставки уже не завести, но их стикеры WB
      // отдаёт по-прежнему — а печать могла не дойти до принтера.
      if (path === '/assembly/trbx' && req.method === 'GET') {
        const q = new URL(url, 'http://x').searchParams;
        return json(res, 200, await trbxStickers(q.get('supply')));
      }
      if (path === '/assembly/reserves' && (req.method === 'GET' || req.method === 'POST')) {
        return await reservesRoute(req, res);
      }
      return json(res, 404, { error: 'not found' });
    } catch (e) {
      console.error(`${req.method} ${path} → ${e.message}`);
      return json(res, 502, { error: e.message });
    }
  }

  if (route) {
    // Прокси нужен приложению ровно под стикеры — единственный путь, которым фронт ходит в WB
    // напрямую. Всё пишущее живёт в своих ручках /assembly/*, где проверяется роль. Поэтому
    // здесь сборщику оставлено только чтение: под WB_WRITE=1 (а на смене он стоит всегда)
    // mayWrite пропускал любой путь и метод, и любой вошедший мог из консоли телефона передать
    // поставку в доставку мимо кнопки старшего или обнулить остатки кабинета.
    // /ms/* фронт не использует вовсе, а токен МойСклада полный — там даже чтение только старшему.
    const readOnly = req.method === 'GET' || WB_PROD_POST.has(route.path.split('?')[0]);
    if (!isLead(role) && (!readOnly || route.kind === 'ms')) {
      return json(res, 403, { error: 'через прокси это может только старший смены' });
    }
    if (req.method !== 'GET' && !mayWrite(route)) {
      return json(res, 405, {
        error: route.kind === 'ms'
          ? 'МойСклад: запись через прокси закрыта'
          : 'запись в боевой WB закрыта, гоняй в песочнице (WB_SANDBOX=1)',
      });
    }
    return proxy(req, res, route);
  }

  return await serveStatic(req, res, url);
}

// Не `import.meta.main`: он появился в Node 24.2, а в репозиториях Ubuntu лежит 20-й и 22-й.
// Там значение было бы undefined — сервер молча вышел бы с кодом 0 и пустым логом, и причину
// на новой машине искали бы в сети и фаерволе, а не в одной строке.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const key = join(ROOT, 'cert', 'key.pem');
  const crt = join(ROOT, 'cert', 'cert.pem');
  const https = existsSync(key) && existsSync(crt);

  // handler асинхронный, а http-сервер его промис не слушает: любой reject — это
  // unhandledRejection, то есть упавший посреди смены сервер (с ним и все замки полок).
  // Достаточно битого тела в POST /login или оборванного на полпути запроса с телефона.
  const listener = (req, res) => handler(req, res).catch((e) => {
    console.error(`${req.method} ${req.url} → ${e.message}`);
    void logUserError({
      account: accId(), platform: platformOf(), source: 'server',
      message: 'сбой сервера', detail: `${req.method} ${req.url} → ${e?.stack || e?.message || e}`,
      ua: req.headers['user-agent'],
    });
    if (!res.headersSent) json(res, 500, { error: 'сбой сервера' });
    else if (!res.writableEnded) res.end();
  });

  const server = https
    ? createHttps({ key: await readFile(key), cert: await readFile(crt) }, listener)
    : createHttp(listener);

  // Без TLS в сеть не раздаём: иначе задания (а при курьерке — и данные покупателя) уедут
  // в открытый Wi-Fi, и камера всё равно не заработает без secure context. На сервере TLS
  // держит nginx на той же машине, и туда как раз нужен localhost — то есть поведение по
  // умолчанию верное и там. HOST оставлен на случай контейнера, где localhost недостижим снаружи.
  // systemd и docker останавливают SIGTERM'ом, Ctrl+C — SIGINT: на обоих закрываем базу, иначе
  // WAL остаётся горячим (см. closeDb). Выходим сами, а не ждём, пока отвалятся телефоны:
  // опрос идёт keep-alive'ом раз в пять секунд, и server.close() висел бы до таймаута.
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.once(sig, () => {
      stopBackgroundProcessing();
      server.closeIdleConnections?.();
      const force = setTimeout(() => {
        closeDb().finally(() => process.exit(0));
      }, 5000);
      force.unref();
      server.close(() => {
        clearTimeout(force);
        closeDb().finally(() => process.exit(0));
      });
    });
  }

  server.listen(PORT, process.env.HOST || (https ? '0.0.0.0' : '127.0.0.1'), () => {
    const proto = https ? 'https' : 'http';
    console.log(`${proto}://localhost:${PORT}${https ? `  (в сети: ${proto}://<IP-мака>:${PORT})` : ''}`);
    if (!https) {
      console.warn('! Сертификата нет: слушаю только localhost, телефон не подключится. Как выпустить — README.md');
    }
    // Учётки лежат в базе, поэтому проверяем их, а не .env: APP_PIN_LEAD нужен ровно один раз,
    // чтобы завести первого старшего.
    getDb().then((d) => {
      const n = d.prepare('select count(*) n from user where disabled = 0').get().n;
      if (!n) console.warn('! ни одной учётки — задай APP_PIN_LEAD и перезапусти, заведётся admin');
    }).catch((e) => console.warn(`! учётки не прочитались: ${e.message}`));
    // Only an explicitly activated v2 manifest plus the separate worker flag can start retries.
    startBackgroundProcessing();
    if (!process.env.SESSION_SECRET) {
      console.warn('! SESSION_SECRET не задан: ключ сгенерирован на этот запуск, после перезапуска все войдут заново');
    }
  });
}
