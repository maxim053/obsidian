// Агрегация статистики и CSV-экспорт для раздела «Итоги».
// Чистые раздельные показатели по площадкам, кабинетам и видам работ — без смешивания в баллы/рубли.

export const IDLE_MS = 15 * 60_000;
const MIN_RATE_MS = 60_000;
const MIN_RATE_EVENTS = 5;
const MIN_RATE_WINDOW_MS = 5 * 60_000;

export const ACCOUNT_META = {
  1: { id: '1', platform: 'wb', name: 'WB · Альфа', short: 'Альфа', cls: 'acc-m' },
  2: { id: '2', platform: 'wb', name: 'WB · Бета', short: 'Бета', cls: 'acc-k' },
  oz: { id: 'oz', platform: 'oz', name: 'Ozon', short: 'Ozon', cls: 'acc-o' },
  'wb:unknown': { id: 'wb:unknown', platform: 'wb', name: 'WB · не определён', short: 'WB ?', cls: 'acc-u' },
};

const mskDayFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' });
const mskHourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Moscow', hour: '2-digit', hourCycle: 'h23' });
const mskDateTimeSecFmt = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const mskDateTimeFmt = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function dayStartMsk(s, def) {
  const str = String(s ?? '').trim();
  const t = /^\d{4}-\d{2}-\d{2}$/.test(str)
    ? Date.parse(`${str}T00:00:00+03:00`)
    : Date.parse(`${str}T00:00:00`);
  return Number.isNaN(t) ? def : t;
}

export function dayKeyMsk(t) {
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0) return '';
  return mskDayFmt.format(new Date(n));
}

export function hourKeyMsk(t) {
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0) return '';
  return mskHourFmt.format(new Date(n)).padStart(2, '0');
}

export function fmtTimeSecMsk(t) {
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0) return '';
  return mskDateTimeSecFmt.format(new Date(n)).replace(',', '');
}

export function fmtTimeMsk(t) {
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0) return '';
  return mskDateTimeFmt.format(new Date(n)).replace(',', '');
}

// Темп считаем только при достаточном окне, чтобы случайные 2 скана за минуту не давали тысяч шт/ч.
export function computeRate(ms, n) {
  if (!ms || !n || ms < MIN_RATE_MS) return null;
  if (ms < MIN_RATE_WINDOW_MS && n < MIN_RATE_EVENTS) return null;
  return Math.round((n / (ms / 3_600_000)) * 10) / 10;
}

export function accMetaOf(acc) {
  const key = String(acc ?? '');
  return ACCOUNT_META[key] ?? { id: key || 'unknown', platform: '', name: key || '—', short: key || '—', cls: 'acc-u' };
}

export function ozSupplyName(id) {
  const day = String(id ?? '').slice(3);
  if (day.length < 10) return String(id ?? '');
  return `Ozon до ${day.slice(8, 10)}.${day.slice(5, 7)}`;
}

// Совместимая с activeSpan из server.mjs свёртка активных промежутков.
function defaultActiveSpan(times) {
  const sorted = [...times].sort((a, b) => a.at - b.at);
  const acc = { ms: 0, n: 0 };
  for (let i = 0; i < sorted.length; i++) {
    const gap = i ? sorted[i].at - sorted[i - 1].at : IDLE_MS;
    if (gap < 0 || gap >= IDLE_MS) continue;
    acc.ms += gap;
    acc.n += 1;
    const k = (acc[sorted[i].kind] ??= { ms: 0, n: 0 });
    k.ms += gap;
    k.n += 1;
  }
  return acc;
}

// Дедупликация событий пачки (кнопка «Все»): все штуки одной пачки с одинаковым batchKey
// дают одно событие в расчёте активного времени, не завышая числитель темпа.
// Разделение времени сотрудника на активную работу (< IDLE_MS) и бездействие (>= IDLE_MS внутри одного дня МСК).
// Ночь между разными календарными днями МСК в бездействие не включается; переход 23:55 -> 00:02 (< IDLE_MS) идёт в активность.
export function computeActivityAndIdle(times) {
  const sorted = [...(times ?? [])]
    .map((t) => Number(t?.at ?? t))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);
  let activeMs = 0;
  let idleMs = 0;
  let idleBreaks = 0;
  let maxIdleMs = 0;
  let activeGaps = 0;
  const byDayRaw = new Map();
  const ed = (dk) => {
    let b = byDayRaw.get(dk);
    if (!b) {
      b = { first: 0, last: 0, activeMs: 0, idleMs: 0, idleBreaks: 0, maxIdleMs: 0 };
      byDayRaw.set(dk, b);
    }
    return b;
  };
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    const curDay = dayKeyMsk(cur);
    if (curDay) {
      const d = ed(curDay);
      d.first = d.first ? Math.min(d.first, cur) : cur;
      d.last = Math.max(d.last, cur);
    }
    if (!i) continue;
    const prev = sorted[i - 1];
    const gap = cur - prev;
    if (gap < 0) continue;
    if (gap < IDLE_MS) {
      activeMs += gap;
      activeGaps += 1;
      if (curDay) ed(curDay).activeMs += gap;
    } else if (curDay && curDay === dayKeyMsk(prev)) {
      idleMs += gap;
      idleBreaks += 1;
      if (gap > maxIdleMs) maxIdleMs = gap;
      const d = ed(curDay);
      d.idleMs += gap;
      d.idleBreaks += 1;
      if (gap > d.maxIdleMs) d.maxIdleMs = gap;
    }
  }
  const activeMinutes = Math.round(activeMs / 60_000);
  const idleMinutes = Math.round(idleMs / 60_000);
  const spanMinutes = activeMinutes + idleMinutes;
  const maxIdleMinutes = Math.round(maxIdleMs / 60_000);
  const idlePct = spanMinutes > 0 && idleMinutes > 0 ? Math.round((idleMinutes / spanMinutes) * 1000) / 10 : 0;
  const avgGapSec = activeGaps > 0 ? Math.round((activeMs / activeGaps) / 1000) : null;
  const byDay = new Map();
  for (const [dk, d] of byDayRaw) {
    const am = Math.round(d.activeMs / 60_000);
    const im = Math.round(d.idleMs / 60_000);
    const sm = am + im;
    byDay.set(dk, {
      first: d.first,
      last: d.last,
      activeMinutes: am,
      idleMinutes: im,
      spanMinutes: sm,
      idleBreaks: d.idleBreaks,
      maxIdleMinutes: Math.round(d.maxIdleMs / 60_000),
      idlePct: sm > 0 && im > 0 ? Math.round((im / sm) * 1000) / 10 : 0,
    });
  }
  return { activeMinutes, idleMinutes, spanMinutes, idleBreaks, maxIdleMinutes, idlePct, avgGapSec, byDay };
}

function parseInvPlaces(placesJson) {
  const arr = safeJson(placesJson, []);
  const map = new Map();
  const accs = new Set();
  for (const p of arr ?? []) {
    const key = String(p?.key ?? '');
    const acc = String(p?.acc ?? '');
    if (acc) accs.add(acc);
    if (key) {
      map.set(key, {
        key,
        acc,
        slot: String(p?.slot ?? key),
        stock: Number(p?.stock) || 0,
        checked: !!p?.checked,
      });
    }
  }
  return { map, accs };
}

function accOfInvPlace(parsed, placeKey) {
  const k = String(placeKey ?? '');
  const found = parsed?.map.get(k)?.acc;
  if (found) return found;
  const idx = k.indexOf(':');
  if (idx > 0) {
    const pref = k.slice(0, idx);
    if (pref === '1' || pref === '2') return pref;
  }
  return '';
}

function parseSlotWorkRow(r, atOverride, onlyWarehouseAcc) {
  const parts = String(r.key ?? '').split(':');
  const login = parts[0] ?? '';
  const path = parts[1] ?? '';
  const workId = parts.slice(2).join(':');
  const payload = safeJson(r.payload, {}) ?? {};
  const items = Array.isArray(payload.items) ? payload.items : [];
  const accs = [...new Set(items.map((i) => String(i?.acc ?? '')).filter(Boolean))];
  if (onlyWarehouseAcc && accs.length && !accs.includes(onlyWarehouseAcc)) return null;
  const filtered = onlyWarehouseAcc ? items.filter((i) => !i?.acc || String(i.acc) === onlyWarehouseAcc) : items;
  let kind = '';
  let qty = 0;
  let slot = payload.slot || payload.from || r.scope || '—';
  let toSlot = '';
  if (path === '/slot/move') {
    kind = 'move';
    qty = filtered.reduce((sum, i) => sum + (Number(i?.qty) || 0), 0);
    toSlot = payload.to || '';
  } else if (path === '/slot/count') {
    kind = 'count';
    qty = filtered.reduce((sum, i) => sum + Math.abs((Number(i?.counted) || 0) - (Number(i?.stock) || 0)), 0);
  } else if (path === '/slot/loss') {
    kind = 'loss';
    qty = filtered.reduce((sum, i) => sum + (Number(i?.qty) || 0), 0);
  } else {
    return null;
  }
  const opAcc = accs.length === 1 ? accs[0] : (onlyWarehouseAcc || '');
  const am = accMetaOf(opAcc);
  return {
    id: r.key,
    workId,
    kind,
    login,
    at: Number(atOverride ?? r.at) || 0,
    slot,
    toSlot,
    acc: opAcc,
    accName: opAcc ? am.short : (accs.length > 1 ? 'оба' : '—'),
    accCls: opAcc ? am.cls : 'acc-u',
    items: filtered.length,
    qty,
    legacy: false,
  };
}

// Единая выборка операций с ячейками: slot_work (с at) + восстановление времени старых slot_work из warehouse.sqlite по workId,
// чтобы один пересчёт /slot/count (недостача + излишек + 2 склада) не распадался на несколько списаний/пересчётов.
function readSlotOperations(db, { from, to, onlyWarehouseAcc, listSlotWarehouseOps, storeToAcc }) {
  const out = [];
  const seenWorkIds = new Set();
  const legacyWorkById = new Map();
  try {
    const dated = db.prepare(`
      SELECT key, scope, payload, at
      FROM slot_work
      WHERE state = 'completed' AND at BETWEEN ? AND ?
    `).all(from, to);
    for (const r of dated) {
      const parts = String(r.key ?? '').split(':');
      const workId = parts.slice(2).join(':');
      if (workId) seenWorkIds.add(workId);
      const parsed = parseSlotWorkRow(r, r.at, onlyWarehouseAcc);
      if (parsed) out.push(parsed);
    }
    const undated = db.prepare("SELECT key, scope, payload, at FROM slot_work WHERE state = 'completed' AND at IS NULL").all();
    for (const r of undated) {
      const parts = String(r.key ?? '').split(':');
      const workId = parts.slice(2).join(':');
      if (workId && !seenWorkIds.has(workId)) legacyWorkById.set(workId, r);
    }
  } catch {
    // Старая БД без slot_work.at.
  }

  if (typeof listSlotWarehouseOps === 'function') {
    const legacyWorkAt = new Map(); // workId -> min at
    const grouped = new Map(); // fallback key -> grouped op
    for (const op of listSlotWarehouseOps(from, to) ?? []) {
      if (op.workId && seenWorkIds.has(op.workId)) continue;
      if (op.workId && legacyWorkById.has(op.workId)) {
        const prev = legacyWorkAt.get(op.workId);
        if (prev === undefined || op.at < prev) legacyWorkAt.set(op.workId, op.at);
        continue;
      }
      const acc = (op.storeId && storeToAcc?.get(op.storeId)) || '';
      if (onlyWarehouseAcc && acc && acc !== onlyWarehouseAcc) continue;
      const extParts = String(op.externalCode ?? '').split(':');
      const slotId = extParts[2] || '';
      const gk = op.workId
        ? `w:${op.workId}`
        : `l:${op.login}:${slotId}:${Math.floor(op.at / 60_000)}:${op.kind === 'move' ? 'move' : 'adj'}`;
      let g = grouped.get(gk);
      if (!g) {
        g = {
          id: op.key, workId: op.workId || '', login: op.login, at: op.at,
          kinds: new Set(), accs: new Set(), items: 0, qty: 0,
        };
        grouped.set(gk, g);
      }
      if (op.at < g.at) g.at = op.at;
      g.kinds.add(op.kind);
      if (acc) g.accs.add(acc);
      g.items += Number(op.positions) || 0;
      g.qty += Number(op.qty) || 0;
    }

    for (const [workId, at] of legacyWorkAt) {
      seenWorkIds.add(workId);
      const parsed = parseSlotWorkRow(legacyWorkById.get(workId), at, onlyWarehouseAcc);
      if (parsed) out.push(parsed);
    }
    for (const g of grouped.values()) {
      const kind = g.kinds.has('move') ? 'move' : (g.kinds.has('enter') ? 'count' : 'loss');
      const accs = [...g.accs];
      const opAcc = accs.length === 1 ? accs[0] : (onlyWarehouseAcc || '');
      const am = accMetaOf(opAcc);
      out.push({
        id: g.id, workId: g.workId, kind, login: g.login, at: g.at,
        slot: 'ячейка (архив)', toSlot: '',
        acc: opAcc, accName: opAcc ? am.short : (accs.length > 1 ? 'оба' : '—'), accCls: opAcc ? am.cls : 'acc-u',
        items: g.items, qty: g.qty, legacy: true,
      });
    }
  }
  return out;
}

function pushTime(bucket, at, kind, batchKey = '') {
  const ts = Number(at);
  if (!Number.isFinite(ts) || ts <= 0) return;
  if (batchKey) {
    if (bucket.seenBatches.has(batchKey)) return;
    bucket.seenBatches.add(batchKey);
  }
  bucket.times.push({ at: ts, kind });
}

function touch(b, at) {
  const ts = Number(at);
  if (!Number.isFinite(ts) || ts <= 0) return;
  b.first = b.first ? Math.min(b.first, ts) : ts;
  b.last = Math.max(b.last, ts);
}

// Группировка сотрудников по login с аккуратным fallback на имя для старых записей без login.
export function createPersonResolver(db) {
  const byLogin = new Map();
  const nameCount = new Map();
  const nameToLogin = new Map();
  try {
    for (const u of db.prepare('SELECT login, name, role, disabled FROM user').all()) {
      const login = String(u.login ?? '').trim();
      if (!login) continue;
      const name = String(u.name ?? '').trim() || login;
      const info = { login, who: name, role: String(u.role ?? ''), disabled: !!u.disabled };
      byLogin.set(login, info);
      const nk = name.toLowerCase();
      nameCount.set(nk, (nameCount.get(nk) ?? 0) + 1);
      nameToLogin.set(nk, login);
    }
  } catch {
    // В изолированных тестах без таблицы user продолжаем работать по who.
  }

  return (rawLogin, rawWho) => {
    const login = String(rawLogin ?? '').trim();
    const cleanWho = String(rawWho ?? '').trim() || '—';
    if (login && login !== '?') {
      const found = byLogin.get(login);
      if (found) return { key: login, ...found };
      return { key: login, login, who: cleanWho !== '—' ? cleanWho : login, role: '', disabled: true };
    }
    const nk = cleanWho.toLowerCase();
    if (cleanWho !== '—' && nameCount.get(nk) === 1) {
      const mapped = byLogin.get(nameToLogin.get(nk));
      if (mapped) return { key: mapped.login, ...mapped };
    }
    return { key: `name:${cleanWho}`, login: '', who: cleanWho, role: '', disabled: false };
  };
}

// Чтение метаданных WB-поставок (кэш supply_meta + closed_supply + new-order.sqlite).
export function loadWbSupplyOwners(db, extraOwners = []) {
  const map = new Map(); // supplyId -> { acc, name, done, updatedAt }
  const merge = (supply, acc, name, done, updatedAt = 0) => {
    const id = String(supply ?? '').trim();
    if (!id) return;
    const cur = map.get(id) ?? { acc: '', name: '', done: null, updatedAt: 0 };
    if (acc && !cur.acc) cur.acc = String(acc);
    if (name && (!cur.name || updatedAt >= cur.updatedAt)) cur.name = String(name);
    if (done !== null && done !== undefined && (cur.done === null || updatedAt >= cur.updatedAt)) {
      cur.done = !!done;
    }
    if (updatedAt > cur.updatedAt) cur.updatedAt = updatedAt;
    map.set(id, cur);
  };

  try {
    for (const r of db.prepare("SELECT supply, acc, name, done, updatedAt FROM supply_meta WHERE src = 'wb'").all()) {
      merge(r.supply, r.acc, r.name, r.done === null ? null : !!r.done, Number(r.updatedAt) || 0);
    }
  } catch {
    // Таблица могла ещё не создаться в старом тесте.
  }
  try {
    for (const r of db.prepare('SELECT key, at FROM closed_supply').all()) {
      const k = String(r.key ?? '');
      const idx = k.indexOf('|');
      if (idx <= 0) continue;
      const acc = k.slice(0, idx);
      const supply = k.slice(idx + 1);
      if (acc === '1' || acc === '2') merge(supply, acc, '', true, Number(r.at) || 0);
    }
  } catch {
    // Игнорируем при отсутствии таблицы.
  }
  for (const r of extraOwners ?? []) {
    if (r?.supply && (r.acc === '1' || r.acc === '2')) {
      merge(r.supply, r.acc, r.name || '', null, 0);
    }
  }
  return map;
}

function fetchMarksByOrderIds(db, src, ids) {
  const out = new Map();
  const list = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < list.length; i += 400) {
    const part = list.slice(i, i + 400);
    const ph = part.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT orderId, supply, sku, who, login, acc, at,
             (ki IS NOT NULL) AS hasKi,
             (ki IS NOT NULL AND wbAt IS NULL) AS noWb
      FROM mark
      WHERE src = ? AND orderId IN (${ph})
    `).all(src, ...part);
    for (const r of rows) out.set(String(r.orderId), r);
  }
  return out;
}

function newAssemblyBox() {
  return {
    done: 0,
    kiDone: 0,
    bcSingle: 0,
    bulk: 0,
    bulkBatches: 0,
    lost: 0,
    ki: 0,
    kiOnly: 0,
    noWb: 0,
    first: 0,
    last: 0,
    times: [],
    seenBatches: new Set(),
    postings: new Set(),
    sup: new Set(),
    by: new Map(),
    byAcc: new Map(),
  };
}

function bumpMap(map, key, factory) {
  let v = map.get(key);
  if (!v) {
    v = factory();
    map.set(key, v);
  }
  return v;
}

function addAssembly(box, { at, lost, bulk, hasKi, supply, orderId, acc }, isOz) {
  touch(box, at);
  if (supply) box.sup.add(supply);
  if (lost) {
    box.lost += 1;
    // «Не нашли» не включаем в расчёт темпа сборки — одинаково во всех вкладках.
    return;
  }
  box.done += 1;
  if (acc) box.byAcc.set(acc, (box.byAcc.get(acc) ?? 0) + 1);
  if (isOz && orderId) {
    const posting = String(orderId).split('#')[0];
    if (posting) box.postings.add(posting);
  }
  if (hasKi) {
    box.kiDone += 1;
    pushTime(box, at, 'ki');
  } else if (bulk) {
    box.bulk += 1;
    const bKey = `bulk:${supply}:${at}`;
    if (!box.seenBatches.has(bKey)) box.bulkBatches += 1;
    pushTime(box, at, 'bulk', bKey);
  } else {
    box.bcSingle += 1;
    pushTime(box, at, 'bc');
  }
}

function lostPctOf(done, lost) {
  const denom = done + lost;
  return denom > 0 && lost > 0 ? Math.round((lost / denom) * 1000) / 10 : 0;
}

function viewAssembly(box, spanFn, isOz) {
  const span = spanFn(box.times);
  const kiSpan = span.ki ?? { ms: 0, n: 0 };
  const bcSpan = span.bc ?? { ms: 0, n: 0 };
  const singleMs = kiSpan.ms + bcSpan.ms;
  const singleN = kiSpan.n + bcSpan.n;
  const singleRate = computeRate(singleMs, singleN);
  const base = {
    done: box.done,
    kiDone: box.kiDone,
    bcSingle: box.bcSingle,
    bulk: box.bulk,
    bulkBatches: box.bulkBatches,
    lost: box.lost,
    lostPct: lostPctOf(box.done, box.lost),
    ki: box.ki,
    kiOnly: box.kiOnly,
    noWb: box.noWb,
    first: box.first,
    last: box.last,
    minutes: Math.round(span.ms / 60_000),
    perHour: singleRate,
    singleRate,
    kiRate: computeRate(kiSpan.ms, kiSpan.n),
    bcRate: computeRate(bcSpan.ms, bcSpan.n),
  };
  if (isOz) base.postings = box.postings.size;
  return base;
}

function byPersonMini(map) {
  return [...map.values()]
    .map((x) => ({
      key: x.person.key,
      login: x.person.login,
      who: x.person.who,
      done: x.done,
      kiDone: x.kiDone,
      bcSingle: x.bcSingle,
      bulk: x.bulk,
      lost: x.lost,
    }))
    .sort((a, b) => b.done - a.done || b.lost - a.lost);
}

function safeJson(str, fallback = null) {
  try { return JSON.parse(str); } catch { return fallback; }
}

export function normalizeAccFilter(raw) {
  const s = String(raw ?? 'all').trim();
  if (['all', 'wb', '1', '2', 'oz', 'wb:unknown'].includes(s)) return s;
  return 'all';
}

export function parsePeriod(q) {
  const rawFrom = q.get('from');
  const rawTo = q.get('to');
  const from = rawFrom ? dayStartMsk(rawFrom, 0) : 0;
  // Верхняя граница включительно по московскому времени.
  const to = rawTo ? dayStartMsk(rawTo, Date.now()) + 86_400_000 - 1 : Date.now();
  return {
    from,
    to,
    fromDay: from ? dayKeyMsk(from) : '',
    toDay: dayKeyMsk(to),
  };
}

// Сборка статистики (WB и Ozon) + срез категорий по запросу.
function aggregateAssembly(db, {
  from, to, src, accFilter, resolvePerson, supplyOwners, spanFn, getCat, personDays, summaryTimes, personKeyFilter,
}) {
  const isOz = src === 'oz';
  const doneWhere = isOz
    ? "(supply LIKE 'oz:%' OR key LIKE 'oz:%')"
    : "(supply NOT LIKE 'oz:%' AND key NOT LIKE 'oz:%')";
  const doneRows = db.prepare(`
    SELECT supply, key, who, login, acc, at, lost, bulk
    FROM done
    WHERE at BETWEEN ? AND ? AND ${doneWhere}
  `).all(from, to);

  const orderIds = doneRows.map((r) => {
    const k = String(r.key ?? '');
    const i = k.indexOf(':');
    return i >= 0 ? k.slice(i + 1) : k;
  });
  // Подтягиваем mark по orderId без обрезки mark.at, чтобы не терять ЧЗ и категорию на границе суток.
  const markByOrder = fetchMarksByOrderIds(db, src, orderIds);
  const seenDoneOrders = new Set();

  const people = new Map();
  const sups = new Map();
  const days = new Map();
  const cats = new Map();
  const byAcc = new Map();
  const supAccMap = new Map();
  let unknownWbRows = 0;

  const ensurePerson = (person) => bumpMap(people, person.key, () => ({ ...newAssemblyBox(), person }));
  const ensureBy = (parent, person) => bumpMap(parent.by, person.key, () => ({
    person, done: 0, kiDone: 0, bcSingle: 0, bulk: 0, lost: 0,
  }));

  for (let idx = 0; idx < doneRows.length; idx++) {
    const row = doneRows[idx];
    const orderId = orderIds[idx];
    const supplyId = String(row.supply ?? '');
    const mark = markByOrder.get(orderId);
    let acc = 'oz';
    if (!isOz) {
      const explicit = String(row.acc ?? '');
      const fromMark = String(mark?.acc ?? '');
      const fromOwner = supplyOwners.get(supplyId)?.acc ?? '';
      if (explicit === '1' || explicit === '2') acc = explicit;
      else if (fromMark === '1' || fromMark === '2') acc = fromMark;
      else if (fromOwner === '1' || fromOwner === '2') acc = fromOwner;
      else acc = 'wb:unknown';
      if (acc === 'wb:unknown') unknownWbRows += 1;
      if (!supAccMap.has(supplyId) || supAccMap.get(supplyId) === 'wb:unknown') supAccMap.set(supplyId, acc);
    }

    if (!isOz && (accFilter === 'oz' || (accFilter !== 'all' && accFilter !== 'wb' && acc !== accFilter))) continue;
    if (isOz && accFilter !== 'all' && accFilter !== 'oz') continue;

    seenDoneOrders.add(orderId);
    const person = resolvePerson(row.login, row.who);
    if (personKeyFilter && person.key !== personKeyFilter) continue;

    const ev = {
      at: Number(row.at) || 0,
      lost: !!row.lost,
      bulk: !!row.bulk,
      hasKi: !!mark?.hasKi,
      supply: supplyId,
      orderId,
      acc,
    };

    const dk = dayKeyMsk(ev.at);
    if (dk && personDays) bumpMap(personDays, person.key, () => new Set()).add(dk);
    if (summaryTimes) {
      const st = bumpMap(summaryTimes, person.key, () => ({ times: [], seenBatches: new Set() }));
      const k = ev.lost ? `${src}:lost` : (ev.hasKi ? `${src}:ki` : ev.bulk ? `${src}:bulk` : `${src}:bc`);
      pushTime(st, ev.at, k, !ev.lost && ev.bulk ? `${src}:bulk:${supplyId}:${ev.at}` : '');
    }

    addAssembly(ensurePerson(person), ev, isOz);
    const sBox = bumpMap(sups, supplyId, newAssemblyBox);
    addAssembly(sBox, ev, isOz);
    const sb = ensureBy(sBox, person);
    if (ev.lost) sb.lost += 1;
    else {
      sb.done += 1;
      if (ev.hasKi) sb.kiDone += 1;
      else if (ev.bulk) sb.bulk += 1;
      else sb.bcSingle += 1;
    }

    const dBox = bumpMap(days, dk, newAssemblyBox);
    addAssembly(dBox, ev, isOz);
    ensureBy(dBox, person);

    const aBox = bumpMap(byAcc, acc, () => ({ acc, done: 0, kiDone: 0, bcSingle: 0, bulk: 0, lost: 0, sup: new Set() }));
    if (ev.lost) aBox.lost += 1;
    else {
      aBox.done += 1;
      if (ev.hasKi) aBox.kiDone += 1;
      else if (ev.bulk) aBox.bulk += 1;
      else aBox.bcSingle += 1;
    }
    if (supplyId) aBox.sup.add(supplyId);

    if (getCat) {
      const cat = getCat(mark?.sku, isOz ? 'oz' : acc) ?? '';
      const cBox = bumpMap(cats, cat, newAssemblyBox);
      addAssembly(cBox, ev, isOz);
      const cb = ensureBy(cBox, person);
      if (ev.lost) cb.lost += 1;
      else cb.done += 1;
    }
  }

  // Коды ЧЗ за период: учитываем ki и noWb (включая коды без отметки done).
  let totalKi = 0;
  let totalKiOnly = 0;
  let totalNoWb = 0;
  const markRows = db.prepare(`
    SELECT orderId, supply, who, login, acc, at,
           (wbAt IS NULL) AS noWb
    FROM mark
    WHERE at BETWEEN ? AND ? AND src = ? AND ki IS NOT NULL
  `).all(from, to, src);
  for (const r of markRows) {
    const supplyId = String(r.supply ?? '');
    const orderId = String(r.orderId ?? '');
    let acc = 'oz';
    if (!isOz) {
      const explicit = String(r.acc ?? '');
      const fromOwner = supplyOwners.get(supplyId)?.acc ?? supAccMap.get(supplyId) ?? '';
      acc = (explicit === '1' || explicit === '2') ? explicit : ((fromOwner === '1' || fromOwner === '2') ? fromOwner : 'wb:unknown');
      if (accFilter === 'oz' || (accFilter !== 'all' && accFilter !== 'wb' && acc !== accFilter)) continue;
    } else if (accFilter !== 'all' && accFilter !== 'oz') {
      continue;
    }
    const person = resolvePerson(r.login, r.who);
    if (personKeyFilter && person.key !== personKeyFilter) continue;

    const isOnly = !seenDoneOrders.has(orderId);
    totalKi += 1;
    if (isOnly) totalKiOnly += 1;
    if (!isOz && r.noWb) totalNoWb += 1;

    const pBox = ensurePerson(person);
    pBox.ki += 1;
    if (isOnly) pBox.kiOnly += 1;
    if (!isOz && r.noWb) pBox.noWb += 1;
    touch(pBox, r.at);

    const sBox = bumpMap(sups, supplyId, newAssemblyBox);
    sBox.ki += 1;
    if (isOnly) sBox.kiOnly += 1;
    if (!isOz && r.noWb) sBox.noWb += 1;
    if (!supAccMap.has(supplyId) && !isOz) supAccMap.set(supplyId, acc);

    const dBox = bumpMap(days, dayKeyMsk(r.at), newAssemblyBox);
    dBox.ki += 1;
  }

  const allBox = newAssemblyBox();
  const peopleArr = [];
  for (const b of people.values()) {
    const v = viewAssembly(b, spanFn, isOz);
    allBox.done += b.done;
    allBox.kiDone += b.kiDone;
    allBox.bcSingle += b.bcSingle;
    allBox.bulk += b.bulk;
    allBox.bulkBatches += b.bulkBatches;
    allBox.lost += b.lost;
    allBox.times.push(...b.times);
    for (const p of b.postings) allBox.postings.add(p);
    touch(allBox, b.first);
    touch(allBox, b.last);
    peopleArr.push({
      key: b.person.key,
      login: b.person.login,
      who: b.person.who,
      role: b.person.role,
      disabled: b.person.disabled,
      ...v,
      supplies: b.sup.size,
      byAcc: Object.fromEntries(b.byAcc),
    });
  }
  peopleArr.sort((a, b) => b.done - a.done || b.ki - a.ki || a.who.localeCompare(b.who, 'ru'));

  const totalView = viewAssembly(allBox, spanFn, isOz);
  totalView.ki = totalKi;
  totalView.kiOnly = totalKiOnly;
  totalView.noWb = totalNoWb;
  totalView.people = peopleArr.length;
  totalView.supplies = sups.size;
  // Суммируем активное время людей (иначе общая лента смены сливает параллельных сборщиков в один промежуток).
  totalView.minutes = peopleArr.reduce((s, p) => s + p.minutes, 0);

  const suppliesArr = [...sups.entries()].map(([id, b]) => {
    const owner = !isOz ? supplyOwners.get(id) : null;
    const acc = isOz ? 'oz' : (supAccMap.get(id) ?? owner?.acc ?? 'wb:unknown');
    const am = accMetaOf(acc);
    return {
      id,
      acc,
      accName: am.short,
      accCls: am.cls,
      name: isOz ? (id.startsWith('oz:') ? ozSupplyName(id) : '') : (owner?.name ?? ''),
      sent: isOz ? null : (owner ? owner.done : null),
      ...viewAssembly(b, spanFn, isOz),
      people: b.by.size,
      by: byPersonMini(b.by),
    };
  }).sort((a, b) => b.last - a.last || b.done - a.done);

  const daysArr = [...days.entries()].filter(([d]) => d).map(([day, b]) => ({
    day,
    ...viewAssembly(b, spanFn, isOz),
    people: b.by.size,
  })).sort((a, b) => (a.day < b.day ? 1 : -1));

  const catsArr = [...cats.entries()].map(([cat, b]) => ({
    cat,
    ...viewAssembly(b, spanFn, isOz),
    by: byPersonMini(b.by),
  })).sort((a, b) => b.done - a.done);

  const byAccArr = [...byAcc.values()].map((a) => {
    const am = accMetaOf(a.acc);
    return {
      acc: a.acc,
      accName: am.name,
      short: am.short,
      cls: am.cls,
      done: a.done,
      kiDone: a.kiDone,
      bcSingle: a.bcSingle,
      bulk: a.bulk,
      lost: a.lost,
      lostPct: lostPctOf(a.done, a.lost),
      supplies: a.sup.size,
    };
  }).sort((a, b) => b.done - a.done);

  const skusByAcc = new Map();
  for (const r of markByOrder.values()) {
    if (!r.sku) continue;
    const acc = isOz ? 'oz' : ((r.acc === '1' || r.acc === '2') ? r.acc : (supplyOwners.get(String(r.supply ?? ''))?.acc || '1'));
    bumpMap(skusByAcc, acc, () => new Set()).add(String(r.sku));
  }

  return {
    data: { total: totalView, byAcc: byAccArr, people: peopleArr, supplies: suppliesArr, days: daysArr, cats: catsArr },
    unknownWbRows,
    skusByAcc,
  };
}

// Сборка статистики «Приёмки» с учётом фактического автора отметок мест (receiving_place_log) и разделения по складам.
function aggregateReceiving(db, {
  from, to, accFilter, resolvePerson, spanFn, personDays, summaryTimes, personKeyFilter,
}) {
  const people = new Map();
  const sessions = new Map();
  const waybills = new Map();
  const days = new Map();
  const byAcc = new Map();

  const emptyPerson = (person) => ({
    person,
    qty: 0, scanned: 0, manual: 0, defect: 0, scannedGood: 0, manualGood: 0,
    events: 0, scanEvents: 0,
    placesMarked: 0, emissions: 0, emissionQty: 0,
    first: 0, last: 0, times: [], seenBatches: new Set(),
    sessions: new Map(), waybills: new Set(), byAcc: new Map(),
  });
  const ensurePerson = (person) => bumpMap(people, person.key, () => emptyPerson(person));
  const ensureAcc = (acc) => bumpMap(byAcc, acc, () => {
    const am = accMetaOf(acc);
    return { acc, accName: am.short, cls: am.cls, qty: 0, scanned: 0, manual: 0, defect: 0, sessions: new Set() };
  });
  const ensureDay = (day) => bumpMap(days, day, () => ({
    day, qty: 0, scanned: 0, manual: 0, defect: 0, placesMarked: 0, emissions: 0, emissionQty: 0, people: new Set(), sessions: new Set(),
  }));

  const onlyWarehouseAcc = (accFilter === '1' || accFilter === '2') ? accFilter : '';
  const skipAll = accFilter === 'oz' || accFilter === 'wb:unknown';

  if (!skipAll) {
    const scanRows = db.prepare(`
      SELECT s.recId, s.login, s.who, s.qty, s.manual, s.defect, s.at,
             r.acc, r.name AS recName, r.waybill, r.moveDocId, r.sheetPlacesMarked
      FROM receiving_scan s
      JOIN receiving r ON r.id = s.recId
      WHERE s.undoneAt IS NULL AND s.at BETWEEN ? AND ?
    `).all(from, to);

    for (const r of scanRows) {
      const acc = String(r.acc ?? '');
      if (onlyWarehouseAcc && acc !== onlyWarehouseAcc) continue;
      const person = resolvePerson(r.login, r.who);
      if (personKeyFilter && person.key !== personKeyFilter) continue;

      const q = Math.max(0, Number(r.qty) || 0);
      const isMan = !!r.manual;
      const isDef = !!r.defect;
      const at = Number(r.at) || 0;
      const dk = dayKeyMsk(at);

      const b = ensurePerson(person);
      b.qty += q;
      if (isMan) b.manual += q; else { b.scanned += q; b.scanEvents += 1; }
      if (isDef) b.defect += q;
      if (!isMan && !isDef) b.scannedGood += q;
      if (isMan && !isDef) b.manualGood += q;
      b.events += 1;
      b.byAcc.set(acc, (b.byAcc.get(acc) ?? 0) + q);
      pushTime(b, at, isMan ? 'manual' : 'scan');
      touch(b, at);

      if (dk && personDays) bumpMap(personDays, person.key, () => new Set()).add(dk);
      if (summaryTimes) {
        const st = bumpMap(summaryTimes, person.key, () => ({ times: [], seenBatches: new Set() }));
        pushTime(st, at, isMan ? 'rec:manual' : 'rec:scan');
      }

      const am = accMetaOf(acc);
      const ps = bumpMap(b.sessions, r.recId, () => ({
        id: r.recId, acc, accName: am.short, accCls: am.cls,
        name: r.recName || `Тюк #${r.recId}`, waybill: r.waybill || '',
        qty: 0, scanned: 0, manual: 0, defect: 0, hasMove: !!r.moveDocId, last: 0,
      }));
      ps.qty += q;
      if (isMan) ps.manual += q; else ps.scanned += q;
      if (isDef) ps.defect += q;
      ps.last = Math.max(ps.last, at);
      if (r.waybill) b.waybills.add(r.waybill);

      const gs = bumpMap(sessions, r.recId, () => ({
        id: r.recId, acc, accName: am.short, accCls: am.cls,
        name: r.recName || `Тюк #${r.recId}`, waybill: r.waybill || '',
        qty: 0, scanned: 0, manual: 0, defect: 0, hasMove: !!r.moveDocId,
        placesMarked: Number(r.sheetPlacesMarked) || 0, emissions: 0, last: 0, people: new Set(),
      }));
      gs.qty += q;
      if (isMan) gs.manual += q; else gs.scanned += q;
      if (isDef) gs.defect += q;
      gs.last = Math.max(gs.last, at);
      gs.people.add(person.who);

      const wbKey = `${acc}|${r.waybill || '—'}`;
      const gw = bumpMap(waybills, wbKey, () => ({
        waybill: r.waybill || 'без накладной', acc, accName: am.short, accCls: am.cls,
        qty: 0, scanned: 0, manual: 0, defect: 0, sessions: new Set(), last: 0,
      }));
      gw.qty += q;
      if (isMan) gw.manual += q; else gw.scanned += q;
      if (isDef) gw.defect += q;
      gw.sessions.add(r.recId);
      gw.last = Math.max(gw.last, at);

      const ab = ensureAcc(acc);
      ab.qty += q;
      if (isMan) ab.manual += q; else ab.scanned += q;
      if (isDef) ab.defect += q;
      ab.sessions.add(r.recId);

      if (dk) {
        const dbx = ensureDay(dk);
        dbx.qty += q;
        if (isMan) dbx.manual += q; else dbx.scanned += q;
        if (isDef) dbx.defect += q;
        dbx.people.add(person.key);
        dbx.sessions.add(r.recId);
      }
    }

    // Отметки мест в Google Таблице: приоритет — журнал receiving_place_log (фактический исполнитель).
    const loggedRecs = new Set();
    try {
      for (const r of db.prepare('SELECT DISTINCT recId FROM receiving_place_log').all()) {
        loggedRecs.add(r.recId);
      }
      const logRows = db.prepare(`
        SELECT l.recId, l.delta, l.login, l.who, l.at, r.acc, r.waybill
        FROM receiving_place_log l
        JOIN receiving r ON r.id = l.recId
        WHERE l.at BETWEEN ? AND ?
      `).all(from, to);
      for (const r of logRows) {
        const acc = String(r.acc ?? '');
        if (onlyWarehouseAcc && acc !== onlyWarehouseAcc) continue;
        const person = resolvePerson(r.login, r.who);
        if (personKeyFilter && person.key !== personKeyFilter) continue;
        const delta = Number(r.delta) || 0;
        const b = ensurePerson(person);
        b.placesMarked += delta;
        if (r.waybill) b.waybills.add(r.waybill);
        touch(b, r.at);
        const dk = dayKeyMsk(r.at);
        if (dk && personDays) bumpMap(personDays, person.key, () => new Set()).add(dk);
        if (summaryTimes) {
          const st = bumpMap(summaryTimes, person.key, () => ({ times: [], seenBatches: new Set() }));
          pushTime(st, r.at, 'rec:place');
        }
        if (dk) {
          const dbx = ensureDay(dk);
          dbx.placesMarked += delta;
          dbx.people.add(person.key);
        }
      }
    } catch {
      // Старая БД без таблицы лога.
    }

    // Fallback для исторических тюков без строк в receiving_place_log.
    const legacyPlaces = db.prepare(`
      SELECT id, acc, login, who, sheetPlacesMarked, sheetMarkedAt, waybill
      FROM receiving
      WHERE sheetPlacesMarked > 0 AND sheetMarkedAt BETWEEN ? AND ?
    `).all(from, to);
    for (const r of legacyPlaces) {
      if (loggedRecs.has(r.id)) continue;
      const acc = String(r.acc ?? '');
      if (onlyWarehouseAcc && acc !== onlyWarehouseAcc) continue;
      const person = resolvePerson(r.login, r.who);
      if (personKeyFilter && person.key !== personKeyFilter) continue;
      const delta = Number(r.sheetPlacesMarked) || 0;
      const b = ensurePerson(person);
      b.placesMarked += delta;
      if (r.waybill) b.waybills.add(r.waybill);
      touch(b, r.sheetMarkedAt);
      const dk = dayKeyMsk(r.sheetMarkedAt);
      if (dk) {
        const dbx = ensureDay(dk);
        dbx.placesMarked += delta;
        dbx.people.add(person.key);
      }
    }

    // Заказы ЧЗ (эмиссия).
    const emRows = db.prepare(`
      SELECT e.recId, e.acc, e.login, e.who, e.totalQty, e.createdAt
      FROM receiving_emission e
      WHERE e.deletedAt IS NULL AND e.createdAt BETWEEN ? AND ?
    `).all(from, to);
    for (const r of emRows) {
      const acc = String(r.acc ?? '');
      if (onlyWarehouseAcc && acc !== onlyWarehouseAcc) continue;
      const person = resolvePerson(r.login, r.who);
      if (personKeyFilter && person.key !== personKeyFilter) continue;
      const qty = Number(r.totalQty) || 0;
      const b = ensurePerson(person);
      b.emissions += 1;
      b.emissionQty += qty;
      pushTime(b, r.createdAt, 'em');
      touch(b, r.createdAt);
      const dk = dayKeyMsk(r.createdAt);
      if (dk && personDays) bumpMap(personDays, person.key, () => new Set()).add(dk);
      if (summaryTimes) {
        const st = bumpMap(summaryTimes, person.key, () => ({ times: [], seenBatches: new Set() }));
        pushTime(st, r.createdAt, 'rec:em');
      }
      if (sessions.has(r.recId)) sessions.get(r.recId).emissions += 1;
      if (dk) {
        const dbx = ensureDay(dk);
        dbx.emissions += 1;
        dbx.emissionQty += qty;
        dbx.people.add(person.key);
      }
    }
  }

  const total = {
    qty: 0, scanned: 0, manual: 0, defect: 0, scannedGood: 0, manualGood: 0,
    events: 0, sessions: sessions.size,
    waybills: [...waybills.values()].filter((w) => w.waybill !== 'без накладной').length,
    placesMarked: 0, emissions: 0, emissionQty: 0, people: people.size, minutes: 0, scanRate: null,
  };
  let totalScanMs = 0;
  let totalScanN = 0;
  const peopleArr = [];
  for (const b of people.values()) {
    const span = spanFn(b.times);
    const scSpan = span.scan ?? { ms: 0, n: 0 };
    const minutes = Math.round(span.ms / 60_000);
    // Темп считаем только по поштучным сканам, чтобы ручной ввод количества не искажал шт/ч.
    const scanRate = computeRate(scSpan.ms, scSpan.n);
    totalScanMs += scSpan.ms;
    totalScanN += scSpan.n;
    total.qty += b.qty;
    total.scanned += b.scanned;
    total.manual += b.manual;
    total.defect += b.defect;
    total.scannedGood += b.scannedGood;
    total.manualGood += b.manualGood;
    total.events += b.events;
    total.placesMarked += b.placesMarked;
    total.emissions += b.emissions;
    total.emissionQty += b.emissionQty;
    total.minutes += minutes;
    peopleArr.push({
      key: b.person.key,
      login: b.person.login,
      who: b.person.who,
      role: b.person.role,
      disabled: b.person.disabled,
      qty: b.qty,
      scanned: b.scanned,
      manual: b.manual,
      defect: b.defect,
      scannedGood: b.scannedGood,
      manualGood: b.manualGood,
      events: b.events,
      sessions: b.sessions.size,
      waybills: b.waybills.size,
      placesMarked: b.placesMarked,
      emissions: b.emissions,
      emissionQty: b.emissionQty,
      minutes,
      scanRate,
      perHour: scanRate,
      first: b.first,
      last: b.last,
      byAcc: Object.fromEntries(b.byAcc),
      bySession: [...b.sessions.values()].sort((a, x) => x.last - a.last || x.qty - a.qty),
    });
  }
  total.scanRate = computeRate(totalScanMs, totalScanN);
  peopleArr.sort((a, b) => b.qty - a.qty || b.emissions - a.emissions || a.who.localeCompare(b.who, 'ru'));

  const sessionsArr = [...sessions.values()].map((s) => ({
    ...s, peopleCount: s.people.size, peopleList: [...s.people].join(', '), people: undefined,
  })).sort((a, b) => b.last - a.last);

  const waybillsArr = [...waybills.values()].map((w) => ({
    ...w, sessionsCount: w.sessions.size, sessions: undefined,
  })).sort((a, b) => b.last - a.last);

  const daysArr = [...days.values()].map((d) => ({
    day: d.day, qty: d.qty, scanned: d.scanned, manual: d.manual, defect: d.defect,
    placesMarked: d.placesMarked, emissions: d.emissions, emissionQty: d.emissionQty,
    people: d.people.size, sessions: d.sessions.size,
  })).sort((a, b) => (a.day < b.day ? 1 : -1));

  const byAccArr = [...byAcc.values()].map((a) => ({
    acc: a.acc, accName: a.accName, cls: a.cls,
    qty: a.qty, scanned: a.scanned, manual: a.manual, defect: a.defect, sessions: a.sessions.size,
  })).sort((a, b) => b.qty - a.qty);

  return { total, byAcc: byAccArr, people: peopleArr, sessions: sessionsArr, waybills: waybillsArr, days: daysArr };
}

// Сборка статистики «Склада»: раскладка секторов, перенос (задания), инвентаризация по товару и операции с ячейкой.
function aggregateWarehouse(db, {
  from, to, accFilter, resolvePerson, spanFn, personDays, summaryTimes, listSlotWarehouseOps, storeToAcc, personKeyFilter,
}) {
  const people = new Map();
  const sectors = new Map();
  const tasks = new Map();
  const invChecks = new Map();
  const slotOpsList = [];
  const days = new Map();
  const byAcc = new Map();

  const emptyPerson = (person) => ({
    person,
    spreadQty: 0, spreadChz: 0, spreadBc: 0, spreadExtra: 0, spreadSent: 0, spreadEvents: 0, spreadSectors: new Set(),
    taskQty: 0, taskChz: 0, taskBc: 0, taskSent: 0, taskEvents: 0, tasksSet: new Set(),
    invScans: 0, invChz: 0, invChecksSet: new Set(), invFinished: 0,
    slotMoves: 0, slotMoveQty: 0, slotCounts: 0, slotCountItems: 0, slotCountDiff: 0, slotLosses: 0, slotLossQty: 0,
    first: 0, last: 0, times: [], seenBatches: new Set(),
  });
  const ensurePerson = (person) => bumpMap(people, person.key, () => emptyPerson(person));
  const ensureAcc = (acc) => bumpMap(byAcc, acc, () => {
    const am = accMetaOf(acc);
    return { acc, accName: am.short, cls: am.cls, spreadQty: 0, taskQty: 0, invScans: 0, slotOps: 0, slotQty: 0 };
  });
  const ensureDay = (day) => bumpMap(days, day, () => ({
    day, spreadQty: 0, taskQty: 0, invScans: 0, slotOps: 0, slotQty: 0, people: new Set(),
  }));

  const onlyWarehouseAcc = (accFilter === '1' || accFilter === '2') ? accFilter : '';
  const skipAll = accFilter === 'oz' || accFilter === 'wb:unknown';
  const taskNames = new Map();

  if (!skipAll) {
    try {
      for (const t of db.prepare('SELECT id, name, dst, qty, closedAt FROM mv_task').all()) {
        taskNames.set(t.id, t);
      }
    } catch {
      // Игнорируем.
    }

    // 1. Раскладка (task IS NULL) и перенос (task IS NOT NULL).
    const spreadRows = db.prepare(`
      SELECT id, src, dst, acc, marked, qty, sent, extra, task, login, who, at
      FROM spread
      WHERE at BETWEEN ? AND ?
    `).all(from, to);

    for (const r of spreadRows) {
      const acc = String(r.acc ?? '');
      if (onlyWarehouseAcc && acc !== onlyWarehouseAcc) continue;
      const person = resolvePerson(r.login, r.who);
      if (personKeyFilter && person.key !== personKeyFilter) continue;

      const q = Math.max(0, Number(r.qty) || 0);
      const sent = Math.max(0, Number(r.sent) || 0);
      const isMarked = !!r.marked;
      const isExtra = !!r.extra;
      const at = Number(r.at) || 0;
      const dk = dayKeyMsk(at);
      const isTask = r.task !== null && r.task !== undefined && Number(r.task) !== 0;

      const b = ensurePerson(person);
      touch(b, at);
      pushTime(b, at, isTask ? 'task' : 'spread');
      if (dk && personDays) bumpMap(personDays, person.key, () => new Set()).add(dk);
      if (summaryTimes) {
        const st = bumpMap(summaryTimes, person.key, () => ({ times: [], seenBatches: new Set() }));
        pushTime(st, at, isTask ? 'wh:task' : 'wh:spread');
      }

      const am = accMetaOf(acc);
      if (isTask) {
        b.taskQty += q;
        if (isMarked) b.taskChz += q; else b.taskBc += q;
        b.taskSent += sent;
        b.taskEvents += 1;
        b.tasksSet.add(r.task);
        const info = taskNames.get(r.task);
        const tb = bumpMap(tasks, r.task, () => ({
          id: r.task, name: info?.name || `Задание #${r.task}`, dst: info?.dst || r.dst || '',
          planned: Number(info?.qty) || 0, closed: !!info?.closedAt,
          qty: 0, chz: 0, bc: 0, sent: 0, last: 0, people: new Set(),
        }));
        tb.qty += q;
        if (isMarked) tb.chz += q; else tb.bc += q;
        tb.sent += sent;
        tb.last = Math.max(tb.last, at);
        tb.people.add(person.who);
        if (acc) ensureAcc(acc).taskQty += q;
        if (dk) { ensureDay(dk).taskQty += q; ensureDay(dk).people.add(person.key); }
      } else {
        b.spreadQty += q;
        if (isMarked) b.spreadChz += q; else b.spreadBc += q;
        if (isExtra) b.spreadExtra += q;
        b.spreadSent += sent;
        b.spreadEvents += 1;
        if (r.src) b.spreadSectors.add(r.src);
        const sk = `${acc}|${r.src || '—'}`;
        const sb = bumpMap(sectors, sk, () => ({
          sector: r.src || '—', acc, accName: am.short, accCls: am.cls,
          qty: 0, chz: 0, bc: 0, extra: 0, sent: 0, events: 0, last: 0, people: new Set(),
        }));
        sb.qty += q;
        if (isMarked) sb.chz += q; else sb.bc += q;
        if (isExtra) sb.extra += q;
        sb.sent += sent;
        sb.events += 1;
        sb.last = Math.max(sb.last, at);
        sb.people.add(person.who);
        if (acc) ensureAcc(acc).spreadQty += q;
        if (dk) { ensureDay(dk).spreadQty += q; ensureDay(dk).people.add(person.key); }
      }
    }

    // 2. Инвентаризация по товару (inv_check + inv_scan).
    // Склад определяем точно по ячейке скана (place = "<acc>:<slotId>"), а не по всей проверке целиком.
    const placesCache = new Map();
    const getParsedPlaces = (checkId, placesJson) => {
      let parsed = placesCache.get(checkId);
      if (!parsed) {
        parsed = parseInvPlaces(placesJson);
        placesCache.set(checkId, parsed);
      }
      return parsed;
    };

    const scanRows = db.prepare(`
      SELECT s.checkId, s.place, s.ki, s.at,
             c.product, c.places, c.login, c.who, c.finished
      FROM inv_scan s
      JOIN inv_check c ON c.id = s.checkId
      WHERE s.at BETWEEN ? AND ?
    `).all(from, to);

    for (const r of scanRows) {
      const parsed = getParsedPlaces(r.checkId, r.places);
      const scanAcc = accOfInvPlace(parsed, r.place);
      if (onlyWarehouseAcc && scanAcc !== onlyWarehouseAcc) continue;
      const person = resolvePerson(r.login, r.who);
      if (personKeyFilter && person.key !== personKeyFilter) continue;
      const at = Number(r.at) || 0;
      const dk = dayKeyMsk(at);
      const b = ensurePerson(person);
      b.invScans += 1;
      if (r.ki) b.invChz += 1;
      b.invChecksSet.add(r.checkId);
      touch(b, at);
      pushTime(b, at, 'inv');
      if (dk && personDays) bumpMap(personDays, person.key, () => new Set()).add(dk);
      if (summaryTimes) {
        const st = bumpMap(summaryTimes, person.key, () => ({ times: [], seenBatches: new Set() }));
        pushTime(st, at, 'wh:inv');
      }
      if (scanAcc) ensureAcc(scanAcc).invScans += 1;
      const cb = bumpMap(invChecks, r.checkId, () => {
        const prod = safeJson(r.product, {});
        return {
          id: r.checkId, product: prod?.name || 'Товар', who: person.who,
          scans: 0, chz: 0, places: new Set(), finished: !!r.finished, finishedAt: Number(r.finished) || 0, last: 0,
        };
      });
      cb.scans += 1;
      if (r.ki) cb.chz += 1;
      if (r.place) cb.places.add(parsed.map.get(r.place)?.slot || r.place);
      cb.last = Math.max(cb.last, at);
      if (dk) { ensureDay(dk).invScans += 1; ensureDay(dk).people.add(person.key); }
    }

    // Завершённые проверки включаем и при 0 сканов в периоде (пустая ячейка или сканы были вчера),
    // чтобы invFinished никогда не превышал invChecks и проверка не пропадала из таблицы.
    const finishedChecks = db.prepare(`
      SELECT id, product, places, login, who, finished
      FROM inv_check
      WHERE finished BETWEEN ? AND ?
    `).all(from, to);
    for (const c of finishedChecks) {
      const parsed = getParsedPlaces(c.id, c.places);
      if (onlyWarehouseAcc && !parsed.accs.has(onlyWarehouseAcc)) continue;
      const person = resolvePerson(c.login, c.who);
      if (personKeyFilter && person.key !== personKeyFilter) continue;
      const finAt = Number(c.finished) || 0;
      const dk = dayKeyMsk(finAt);
      const b = ensurePerson(person);
      b.invFinished += 1;
      b.invChecksSet.add(c.id);
      touch(b, finAt);
      pushTime(b, finAt, 'inv');
      if (dk && personDays) bumpMap(personDays, person.key, () => new Set()).add(dk);
      if (summaryTimes) {
        const st = bumpMap(summaryTimes, person.key, () => ({ times: [], seenBatches: new Set() }));
        pushTime(st, finAt, 'wh:inv_finish');
      }
      if (dk) ensureDay(dk).people.add(person.key);
      const cb = bumpMap(invChecks, c.id, () => {
        const prod = safeJson(c.product, {});
        return {
          id: c.id, product: prod?.name || 'Товар', who: person.who,
          scans: 0, chz: 0, places: new Set(), finished: true, finishedAt: finAt, last: finAt,
        };
      });
      cb.finished = true;
      cb.finishedAt = finAt;
      cb.last = Math.max(cb.last, finAt);
      for (const pl of parsed.map.values()) {
        if (!onlyWarehouseAcc || pl.acc === onlyWarehouseAcc) cb.places.add(pl.slot);
      }
    }

    // 3. Операции с ячейкой (/slot/move, /slot/count, /slot/loss) — единая выборка без дублей.
    for (const op of readSlotOperations(db, { from, to, onlyWarehouseAcc, listSlotWarehouseOps, storeToAcc })) {
      const person = resolvePerson(op.login, '');
      if (personKeyFilter && person.key !== personKeyFilter) continue;
      const b = ensurePerson(person);
      touch(b, op.at);
      pushTime(b, op.at, 'slot');
      const dk = dayKeyMsk(op.at);
      if (dk && personDays) bumpMap(personDays, person.key, () => new Set()).add(dk);
      if (summaryTimes) {
        const st = bumpMap(summaryTimes, person.key, () => ({ times: [], seenBatches: new Set() }));
        pushTime(st, op.at, 'wh:slot');
      }
      if (op.kind === 'move') {
        b.slotMoves += 1;
        b.slotMoveQty += op.qty;
      } else if (op.kind === 'count') {
        b.slotCounts += 1;
        b.slotCountItems += op.items;
        b.slotCountDiff += op.qty;
      } else if (op.kind === 'loss') {
        b.slotLosses += 1;
        b.slotLossQty += op.qty;
      }
      if (op.acc) {
        ensureAcc(op.acc).slotOps += 1;
        ensureAcc(op.acc).slotQty += op.qty;
      }
      if (dk) {
        ensureDay(dk).slotOps += 1;
        ensureDay(dk).slotQty += op.qty;
        ensureDay(dk).people.add(person.key);
      }
      slotOpsList.push({
        id: op.id, kind: op.kind, slot: op.slot, toSlot: op.toSlot,
        acc: op.acc, accName: op.accName, items: op.items, qty: op.qty, who: person.who, at: op.at,
      });
    }
  }

  const total = {
    people: people.size, minutes: 0,
    spreadQty: 0, spreadChz: 0, spreadBc: 0, spreadExtra: 0, spreadSent: 0, spreadEvents: 0, spreadSectors: sectors.size,
    taskQty: 0, taskChz: 0, taskBc: 0, taskSent: 0, taskEvents: 0, tasksCount: tasks.size,
    invScans: 0, invChz: 0, invChecks: invChecks.size, invFinished: 0,
    slotMoves: 0, slotMoveQty: 0, slotCounts: 0, slotCountItems: 0, slotCountDiff: 0, slotLosses: 0, slotLossQty: 0, slotOps: 0,
  };
  const peopleArr = [];
  for (const b of people.values()) {
    const minutes = Math.round(spanFn(b.times).ms / 60_000);
    const slotOps = b.slotMoves + b.slotCounts + b.slotLosses;
    const slotQty = b.slotMoveQty + b.slotCountDiff + b.slotLossQty;
    total.minutes += minutes;
    total.spreadQty += b.spreadQty; total.spreadChz += b.spreadChz; total.spreadBc += b.spreadBc;
    total.spreadExtra += b.spreadExtra; total.spreadSent += b.spreadSent; total.spreadEvents += b.spreadEvents;
    total.taskQty += b.taskQty; total.taskChz += b.taskChz; total.taskBc += b.taskBc;
    total.taskSent += b.taskSent; total.taskEvents += b.taskEvents;
    total.invScans += b.invScans; total.invChz += b.invChz; total.invFinished += b.invFinished;
    total.slotMoves += b.slotMoves; total.slotMoveQty += b.slotMoveQty;
    total.slotCounts += b.slotCounts; total.slotCountItems += b.slotCountItems; total.slotCountDiff += b.slotCountDiff;
    total.slotLosses += b.slotLosses; total.slotLossQty += b.slotLossQty; total.slotOps += slotOps;
    peopleArr.push({
      key: b.person.key, login: b.person.login, who: b.person.who, role: b.person.role, disabled: b.person.disabled,
      spreadQty: b.spreadQty, spreadChz: b.spreadChz, spreadBc: b.spreadBc, spreadExtra: b.spreadExtra,
      spreadSent: b.spreadSent, spreadEvents: b.spreadEvents, spreadSectors: b.spreadSectors.size,
      taskQty: b.taskQty, taskChz: b.taskChz, taskBc: b.taskBc, taskSent: b.taskSent, tasksCount: b.tasksSet.size,
      invScans: b.invScans, invChz: b.invChz, invChecks: b.invChecksSet.size, invFinished: b.invFinished,
      slotMoves: b.slotMoves, slotMoveQty: b.slotMoveQty, slotCounts: b.slotCounts, slotCountItems: b.slotCountItems,
      slotCountDiff: b.slotCountDiff, slotLosses: b.slotLosses, slotLossQty: b.slotLossQty, slotOps, slotQty,
      minutes, first: b.first, last: b.last,
    });
  }
  peopleArr.sort((a, b) => (b.spreadQty + b.taskQty + b.invScans) - (a.spreadQty + a.taskQty + a.invScans) || b.slotOps - a.slotOps || a.who.localeCompare(b.who, 'ru'));

  const spreadArr = [...sectors.values()].map((s) => ({
    ...s, peopleCount: s.people.size, peopleList: [...s.people].join(', '), people: undefined,
  })).sort((a, b) => b.last - a.last);

  const tasksArr = [...tasks.values()].map((t) => ({
    ...t, peopleCount: t.people.size, peopleList: [...t.people].join(', '), people: undefined,
  })).sort((a, b) => b.last - a.last);

  const invArr = [...invChecks.values()].map((c) => ({
    ...c, placesCount: c.places.size, places: undefined,
  })).sort((a, b) => b.last - a.last);

  slotOpsList.sort((a, b) => b.at - a.at);

  const daysArr = [...days.values()].map((d) => ({
    day: d.day, spreadQty: d.spreadQty, taskQty: d.taskQty, invScans: d.invScans,
    slotOps: d.slotOps, slotQty: d.slotQty, people: d.people.size,
  })).sort((a, b) => (a.day < b.day ? 1 : -1));

  const byAccArr = [...byAcc.values()].sort((a, b) => (b.spreadQty + b.taskQty) - (a.spreadQty + a.taskQty));

  return {
    total, byAcc: byAccArr, people: peopleArr,
    spread: spreadArr, tasks: tasksArr, inventory: invArr, slots: slotOpsList, days: daysArr,
  };
}

// Сводная таблица по всем сотрудникам — строго раздельные колонки, без totalUnits/баллов/рублей.
function aggregateReturns(db, {
  from, to, accFilter, resolvePerson, spanFn, personDays, summaryTimes, personKeyFilter,
}) {
  const people = new Map();
  const sessions = new Map();
  const categories = new Map();
  const brands = new Map();
  const goods = new Map();
  const days = new Map();
  const allSessionIds = new Set();

  const ensurePerson = (person) => bumpMap(people, person.key, () => ({
    person,
    scanned: 0, chz: 0, noChz: 0, chzDamaged: 0,
    inspected: 0, ok: 0, defect: 0, markdown: 0,
    photos: 0, enrolled: 0, docs: 0,
    first: 0, last: 0, times: [], seenBatches: new Set(),
    sessions: new Set(), byAcc: new Map(),
  }));
  const ensureSession = (id, acc, source, name, day) => bumpMap(sessions, id, () => {
    const am = accMetaOf(acc);
    return {
      id, acc, accName: am.short, accCls: am.cls, source: source || 'wb',
      name: name || `Возврат #${id}`, day: day || '',
      scanned: 0, ok: 0, defect: 0, markdown: 0, photos: 0, docs: 0,
      people: new Set(), last: 0,
    };
  });
  const ensureDay = (day) => bumpMap(days, day, () => ({
    day, scanned: 0, inspected: 0, ok: 0, defect: 0, markdown: 0,
    photos: 0, docs: 0, sessions: new Set(), people: new Set(),
  }));
  const ensureCat = (rawName) => {
    const clean = String(rawName ?? '').replace(/\s+/g, ' ').trim();
    const label = clean || 'Без описания';
    const key = label.toLowerCase();
    return bumpMap(categories, key, () => ({
      name: label, count: 0, defect: 0, markdown: 0,
    }));
  };

  const onlyAcc = (accFilter === '1' || accFilter === '2') ? accFilter : '';
  const skipAll = accFilter === 'oz' || accFilter === 'wb:unknown';
  let enters = 0; let movesDefect = 0; let movesMarkdown = 0; let emissions = 0;

  if (!skipAll) {
    try {
      // 1. Сканы позиций возвратов
      const scanRows = db.prepare(`
        SELECT i.id, i.sessionId, i.hasChz, i.chzDamaged, i.verdict, i.goodId, i.itemName, i.brand, i.article, i.barcode, i.createdAt, i.login, i.who,
               s.acc, s.source, s.name AS sessionName, s.day AS sessionDay
        FROM return_item i
        JOIN return_session s ON s.id = i.sessionId
        WHERE i.deletedAt IS NULL AND s.deletedAt IS NULL AND i.createdAt BETWEEN ? AND ?
      `).all(from, to);

      for (const r of scanRows) {
        const acc = String(r.acc ?? '');
        if (onlyAcc && acc !== onlyAcc) continue;
        const person = resolvePerson(r.login, r.who);
        if (personKeyFilter && person.key !== personKeyFilter) continue;
        const at = Number(r.createdAt) || 0;
        const dk = dayKeyMsk(at);
        const b = ensurePerson(person);
        b.scanned++;
        if (r.hasChz) b.chz++; else b.noChz++;
        if (r.chzDamaged) b.chzDamaged++;
        b.sessions.add(r.sessionId);
        b.byAcc.set(acc, (b.byAcc.get(acc) ?? 0) + 1);
        pushTime(b, at, 'ret:scan');
        touch(b, at);
        allSessionIds.add(r.sessionId);
        if (dk && personDays) bumpMap(personDays, person.key, () => new Set()).add(dk);
        if (summaryTimes) {
          const st = bumpMap(summaryTimes, person.key, () => ({ times: [], seenBatches: new Set() }));
          pushTime(st, at, 'ret:scan');
        }
        const se = ensureSession(r.sessionId, acc, r.source, r.sessionName, r.sessionDay);
        se.scanned++; se.people.add(person.who); if (at > se.last) se.last = at;
        if (dk) {
          const d = ensureDay(dk);
          d.scanned++; d.sessions.add(r.sessionId); d.people.add(person.key);
        }
        const brandLbl = String(r.brand || '').trim() || 'Без бренда';
        const br = bumpMap(brands, brandLbl.toLowerCase(), () => ({ brand: brandLbl, total: 0, ok: 0, defect: 0, markdown: 0 }));
        br.total++;
        if (r.verdict === 'ok') br.ok++; else if (r.verdict === 'defect') br.defect++; else if (r.verdict === 'markdown') br.markdown++;
        const gk = `${r.goodId || r.itemName}|${r.barcode || ''}`;
        const gd = bumpMap(goods, gk, () => ({
          goodId: r.goodId || '', itemName: r.itemName || '', brand: brandLbl, article: r.article || '', barcode: r.barcode || '',
          total: 0, ok: 0, defect: 0, markdown: 0,
        }));
        gd.total++;
        if (r.verdict === 'ok') gd.ok++; else if (r.verdict === 'defect') gd.defect++; else if (r.verdict === 'markdown') gd.markdown++;
      }

      // 2. Осмотр (выставленные вердикты)
      const inspRows = db.prepare(`
        SELECT i.id, i.sessionId, i.verdict, i.categoryName, i.comment, i.inspectedAt, i.inspectedBy, i.inspectedWho,
               s.acc, s.source, s.name AS sessionName, s.day AS sessionDay
        FROM return_item i
        JOIN return_session s ON s.id = i.sessionId
        WHERE i.deletedAt IS NULL AND s.deletedAt IS NULL AND i.verdict <> 'pending' AND i.inspectedAt BETWEEN ? AND ?
      `).all(from, to);

      for (const r of inspRows) {
        const acc = String(r.acc ?? '');
        if (onlyAcc && acc !== onlyAcc) continue;
        const person = resolvePerson(r.inspectedBy, r.inspectedWho);
        if (personKeyFilter && person.key !== personKeyFilter) continue;
        const at = Number(r.inspectedAt) || 0;
        const dk = dayKeyMsk(at);
        const b = ensurePerson(person);
        b.inspected++;
        if (r.verdict === 'ok') b.ok++;
        else if (r.verdict === 'defect') b.defect++;
        else if (r.verdict === 'markdown') b.markdown++;
        b.sessions.add(r.sessionId);
        pushTime(b, at, 'ret:inspect');
        touch(b, at);
        allSessionIds.add(r.sessionId);
        if (dk && personDays) bumpMap(personDays, person.key, () => new Set()).add(dk);
        if (summaryTimes) {
          const st = bumpMap(summaryTimes, person.key, () => ({ times: [], seenBatches: new Set() }));
          pushTime(st, at, 'ret:inspect');
        }
        const se = ensureSession(r.sessionId, acc, r.source, r.sessionName, r.sessionDay);
        if (r.verdict === 'ok') se.ok++;
        else if (r.verdict === 'defect') se.defect++;
        else if (r.verdict === 'markdown') se.markdown++;
        se.people.add(person.who); if (at > se.last) se.last = at;
        if (dk) {
          const d = ensureDay(dk);
          d.inspected++;
          if (r.verdict === 'ok') d.ok++;
          else if (r.verdict === 'defect') d.defect++;
          else if (r.verdict === 'markdown') d.markdown++;
          d.sessions.add(r.sessionId); d.people.add(person.key);
        }
        if (r.verdict === 'defect' || r.verdict === 'markdown') {
          const cat = ensureCat(r.categoryName || r.comment || '');
          cat.count++;
          if (r.verdict === 'defect') cat.defect++; else cat.markdown++;
        }
      }

      // 3. Отметки «возврат в оборот оформлен»
      const enrRows = db.prepare(`
        SELECT i.sessionId, i.enrolledAt, i.enrolledBy, i.enrolledWho, s.acc
        FROM return_item i
        JOIN return_session s ON s.id = i.sessionId
        WHERE i.deletedAt IS NULL AND s.deletedAt IS NULL AND i.enrolledAt BETWEEN ? AND ?
      `).all(from, to);
      for (const r of enrRows) {
        const acc = String(r.acc ?? '');
        if (onlyAcc && acc !== onlyAcc) continue;
        const person = resolvePerson(r.enrolledBy, r.enrolledWho);
        if (personKeyFilter && person.key !== personKeyFilter) continue;
        const b = ensurePerson(person);
        b.enrolled++;
        touch(b, Number(r.enrolledAt) || 0);
      }

      // 4. Загруженные фото
      const photoRows = db.prepare(`
        SELECT p.sessionId, p.createdAt, p.login, p.who,
               s.acc, s.source, s.name AS sessionName, s.day AS sessionDay
        FROM return_photo p
        JOIN return_session s ON s.id = p.sessionId
        WHERE s.deletedAt IS NULL AND p.createdAt BETWEEN ? AND ?
      `).all(from, to);
      for (const r of photoRows) {
        const acc = String(r.acc ?? '');
        if (onlyAcc && acc !== onlyAcc) continue;
        const person = resolvePerson(r.login, r.who);
        if (personKeyFilter && person.key !== personKeyFilter) continue;
        const at = Number(r.createdAt) || 0;
        const dk = dayKeyMsk(at);
        const b = ensurePerson(person);
        b.photos++;
        b.sessions.add(r.sessionId);
        pushTime(b, at, 'ret:photo');
        touch(b, at);
        if (dk && personDays) bumpMap(personDays, person.key, () => new Set()).add(dk);
        if (summaryTimes) {
          const st = bumpMap(summaryTimes, person.key, () => ({ times: [], seenBatches: new Set() }));
          pushTime(st, at, 'ret:photo');
        }
        const se = ensureSession(r.sessionId, acc, r.source, r.sessionName, r.sessionDay);
        se.photos++; se.people.add(person.who); if (at > se.last) se.last = at;
        if (dk) { const d = ensureDay(dk); d.photos++; d.people.add(person.key); }
      }

      // 5. Созданные документы МС
      const docRows = db.prepare(`
        SELECT d.sessionId, d.acc, d.kind, d.createdAt, d.login, d.who,
               s.source, s.name AS sessionName, s.day AS sessionDay
        FROM return_doc d
        JOIN return_session s ON s.id = d.sessionId
        WHERE d.deletedAt IS NULL AND s.deletedAt IS NULL AND d.createdAt BETWEEN ? AND ?
      `).all(from, to);
      for (const r of docRows) {
        const acc = String(r.acc ?? '');
        if (onlyAcc && acc !== onlyAcc) continue;
        const person = resolvePerson(r.login, r.who);
        if (personKeyFilter && person.key !== personKeyFilter) continue;
        const at = Number(r.createdAt) || 0;
        const dk = dayKeyMsk(at);
        const b = ensurePerson(person);
        b.docs++;
        b.sessions.add(r.sessionId);
        touch(b, at);
        if (r.kind === 'enter') enters++;
        else if (r.kind === 'move_defect') movesDefect++;
        else if (r.kind === 'move_markdown') movesMarkdown++;
        else if (r.kind === 'emission') emissions++;
        const se = ensureSession(r.sessionId, acc, r.source, r.sessionName, r.sessionDay);
        se.docs++; se.people.add(person.who); if (at > se.last) se.last = at;
        if (dk) { const d = ensureDay(dk); d.docs++; d.people.add(person.key); }
      }
    } catch {
      // Старая БД / изолированный тест без таблиц возвратов.
    }
  }

  const total = {
    scanned: 0, chz: 0, noChz: 0, chzDamaged: 0,
    inspected: 0, ok: 0, defect: 0, markdown: 0,
    photos: 0, enrolled: 0, docs: 0,
    enters, movesDefect, movesMarkdown, emissions,
    sessions: allSessionIds.size, people: people.size, minutes: 0,
  };
  const peopleOut = [...people.values()].map((b) => {
    const sp = spanFn([...b.times]);
    const minutes = Math.round(sp.ms / 60_000);
    total.scanned += b.scanned; total.chz += b.chz; total.noChz += b.noChz; total.chzDamaged += b.chzDamaged;
    total.inspected += b.inspected; total.ok += b.ok; total.defect += b.defect; total.markdown += b.markdown;
    total.photos += b.photos; total.enrolled += b.enrolled; total.docs += b.docs; total.minutes += minutes;
    return {
      key: b.person.key, login: b.person.login, who: b.person.who, role: b.person.role, disabled: b.person.disabled,
      scanned: b.scanned, chz: b.chz, noChz: b.noChz, chzDamaged: b.chzDamaged,
      inspected: b.inspected, ok: b.ok, defect: b.defect, markdown: b.markdown,
      photos: b.photos, enrolled: b.enrolled, docs: b.docs, sessions: b.sessions.size,
      minutes, rate: computeRate(sp.ms, b.scanned),
      byAcc: Object.fromEntries(b.byAcc),
      first: b.first, last: b.last,
    };
  }).sort((a, b) => b.scanned - a.scanned || b.inspected - a.inspected || b.photos - a.photos || a.who.localeCompare(b.who, 'ru'));

  const sessionsOut = [...sessions.values()].map((s) => ({
    ...s, people: s.people.size, peopleList: [...s.people].sort((a, b) => a.localeCompare(b, 'ru')).join(', '),
  })).sort((a, b) => b.last - a.last || b.id - a.id);

  const catsOut = [...categories.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ru'));
  const brandsOut = [...brands.values()].sort((a, b) => b.total - a.total || a.brand.localeCompare(b.brand, 'ru'));
  const goodsOut = [...goods.values()].sort((a, b) => b.total - a.total || a.itemName.localeCompare(b.itemName, 'ru'));
  const daysOut = [...days.values()].map((d) => ({
    ...d, sessions: d.sessions.size, people: d.people.size,
  })).sort((a, b) => (a.day < b.day ? 1 : -1));

  return { total, people: peopleOut, sessions: sessionsOut, categories: catsOut, brands: brandsOut, goods: goodsOut, days: daysOut };
}

function buildSummary({ wb, oz, receiving, warehouse, returns, personDays, summaryTimes, spanFn }) {
  const map = new Map();
  const ensure = (p) => bumpMap(map, p.key, () => ({
    key: p.key, login: p.login, who: p.who, role: p.role, disabled: p.disabled,
    daysActive: 0,
    wbDone: 0, wbKi: 0, wbBcSingle: 0, wbBulk: 0, wbLost: 0, wbMinutes: 0,
    wb1Done: 0, wb2Done: 0, wbUnknownDone: 0, wbRate: null,
    ozDone: 0, ozKi: 0, ozBcSingle: 0, ozBulk: 0, ozPostings: 0, ozLost: 0, ozMinutes: 0, ozRate: null,
    recQty: 0, recScanned: 0, recManual: 0, recDefect: 0, recSessions: 0, recWaybills: 0,
    recPlaces: 0, recEmissions: 0, recEmissionQty: 0, recMinutes: 0, recScanRate: null,
    spreadQty: 0, taskQty: 0, invScans: 0, slotOps: 0, slotQty: 0, whMinutes: 0,
    retScanned: 0, retInspected: 0, retOk: 0, retDefect: 0, retMarkdown: 0, retPhotos: 0, retEnrolled: 0, retDocs: 0, retMinutes: 0,
    minutes: 0, idleMinutes: 0, spanMinutes: 0, idleBreaks: 0, maxIdleMinutes: 0, idlePct: 0, avgGapSec: null,
    first: 0, last: 0,
  }));
  const mixTouch = (s, p) => { touch(s, p.first); touch(s, p.last); };

  for (const p of wb.people) {
    const s = ensure(p);
    s.wbDone = p.done; s.wbKi = p.kiDone; s.wbBcSingle = p.bcSingle; s.wbBulk = p.bulk;
    s.wbLost = p.lost; s.wbMinutes = p.minutes; s.wbRate = p.singleRate;
    s.wb1Done = p.byAcc?.['1'] ?? 0;
    s.wb2Done = p.byAcc?.['2'] ?? 0;
    s.wbUnknownDone = p.byAcc?.['wb:unknown'] ?? 0;
    mixTouch(s, p);
  }
  for (const p of oz.people) {
    const s = ensure(p);
    s.ozDone = p.done; s.ozKi = p.kiDone; s.ozBcSingle = p.bcSingle; s.ozBulk = p.bulk;
    s.ozPostings = p.postings ?? 0; s.ozLost = p.lost; s.ozMinutes = p.minutes; s.ozRate = p.singleRate;
    mixTouch(s, p);
  }
  for (const p of receiving.people) {
    const s = ensure(p);
    s.recQty = p.qty; s.recScanned = p.scanned; s.recManual = p.manual; s.recDefect = p.defect;
    s.recSessions = p.sessions; s.recWaybills = p.waybills;
    s.recPlaces = p.placesMarked; s.recEmissions = p.emissions; s.recEmissionQty = p.emissionQty;
    s.recMinutes = p.minutes; s.recScanRate = p.scanRate;
    mixTouch(s, p);
  }
  for (const p of warehouse.people) {
    const s = ensure(p);
    s.spreadQty = p.spreadQty; s.taskQty = p.taskQty; s.invScans = p.invScans;
    s.slotOps = p.slotOps; s.slotQty = p.slotQty; s.whMinutes = p.minutes;
    mixTouch(s, p);
  }
  for (const p of returns?.people ?? []) {
    const s = ensure(p);
    s.retScanned = p.scanned; s.retInspected = p.inspected; s.retOk = p.ok;
    s.retDefect = p.defect; s.retMarkdown = p.markdown; s.retPhotos = p.photos;
    s.retEnrolled = p.enrolled; s.retDocs = p.docs; s.retMinutes = p.minutes;
    mixTouch(s, p);
  }

  const total = {
    people: map.size,
    wbDone: 0, wbKi: 0, wbBcSingle: 0, wbBulk: 0, wbLost: 0, wbMinutes: wb.total.minutes,
    wb1Done: 0, wb2Done: 0, wbUnknownDone: 0,
    ozDone: 0, ozKi: 0, ozBcSingle: 0, ozBulk: 0, ozPostings: oz.total.postings ?? 0, ozLost: 0, ozMinutes: oz.total.minutes,
    recQty: receiving.total.qty, recScanned: receiving.total.scanned, recManual: receiving.total.manual,
    recDefect: receiving.total.defect, recSessions: receiving.total.sessions, recWaybills: receiving.total.waybills,
    recPlaces: receiving.total.placesMarked, recEmissions: receiving.total.emissions, recEmissionQty: receiving.total.emissionQty,
    recMinutes: receiving.total.minutes,
    spreadQty: warehouse.total.spreadQty, taskQty: warehouse.total.taskQty, invScans: warehouse.total.invScans,
    slotOps: warehouse.total.slotOps, slotQty: 0, whMinutes: warehouse.total.minutes,
    retScanned: returns?.total?.scanned ?? 0, retInspected: returns?.total?.inspected ?? 0,
    retOk: returns?.total?.ok ?? 0, retDefect: returns?.total?.defect ?? 0,
    retMarkdown: returns?.total?.markdown ?? 0, retPhotos: returns?.total?.photos ?? 0,
    retEnrolled: returns?.total?.enrolled ?? 0, retDocs: returns?.total?.docs ?? 0,
    retMinutes: returns?.total?.minutes ?? 0,
    minutes: 0, idleMinutes: 0, spanMinutes: 0, idleBreaks: 0, maxIdleMinutes: 0, idlePct: 0,
  };

  const people = [];
  for (const s of map.values()) {
    const st = summaryTimes.get(s.key);
    const act = computeActivityAndIdle(st?.times ?? []);
    s.minutes = act.activeMinutes;
    s.idleMinutes = act.idleMinutes;
    s.spanMinutes = act.spanMinutes;
    s.idleBreaks = act.idleBreaks;
    s.maxIdleMinutes = act.maxIdleMinutes;
    s.idlePct = act.idlePct;
    s.avgGapSec = act.avgGapSec;
    s.daysActive = personDays.get(s.key)?.size ?? 0;
    total.wbDone += s.wbDone; total.wbKi += s.wbKi; total.wbBcSingle += s.wbBcSingle; total.wbBulk += s.wbBulk; total.wbLost += s.wbLost;
    total.wb1Done += s.wb1Done; total.wb2Done += s.wb2Done; total.wbUnknownDone += s.wbUnknownDone;
    total.ozDone += s.ozDone; total.ozKi += s.ozKi; total.ozBcSingle += s.ozBcSingle; total.ozBulk += s.ozBulk; total.ozLost += s.ozLost;
    total.slotQty += s.slotQty;
    total.minutes += s.minutes;
    total.idleMinutes += s.idleMinutes;
    total.spanMinutes += s.spanMinutes;
    total.idleBreaks += s.idleBreaks;
    if (s.maxIdleMinutes > total.maxIdleMinutes) total.maxIdleMinutes = s.maxIdleMinutes;
    people.push(s);
  }
  total.idlePct = total.spanMinutes > 0 && total.idleMinutes > 0
    ? Math.round((total.idleMinutes / total.spanMinutes) * 1000) / 10
    : 0;
  people.sort((a, b) => (b.wbDone + b.ozDone) - (a.wbDone + a.ozDone) || b.recQty - a.recQty || b.retScanned - a.retScanned || (b.spreadQty + b.taskQty) - (a.spreadQty + a.taskQty) || a.who.localeCompare(b.who, 'ru'));

  // Средние значения (для направлений — среди тех, кто реально работал в этом направлении; для времени — по всем).
  const avgActive = (fn) => {
    const vals = people.map(fn).filter((v) => v > 0);
    return vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 : 0;
  };
  const avgAll = (fn) => (people.length ? Math.round((people.reduce((a, b) => a + fn(b), 0) / people.length) * 10) / 10 : 0);
  const avg = {
    wbDone: avgActive((p) => p.wbDone),
    ozDone: avgActive((p) => p.ozDone),
    recQty: avgActive((p) => p.recQty),
    spreadQty: avgActive((p) => p.spreadQty),
    taskQty: avgActive((p) => p.taskQty),
    invScans: avgActive((p) => p.invScans),
    retScanned: avgActive((p) => p.retScanned),
    minutes: avgAll((p) => p.minutes),
    idleMinutes: avgAll((p) => p.idleMinutes),
    spanMinutes: avgAll((p) => p.spanMinutes),
    idleBreaks: avgAll((p) => p.idleBreaks),
  };
  return { total, avg, people };
}


function fetchMarksDetailed(db, src, ids) {
  const out = new Map();
  const list = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < list.length; i += 400) {
    const part = list.slice(i, i + 400);
    const ph = part.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT orderId, supply, sku, ki, acc, wbAt
      FROM mark
      WHERE src = ? AND orderId IN (${ph})
    `).all(src, ...part);
    for (const r of rows) out.set(String(r.orderId), r);
  }
  return out;
}

const EV_ACTION_LABELS = {
  wb_ki: 'собран ЧЗ',
  wb_bc: 'собран ШК',
  wb_bulk: 'пачка «Все»',
  wb_lost: 'не нашли',
  oz_ki: 'собран ЧЗ',
  oz_bc: 'собран ШК',
  oz_bulk: 'пачка «Все»',
  oz_lost: 'не нашли',
  rec_scan: 'приёмка скан',
  rec_manual: 'приёмка вручную',
  rec_defect: 'приёмка брак',
  rec_place: 'отметка места',
  rec_em: 'заказ ЧЗ',
  spread: 'раскладка',
  spread_extra: 'раскладка (излишек)',
  task: 'перенос',
  inv: 'инвент. скан',
  inv_finish: 'завершение проверки',
  slot_move: 'перемещение ячейки',
  slot_count: 'пересчёт ячейки',
  slot_loss: 'списание ячейки',
  ret_scan: 'возврат скан',
  ret_ok: 'возврат годный',
  ret_defect: 'возврат брак',
  ret_markdown: 'возврат уценка',
  ret_photo: 'возврат фото',
};

// Подробный разбор одного сотрудника: рабочие сессии/перерывы, почасовка, список «не нашли»,
// замены ЧЗ, агрегация по товарам и хронологическая лента событий со свёрткой пачек bulk.
function collectPersonDetail(db, {
  from, to, accFilter, personKey, resolvePerson, supplyOwners,
  getCat, getName, listSlotWarehouseOps, storeToAcc,
  evType = 'all', evQ = '', evDir = 'desc', evOffset = 0, evLimit = 200,
  day = '', namesLoaded = false,
}) {
  const rawEvents = [];
  const lostItems = [];
  const bulkMap = new Map(); // bulkKey -> event
  const asmGoods = new Map(); // src|acc|sku -> agg
  const recGoods = new Map(); // acc|goodId -> agg
  const whGoods = new Map(); // kind|acc|goodId|name -> agg

  const lookupName = (sku, acc) => (sku && typeof getName === 'function' ? (getName(sku, acc) || '') : '');
  const lookupCat = (sku, acc) => (sku && typeof getCat === 'function' ? (getCat(sku, acc) || '') : '');

  // 1. Сборка WB и Ozon.
  const doneRows = db.prepare(`
    SELECT supply, key, who, login, acc, at, lost, bulk
    FROM done
    WHERE at BETWEEN ? AND ?
  `).all(from, to);

  const personDone = doneRows.filter((r) => resolvePerson(r.login, r.who).key === personKey);
  const wbIds = [];
  const ozIds = [];
  for (const r of personDone) {
    const k = String(r.key ?? '');
    const supply = String(r.supply ?? '');
    const isOz = supply.startsWith('oz:') || k.startsWith('oz:');
    const oi = k.indexOf(':') >= 0 ? k.slice(k.indexOf(':') + 1) : k;
    if (isOz) ozIds.push(oi); else wbIds.push(oi);
  }
  const wbMarks = fetchMarksDetailed(db, 'wb', wbIds);
  const ozMarks = fetchMarksDetailed(db, 'oz', ozIds);

  for (const r of personDone) {
    const supply = String(r.supply ?? '');
    const k = String(r.key ?? '');
    const isOz = supply.startsWith('oz:') || k.startsWith('oz:');
    const src = isOz ? 'oz' : 'wb';
    const orderId = k.indexOf(':') >= 0 ? k.slice(k.indexOf(':') + 1) : k;
    const mark = (isOz ? ozMarks : wbMarks).get(orderId);

    let acc = 'oz';
    if (!isOz) {
      const explicit = String(r.acc ?? '');
      const fromMark = String(mark?.acc ?? '');
      const fromOwner = supplyOwners.get(supply)?.acc ?? '';
      if (explicit === '1' || explicit === '2') acc = explicit;
      else if (fromMark === '1' || fromMark === '2') acc = fromMark;
      else if (fromOwner === '1' || fromOwner === '2') acc = fromOwner;
      else acc = 'wb:unknown';
      if (accFilter === 'oz' || (accFilter !== 'all' && accFilter !== 'wb' && acc !== accFilter)) continue;
    } else if (accFilter !== 'all' && accFilter !== 'oz') {
      continue;
    }

    const at = Number(r.at) || 0;
    const dk = dayKeyMsk(at);
    const am = accMetaOf(acc);
    const supplyName = isOz ? (supply.startsWith('oz:') ? ozSupplyName(supply) : supply) : (supplyOwners.get(supply)?.name || supply);
    const sku = String(mark?.sku ?? '');
    const ki = String(mark?.ki ?? '');
    const name = lookupName(sku, isOz ? 'oz' : acc);
    const cat = lookupCat(sku, isOz ? 'oz' : acc);
    const isLost = !!r.lost;
    const isBulk = !!r.bulk;

    // Агрегация по товарам сборки.
    const gk = `${src}|${acc}|${sku || '__nosku__'}`;
    const gb = bumpMap(asmGoods, gk, () => ({
      src, acc, accName: am.short, accCls: am.cls, sku, name, cat,
      qty: 0, ki: 0, bcSingle: 0, bulk: 0, lost: 0,
    }));
    if (isLost) gb.lost += 1;
    else {
      gb.qty += 1;
      if (ki) gb.ki += 1;
      else if (isBulk) gb.bulk += 1;
      else gb.bcSingle += 1;
    }
    if (!gb.name && name) gb.name = name;
    if (!gb.cat && cat) gb.cat = cat;

    if (isLost) {
      lostItems.push({ at, day: dk, src, acc, accName: am.short, accCls: am.cls, supply, supplyName, orderId, sku, name, cat });
      rawEvents.push({
        at, day: dk, group: src, action: `${src}_lost`, isLost: true, isDefect: false,
        acc, accName: am.short, accCls: am.cls, ref: orderId, place: supplyName, sku, name, ki: '', qty: 1,
      });
    } else if (!ki && isBulk) {
      // Сворачиваем пачку «Все» с одним timestamp в одну строку ленты.
      const bk = `${src}|${acc}|${supply}|${at}`;
      let ev = bulkMap.get(bk);
      if (!ev) {
        ev = {
          at, day: dk, group: src, action: `${src}_bulk`, isLost: false, isDefect: false,
          acc, accName: am.short, accCls: am.cls, ref: orderId, place: supplyName, sku, name, ki: '', qty: 0, bulkIds: [],
        };
        bulkMap.set(bk, ev);
        rawEvents.push(ev);
      }
      ev.qty += 1;
      if (ev.bulkIds.length < 25) ev.bulkIds.push(orderId);
      if (!ev.sku && sku) ev.sku = sku;
      if (!ev.name && name) ev.name = name;
    } else {
      rawEvents.push({
        at, day: dk, group: src, action: ki ? `${src}_ki` : `${src}_bc`, isLost: false, isDefect: false,
        acc, accName: am.short, accCls: am.cls, ref: orderId, place: supplyName, sku, name, ki, qty: 1,
      });
    }
  }
  for (const ev of bulkMap.values()) {
    ev.ref = ev.qty > 1 ? `${ev.bulkIds[0]} (и ещё ${ev.qty - 1})` : ev.bulkIds[0];
  }

  const onlyWarehouseAcc = (accFilter === '1' || accFilter === '2') ? accFilter : '';
  const skipWh = accFilter === 'oz' || accFilter === 'wb:unknown';

  if (!skipWh) {
    // 2. Приёмка: сканы, отметки мест, заказы ЧЗ.
    const recRows = db.prepare(`
      SELECT s.recId, s.goodId, s.sku, s.article, s.name, s.qty, s.manual, s.defect, s.login, s.who, s.at,
             r.acc, r.name AS recName, r.waybill
      FROM receiving_scan s
      JOIN receiving r ON r.id = s.recId
      WHERE s.undoneAt IS NULL AND s.at BETWEEN ? AND ?
    `).all(from, to);
    for (const r of recRows) {
      const acc = String(r.acc ?? '');
      if (onlyWarehouseAcc && acc !== onlyWarehouseAcc) continue;
      const person = resolvePerson(r.login, r.who);
      if (person.key !== personKey) continue;
      const at = Number(r.at) || 0;
      const q = Math.max(0, Number(r.qty) || 0);
      const isMan = !!r.manual;
      const isDef = !!r.defect;
      const am = accMetaOf(acc);
      const ref = r.recName || `Тюк #${r.recId}`;
      const rgk = `${acc}|${r.goodId || r.name}`;
      const rg = bumpMap(recGoods, rgk, () => ({
        acc, accName: am.short, accCls: am.cls, sku: r.sku || '', article: r.article || '',
        name: r.name || '', qty: 0, scanned: 0, manual: 0, defect: 0, sessions: new Set(),
      }));
      rg.qty += q;
      if (isMan) rg.manual += q; else rg.scanned += q;
      if (isDef) rg.defect += q;
      rg.sessions.add(r.recId);

      rawEvents.push({
        at, day: dayKeyMsk(at), group: 'receiving',
        action: isDef ? 'rec_defect' : (isMan ? 'rec_manual' : 'rec_scan'),
        isLost: false, isDefect: isDef,
        acc, accName: am.short, accCls: am.cls,
        ref, place: r.waybill ? `накл. ${r.waybill}` : '',
        sku: r.sku || r.article || '', name: r.name || '', ki: '', qty: q,
      });
    }

    try {
      const plRows = db.prepare(`
        SELECT l.recId, l.delta, l.login, l.who, l.at, r.acc, r.name AS recName, r.waybill
        FROM receiving_place_log l
        JOIN receiving r ON r.id = l.recId
        WHERE l.at BETWEEN ? AND ?
      `).all(from, to);
      for (const r of plRows) {
        const acc = String(r.acc ?? '');
        if (onlyWarehouseAcc && acc !== onlyWarehouseAcc) continue;
        const person = resolvePerson(r.login, r.who);
        if (person.key !== personKey) continue;
        const at = Number(r.at) || 0;
        const am = accMetaOf(acc);
        rawEvents.push({
          at, day: dayKeyMsk(at), group: 'receiving', action: 'rec_place', isLost: false, isDefect: false,
          acc, accName: am.short, accCls: am.cls,
          ref: r.recName || `Тюк #${r.recId}`, place: r.waybill ? `накл. ${r.waybill}` : '',
          sku: '', name: 'Отметка места в таблице', ki: '', qty: Number(r.delta) || 0,
        });
      }
    } catch {
      // Старая БД.
    }

    const emRows = db.prepare(`
      SELECT e.recId, e.acc, e.docName, e.totalQty, e.positionsCount, e.login, e.who, e.createdAt
      FROM receiving_emission e
      WHERE e.deletedAt IS NULL AND e.createdAt BETWEEN ? AND ?
    `).all(from, to);
    for (const r of emRows) {
      const acc = String(r.acc ?? '');
      if (onlyWarehouseAcc && acc !== onlyWarehouseAcc) continue;
      const person = resolvePerson(r.login, r.who);
      if (person.key !== personKey) continue;
      const at = Number(r.createdAt) || 0;
      const am = accMetaOf(acc);
      rawEvents.push({
        at, day: dayKeyMsk(at), group: 'receiving', action: 'rec_em', isLost: false, isDefect: false,
        acc, accName: am.short, accCls: am.cls,
        ref: r.docName || `Тюк #${r.recId}`, place: `поз. ${r.positionsCount}`,
        sku: '', name: 'Заказ кодов ЧЗ', ki: '', qty: Number(r.totalQty) || 0,
      });
    }

    // 3. Раскладка и перенос.
    const spRows = db.prepare(`
      SELECT id, src, dst, acc, goodId, sku, name, marked, ki, qty, sent, extra, srcSlot, task, login, who, at
      FROM spread
      WHERE at BETWEEN ? AND ?
    `).all(from, to);
    for (const r of spRows) {
      const acc = String(r.acc ?? '');
      if (onlyWarehouseAcc && acc !== onlyWarehouseAcc) continue;
      const person = resolvePerson(r.login, r.who);
      if (person.key !== personKey) continue;
      const at = Number(r.at) || 0;
      const q = Math.max(0, Number(r.qty) || 0);
      const isTask = r.task !== null && r.task !== undefined && Number(r.task) !== 0;
      const kind = isTask ? 'task' : 'spread';
      const am = accMetaOf(acc);
      const fromSlot = r.srcSlot || r.src || '—';
      const place = `${fromSlot} → ${r.dst || '—'}`;

      const wgk = `${kind}|${acc}|${r.goodId || r.name}`;
      const wg = bumpMap(whGoods, wgk, () => ({
        kind, acc, accName: am.short, accCls: am.cls, sku: r.sku || '', name: r.name || '',
        marked: !!r.marked, qty: 0, sent: 0, extra: 0, places: new Set(),
      }));
      wg.qty += q;
      wg.sent += Math.max(0, Number(r.sent) || 0);
      if (r.extra) wg.extra += q;
      wg.places.add(place);

      rawEvents.push({
        at, day: dayKeyMsk(at), group: kind,
        action: isTask ? 'task' : (r.extra ? 'spread_extra' : 'spread'),
        isLost: false, isDefect: false,
        acc, accName: am.short, accCls: am.cls,
        ref: isTask ? `Задание #${r.task}` : (r.src || '—'),
        place, sku: r.sku || '', name: r.name || '', ki: r.ki || '', qty: q,
      });
    }

    // 4. Инвентаризация (сканы + завершения проверок, читаемые имена ячеек и точный склад).
    const pCache = new Map();
    const getParsed = (id, json) => {
      let v = pCache.get(id);
      if (!v) { v = parseInvPlaces(json); pCache.set(id, v); }
      return v;
    };
    const invRows = db.prepare(`
      SELECT s.checkId, s.place, s.ki, s.scan, s.at, c.product, c.places, c.login, c.who
      FROM inv_scan s
      JOIN inv_check c ON c.id = s.checkId
      WHERE s.at BETWEEN ? AND ?
    `).all(from, to);
    for (const r of invRows) {
      const person = resolvePerson(r.login, r.who);
      if (person.key !== personKey) continue;
      const parsed = getParsed(r.checkId, r.places);
      const scanAcc = accOfInvPlace(parsed, r.place);
      if (onlyWarehouseAcc && scanAcc !== onlyWarehouseAcc) continue;
      const at = Number(r.at) || 0;
      const prod = safeJson(r.product, {});
      const am = scanAcc ? accMetaOf(scanAcc) : { short: '—', cls: 'acc-u' };
      rawEvents.push({
        at, day: dayKeyMsk(at), group: 'inv', action: 'inv', isLost: false, isDefect: false,
        acc: scanAcc, accName: am.short, accCls: am.cls,
        ref: prod?.article || r.checkId.slice(0, 8),
        place: parsed.map.get(r.place)?.slot || r.place || '—',
        sku: r.ki ? '' : String(r.scan ?? '').slice(0, 20), name: prod?.name || 'Товар', ki: r.ki || '', qty: 1,
      });
    }
    const invFinRows = db.prepare(`
      SELECT id, product, places, login, who, finished
      FROM inv_check
      WHERE finished BETWEEN ? AND ?
    `).all(from, to);
    for (const c of invFinRows) {
      const person = resolvePerson(c.login, c.who);
      if (person.key !== personKey) continue;
      const parsed = getParsed(c.id, c.places);
      if (onlyWarehouseAcc && !parsed.accs.has(onlyWarehouseAcc)) continue;
      const at = Number(c.finished) || 0;
      const prod = safeJson(c.product, {});
      const slots = [...parsed.map.values()].filter((pl) => !onlyWarehouseAcc || pl.acc === onlyWarehouseAcc).map((pl) => pl.slot);
      rawEvents.push({
        at, day: dayKeyMsk(at), group: 'inv', action: 'inv_finish', isLost: false, isDefect: false,
        acc: '', accName: '—', accCls: 'acc-u',
        ref: prod?.article || c.id.slice(0, 8),
        place: slots.slice(0, 4).join(', ') || '—',
        sku: '', name: prod?.name || 'Товар', ki: '', qty: slots.length,
      });
    }

    // 5. Операции с ячейкой (единая выборка без дублей).
    for (const op of readSlotOperations(db, { from, to, onlyWarehouseAcc, listSlotWarehouseOps, storeToAcc })) {
      const person = resolvePerson(op.login, '');
      if (person.key !== personKey) continue;
      const action = op.kind === 'move' ? 'slot_move' : (op.kind === 'count' ? 'slot_count' : 'slot_loss');
      rawEvents.push({
        at: op.at, day: dayKeyMsk(op.at), group: 'slot', action, isLost: false, isDefect: false,
        acc: op.acc, accName: op.accName, accCls: op.accCls,
        ref: `поз. ${op.items}${op.legacy ? ' (архив)' : ''}`,
        place: op.toSlot ? `${op.slot} → ${op.toSlot}` : op.slot,
        sku: '', name: EV_ACTION_LABELS[action], ki: '', qty: op.qty,
      });
    }
  }

  // 5b. Возвраты (сканы, осмотры, фото).
  try {
    const rOnlyAcc = (accFilter === '1' || accFilter === '2') ? accFilter : '';
    const rSkip = accFilter === 'oz' || accFilter === 'wb:unknown';
    if (!rSkip) {
      const rScans = db.prepare(`
        SELECT i.sessionId, i.cis, i.barcode, i.itemName, i.createdAt, i.login, i.who, s.acc, s.name AS sessionName
        FROM return_item i JOIN return_session s ON s.id = i.sessionId
        WHERE i.deletedAt IS NULL AND s.deletedAt IS NULL AND i.createdAt BETWEEN ? AND ?
      `).all(from, to);
      for (const r of rScans) {
        const acc = String(r.acc ?? '');
        if (rOnlyAcc && acc !== rOnlyAcc) continue;
        if (resolvePerson(r.login, r.who).key !== personKey) continue;
        const am = accMetaOf(acc);
        const at = Number(r.createdAt) || 0;
        rawEvents.push({
          at, day: dayKeyMsk(at), group: 'returns', action: 'ret_scan', isLost: false, isDefect: false,
          acc, accName: am.short, accCls: am.cls, ref: r.sessionName || `#${r.sessionId}`, place: 'Для возвратов',
          sku: r.barcode || '', name: r.itemName || '', ki: r.cis || '', qty: 1,
        });
      }
      const rInsp = db.prepare(`
        SELECT i.sessionId, i.cis, i.barcode, i.itemName, i.verdict, i.categoryName, i.comment, i.inspectedAt, i.inspectedBy, i.inspectedWho, s.acc, s.name AS sessionName
        FROM return_item i JOIN return_session s ON s.id = i.sessionId
        WHERE i.deletedAt IS NULL AND s.deletedAt IS NULL AND i.verdict <> 'pending' AND i.inspectedAt BETWEEN ? AND ?
      `).all(from, to);
      for (const r of rInsp) {
        const acc = String(r.acc ?? '');
        if (rOnlyAcc && acc !== rOnlyAcc) continue;
        if (resolvePerson(r.inspectedBy, r.inspectedWho).key !== personKey) continue;
        const am = accMetaOf(acc);
        const at = Number(r.inspectedAt) || 0;
        const action = r.verdict === 'defect' ? 'ret_defect' : r.verdict === 'markdown' ? 'ret_markdown' : 'ret_ok';
        rawEvents.push({
          at, day: dayKeyMsk(at), group: 'returns', action, isLost: false, isDefect: r.verdict === 'defect',
          acc, accName: am.short, accCls: am.cls, ref: r.sessionName || `#${r.sessionId}`, place: r.categoryName || r.comment || '',
          sku: r.barcode || '', name: r.itemName || '', ki: r.cis || '', qty: 1,
        });
      }
    }
  } catch {}

  // 6. Замены ЧЗ (mark_history).
  const markReplacements = [];
  try {
    const mhRows = db.prepare(`
      SELECT src, orderId, supply, ki, who, replacedAt, replacedBy
      FROM mark_history
      WHERE replacedAt BETWEEN ? AND ?
    `).all(from, to);
    for (const r of mhRows) {
      const pOld = resolvePerson('', r.who);
      const pNew = resolvePerson('', r.replacedBy);
      if (pOld.key !== personKey && pNew.key !== personKey) continue;
      const isOz = r.src === 'oz';
      const supply = String(r.supply ?? '');
      const supplyName = isOz ? ozSupplyName(supply) : (supplyOwners.get(supply)?.name || supply);
      markReplacements.push({
        replacedAt: Number(r.replacedAt) || 0,
        src: r.src || 'wb',
        supply, supplyName,
        orderId: String(r.orderId ?? ''),
        oldKi: String(r.ki ?? ''),
        prevWho: r.who || '—',
        replacedBy: r.replacedBy || '—',
      });
    }
    markReplacements.sort((a, b) => b.replacedAt - a.replacedAt);
  } catch {
    // Игнорируем.
  }

  // Сортируем по возрастанию для расчёта дельт, сессий и почасовки.
  rawEvents.sort((a, b) => a.at - b.at);
  const sessions = [];
  const hourlyMap = new Map();
  const counts = { all: rawEvents.length, wb: 0, oz: 0, lost: 0, receiving: 0, returns: 0, spread: 0, task: 0, inv: 0, slot: 0 };
  let curSess = null;
  let prevAt = 0;

  for (const ev of rawEvents) {
    ev.timeMsk = fmtTimeSecMsk(ev.at);
    ev.actionLbl = EV_ACTION_LABELS[ev.action] || ev.action;
    if (prevAt > 0) {
      const gap = ev.at - prevAt;
      ev.deltaSec = Math.max(0, Math.round(gap / 1000));
      ev.isBreak = gap >= IDLE_MS;
    } else {
      ev.deltaSec = null;
      ev.isBreak = false;
    }
    prevAt = ev.at;

    if (counts[ev.group] !== undefined) counts[ev.group] += 1;
    if (ev.isLost) counts.lost += 1;

    // Рабочие отрезки (сессии) и перерывы >= 15 мин.
    if (!curSess || (ev.at - curSess.end) >= IDLE_MS) {
      const gapBeforeMin = curSess ? Math.round((ev.at - curSess.end) / 60_000) : null;
      curSess = {
        day: ev.day, start: ev.at, end: ev.at, minutes: 0, events: 0, gapBeforeMin,
        kinds: { wb: 0, oz: 0, receiving: 0, warehouse: 0 },
      };
      sessions.push(curSess);
    }
    curSess.end = ev.at;
    curSess.events += 1;
    if (ev.group === 'wb') curSess.kinds.wb += ev.isLost ? 0 : ev.qty;
    else if (ev.group === 'oz') curSess.kinds.oz += ev.isLost ? 0 : ev.qty;
    else if (ev.group === 'receiving') curSess.kinds.receiving += (ev.action.startsWith('rec_') && ev.action !== 'rec_em' && ev.action !== 'rec_place') ? ev.qty : 0;
    else if (ev.action !== 'inv_finish') curSess.kinds.warehouse += ev.qty;

    // Почасовка МСК.
    const hr = hourKeyMsk(ev.at);
    if (hr) {
      const hb = bumpMap(hourlyMap, hr, () => ({ hour: hr, wb: 0, oz: 0, rec: 0, wh: 0, lost: 0, events: 0 }));
      hb.events += 1;
      if (ev.isLost) hb.lost += 1;
      else if (ev.group === 'wb') hb.wb += ev.qty;
      else if (ev.group === 'oz') hb.oz += ev.qty;
      else if (ev.group === 'receiving' && (ev.action === 'rec_scan' || ev.action === 'rec_manual' || ev.action === 'rec_defect')) hb.rec += ev.qty;
      else if (ev.action !== 'inv_finish' && (ev.group === 'spread' || ev.group === 'task' || ev.group === 'inv' || ev.group === 'slot')) hb.wh += ev.qty;
    }
  }
  for (const s of sessions) s.minutes = Math.round((s.end - s.start) / 60_000);
  const hourly = [...hourlyMap.values()].sort((a, b) => (a.hour < b.hour ? -1 : 1));
  lostItems.sort((a, b) => b.at - a.at);

  // Фильтрация ленты событий по типу и поиску.
  const qNorm = String(evQ ?? '').trim().toLowerCase();
  const filtered = rawEvents.filter((ev) => {
    if (evType === 'lost') { if (!ev.isLost) return false; }
    else if (evType && evType !== 'all' && ev.group !== evType) return false;
    if (!qNorm) return true;
    return [ev.ref, ev.place, ev.sku, ev.name, ev.ki, ev.actionLbl, ev.accName]
      .some((v) => String(v ?? '').toLowerCase().includes(qNorm));
  });
  const ordered = evDir === 'asc' ? filtered : [...filtered].reverse();
  const off = Math.max(0, Number(evOffset) || 0);
  const lim = Math.min(50_000, Math.max(1, Number(evLimit) || 200));
  const page = ordered.slice(off, off + lim);

  return {
    day: day || '',
    namesLoaded: !!namesLoaded,
    sessions,
    hourly,
    lostItems,
    markReplacements,
    goods: {
      assembly: [...asmGoods.values()].sort((a, b) => b.qty - a.qty || b.lost - a.lost),
      receiving: [...recGoods.values()].map((g) => ({ ...g, sessionsCount: g.sessions.size, sessions: undefined })).sort((a, b) => b.qty - a.qty),
      warehouse: [...whGoods.values()].map((g) => ({ ...g, placesList: [...g.places].slice(0, 6).join(', '), places: undefined })).sort((a, b) => b.qty - a.qty),
    },
    events: page,
    eventsTotal: filtered.length,
    eventsAllTotal: rawEvents.length,
    eventsOffset: off,
    eventsLimit: lim,
    eventsCounts: counts,
  };
}

export async function buildStats(db, {
  from, to, fromDay, toDay, accFilter = 'all', includeCats = false,
  activeSpan = defaultActiveSpan,
  extraWbOwners = [],
  loadCatsByAcc = null,
  getCat = null,
  getName = null,
  listSlotWarehouseOps = null,
  storeToAcc = null,
  accountsList = [],
  suppliesRefreshedAt = null,
  personKey = '',
  personDay = '',
  evType = 'all',
  evQ = '',
  evDir = 'desc',
  evOffset = 0,
  evLimit = 200,
}) {
  const resolvePerson = createPersonResolver(db);
  const supplyOwners = loadWbSupplyOwners(db, extraWbOwners);
  const personDays = new Map();
  const summaryTimes = new Map();
  const spanFn = typeof activeSpan === 'function' ? activeSpan : defaultActiveSpan;

  let wbRes = aggregateAssembly(db, {
    from, to, src: 'wb', accFilter, resolvePerson, supplyOwners, spanFn,
    getCat: null, personDays, summaryTimes, personKeyFilter: personKey || null,
  });
  let ozRes = aggregateAssembly(db, {
    from, to, src: 'oz', accFilter, resolvePerson, supplyOwners, spanFn,
    getCat: null, personDays, summaryTimes, personKeyFilter: personKey || null,
  });

  if (includeCats && typeof loadCatsByAcc === 'function' && typeof getCat === 'function') {
    const merged = new Map();
    for (const [acc, set] of wbRes.skusByAcc) {
      const target = bumpMap(merged, acc, () => new Set());
      for (const sku of set) target.add(sku);
    }
    for (const [acc, set] of ozRes.skusByAcc) {
      const target = bumpMap(merged, acc, () => new Set());
      for (const sku of set) target.add(sku);
    }
    for (const [acc, set] of merged) {
      if (!set.size) continue;
      try { await loadCatsByAcc(acc, [...set]); } catch (e) { console.error(`итоги без категорий (${acc}): ${e.message}`); }
    }
    const personDays2 = new Map();
    const summaryTimes2 = new Map();
    wbRes = aggregateAssembly(db, {
      from, to, src: 'wb', accFilter, resolvePerson, supplyOwners, spanFn,
      getCat, personDays: personDays2, summaryTimes: summaryTimes2, personKeyFilter: personKey || null,
    });
    ozRes = aggregateAssembly(db, {
      from, to, src: 'oz', accFilter, resolvePerson, supplyOwners, spanFn,
      getCat, personDays: personDays2, summaryTimes: summaryTimes2, personKeyFilter: personKey || null,
    });
    personDays.clear();
    for (const [k, v] of personDays2) personDays.set(k, v);
    summaryTimes.clear();
    for (const [k, v] of summaryTimes2) summaryTimes.set(k, v);
  }

  const receiving = aggregateReceiving(db, {
    from, to, accFilter, resolvePerson, spanFn, personDays, summaryTimes, personKeyFilter: personKey || null,
  });
  const warehouse = aggregateWarehouse(db, {
    from, to, accFilter, resolvePerson, spanFn, personDays, summaryTimes,
    listSlotWarehouseOps, storeToAcc, personKeyFilter: personKey || null,
  });
  const returns = aggregateReturns(db, {
    from, to, accFilter, resolvePerson, spanFn, personDays, summaryTimes, personKeyFilter: personKey || null,
  });
  const summary = buildSummary({
    wb: wbRes.data, oz: ozRes.data, receiving, warehouse, returns, personDays, summaryTimes, spanFn,
  });

  // Если запрошена карточка одного сотрудника — собираем таблицу дней за весь период
  // и подробный разбор (за весь период или за выбранный personDay).
  let personDaysTable = null;
  let personDetail = null;
  let outSummary = summary;
  let outWb = wbRes.data;
  let outOz = ozRes.data;
  let outRec = receiving;
  let outWh = warehouse;
  let outRet = returns;

  if (personKey) {
    const byDay = new Map();
    const ed = (day) => bumpMap(byDay, day, () => ({
      day, wbDone: 0, wbLost: 0, ozDone: 0, ozPostings: 0, ozLost: 0,
      recQty: 0, recDefect: 0, recPlaces: 0, spreadQty: 0, taskQty: 0, invScans: 0, slotOps: 0,
      retScanned: 0, retDefect: 0, retMarkdown: 0, retPhotos: 0,
      first: 0, last: 0, activeMinutes: 0, idleMinutes: 0, spanMinutes: 0, idleBreaks: 0, maxIdleMinutes: 0, idlePct: 0,
    }));
    for (const d of wbRes.data.days) { const x = ed(d.day); x.wbDone = d.done; x.wbLost = d.lost; }
    for (const d of ozRes.data.days) { const x = ed(d.day); x.ozDone = d.done; x.ozPostings = d.postings ?? 0; x.ozLost = d.lost; }
    for (const d of receiving.days) { const x = ed(d.day); x.recQty = d.qty; x.recDefect = d.defect; x.recPlaces = d.placesMarked; }
    for (const d of warehouse.days) { const x = ed(d.day); x.spreadQty = d.spreadQty; x.taskQty = d.taskQty; x.invScans = d.invScans; x.slotOps = d.slotOps; }
    for (const d of returns.days) { const x = ed(d.day); x.retScanned = d.scanned; x.retDefect = d.defect; x.retMarkdown = d.markdown; x.retPhotos = d.photos; }
    const actAll = computeActivityAndIdle(summaryTimes.get(personKey)?.times ?? []);
    for (const [dk, ad] of actAll.byDay) {
      const x = ed(dk);
      Object.assign(x, ad);
    }
    personDaysTable = [...byDay.values()].sort((a, b) => (a.day < b.day ? 1 : -1));

    const validDay = /^\d{4}-\d{2}-\d{2}$/.test(String(personDay || '')) ? String(personDay) : '';
    let fromEff = from;
    let toEff = to;
    if (validDay) {
      const ds = dayStartMsk(validDay, from);
      fromEff = Math.max(from, ds);
      toEff = Math.min(to, ds + 86_400_000 - 1);
      const pd = new Map();
      const st = new Map();
      const wbD = aggregateAssembly(db, {
        from: fromEff, to: toEff, src: 'wb', accFilter, resolvePerson, supplyOwners, spanFn,
        getCat: includeCats ? getCat : null, personDays: pd, summaryTimes: st, personKeyFilter: personKey,
      });
      const ozD = aggregateAssembly(db, {
        from: fromEff, to: toEff, src: 'oz', accFilter, resolvePerson, supplyOwners, spanFn,
        getCat: includeCats ? getCat : null, personDays: pd, summaryTimes: st, personKeyFilter: personKey,
      });
      outWb = wbD.data;
      outOz = ozD.data;
      outRec = aggregateReceiving(db, {
        from: fromEff, to: toEff, accFilter, resolvePerson, spanFn, personDays: pd, summaryTimes: st, personKeyFilter: personKey,
      });
      outWh = aggregateWarehouse(db, {
        from: fromEff, to: toEff, accFilter, resolvePerson, spanFn, personDays: pd, summaryTimes: st,
        listSlotWarehouseOps, storeToAcc, personKeyFilter: personKey,
      });
      outRet = aggregateReturns(db, {
        from: fromEff, to: toEff, accFilter, resolvePerson, spanFn, personDays: pd, summaryTimes: st, personKeyFilter: personKey,
      });
      outSummary = buildSummary({ wb: outWb, oz: outOz, receiving: outRec, warehouse: outWh, returns: outRet, personDays: pd, summaryTimes: st, spanFn });
    }

    personDetail = collectPersonDetail(db, {
      from: fromEff, to: toEff, accFilter, personKey, resolvePerson, supplyOwners,
      getCat, getName, listSlotWarehouseOps, storeToAcc,
      evType, evQ, evDir, evOffset, evLimit, day: validDay, namesLoaded: !!includeCats,
    });
  }

  return {
    from,
    to,
    fromDay,
    toDay,
    accFilter,
    meta: {
      accounts: accountsList.length ? accountsList : [ACCOUNT_META[1], ACCOUNT_META[2], ACCOUNT_META.oz],
      catsLoaded: !!includeCats,
      suppliesRefreshedAt,
      unknownWbRows: wbRes.unknownWbRows,
      idleMinutes: Math.round(IDLE_MS / 60_000),
    },
    summary: outSummary,
    wb: outWb,
    oz: outOz,
    receiving: outRec,
    warehouse: outWh,
    returns: outRet,
    ...(personDaysTable ? { personDays: personDaysTable } : {}),
    ...(personDetail ? { personDetail } : {}),
  };
}

// Формирование CSV с защитой от формул Excel (= + - @) и ведущих нулей через переданный csvCell.
export function buildStatsCsv(data, { tab = 'summary', hideDisabled = false, csvCell, personKey = '' }) {
  const cell = csvCell ?? ((v) => {
    const s = String(v ?? '');
    const quote = /^[=+\-@]/.test(s) || /^0\d+$/.test(s);
    return `"${(quote ? `'${s}` : s).replace(/"/g, '""')}"`;
  });
  const keep = (p) => !hideDisabled || !p.disabled;
  const dayOverride = personKey && data.personDetail?.day ? data.personDetail.day : '';
  const periodTag = dayOverride || (data.fromDay ? `${data.fromDay}_${data.toDay || data.fromDay}` : `all_${data.toDay || dayKeyMsk(Date.now())}`);
  const accTag = data.accFilter && data.accFilter !== 'all' ? `-${data.accFilter.replace(/[^a-z0-9_-]/gi, '')}` : '';
  const safeTab = String(tab || 'summary').replace(/[^a-z0-9_-]/gi, '');
  let header = [];
  let rows = [];

  if (personKey && safeTab === 'person_events') {
    header = ['Время МСК', 'Пауза сек', 'Перерыв', 'Раздел', 'Кабинет / Склад', 'Действие', 'Заказ / Документ', 'Место / Поставка / Ячейка', 'ШК / SKU', 'Товар', 'Код ЧЗ', 'Кол-во'];
    const grpLbl = { wb: 'WB', oz: 'Ozon', receiving: 'Приёмка', returns: 'Возвраты', spread: 'Раскладка', task: 'Перенос', inv: 'Инвентаризация', slot: 'Ячейка' };
    rows = (data.personDetail?.events ?? []).map((ev) => [
      ev.timeMsk, ev.deltaSec ?? '', ev.isBreak ? 'да' : '', grpLbl[ev.group] || ev.group,
      ev.accName, ev.actionLbl, ev.ref, ev.place, ev.sku, ev.name, ev.ki, ev.qty,
    ]);
  } else if (personKey && safeTab === 'person_days') {
    header = ['День', 'Начало', 'Конец', 'Смена мин', 'Активно мин', 'Простой мин', 'Пауз >=15м', 'Макс. простой мин', 'Простой %', 'WB собрано', 'WB нет', 'Ozon собрано', 'Ozon отправлений', 'Ozon нет', 'Приёмка шт', 'Приёмка брак', 'Мест в табл.', 'Возвраты шт', 'Возвраты брак', 'Возвраты уценка', 'Возвраты фото', 'Раскладка шт', 'Перенос шт', 'Инв. товар сканы', 'Операции ячейки'];
    rows = (data.personDays ?? []).map((d) => [
      d.day, fmtTimeMsk(d.first), fmtTimeMsk(d.last), d.spanMinutes, d.activeMinutes, d.idleMinutes, d.idleBreaks, d.maxIdleMinutes, d.idlePct,
      d.wbDone, d.wbLost, d.ozDone, d.ozPostings, d.ozLost, d.recQty, d.recDefect, d.recPlaces, d.retScanned ?? 0, d.retDefect ?? 0, d.retMarkdown ?? 0, d.retPhotos ?? 0, d.spreadQty, d.taskQty, d.invScans, d.slotOps,
    ]);
  } else if (safeTab === 'wb_people') {
    header = ['Сотрудник', 'Логин', 'Статус', 'Всего собрано', 'ЧЗ', 'ШК поштучно', 'Пачкой (Все)', 'Нажатий пачки', 'Не нашли', 'Потери %', 'Альфа', 'Бета', 'Кабинет не опр.', 'Кодов ЧЗ', 'Не ушло в WB', 'Поставок', 'В работе мин', 'Темп поштуч. шт/ч', 'Темп ЧЗ шт/ч', 'Темп ШК шт/ч', 'Первый', 'Последний'];
    rows = data.wb.people.filter(keep).map((p) => [
      p.who, p.login, p.disabled ? 'откл.' : 'активен', p.done, p.kiDone, p.bcSingle, p.bulk, p.bulkBatches, p.lost, p.lostPct,
      p.byAcc?.['1'] ?? 0, p.byAcc?.['2'] ?? 0, p.byAcc?.['wb:unknown'] ?? 0,
      p.ki, p.noWb, p.supplies, p.minutes, p.singleRate ?? '', p.kiRate ?? '', p.bcRate ?? '', fmtTimeMsk(p.first), fmtTimeMsk(p.last),
    ]);
  } else if (safeTab === 'wb_supplies') {
    header = ['ID поставки', 'Название', 'Кабинет', 'Статус', 'Собрано', 'ЧЗ', 'ШК поштучно', 'Пачкой', 'Не нашли', 'Кодов ЧЗ', 'Не ушло в WB', 'Людей', 'В работе мин', 'Первый', 'Последний'];
    rows = data.wb.supplies.map((s) => [
      s.id, s.name, s.accName, s.sent === true ? 'передана' : s.sent === false ? 'открыта' : 'неизвестно',
      s.done, s.kiDone, s.bcSingle, s.bulk, s.lost, s.ki, s.noWb, s.people, s.minutes, fmtTimeMsk(s.first), fmtTimeMsk(s.last),
    ]);
  } else if (safeTab === 'wb_cats' || safeTab === 'oz_cats') {
    const list = safeTab === 'wb_cats' ? data.wb.cats : data.oz.cats;
    header = ['Категория', 'Собрано', 'ЧЗ', 'ШК поштучно', 'Пачкой', 'Не нашли', 'Потери %', 'Темп ЧЗ шт/ч', 'Темп ШК шт/ч'];
    rows = list.map((c) => [c.cat || 'без категории', c.done, c.kiDone, c.bcSingle, c.bulk, c.lost, c.lostPct, c.kiRate ?? '', c.bcRate ?? '']);
  } else if (safeTab === 'wb_days') {
    header = ['День', 'Собрано', 'ЧЗ', 'ШК поштучно', 'Пачкой', 'Не нашли', 'Потери %', 'Кодов ЧЗ', 'Людей'];
    rows = data.wb.days.map((d) => [d.day, d.done, d.kiDone, d.bcSingle, d.bulk, d.lost, d.lostPct, d.ki, d.people]);
  } else if (safeTab === 'oz_people') {
    header = ['Сотрудник', 'Логин', 'Статус', 'Собрано шт', 'Отправлений', 'ЧЗ', 'ШК поштучно', 'Пачкой', 'Не нашли', 'Потери %', 'Дней отгрузки', 'В работе мин', 'Темп поштуч. шт/ч', 'Темп ЧЗ шт/ч', 'Темп ШК шт/ч', 'Первый', 'Последний'];
    rows = data.oz.people.filter(keep).map((p) => [
      p.who, p.login, p.disabled ? 'откл.' : 'активен', p.done, p.postings ?? 0, p.kiDone, p.bcSingle, p.bulk, p.lost, p.lostPct,
      p.supplies, p.minutes, p.singleRate ?? '', p.kiRate ?? '', p.bcRate ?? '', fmtTimeMsk(p.first), fmtTimeMsk(p.last),
    ]);
  } else if (safeTab === 'oz_supplies') {
    header = ['ID дня', 'Название', 'Собрано шт', 'Отправлений', 'ЧЗ', 'ШК поштучно', 'Пачкой', 'Не нашли', 'Людей', 'В работе мин', 'Первый', 'Последний'];
    rows = data.oz.supplies.map((s) => [
      s.id, s.name, s.done, s.postings ?? 0, s.kiDone, s.bcSingle, s.bulk, s.lost, s.people, s.minutes, fmtTimeMsk(s.first), fmtTimeMsk(s.last),
    ]);
  } else if (safeTab === 'oz_days') {
    header = ['День', 'Собрано шт', 'Отправлений', 'ЧЗ', 'ШК поштучно', 'Пачкой', 'Не нашли', 'Потери %', 'Людей'];
    rows = data.oz.days.map((d) => [d.day, d.done, d.postings ?? 0, d.kiDone, d.bcSingle, d.bulk, d.lost, d.lostPct, d.people]);
  } else if (safeTab === 'rec_people') {
    header = ['Сотрудник', 'Логин', 'Статус', 'Принято шт', 'Сканом шт', 'Вручную шт', 'Брак шт', 'Альфа шт', 'Бета шт', 'Тюков', 'Накладных', 'Мест в табл.', 'Заказов ЧЗ', 'Кодов ЧЗ шт', 'В работе мин', 'Темп скана шт/ч', 'Первый', 'Последний'];
    rows = data.receiving.people.filter(keep).map((p) => [
      p.who, p.login, p.disabled ? 'откл.' : 'активен', p.qty, p.scanned, p.manual, p.defect,
      p.byAcc?.['1'] ?? 0, p.byAcc?.['2'] ?? 0, p.sessions, p.waybills, p.placesMarked, p.emissions, p.emissionQty,
      p.minutes, p.scanRate ?? '', fmtTimeMsk(p.first), fmtTimeMsk(p.last),
    ]);
  } else if (safeTab === 'rec_sessions') {
    header = ['ID', 'Склад', 'Тюк', 'Накладная', 'Принято шт', 'Сканом', 'Вручную', 'Брак', 'Мест в табл.', 'Заказов ЧЗ', 'В МС', 'Сотрудники', 'Последнее'];
    rows = data.receiving.sessions.map((s) => [
      s.id, s.accName, s.name, s.waybill, s.qty, s.scanned, s.manual, s.defect, s.placesMarked, s.emissions, s.hasMove ? 'да' : 'нет', s.peopleList, fmtTimeMsk(s.last),
    ]);
  } else if (safeTab === 'rec_waybills') {
    header = ['Склад', 'Накладная', 'Тюков', 'Принято шт', 'Сканом', 'Вручную', 'Брак', 'Последнее'];
    rows = data.receiving.waybills.map((w) => [w.accName, w.waybill, w.sessionsCount, w.qty, w.scanned, w.manual, w.defect, fmtTimeMsk(w.last)]);
  } else if (safeTab === 'rec_days') {
    header = ['День', 'Принято шт', 'Сканом', 'Вручную', 'Брак', 'Тюков', 'Мест в табл.', 'Заказов ЧЗ', 'Людей'];
    rows = data.receiving.days.map((d) => [d.day, d.qty, d.scanned, d.manual, d.defect, d.sessions, d.placesMarked, d.emissions, d.people]);
  } else if (safeTab === 'wh_people') {
    header = ['Сотрудник', 'Логин', 'Статус', 'Раскладка шт', 'Раскладка ЧЗ', 'Раскладка ШК', 'Излишек', 'Секторов', 'Перенос шт', 'Заданий', 'Инвент. сканы', 'Инвент. ЧЗ', 'Проверок заверш.', 'Перемещ. яч.', 'Перемещ. шт', 'Пересчёт яч.', 'Пересчёт поз.', 'Списание яч.', 'Списание шт', 'В работе мин', 'Первый', 'Последний'];
    rows = data.warehouse.people.filter(keep).map((p) => [
      p.who, p.login, p.disabled ? 'откл.' : 'активен', p.spreadQty, p.spreadChz, p.spreadBc, p.spreadExtra, p.spreadSectors,
      p.taskQty, p.tasksCount, p.invScans, p.invChz, p.invFinished,
      p.slotMoves, p.slotMoveQty, p.slotCounts, p.slotCountItems, p.slotLosses, p.slotLossQty,
      p.minutes, fmtTimeMsk(p.first), fmtTimeMsk(p.last),
    ]);
  } else if (safeTab === 'wh_spread') {
    header = ['Склад', 'Сектор', 'Всего шт', 'ЧЗ', 'ШК', 'Излишек', 'Отправлено в МС', 'Сотрудники', 'Последнее'];
    rows = data.warehouse.spread.map((s) => [s.accName, s.sector, s.qty, s.chz, s.bc, s.extra, s.sent, s.peopleList, fmtTimeMsk(s.last)]);
  } else if (safeTab === 'wh_tasks') {
    header = ['ID', 'Товар', 'Ячейка', 'План', 'Собрано шт', 'ЧЗ', 'ШК', 'Отправлено в МС', 'Закрыто', 'Сотрудники', 'Последнее'];
    rows = data.warehouse.tasks.map((t) => [t.id, t.name, t.dst, t.planned, t.qty, t.chz, t.bc, t.sent, t.closed ? 'да' : 'нет', t.peopleList, fmtTimeMsk(t.last)]);
  } else if (safeTab === 'wh_inv') {
    header = ['ID', 'Товар', 'Сотрудник', 'Сканов', 'ЧЗ', 'Ячеек', 'Завершена', 'Последнее'];
    rows = data.warehouse.inventory.map((c) => [c.id, c.product, c.who, c.scans, c.chz, c.placesCount, c.finished ? 'да' : 'нет', fmtTimeMsk(c.last)]);
  } else if (safeTab === 'wh_slots') {
    header = ['Тип', 'Склад', 'Ячейка', 'Куда', 'Позиций', 'Кол-во', 'Сотрудник', 'Время'];
    const kindLabel = { move: 'перемещение', count: 'пересчёт', loss: 'списание' };
    rows = data.warehouse.slots.map((o) => [kindLabel[o.kind] || o.kind, o.accName, o.slot, o.toSlot, o.items, o.qty, o.who, fmtTimeMsk(o.at)]);
  } else if (safeTab === 'ret_people' || safeTab === 'returns') {
    header = ['Сотрудник', 'Логин', 'Статус', 'Отсканировано', 'ЧЗ', 'Без ЧЗ', 'Поврежд. ЧЗ', 'Осмотрено', 'Годные', 'Брак', 'Уценка', 'Фото', 'В оборот', 'Документов МС', 'Партий', 'В работе мин', 'Темп шт/ч', 'Первый', 'Последний'];
    rows = (data.returns?.people ?? []).filter(keep).map((p) => [
      p.who, p.login, p.disabled ? 'откл.' : 'активен', p.scanned, p.chz, p.noChz, p.chzDamaged,
      p.inspected, p.ok, p.defect, p.markdown, p.photos, p.enrolled, p.docs, p.sessions,
      p.minutes, p.rate ?? '', fmtTimeMsk(p.first), fmtTimeMsk(p.last),
    ]);
  } else if (safeTab === 'ret_sessions') {
    header = ['ID', 'День', 'Склад', 'Источник', 'Партия', 'Всего', 'Годные', 'Брак', 'Уценка', 'Фото', 'Документов', 'Сотрудники', 'Последнее'];
    rows = (data.returns?.sessions ?? []).map((s) => [
      s.id, s.day, s.accName, s.source, s.name, s.scanned, s.ok, s.defect, s.markdown, s.photos, s.docs, s.peopleList, fmtTimeMsk(s.last),
    ]);
  } else if (safeTab === 'ret_cats') {
    header = ['Причина', 'Всего', 'Брак', 'Уценка'];
    rows = (data.returns?.categories ?? []).map((c) => [c.name, c.count, c.defect, c.markdown]);
  } else if (safeTab === 'ret_brands') {
    header = ['Бренд', 'Всего', 'Брак', 'Уценка', 'Годные'];
    rows = (data.returns?.brands ?? []).map((b) => [b.brand, b.total, b.defect, b.markdown, b.ok]);
  } else if (safeTab === 'ret_goods') {
    header = ['Бренд', 'Товар', 'Артикул', 'ШК', 'Всего', 'Брак', 'Уценка', 'Годные'];
    rows = (data.returns?.goods ?? []).map((g) => [g.brand, g.itemName, g.article, g.barcode, g.total, g.defect, g.markdown, g.ok]);
  } else if (safeTab === 'ret_days') {
    header = ['День', 'Отсканировано', 'Осмотрено', 'Годные', 'Брак', 'Уценка', 'Фото', 'Документов', 'Партий', 'Людей'];
    rows = (data.returns?.days ?? []).map((d) => [d.day, d.scanned, d.inspected, d.ok, d.defect, d.markdown, d.photos, d.docs, d.sessions, d.people]);
  } else if (safeTab === 'wh_days') {
    header = ['День', 'Раскладка шт', 'Перенос шт', 'Инвент. сканы', 'Операций ячейки', 'Кол-во ячейки', 'Людей'];
    rows = data.warehouse.days.map((d) => [d.day, d.spreadQty, d.taskQty, d.invScans, d.slotOps, d.slotQty, d.people]);
  } else {
    header = [
      'Сотрудник', 'Логин', 'Статус', 'Смен (дней)',
      'WB всего', 'WB Альфа', 'WB Бета', 'WB не опр.', 'WB ЧЗ', 'WB ШК поштуч.', 'WB пачкой', 'WB нет', 'WB мин', 'WB темп поштуч.',
      'Ozon шт', 'Ozon отпр.', 'Ozon ЧЗ', 'Ozon ШК поштуч.', 'Ozon пачкой', 'Ozon нет', 'Ozon мин', 'Ozon темп поштуч.',
      'Приёмка шт', 'Приёмка скан', 'Приёмка ручн.', 'Приёмка брак', 'Тюков', 'Мест в табл.', 'Заказов ЧЗ', 'Кодов ЧЗ шт', 'Приёмка мин', 'Приёмка темп скана',
      'Возвраты скан', 'Возвраты годн.', 'Возвраты брак', 'Возвраты уценка', 'Возвраты фото', 'Возвраты мин',
      'Раскладка шт', 'Перенос шт', 'Инв. товар сканы', 'Операций ячейки', 'Склад мин',
      'Смена мин', 'Активно мин', 'Простой мин', 'Пауз >=15м', 'Макс. простой мин', 'Простой %', 'Средняя пауза сек', 'Первый', 'Последний',
    ];
    rows = data.summary.people.filter(keep).map((p) => [
      p.who, p.login, p.disabled ? 'откл.' : 'активен', p.daysActive,
      p.wbDone, p.wb1Done, p.wb2Done, p.wbUnknownDone, p.wbKi, p.wbBcSingle, p.wbBulk, p.wbLost, p.wbMinutes, p.wbRate ?? '',
      p.ozDone, p.ozPostings, p.ozKi, p.ozBcSingle, p.ozBulk, p.ozLost, p.ozMinutes, p.ozRate ?? '',
      p.recQty, p.recScanned, p.recManual, p.recDefect, p.recSessions, p.recPlaces, p.recEmissions, p.recEmissionQty, p.recMinutes, p.recScanRate ?? '',
      p.retScanned ?? 0, p.retOk ?? 0, p.retDefect ?? 0, p.retMarkdown ?? 0, p.retPhotos ?? 0, p.retMinutes ?? 0,
      p.spreadQty, p.taskQty, p.invScans, p.slotOps, p.whMinutes,
      p.spanMinutes, p.minutes, p.idleMinutes, p.idleBreaks, p.maxIdleMinutes, p.idlePct, p.avgGapSec ?? '', fmtTimeMsk(p.first), fmtTimeMsk(p.last),
    ]);
  }

  const content = `\uFEFF${[header, ...rows].map((r) => r.map(cell).join(';')).join('\r\n')}\r\n`;
  return { filename: `itogi-${safeTab}${accTag}-${periodTag}.csv`, content };
}
