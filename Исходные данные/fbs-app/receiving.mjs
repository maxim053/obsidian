// Модуль складской приёмки под ПК + HID-сканер (оба склада: Альфа/account_a и Бета/account_b).
// Все создаваемые документы МойСклада на текущей фазе — строго черновики (applicable: false).
import { createHash } from 'node:crypto';

export const DEFAULT_RECEIVING_SHEET_URL =
  'https://docs.google.com/spreadsheets/d/DEMO_RECEIVING_SHEET_ID/export?format=csv&gid=0';

const SHEET_TTL_MS = 60_000;
const CATALOG_TTL_MS = 30 * 60_000;
const WAYBILL_TTL_MS = 45_000;
const WAYBILL_LOOKBACK_DAYS = 150;
const QUEUE_RECENT_DAYS = 90;
const BOX_ATTR = 'Кол-во едениц в короб';

const fail = (message, status = 400, extra = {}) => {
  const err = new Error(message);
  err.status = status;
  Object.assign(err, extra);
  throw err;
};

export function initReceiving(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS receiving (
      id INTEGER PRIMARY KEY,
      acc TEXT NOT NULL,
      waybill TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      targetSlot TEXT NOT NULL DEFAULT 'приемка',
      note TEXT NOT NULL DEFAULT '',
      placesTotal INTEGER NOT NULL DEFAULT 0,
      priority TEXT NOT NULL DEFAULT '',
      sheetNote TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      moveDocId TEXT,
      moveDocName TEXT,
      moveExternalCode TEXT,
      moveSentAt INTEGER,
      login TEXT NOT NULL,
      who TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS receiving_acc_wb ON receiving(acc, waybill, updatedAt DESC);

    CREATE TABLE IF NOT EXISTS receiving_scan (
      id INTEGER PRIMARY KEY,
      recId INTEGER NOT NULL,
      goodId TEXT NOT NULL,
      goodType TEXT NOT NULL,
      sku TEXT NOT NULL DEFAULT '',
      article TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      marked INTEGER NOT NULL DEFAULT 0,
      boxQty INTEGER NOT NULL DEFAULT 0,
      composition TEXT NOT NULL DEFAULT '',
      country TEXT NOT NULL DEFAULT '',
      brand TEXT NOT NULL DEFAULT '',
      price INTEGER NOT NULL DEFAULT 0,
      buyPrice INTEGER NOT NULL DEFAULT 0,
      qty INTEGER NOT NULL,
      sent INTEGER NOT NULL DEFAULT 0,
      defect INTEGER NOT NULL DEFAULT 0,
      chzDone INTEGER NOT NULL DEFAULT 0,
      manual INTEGER NOT NULL DEFAULT 0,
      codeRaw TEXT NOT NULL DEFAULT '',
      login TEXT NOT NULL,
      who TEXT NOT NULL,
      at INTEGER NOT NULL,
      undoneAt INTEGER
    );
    CREATE INDEX IF NOT EXISTS receiving_scan_rec ON receiving_scan(recId, undoneAt, at DESC);

    CREATE TABLE IF NOT EXISTS receiving_diff (
      id INTEGER PRIMARY KEY,
      acc TEXT NOT NULL,
      waybill TEXT NOT NULL,
      kind TEXT NOT NULL,
      docId TEXT NOT NULL,
      docName TEXT NOT NULL,
      externalCode TEXT NOT NULL,
      positionsCount INTEGER NOT NULL DEFAULT 0,
      totalQty INTEGER NOT NULL DEFAULT 0,
      login TEXT NOT NULL,
      who TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS receiving_diff_wb ON receiving_diff(acc, waybill, at DESC);
  `);

  // Мягкая миграция колонок прогресса Google Таблицы для существующих БД.
  const cols = new Set(db.prepare('PRAGMA table_info(receiving)').all().map((c) => c.name));
  const addCol = (name, def) => { if (!cols.has(name)) db.exec(`ALTER TABLE receiving ADD COLUMN ${name} ${def}`); };
  addCol('sheetRowNum', 'INTEGER NOT NULL DEFAULT 0');
  addCol('sheetPlacesMarked', 'INTEGER NOT NULL DEFAULT 0');
  addCol('sheetPlacesDone', 'INTEGER');
  addCol('sheetStatus', "TEXT NOT NULL DEFAULT ''");
  addCol('sheetWorkers', "TEXT NOT NULL DEFAULT ''");
  addCol('sheetMarkedAt', 'INTEGER');
  addCol('moveVersion', 'INTEGER NOT NULL DEFAULT 1');
  addCol('moveApplicable', 'INTEGER NOT NULL DEFAULT 0');

  const diffCols = new Set(db.prepare('PRAGMA table_info(receiving_diff)').all().map((c) => c.name));
  if (!diffCols.has('deletedAt')) db.exec('ALTER TABLE receiving_diff ADD COLUMN deletedAt INTEGER');

  db.exec(`
    CREATE TABLE IF NOT EXISTS receiving_emission (
      id INTEGER PRIMARY KEY,
      recId INTEGER NOT NULL,
      acc TEXT NOT NULL,
      seq INTEGER NOT NULL,
      docId TEXT NOT NULL,
      docName TEXT NOT NULL,
      externalCode TEXT NOT NULL,
      documentState TEXT NOT NULL DEFAULT '',
      printedFully INTEGER NOT NULL DEFAULT 0,
      positionsCount INTEGER NOT NULL DEFAULT 0,
      totalQty INTEGER NOT NULL DEFAULT 0,
      itemsJson TEXT NOT NULL DEFAULT '[]',
      login TEXT NOT NULL,
      who TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      deletedAt INTEGER
    );
    CREATE INDEX IF NOT EXISTS receiving_em_rec ON receiving_emission(recId, deletedAt, seq);
    CREATE INDEX IF NOT EXISTS receiving_em_at ON receiving_emission(createdAt);
    CREATE INDEX IF NOT EXISTS receiving_scan_at ON receiving_scan(at);

    CREATE TABLE IF NOT EXISTS receiving_place_log (
      id INTEGER PRIMARY KEY,
      recId INTEGER NOT NULL,
      delta INTEGER NOT NULL,
      login TEXT NOT NULL DEFAULT '',
      who TEXT NOT NULL DEFAULT '',
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS receiving_place_log_at ON receiving_place_log(at);
    CREATE INDEX IF NOT EXISTS receiving_place_log_rec ON receiving_place_log(recId);
  `);

  const emCols = new Set(db.prepare('PRAGMA table_info(receiving_emission)').all().map((c) => c.name));
  if (!emCols.has('extra')) db.exec('ALTER TABLE receiving_emission ADD COLUMN extra INTEGER NOT NULL DEFAULT 0');
}

export const EMISSION_MAX_POSITIONS = 10;

export function isMsNotFoundError(err) {
  if (!err) return false;
  if (err.status === 404 || err.status === 410) return true;
  return /^МойСклад\s+(404|410)\b/.test(String(err.message ?? ''));
}

export function chunkEmissionItems(items, maxPerOrder = EMISSION_MAX_POSITIONS) {
  const limit = Math.max(1, Number(maxPerOrder) || EMISSION_MAX_POSITIONS);
  const out = [];
  for (let i = 0; i < items.length; i += limit) {
    out.push(items.slice(i, i + limit));
  }
  return out;
}

export function appendEmissionLinks(currentDescription, urls) {
  const base = String(currentDescription ?? '').trimEnd();
  const missing = (urls ?? [])
    .map((u) => String(u ?? '').trim())
    .filter((u) => u && !base.includes(u));
  if (!missing.length) return base;
  return base ? `${base}\n${missing.join('\n')}` : missing.join('\n');
}

// Обновляет верхнюю часть description перемещения (комментарий из Потока),
// не затирая ручные заметки в МС и ссылки на заказы ЧЗ.
export function mergeMoveDescription(currentDescription, { prevNote = '', nextNote = '', emissionUrls = [] } = {}) {
  const cur = String(currentDescription ?? '').trim();
  const prev = String(prevNote ?? '').trim();
  const next = String(nextNote ?? '').trim();
  let body = cur;
  if (prev && body === prev) {
    body = next;
  } else if (prev && body.startsWith(`${prev}\n`)) {
    const tail = body.slice(prev.length + 1).trimStart();
    body = next ? `${next}\n${tail}` : tail;
  } else if (next && !body.includes(next)) {
    body = body ? `${next}\n${body}` : next;
  }
  return appendEmissionLinks(body, emissionUrls);
}

export function computeEmissionPending(items, activeEmissions = []) {
  const ordered = new Map();
  for (const em of activeEmissions) {
    if (em?.deletedAt) continue;
    let list = em.items;
    if (!Array.isArray(list)) {
      try { list = JSON.parse(em.itemsJson || '[]'); } catch { list = []; }
    }
    for (const r of list ?? []) {
      if (r?.goodId) ordered.set(r.goodId, (ordered.get(r.goodId) ?? 0) + (Number(r.qty) || 0));
    }
  }
  const byGood = new Map();
  for (const it of items ?? []) {
    if (!it.marked || it.defect) continue;
    const needTotal = Math.max(0, (Number(it.qty) || 0) - (Number(it.chzDoneQty) || 0));
    if (needTotal <= 0) continue;
    const cur = byGood.get(it.goodId) ?? {
      goodId: it.goodId,
      goodType: it.goodType || 'variant',
      name: it.name || '',
      sku: it.sku || '',
      qty: 0,
    };
    cur.qty += needTotal;
    byGood.set(it.goodId, cur);
  }
  const pending = [];
  for (const g of byGood.values()) {
    const rest = g.qty - (ordered.get(g.goodId) ?? 0);
    if (rest > 0) pending.push({ ...g, qty: rest });
  }
  pending.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  return pending;
}

// Статистика приёмки за период [from, to] по всем складам (для вкладки «Приёмка» и сводной KPI в «Итогах»).
export function receivingStats(db, from, to, activeSpan, accNames = {}) {
  const fromMs = Number(from) || 0;
  const toMs = Number(to) || Date.now();
  const rate = (ms, qty) => (ms >= 60_000 ? Math.round((qty / (ms / 3600_000)) * 10) / 10 : null);

  const byWho = new Map();
  const ensure = (who) => {
    const key = String(who || '—').trim() || '—';
    let b = byWho.get(key);
    if (!b) {
      b = {
        who: key, qty: 0, scanned: 0, manual: 0, defect: 0, events: 0,
        placesMarked: 0, emissions: 0, emissionQty: 0,
        first: 0, last: 0, times: [],
        sessions: new Map(), waybills: new Set(),
      };
      byWho.set(key, b);
    }
    return b;
  };
  const touch = (b, at) => {
    if (!at) return;
    b.first = b.first ? Math.min(b.first, at) : at;
    b.last = Math.max(b.last, at);
  };

  const scanRows = db.prepare(`
    SELECT s.recId, s.who, s.qty, s.manual, s.defect, s.at,
           r.acc, r.name AS recName, r.waybill, r.moveDocId
    FROM receiving_scan s
    JOIN receiving r ON r.id = s.recId
    WHERE s.undoneAt IS NULL AND s.at BETWEEN ? AND ?
  `).all(fromMs, toMs);

  const allSessions = new Set();
  const allWaybills = new Set();

  for (const r of scanRows) {
    const b = ensure(r.who);
    const q = Math.max(0, Number(r.qty) || 0);
    b.qty += q;
    if (r.manual) b.manual += q; else b.scanned += q;
    if (r.defect) b.defect += q;
    b.events += 1;
    b.times.push({ at: r.at, kind: r.manual ? 'manual' : 'scan' });
    touch(b, r.at);

    allSessions.add(r.recId);
    if (r.waybill) { b.waybills.add(r.waybill); allWaybills.add(r.waybill); }
    let sess = b.sessions.get(r.recId);
    if (!sess) {
      sess = {
        id: r.recId,
        name: r.recName || `Тюк #${r.recId}`,
        waybill: r.waybill || '',
        acc: r.acc,
        accName: accNames[r.acc] || r.acc,
        qty: 0, scanned: 0, manual: 0, defect: 0,
        hasMove: !!r.moveDocId,
      };
      b.sessions.set(r.recId, sess);
    }
    sess.qty += q;
    if (r.manual) sess.manual += q; else sess.scanned += q;
    if (r.defect) sess.defect += q;
  }

  const placeRows = db.prepare(`
    SELECT id, who, sheetPlacesMarked, sheetMarkedAt, waybill
    FROM receiving
    WHERE sheetPlacesMarked > 0 AND sheetMarkedAt BETWEEN ? AND ?
  `).all(fromMs, toMs);
  for (const r of placeRows) {
    const b = ensure(r.who);
    b.placesMarked += Number(r.sheetPlacesMarked) || 0;
    allSessions.add(r.id);
    if (r.waybill) { b.waybills.add(r.waybill); allWaybills.add(r.waybill); }
    touch(b, r.sheetMarkedAt);
  }

  const emRows = db.prepare(`
    SELECT recId, who, totalQty, createdAt
    FROM receiving_emission
    WHERE deletedAt IS NULL AND createdAt BETWEEN ? AND ?
  `).all(fromMs, toMs);
  for (const r of emRows) {
    const b = ensure(r.who);
    b.emissions += 1;
    b.emissionQty += Number(r.totalQty) || 0;
    b.times.push({ at: r.createdAt, kind: 'em' });
    touch(b, r.createdAt);
  }

  const total = {
    qty: 0, scanned: 0, manual: 0, defect: 0, events: 0,
    sessions: allSessions.size, waybills: allWaybills.size,
    placesMarked: 0, emissions: 0, emissionQty: 0, people: byWho.size,
  };
  const rawTimesByWho = new Map();
  const people = [];
  for (const b of byWho.values()) {
    const span = typeof activeSpan === 'function' ? activeSpan([...b.times]) : { ms: 0, n: 0 };
    rawTimesByWho.set(b.who, b.times);
    total.qty += b.qty;
    total.scanned += b.scanned;
    total.manual += b.manual;
    total.defect += b.defect;
    total.events += b.events;
    total.placesMarked += b.placesMarked;
    total.emissions += b.emissions;
    total.emissionQty += b.emissionQty;
    people.push({
      who: b.who,
      qty: b.qty,
      scanned: b.scanned,
      manual: b.manual,
      defect: b.defect,
      events: b.events,
      sessions: b.sessions.size,
      waybills: b.waybills.size,
      placesMarked: b.placesMarked,
      emissions: b.emissions,
      emissionQty: b.emissionQty,
      minutes: Math.round(span.ms / 60_000),
      perHour: rate(span.ms, b.qty),
      first: b.first,
      last: b.last,
      bySession: [...b.sessions.values()].sort((a, x) => x.qty - a.qty),
    });
  }
  people.sort((a, b) => b.qty - a.qty || b.emissions - a.emissions);
  return { total, people, rawTimesByWho };
}

export const SHEET_STATUS_STARTED = 'Приступили к разбору';
export const SHEET_STATUS_PARTIAL = 'Часть разобрана';
export const SHEET_STATUS_DONE = 'Полностью разобрано';

export function shortWorkerName(fullName) {
  const clean = String(fullName ?? '').trim().replace(/\s+/g, ' ');
  if (!clean || /^без\s+имени$/i.test(clean)) return '';
  const parts = clean.split(' ');
  if (parts.length === 1) return parts[0].replace(/\.+$/, '');
  const initial = parts[1].replace(/[^A-Za-zА-Яа-яЁё]/g, '').slice(0, 1).toUpperCase();
  return initial ? `${parts[0]} ${initial}` : parts[0];
}

export function mergeWorkerCount(existing, workerName, delta = 1) {
  const base = String(existing ?? '').trim();
  const label = shortWorkerName(workerName);
  const inc = Math.max(1, Math.round(Number(delta) || 1));
  if (!label) return base;
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const re = new RegExp(`(^|[\\s,;/\\)])(${esc}\\.?)\\s*\\((\\d+)\\)`, 'iu');
  if (re.test(base)) {
    return base.replace(re, (_, sep, matchedLabel, cnt) => `${sep}${matchedLabel.replace(/\.$/, '')}(${Number(cnt) + inc})`);
  }
  return base ? `${base} ${label}(${inc})` : `${label}(${inc})`;
}

export function computeSheetStatus(placesDone, placesTotal, currentStatus = '') {
  const done = Math.max(0, Number(placesDone) || 0);
  const total = Math.max(0, Number(placesTotal) || 0);
  if (total > 0 && done >= total) return SHEET_STATUS_DONE;
  if (done > 0) return SHEET_STATUS_PARTIAL;
  return String(currentStatus ?? '').trim() || SHEET_STATUS_STARTED;
}

// RFC4180 CSV-парсер (корректно обрабатывает многострочные ячейки и экранированные кавычки).
export function parseCsv(text) {
  const s = String(text ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"' && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        inQuotes = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\r') {
      // пропускаем CR
    } else if (c === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += c;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function parseRuDate(raw) {
  const s = String(raw ?? '').trim();
  const m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/.exec(s);
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  let year = Number(m[3]);
  if (year < 100) year += 2000;
  if (day < 1 || day > 31 || month < 1 || month > 12 || year < 2020 || year > 2099) return null;
  const ts = Date.UTC(year, month - 1, day);
  return Number.isFinite(ts) ? ts : null;
}

export function parseReceivingSheetCsv(csvText, { prefix = '', includeDone = false, now = Date.now() } = {}) {
  const rows = parseCsv(csvText);
  if (!rows.length) return [];

  // Ищем строку заголовков (обычно строка 2 / индекс 1).
  let hdrIdx = rows.findIndex((r, idx) => idx < 6 && r.some((c) => /номер накладной/i.test(c)));
  if (hdrIdx < 0) hdrIdx = 1;
  const hdr = rows[hdrIdx] ?? [];
  const findCol = (re, fallback) => {
    const idx = hdr.findIndex((c) => re.test(String(c ?? '').trim()));
    return idx >= 0 ? idx : fallback;
  };

  const cTtn = findCol(/^ттн$/i, 0);
  const cUrg = findCol(/срочность/i, 1);
  const cDeliv = findCol(/способ доставки/i, 2);
  const cMsk = findCol(/прибыло в москву/i, 3);
  const cArr = findCol(/дата прибытия на склад/i, 4);
  const cWb = findCol(/номер накладной/i, 5);
  const cPlaces = findCol(/сколько мест/i, 6);
  const cWhat = findCol(/что находится/i, 7);
  const cPrio = findCol(/приоритет разбора/i, 20);
  const cStatus = findCol(/статус разбора/i, 21);
  const cDonePlaces = findCol(/количество разобранных мест/i, 22);
  const cWorkers = findCol(/фи сотрудника/i, 23);
  const cSticker = findCol(/стикер/i, 24);
  const cRelabel = findCol(/переклейка/i, 25);
  const cManager = findCol(/менеджер/i, 27);

  const prefUp = String(prefix ?? '').trim().toUpperCase();
  const totalRows = rows.length;
  const cutoffTs = now - QUEUE_RECENT_DAYS * 86_400_000;
  const out = [];

  for (let i = hdrIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    const waybill = String(r[cWb] ?? '').trim();
    if (!waybill) continue;
    const wbUp = waybill.toUpperCase();
    if (prefUp && !wbUp.startsWith(`${prefUp}-`) && wbUp !== prefUp) continue;

    const status = String(r[cStatus] ?? '').trim();
    const done = /полностью разобрано/i.test(status);
    const arrivedStore = String(r[cArr] ?? '').trim();
    const arrivedMsk = String(r[cMsk] ?? '').trim();
    const arrivedTs = parseRuDate(arrivedStore);
    const mskTs = parseRuDate(arrivedMsk);
    const latestTs = arrivedTs ?? mskTs;

    if (!includeDone) {
      if (done) continue;
      // Отсекаем исторические незакрытые строки прошлых лет, оставляя актуальный квартал и самый хвост листа.
      if (latestTs !== null && latestTs < cutoffTs) continue;
      if (latestTs === null && i < totalRows - 60) continue;
    }

    const prioRaw = String(r[cPrio] ?? '').trim();
    const prioMatch = /^\d+/.exec(prioRaw);
    const priorityNum = prioMatch ? Number(prioMatch[0]) : 999;

    const notes = [];
    for (let col = cWhat; col < cPrio; col++) {
      const val = String(r[col] ?? '').trim();
      if (val && val !== '#N/A') notes.push(val.replace(/\s+/g, ' '));
    }

    const numVal = (v) => {
      const n = Number(String(v ?? '').replace(',', '.').trim());
      return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
    };

    out.push({
      rowNum: i + 1,
      waybill,
      ttn: String(r[cTtn] ?? '').trim() === '#N/A' ? '' : String(r[cTtn] ?? '').trim(),
      urgent: String(r[cUrg] ?? '').trim(),
      delivery: String(r[cDeliv] ?? '').trim(),
      arrivedMsk,
      arrivedStore,
      arrivedTs,
      placesTotal: numVal(r[cPlaces]),
      placesDone: numVal(r[cDonePlaces]),
      priority: prioRaw,
      priorityNum,
      status,
      done,
      workers: String(r[cWorkers] ?? '').trim(),
      note: notes.join(' · '),
      stickerNote: String(r[cSticker] ?? '').trim(),
      relabelNote: String(r[cRelabel] ?? '').trim(),
      manager: String(r[cManager] ?? '').trim(),
    });
  }

  out.sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    const aArr = a.arrivedTs != null ? 0 : 1;
    const bArr = b.arrivedTs != null ? 0 : 1;
    if (aArr !== bArr) return aArr - bArr;
    if (a.priorityNum !== b.priorityNum) return a.priorityNum - b.priorityNum;
    if (a.arrivedTs != null && b.arrivedTs != null && a.arrivedTs !== b.arrivedTs) return a.arrivedTs - b.arrivedTs;
    return b.rowNum - a.rowNum;
  });

  return out;
}

export function defaultReceivingName(who, waybill = '', at = new Date()) {
  const tz = 'Europe/Moscow';
  const ddmm = at.toLocaleDateString('ru-RU', { timeZone: tz, day: '2-digit', month: '2-digit', year: '2-digit' });
  const first = String(who ?? '').trim().split(/\s+/)[0] || '';
  const suffix = first && first.toLowerCase() !== 'без' ? ` ${first}` : '';
  return waybill ? `${ddmm} приемка${suffix} (${waybill})` : `${ddmm} приемка${suffix}`;
}

export function extractGoodMeta(r) {
  const attrs = [...(r.product?.attributes ?? []), ...(r.attributes ?? [])];
  const attr = (name) => attrs.find((a) => a.name === name)?.value;
  const valStr = (v) => (v && typeof v === 'object' ? String(v.name ?? '') : String(v ?? '')).trim();
  const barcodes = (r.barcodes ?? []).map((b) => String(Object.values(b)[0] ?? '').trim()).filter(Boolean);
  const preferredBarcode =
    r.barcodes?.find((b) => b.ean13)?.ean13
    ?? r.barcodes?.find((b) => b.gtin)?.gtin
    ?? barcodes[0]
    ?? '';
  const tracking = r.product?.trackingType ?? r.trackingType;
  const boxRaw = Number(attr(BOX_ATTR) ?? 0);
  const salePrice = (r.salePrices ?? []).find((p) => p.priceType?.name === 'Цена продажи')?.value ?? 0;
  const buyPrice = Number(r.buyPrice?.value ?? r.product?.buyPrice?.value ?? 0) || 0;
  const chars = r.characteristics ?? [];
  const charOf = (re) => String(chars.find((c) => re.test(c.name ?? ''))?.value ?? '').trim();
  const country = String(r.country?.name ?? r.product?.country?.name ?? '').trim();
  return {
    id: r.id,
    type: r.meta?.type === 'product' ? 'product' : 'variant',
    name: String(r.name ?? '').trim(),
    article: String(r.article ?? r.product?.article ?? '').trim(),
    barcode: String(preferredBarcode).trim(),
    barcodes,
    marked: tracking ? tracking !== 'NOT_TRACKED' : null,
    boxQty: Number.isFinite(boxRaw) && boxRaw > 0 ? Math.round(boxRaw) : 0,
    price: Number(salePrice) || buyPrice || 0,
    buyPrice,
    composition: valStr(attr('Состав')),
    brand: valStr(attr('Бренд')),
    country: country || 'Россия',
    color: charOf(/^цвет$/i),
    size: charOf(/^размер$/i),
  };
}

export function summarizeReceivingScans(scans) {
  const map = new Map();
  let totalQty = 0;
  let sentQty = 0;
  let defectQty = 0;
  let chzNeedQty = 0;

  for (const s of scans) {
    if (s.undoneAt) continue;
    const key = `${s.goodId}:${s.defect ? 1 : 0}`;
    const cur = map.get(key) ?? {
      key,
      goodId: s.goodId,
      goodType: s.goodType,
      sku: s.sku,
      article: s.article,
      name: s.name,
      marked: !!s.marked,
      boxQty: Number(s.boxQty) || 0,
      composition: s.composition || '',
      country: s.country || '',
      brand: s.brand || '',
      price: Number(s.price) || 0,
      buyPrice: Number(s.buyPrice) || 0,
      defect: !!s.defect,
      qty: 0,
      sent: 0,
      wait: 0,
      chzDoneQty: 0,
      manualQty: 0,
      workers: [],
      lastAt: 0,
      lastScanId: 0,
    };
    cur.qty += s.qty;
    cur.sent += s.sent;
    cur.wait += (s.qty - s.sent);
    if (s.chzDone) cur.chzDoneQty += s.qty;
    if (s.manual) cur.manualQty += s.qty;
    if (s.who && !cur.workers.includes(s.who)) cur.workers.push(s.who);
    if (s.at >= cur.lastAt) {
      cur.lastAt = s.at;
      cur.lastScanId = s.id;
    }
    if (!cur.sku && s.sku) cur.sku = s.sku;
    if (!cur.article && s.article) cur.article = s.article;
    if (!cur.boxQty && s.boxQty) cur.boxQty = Number(s.boxQty) || 0;
    if (!cur.composition && s.composition) cur.composition = s.composition;
    if (!cur.country && s.country) cur.country = s.country;
    if (!cur.brand && s.brand) cur.brand = s.brand;
    map.set(key, cur);

    totalQty += s.qty;
    sentQty += s.sent;
    if (s.defect) defectQty += s.qty;
    if (s.marked && !s.chzDone && !s.defect) chzNeedQty += s.qty;
  }

  const items = [...map.values()].map((it) => ({
    ...it,
    chzDone: it.qty > 0 && it.chzDoneQty >= it.qty,
  }));
  items.sort((a, b) => b.lastAt - a.lastAt || a.name.localeCompare(b.name, 'ru'));

  return {
    items,
    totals: {
      positions: items.length,
      totalQty,
      sentQty,
      waitQty: totalQty - sentQty,
      defectQty,
      chzNeedQty,
    },
  };
}

// Сводка по всей многотюковой накладной: план (purchaseorder) vs факт (move в МС + неуехавшие сканы в fbs.db).
export function buildWaybillReconciliation({ planByGood, msMovesByGood, localUnsentByGood, zakazyStock, metaByGood }) {
  const allIds = new Set([
    ...planByGood.keys(),
    ...msMovesByGood.keys(),
    ...localUnsentByGood.keys(),
  ]);
  const rows = [];
  let planTotal = 0;
  let msTotal = 0;
  let localUnsentTotal = 0;
  let factTotal = 0;
  let shortageTotal = 0;
  let surplusTotal = 0;

  for (const goodId of allIds) {
    const planQty = Number(planByGood.get(goodId) ?? 0);
    const msQty = Number(msMovesByGood.get(goodId) ?? 0);
    const localUnsentQty = Number(localUnsentByGood.get(goodId) ?? 0);
    const factQty = msQty + localUnsentQty;
    const delta = factQty - planQty;
    const meta = metaByGood.get(goodId) ?? { id: goodId, type: 'variant', name: goodId, article: '', barcode: '', boxQty: 0, marked: false, buyPrice: 0, price: 0, composition: '', country: '', brand: '' };
    const zakazyQty = Number(zakazyStock.get(goodId) ?? 0);

    planTotal += planQty;
    msTotal += msQty;
    localUnsentTotal += localUnsentQty;
    factTotal += factQty;
    if (delta < 0) shortageTotal += -delta;
    if (delta > 0) surplusTotal += delta;

    rows.push({
      goodId,
      goodType: meta.type || 'variant',
      name: meta.name || goodId,
      article: meta.article || '',
      barcode: meta.barcode || '',
      boxQty: meta.boxQty || 0,
      marked: !!meta.marked,
      buyPrice: meta.buyPrice || 0,
      price: meta.price || 0,
      composition: meta.composition || '',
      country: meta.country || '',
      brand: meta.brand || '',
      planQty,
      msQty,
      localUnsentQty,
      factQty,
      delta,
      zakazyStock: zakazyQty,
    });
  }

  rows.sort((a, b) => {
    const aDiff = a.delta !== 0 ? 0 : 1;
    const bDiff = b.delta !== 0 ? 0 : 1;
    if (aDiff !== bDiff) return aDiff - bDiff;
    return a.name.localeCompare(b.name, 'ru');
  });

  return {
    rows,
    totals: { planTotal, msTotal, localUnsentTotal, factTotal, shortageTotal, surplusTotal },
  };
}

export function createReceivingController(deps) {
  const {
    getDb, ms, msExportPdf, msRef, msStores, runMsAcc, docWhoFor, storeSlots, msMeta, msTime,
    readPagedRows, withWarehouseWriteIntent, verifyWarehouseDocument,
    meName, meLogin, isLead, barcodeFilter, fromRuLayout, stripChz, gtinOf, readableKi,
    pad14, slotKey, readBody, json,
    fetchSheet = async (url, { fresh = false } = {}) => {
      let target = url;
      // При явном обновлении добавляем cache-buster, чтобы пробить короткий CDN-кэш Google Sheets export.
      if (fresh && /^https:\/\/docs\.google\.com\//i.test(url)) {
        target += `${url.includes('?') ? '&' : '?'}_t=${Date.now()}`;
      }
      const r = await fetch(target, {
        redirect: 'follow',
        headers: fresh ? { 'cache-control': 'no-cache', pragma: 'no-cache' } : undefined,
        signal: AbortSignal.timeout(20_000),
      });
      if (!r.ok) throw new Error(`Google Таблица ответила ${r.status}`);
      return r.text();
    },
    postSheetWebhook = async (url, payload) => {
      // Apps Script Web App на POST отвечает 302 → GET на script.googleusercontent.com с JSON.
      const r = await fetch(url, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await r.text();
      let data = null;
      try { data = JSON.parse(text); } catch {}
      if (!r.ok) throw new Error(data?.error || `Apps Script ответил HTTP ${r.status}`);
      if (!data || typeof data !== 'object') {
        throw new Error('Apps Script вернул не JSON (проверь доступ Web App: «Все» и запуск от своего имени)');
      }
      if (!data.ok) throw new Error(data.error || 'Apps Script отклонил запись в таблицу');
      return data;
    },
  } = deps;

  let sheetCache = { at: 0, url: '', csv: '', inflight: null };
  const sheetPlaceInflight = new Set(); // recId
  const emissionInflight = new Set(); // recId
  const catalogCache = new Map(); // profile -> { at, byId, byBar, list, inflight }
  const waybillCache = new Map(); // `${acc}|${waybill}` -> { at, data, inflight }
  const printMetaCache = new Map(); // profile -> { at, itemTpl, boxTpl, priceType, inflight }

  const sheetWebhookUrl = () => String(process.env.RECEIVING_SHEET_WEBHOOK_URL ?? '').trim();
  const sheetWebhookToken = () => String(process.env.RECEIVING_SHEET_WEBHOOK_TOKEN ?? '').trim();
  const sheetWriteEnabled = () => Boolean(sheetWebhookUrl());

  async function callSheetWebhook(payload) {
    const url = sheetWebhookUrl();
    if (!url) fail('Запись в Google Таблицу не подключена (не задан RECEIVING_SHEET_WEBHOOK_URL в .env)', 400);
    const token = sheetWebhookToken();
    return postSheetWebhook(url, { ...(token && { token }), ...payload });
  }

  function storeInfoOf(acc) {
    const id = String(acc ?? '');
    const st = msStores().find((s) => s.acc === id);
    const ref = msRef(id);
    if (!st || !ref?.receiving) fail(`Склад «${id}» не настроен для приёмки`, 400);
    return { acc: st.acc, accName: st.accName, store: ref.store, ref };
  }

  async function loadSheetCsv(fresh = false) {
    const url = process.env.RECEIVING_SHEET_CSV_URL || DEFAULT_RECEIVING_SHEET_URL;
    if (!fresh && sheetCache.url === url && sheetCache.csv && Date.now() - sheetCache.at < SHEET_TTL_MS) {
      return sheetCache.csv;
    }
    if (!fresh && sheetCache.inflight && sheetCache.url === url) return sheetCache.inflight;
    const p = (async () => {
      const csv = await fetchSheet(url, { fresh });
      sheetCache = { at: Date.now(), url, csv, inflight: null };
      return csv;
    })().finally(() => {
      if (sheetCache.inflight === p) sheetCache.inflight = null;
    });
    sheetCache.inflight = p;
    sheetCache.url = url;
    return p;
  }

  function ensureCatalogEntry(acc) {
    const ref = msRef(acc);
    const key = ref?.profile ?? acc;
    let entry = catalogCache.get(key);
    if (!entry) {
      entry = { at: 0, full: false, byId: new Map(), byBar: new Map(), list: [], inflight: null };
      catalogCache.set(key, entry);
    }
    return { key, entry };
  }

  function indexGoodInto(entry, g) {
    const existed = entry.byId.has(g.id);
    entry.byId.set(g.id, g);
    if (existed) {
      const idx = entry.list.findIndex((x) => x.id === g.id);
      if (idx >= 0) entry.list[idx] = g;
    } else {
      entry.list.push(g);
    }
    for (const b of g.barcodes) {
      const k = pad14(b);
      const prev = entry.byBar.get(k);
      if (prev && prev !== 'CONFLICT' && prev.id !== g.id) entry.byBar.set(k, 'CONFLICT');
      else if (!prev) entry.byBar.set(k, g);
    }
  }

  async function getCatalog(acc, fresh = false) {
    storeInfoOf(acc);
    const { key, entry } = ensureCatalogEntry(acc);
    if (!fresh && entry.full && Date.now() - entry.at < CATALOG_TTL_MS) return entry;
    if (entry.inflight) return entry.inflight;

    const p = (async () => {
      // На живом МС с ~5000 позициями /entity/assortment?limit=1000 уходит в таймаут,
      // а связка product + variant + country (limit=1000) сшивается в RAM в 10× быстрее.
      const [countries, products, variants] = await runMsAcc(acc, async () => {
        const [cRows, pRows] = await Promise.all([
          readPagedRows((path) => ms(path), '/entity/country', { limit: 1000 }).catch(() => []),
          readPagedRows((path) => ms(path), '/entity/product', { limit: 1000 }).catch(() => []),
        ]);
        const vRows = await readPagedRows((path) => ms(path), '/entity/variant', { limit: 1000 }).catch(() => []);
        return [cRows, pRows, vRows];
      });

      const next = { at: Date.now(), full: true, byId: new Map(), byBar: new Map(), list: [], inflight: null };

      if (products.length || variants.length) {
        const countryByHref = new Map();
        for (const c of countries) {
          if (c?.meta?.href && c.name) countryByHref.set(c.meta.href, c);
        }
        const productById = new Map();
        for (const pr of products) {
          if (!pr?.id) continue;
          const country = pr.country?.meta?.href ? (countryByHref.get(pr.country.meta.href) ?? pr.country) : pr.country;
          const enriched = country ? { ...pr, country } : pr;
          productById.set(pr.id, enriched);
          indexGoodInto(next, extractGoodMeta(enriched));
        }
        for (const vr of variants) {
          if (!vr?.id) continue;
          const pid = vr.product?.meta?.href?.split('/').at(-1);
          const parent = pid ? productById.get(pid) : null;
          const enriched = parent ? { ...vr, product: parent } : vr;
          indexGoodInto(next, extractGoodMeta(enriched));
        }
      } else {
        // Фолбэк (включая тестовые моки, где реализован только /entity/assortment).
        const rows = await runMsAcc(acc, () =>
          readPagedRows((path) => ms(path), '/entity/assortment?expand=product,product.country', { limit: 100 }));
        for (const r of rows) {
          if (r.meta?.type !== 'product' && r.meta?.type !== 'variant') continue;
          indexGoodInto(next, extractGoodMeta(r));
        }
      }

      // Не теряем точечно загруженные карточки (из накладной/сканов), если они новее снимка.
      for (const g of entry.list) {
        if (!next.byId.has(g.id)) indexGoodInto(next, g);
      }
      catalogCache.set(key, next);
      return next;
    })().catch((e) => {
      const cur = catalogCache.get(key);
      if (cur?.inflight === p) cur.inflight = null;
      throw e;
    });

    entry.inflight = p;
    return p;
  }

  function warmCatalog(acc, fresh = false) {
    const p = getCatalog(acc, fresh);
    p.catch(() => {});
    return p;
  }

  function addGoodToCatalog(acc, g) {
    if (!g?.id) return;
    const { entry } = ensureCatalogEntry(acc);
    indexGoodInto(entry, g);
  }

  function lookbackMoment() {
    const d = new Date(Date.now() - WAYBILL_LOOKBACK_DAYS * 86_400_000);
    const iso = d.toISOString();
    return `${iso.slice(0, 10)} 00:00:00`;
  }

  async function loadWaybillData(acc, waybill, fresh = false) {
    const wb = String(waybill ?? '').trim();
    const { ref } = storeInfoOf(acc);
    const cacheKey = `${acc}|${wb}`;
    const hit = waybillCache.get(cacheKey);
    if (!fresh && hit?.data && Date.now() - hit.at < WAYBILL_TTL_MS) return hit.data;
    if (hit?.inflight) return hit.inflight;

    const p = (async () => {
      const since = `moment>=${lookbackMoment()}`;
      const poFilter = `${since};https://api.moysklad.ru/api/remap/1.2/entity/purchaseorder/metadata/attributes/${ref.receiving.poWaybillAttr}=${wb}`;
      const mvFilter = `${since};https://api.moysklad.ru/api/remap/1.2/entity/move/metadata/attributes/${ref.receiving.moveWaybillAttr}=${wb}`;

      const [poRows, mvRows, stockRows] = await runMsAcc(acc, () => Promise.all([
        readPagedRows((path) => ms(path), `/entity/purchaseorder?filter=${encodeURIComponent(poFilter)}`, { limit: 100 }),
        readPagedRows((path) => ms(path), `/entity/move?filter=${encodeURIComponent(mvFilter)}`, { limit: 100 }),
        ms(`/report/stock/bystore/current?filter=${encodeURIComponent(`storeId=${ref.receiving.ordersStore}`)}`).catch(() => []),
      ]));

      const metaByGood = new Map();
      const planByGood = new Map();
      const orders = [];
      for (const po of poRows) {
        const pos = await runMsAcc(acc, () =>
          readPagedRows((path) => ms(path), `/entity/purchaseorder/${po.id}/positions?expand=assortment,assortment.product,assortment.product.country`, { limit: 100 }));
        let sumQty = 0;
        for (const r of pos) {
          const a = r.assortment;
          if (!a?.id) continue;
          const g = extractGoodMeta(a);
          metaByGood.set(g.id, g);
          addGoodToCatalog(acc, g);
          const q = Number(r.quantity) || 0;
          planByGood.set(g.id, (planByGood.get(g.id) ?? 0) + q);
          sumQty += q;
        }
        orders.push({
          id: po.id,
          name: po.name,
          moment: po.moment,
          positions: pos.length,
          qty: sumQty,
          url: `https://online.moysklad.ru/app/#purchaseorder/edit?id=${po.id}`,
        });
      }

      const msMovesByGood = new Map();
      const prevMoves = [];
      for (const mv of mvRows) {
        const pos = await runMsAcc(acc, () =>
          readPagedRows((path) => ms(path), `/entity/move/${mv.id}/positions?expand=assortment,assortment.product,assortment.product.country`, { limit: 100 }));
        let sumQty = 0;
        for (const r of pos) {
          const a = r.assortment;
          if (!a?.id) continue;
          if (!metaByGood.has(a.id)) {
            const g = extractGoodMeta(a);
            metaByGood.set(g.id, g);
            addGoodToCatalog(acc, g);
          }
          const q = Number(r.quantity) || 0;
          msMovesByGood.set(a.id, (msMovesByGood.get(a.id) ?? 0) + q);
          sumQty += q;
        }
        const whoAttr = (mv.attributes ?? []).find((x) => x.name === 'Сотрудник создания');
        prevMoves.push({
          id: mv.id,
          name: mv.name,
          moment: mv.moment,
          applicable: !!mv.applicable,
          who: whoAttr?.value?.name ?? '',
          positions: pos.length,
          qty: sumQty,
          url: `https://online.moysklad.ru/app/#move/edit?id=${mv.id}`,
        });
      }

      const zakazyStock = new Map();
      for (const row of Array.isArray(stockRows) ? stockRows : []) {
        if (row.assortmentId) zakazyStock.set(row.assortmentId, (zakazyStock.get(row.assortmentId) ?? 0) + (Number(row.stock) || 0));
      }

      const data = { waybill: wb, orders, prevMoves, planByGood, msMovesByGood, zakazyStock, metaByGood };
      waybillCache.set(cacheKey, { at: Date.now(), data, inflight: null });
      return data;
    })().catch((e) => {
      const cur = waybillCache.get(cacheKey);
      if (cur?.inflight === p) waybillCache.delete(cacheKey);
      throw e;
    });

    waybillCache.set(cacheKey, { ...(hit ?? {}), inflight: p });
    return p;
  }

  function localUnsentForWaybill(db, acc, waybill) {
    const map = new Map();
    const meta = new Map();
    const rows = db.prepare(`
      SELECT s.goodId, s.goodType, s.sku, s.article, s.name, s.marked, s.boxQty, s.composition, s.country, s.brand, s.price, s.buyPrice,
             SUM(s.qty - s.sent) AS unsent
      FROM receiving_scan s
      JOIN receiving r ON r.id = s.recId
      WHERE r.acc = ? AND r.waybill = ? AND s.undoneAt IS NULL AND s.qty > s.sent
      GROUP BY s.goodId
    `).all(acc, waybill);
    for (const r of rows) {
      map.set(r.goodId, Number(r.unsent) || 0);
      meta.set(r.goodId, {
        id: r.goodId, type: r.goodType, name: r.name, article: r.article, barcode: r.sku,
        boxQty: r.boxQty, marked: !!r.marked, composition: r.composition, country: r.country,
        brand: r.brand, price: r.price, buyPrice: r.buyPrice,
      });
    }
    return { map, meta };
  }

  function resetDeletedMove(db, rec) {
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`
        UPDATE receiving
        SET moveDocId = NULL,
            moveDocName = NULL,
            moveExternalCode = NULL,
            moveSentAt = NULL,
            moveApplicable = 0,
            moveVersion = COALESCE(moveVersion, 1) + 1,
            updatedAt = ?
        WHERE id = ?
      `).run(now, rec.id);
      db.prepare('UPDATE receiving_scan SET sent = 0 WHERE recId = ? AND sent > 0').run(rec.id);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    if (rec.waybill) waybillCache.delete(`${rec.acc}|${rec.waybill}`);
  }

  async function syncMoveDescription(db, rec, { prevNote = rec?.note ?? '', extraUrls = [], what = 'комментарий' } = {}) {
    if (!rec?.moveDocId) return '';
    try {
      const emUrls = db.prepare('SELECT docId FROM receiving_emission WHERE recId = ? AND deletedAt IS NULL ORDER BY seq ASC')
        .all(rec.id)
        .map((e) => `https://online.moysklad.ru/app/#emissionorder/edit?id=${e.docId}`);
      const mv = await runMsAcc(rec.acc, () => ms(`/entity/move/${rec.moveDocId}`));
      if (!mv?.id || mv.deleted) return '';
      const nextDesc = mergeMoveDescription(mv.description ?? '', {
        prevNote,
        nextNote: rec.note ?? '',
        emissionUrls: [...emUrls, ...extraUrls],
      });
      if (nextDesc !== String(mv.description ?? '').trimEnd()) {
        await runMsAcc(rec.acc, () => ms(`/entity/move/${rec.moveDocId}`, { description: nextDesc }, 'PUT'));
      }
      return '';
    } catch (e) {
      return `Не удалось обновить ${what} в перемещении МС: ${e.message}`;
    }
  }

  async function loadPrintMeta(acc) {
    const ref = msRef(acc);
    const key = ref?.profile ?? String(acc);
    const hit = printMetaCache.get(key);
    if (hit?.priceType && Date.now() - hit.at < 30 * 60_000) return hit;
    if (hit?.inflight) return hit.inflight;
    const p = (async () => {
      const [tplRes, ptRes] = await runMsAcc(acc, () => Promise.all([
        ms('/entity/assortment/metadata/customtemplate?limit=100'),
        ms('/context/companysettings/pricetype'),
      ]));
      const mx = (tplRes?.rows ?? []).filter((t) => t?.type === 'mxtemplate' && t?.meta?.href);
      const boxTpl = mx.find((t) => /на\s+коробк/i.test(t.name || ''))
        ?? mx.find((t) => /коробк/i.test(t.name || ''))
        ?? null;
      const itemTpl = mx.find((t) => /^этикетк[аи]$/i.test(String(t.name || '').trim()))
        ?? mx.find((t) => /этикетк/i.test(t.name || '') && !/ламода|китай|коробк/i.test(t.name || ''))
        ?? mx[0]
        ?? null;
      const pts = Array.isArray(ptRes) ? ptRes : (ptRes?.rows ?? []);
      const priceType = pts.find((x) => /цена\s+продажи/i.test(x?.name || '')) ?? pts[0] ?? null;
      const entry = { at: Date.now(), itemTpl, boxTpl, priceType, inflight: null };
      printMetaCache.set(key, entry);
      return entry;
    })().catch((e) => {
      const cur = printMetaCache.get(key);
      if (cur?.inflight === p) printMetaCache.delete(key);
      throw e;
    });
    printMetaCache.set(key, { ...(hit ?? {}), inflight: p });
    return p;
  }

  async function syncSessionWithMs(db, rec) {
    let moveDeleted = false;
    let emissionsChanged = false;
    const now = Date.now();

    if (rec.moveDocId) {
      try {
        const doc = await runMsAcc(rec.acc, () => ms(`/entity/move/${rec.moveDocId}`));
        if (!doc?.id || doc.deleted) {
          resetDeletedMove(db, rec);
          moveDeleted = true;
        } else {
          const nextApp = doc.applicable ? 1 : 0;
          if (nextApp !== (Number(rec.moveApplicable) || 0)) {
            db.prepare('UPDATE receiving SET moveApplicable = ? WHERE id = ?').run(nextApp, rec.id);
          }
        }
      } catch (e) {
        if (isMsNotFoundError(e)) {
          resetDeletedMove(db, rec);
          moveDeleted = true;
        }
      }
    }

    const activeEm = db.prepare('SELECT * FROM receiving_emission WHERE recId = ? AND deletedAt IS NULL ORDER BY seq ASC').all(rec.id);
    for (const em of activeEm) {
      try {
        const doc = await runMsAcc(rec.acc, () => ms(`/entity/emissionorder/${em.docId}`));
        if (!doc?.id || doc.deleted) {
          db.prepare('UPDATE receiving_emission SET deletedAt = ?, updatedAt = ? WHERE id = ?').run(now, now, em.id);
          emissionsChanged = true;
          continue;
        }
        const nextState = String(doc.documentState ?? '').trim();
        let printedFully = Number(em.printedFully) || 0;
        if (nextState === 'SUZ_COMPLETED' && !printedFully) {
          try {
            const posRes = await runMsAcc(rec.acc, () => ms(`/entity/emissionorder/${em.docId}/positions?limit=20`));
            const posRows = posRes?.rows ?? [];
            if (posRows.length && posRows.every((p) => p.status === 'EMISSION_PRINTED_FULLY')) printedFully = 1;
          } catch {}
        }
        if (nextState !== em.documentState || printedFully !== (Number(em.printedFully) || 0)) {
          db.prepare('UPDATE receiving_emission SET documentState = ?, printedFully = ?, updatedAt = ? WHERE id = ?')
            .run(nextState, printedFully, now, em.id);
          emissionsChanged = true;
        }
      } catch (e) {
        if (isMsNotFoundError(e)) {
          db.prepare('UPDATE receiving_emission SET deletedAt = ?, updatedAt = ? WHERE id = ?').run(now, now, em.id);
          emissionsChanged = true;
        }
      }
    }

    const freshRec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(rec.id);
    return { rec: freshRec ?? rec, moveDeleted, emissionsChanged };
  }

  async function syncSessionWithSheet(db, rec, fresh = false) {
    if (!rec?.waybill) return rec;
    try {
      const csv = await loadSheetCsv(fresh);
      const all = parseReceivingSheetCsv(csv, { prefix: '', includeDone: true });
      const wb = String(rec.waybill).trim();
      const row = (rec.sheetRowNum > 0 && all.find((r) => r.rowNum === rec.sheetRowNum && r.waybill === wb))
        || all.filter((r) => r.waybill === wb).sort((a, b) => b.rowNum - a.rowNum)[0];
      if (!row) return rec;
      const curMarked = Number(rec.sheetPlacesMarked) || 0;
      const nextMarked = Math.min(curMarked, row.placesDone);
      const nextMarkedAt = nextMarked > 0 ? rec.sheetMarkedAt : null;
      const note = [row.note, row.stickerNote, row.relabelNote].filter(Boolean).join(' · ');
      db.prepare(`
        UPDATE receiving
        SET sheetRowNum = ?,
            placesTotal = ?,
            sheetPlacesDone = ?,
            sheetStatus = ?,
            sheetWorkers = ?,
            sheetNote = ?,
            sheetPlacesMarked = ?,
            sheetMarkedAt = ?
        WHERE id = ?
      `).run(row.rowNum, row.placesTotal, row.placesDone, row.status, row.workers, note, nextMarked, nextMarkedAt, rec.id);
      return db.prepare('SELECT * FROM receiving WHERE id = ?').get(rec.id) ?? rec;
    } catch {
      return rec;
    }
  }

  async function buildSessionResponse(db, rec) {
    const scans = db.prepare('SELECT * FROM receiving_scan WHERE recId = ? ORDER BY at DESC, id DESC').all(rec.id);
    const { items, totals } = summarizeReceivingScans(scans);
    const recentScans = scans.filter((s) => !s.undoneAt).slice(0, 30).map((s) => ({
      id: s.id, goodId: s.goodId, name: s.name, sku: s.sku, qty: s.qty, sent: s.sent,
      defect: !!s.defect, chzDone: !!s.chzDone, manual: !!s.manual, who: s.who, login: s.login, at: s.at,
    }));
    const emRows = db.prepare('SELECT * FROM receiving_emission WHERE recId = ? AND deletedAt IS NULL ORDER BY seq ASC').all(rec.id);
    const emissions = emRows.map((em) => {
      let parsed = [];
      try { parsed = JSON.parse(em.itemsJson || '[]'); } catch {}
      return {
        id: em.id,
        seq: em.seq,
        docId: em.docId,
        docName: em.docName,
        documentState: em.documentState || '',
        printedFully: !!em.printedFully,
        extra: !!em.extra,
        positionsCount: em.positionsCount,
        totalQty: em.totalQty,
        items: parsed,
        who: em.who,
        createdAt: em.createdAt,
        updatedAt: em.updatedAt,
        url: `https://online.moysklad.ru/app/#emissionorder/edit?id=${em.docId}`,
      };
    });
    const pendingList = computeEmissionPending(items, emissions);
    const store = storeInfoOf(rec.acc);
    return {
      session: {
        ...rec,
        accName: store.accName,
        moveApplicable: !!rec.moveApplicable,
        moveUrl: rec.moveDocId ? `https://online.moysklad.ru/app/#move/edit?id=${rec.moveDocId}` : null,
        emissionsCount: emissions.length,
      },
      sheetWriteEnabled: sheetWriteEnabled(),
      emissions,
      emissionPending: {
        positions: pendingList.length,
        qty: pendingList.reduce((s, g) => s + g.qty, 0),
        ordersNeeded: Math.ceil(pendingList.length / EMISSION_MAX_POSITIONS),
      },
      items,
      totals,
      recentScans,
    };
  }

  async function checkWhoNamed(acc) {
    const whoRes = await docWhoFor(acc, 'move', meName());
    return !whoRes.required || !!whoRes.attr;
  }

  async function resolveBarcodeForAcc(acc, rawCode) {
    const raw = fromRuLayout(String(rawCode ?? '').trim());
    if (!raw) fail('Пустой штрихкод');
    if (/^(https?:\/\/|t\.me\/)/i.test(raw)) fail('Сканирован QR-код со ссылкой, а не штрихкод товара');
    const ki = stripChz(raw);
    const gtin = gtinOf(ki);
    if (gtin && (ki.length !== 31 || !readableKi(ki))) fail('Код прочитался с ошибкой — отсканируй ещё раз');
    const lookupCode = gtin || raw;
    const bar = pad14(lookupCode);

    const { entry: cat } = ensureCatalogEntry(acc);
    if (!cat.full || Date.now() - cat.at >= CATALOG_TTL_MS) warmCatalog(acc);
    const hit = cat.byBar.get(bar);
    if (hit === 'CONFLICT') {
      fail('Штрихкод относится к нескольким товарам — выбери нужный через поиск (F8)', 409, { conflict: true, code: lookupCode });
    }
    if (hit) return { good: hit, raw, ki: gtin ? ki : '', lookupCode };

    // Нет в кэше активного склада — точечный запрос в активный МС (вдруг карточку создали 2 минуты назад).
    const found = await runMsAcc(acc, () =>
      ms(`/entity/assortment?limit=3&expand=product,product.country&filter=${encodeURIComponent(barcodeFilter(lookupCode))}`));
    const rows = found?.rows ?? [];
    if (rows.length > 1) {
      fail('Штрихкод относится к нескольким товарам — выбери нужный через поиск (F8)', 409, { conflict: true, code: lookupCode });
    }
    if (rows.length === 1) {
      const g = extractGoodMeta(rows[0]);
      addGoodToCatalog(acc, g);
      return { good: g, raw, ki: gtin ? ki : '', lookupCode };
    }

    // Не нашлось в активном складе — проверим соседний склад, чтобы поймать пересорт между Альфы и Бетой!
    const activeRef = msRef(acc);
    for (const other of msStores()) {
      if (other.acc === acc) continue;
      const otherRef = msRef(other.acc);
      if (!otherRef || otherRef.profile === activeRef?.profile) continue;
      try {
        const otherRes = await runMsAcc(other.acc, () =>
          ms(`/entity/assortment?limit=2&expand=product&filter=${encodeURIComponent(barcodeFilter(lookupCode))}`));
        if (otherRes?.rows?.length) {
          fail(
            `Товар «${otherRes.rows[0].name}» найден на складе «${other.accName}», а открыта приёмка «${storeInfoOf(acc).accName}»`,
            409,
            { wrongStore: other.acc, wrongStoreName: other.accName, foundName: otherRes.rows[0].name },
          );
        }
      } catch (e) {
        if (e.status === 409) throw e;
      }
    }

    fail(`Товар по штрихкоду ${lookupCode} не найден в МойСкладе — выбери вручную через поиск (F8)`, 404, { notFound: true, code: lookupCode });
  }

  async function handle(req, res, path, q, me, role) {
    const db = await getDb();

    if (path === '/receiving/queue' && req.method === 'GET') {
      const stores = msStores().filter((s) => msRef(s.acc)?.receiving);
      const acc = q.get('acc') || stores[0]?.acc || '1';
      const st = storeInfoOf(acc);
      const fresh = q.get('fresh') === '1';
      const includeDone = q.get('all') === '1';
      let queue = [];
      let sheetError = '';
      try {
        const csv = await loadSheetCsv(fresh);
        queue = parseReceivingSheetCsv(csv, { prefix: st.ref.receiving.prefix, includeDone });
      } catch (e) {
        sheetError = e.message;
      }
      const sessCounts = db.prepare(`
        SELECT waybill,
               COUNT(*) AS sessions,
               SUM(CASE WHEN moveDocId IS NOT NULL THEN 1 ELSE 0 END) AS sentSessions
        FROM receiving WHERE acc = ? AND waybill != ''
        GROUP BY waybill
      `).all(acc);
      const byWb = new Map(sessCounts.map((r) => [r.waybill, r]));
      const named = await checkWhoNamed(acc);
      return json(res, 200, {
        acc,
        accName: st.accName,
        prefix: st.ref.receiving.prefix,
        sheetWriteEnabled: sheetWriteEnabled(),
        stores: stores.map((s) => ({ acc: s.acc, accName: s.accName, prefix: msRef(s.acc).receiving.prefix })),
        queue: queue.map((item) => ({
          ...item,
          localSessions: byWb.get(item.waybill)?.sessions ?? 0,
          localSentSessions: byWb.get(item.waybill)?.sentSessions ?? 0,
        })),
        ...(!named && { unnamed: meName() }),
        ...(sheetError && { sheetError }),
      });
    }

    if (path === '/receiving/waybill' && req.method === 'GET') {
      const acc = q.get('acc') || '1';
      const wb = String(q.get('num') ?? '').trim();
      if (!wb) fail('Нужен номер накладной');
      const fresh = q.get('fresh') === '1';
      const st = storeInfoOf(acc);
      const data = await loadWaybillData(acc, wb, fresh);
      const { map: localUnsent, meta: localMeta } = localUnsentForWaybill(db, acc, wb);
      const mergedMeta = new Map([...localMeta, ...data.metaByGood]);
      const recon = buildWaybillReconciliation({
        planByGood: data.planByGood,
        msMovesByGood: data.msMovesByGood,
        localUnsentByGood: localUnsent,
        zakazyStock: data.zakazyStock,
        metaByGood: mergedMeta,
      });
      const sessions = db.prepare(`
        SELECT r.*, COALESCE(SUM(CASE WHEN s.undoneAt IS NULL THEN s.qty ELSE 0 END), 0) AS totalQty,
               COALESCE(SUM(CASE WHEN s.undoneAt IS NULL THEN s.qty - s.sent ELSE 0 END), 0) AS waitQty
        FROM receiving r
        LEFT JOIN receiving_scan s ON s.recId = r.id
        WHERE r.acc = ? AND r.waybill = ?
        GROUP BY r.id ORDER BY r.updatedAt DESC
      `).all(acc, wb);
      const activeDiffs = db.prepare('SELECT * FROM receiving_diff WHERE acc = ? AND waybill = ? AND deletedAt IS NULL ORDER BY at DESC').all(acc, wb);
      let diffs = activeDiffs;
      if (fresh && activeDiffs.length) {
        const now = Date.now();
        for (const d of activeDiffs) {
          try {
            const doc = await runMsAcc(acc, () => ms(`/entity/${d.kind}/${d.docId}`));
            if (!doc?.id || doc.deleted) db.prepare('UPDATE receiving_diff SET deletedAt = ? WHERE id = ?').run(now, d.id);
          } catch (e) {
            if (isMsNotFoundError(e)) db.prepare('UPDATE receiving_diff SET deletedAt = ? WHERE id = ?').run(now, d.id);
          }
        }
        diffs = db.prepare('SELECT * FROM receiving_diff WHERE acc = ? AND waybill = ? AND deletedAt IS NULL ORDER BY at DESC').all(acc, wb);
      }
      const defectScans = db.prepare(`
        SELECT s.goodId, s.name, s.article, s.sku, s.qty, s.who, s.at, r.name AS sessionName
        FROM receiving_scan s
        JOIN receiving r ON r.id = s.recId
        WHERE r.acc = ? AND r.waybill = ? AND s.defect = 1 AND s.undoneAt IS NULL AND s.qty > 0
        ORDER BY s.at DESC, s.id DESC
      `).all(acc, wb);
      const defMap = new Map();
      for (const s of defectScans) {
        const cur = defMap.get(s.goodId) ?? {
          goodId: s.goodId,
          name: s.name || '',
          article: s.article || '',
          sku: s.sku || '',
          qty: 0,
          lastAt: 0,
          workers: [],
          sessions: [],
        };
        cur.qty += Number(s.qty) || 0;
        if (s.at > cur.lastAt) cur.lastAt = s.at;
        if (!cur.name && s.name) cur.name = s.name;
        if (!cur.article && s.article) cur.article = s.article;
        if (!cur.sku && s.sku) cur.sku = s.sku;
        if (s.who && !cur.workers.includes(s.who)) cur.workers.push(s.who);
        if (s.sessionName && !cur.sessions.includes(s.sessionName)) cur.sessions.push(s.sessionName);
        defMap.set(s.goodId, cur);
      }
      const localTotals = db.prepare(`
        SELECT s.goodId, SUM(s.qty) AS totalQty
        FROM receiving_scan s
        JOIN receiving r ON r.id = s.recId
        WHERE r.acc = ? AND r.waybill = ? AND s.undoneAt IS NULL AND s.qty > 0
        GROUP BY s.goodId
      `).all(acc, wb);
      const localTotalByGood = new Map(localTotals.map((x) => [x.goodId, Number(x.totalQty) || 0]));
      const factByGood = new Map(recon.rows.map((x) => [x.goodId, Number(x.factQty) || 0]));
      const defects = [...defMap.values()]
        .map((d) => {
          const acceptedQty = Math.max(factByGood.get(d.goodId) || 0, localTotalByGood.get(d.goodId) || 0, d.qty);
          const defectPct = acceptedQty > 0 ? Math.round((d.qty / acceptedQty) * 1000) / 10 : 0;
          return { ...d, acceptedQty, defectPct };
        })
        .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
      const defectTotal = defects.reduce((sum, d) => sum + d.qty, 0);
      return json(res, 200, {
        acc,
        accName: st.accName,
        waybill: wb,
        orders: data.orders,
        prevMoves: data.prevMoves,
        sessions: sessions.map((s) => ({
          ...s,
          moveUrl: s.moveDocId ? `https://online.moysklad.ru/app/#move/edit?id=${s.moveDocId}` : null,
        })),
        diffs: diffs.map((d) => ({
          ...d,
          url: `https://online.moysklad.ru/app/#${d.kind}/edit?id=${d.docId}`,
        })),
        defects,
        defectTotal,
        items: recon.rows,
        totals: recon.totals,
      });
    }

    if (path === '/receiving/list' && req.method === 'GET') {
      const acc = q.get('acc') || '1';
      const fresh = q.get('fresh') === '1';
      const term = String(q.get('q') ?? '').trim().toLowerCase();
      storeInfoOf(acc);
      if (fresh && !term) {
        const withDocs = db.prepare(`
          SELECT r.* FROM receiving r
          WHERE r.acc = ? AND (r.moveDocId IS NOT NULL OR EXISTS (SELECT 1 FROM receiving_emission e WHERE e.recId = r.id AND e.deletedAt IS NULL))
          ORDER BY r.updatedAt DESC LIMIT 12
        `).all(acc);
        for (const r of withDocs) await syncSessionWithMs(db, r);
      }
      // При поиске берём шире 40 записей и фильтруем в JS, чтобы регистронезависимо искать по кириллице.
      const limit = term ? 500 : 40;
      let rows = db.prepare(`
        SELECT r.*,
               COALESCE(SUM(CASE WHEN s.undoneAt IS NULL THEN s.qty ELSE 0 END), 0) AS totalQty,
               COALESCE(SUM(CASE WHEN s.undoneAt IS NULL THEN s.qty - s.sent ELSE 0 END), 0) AS waitQty,
               COUNT(DISTINCT CASE WHEN s.undoneAt IS NULL THEN s.goodId END) AS positions,
               (SELECT COUNT(*) FROM receiving_emission e WHERE e.recId = r.id AND e.deletedAt IS NULL) AS emissionsCount
        FROM receiving r
        LEFT JOIN receiving_scan s ON s.recId = r.id
        WHERE r.acc = ?
        GROUP BY r.id
        ORDER BY CASE WHEN r.moveDocId IS NULL THEN 0 ELSE 1 END, r.updatedAt DESC
        LIMIT ?
      `).all(acc, limit);
      if (term) {
        rows = rows.filter((r) =>
          String(r.waybill || '').toLowerCase().includes(term)
          || String(r.name || '').toLowerCase().includes(term)
          || String(r.who || '').toLowerCase().includes(term)).slice(0, 100);
      }
      return json(res, 200, {
        sessions: rows.map((r) => ({
          ...r,
          moveApplicable: !!r.moveApplicable,
          moveUrl: r.moveDocId ? `https://online.moysklad.ru/app/#move/edit?id=${r.moveDocId}` : null,
        })),
      });
    }

    if (path === '/receiving/catalog' && req.method === 'GET') {
      const acc = q.get('acc') || '1';
      storeInfoOf(acc);
      const termRaw = String(q.get('q') ?? '').trim();
      const term = termRaw.toLowerCase();
      const waybill = String(q.get('waybill') ?? '').trim();
      const fresh = q.get('fresh') === '1';

      let { entry: cat } = ensureCatalogEntry(acc);
      if (fresh) {
        cat = await getCatalog(acc, true);
      } else if (!cat.full || Date.now() - cat.at >= CATALOG_TTL_MS) {
        const wp = warmCatalog(acc);
        if (termRaw.length >= 2) {
          // Пока полный каталог греется в фоне — мгновенный поиск напрямую в МС (~0.2 с).
          const live = await runMsAcc(acc, () =>
            ms(`/entity/assortment?limit=40&expand=product,product.country&search=${encodeURIComponent(termRaw)}`)).catch(() => null);
          for (const r of live?.rows ?? []) {
            if (r.meta?.type !== 'product' && r.meta?.type !== 'variant') continue;
            addGoodToCatalog(acc, extractGoodMeta(r));
          }
          cat = ensureCatalogEntry(acc).entry;
        } else {
          await Promise.race([wp, new Promise((r) => setTimeout(r, 400))]);
          cat = ensureCatalogEntry(acc).entry;
        }
      }

      const planSet = new Set();
      if (waybill) {
        const hit = waybillCache.get(`${acc}|${waybill}`)?.data;
        if (hit) for (const gid of hit.planByGood.keys()) planSet.add(gid);
      }
      const matches = [];
      for (const g of cat.list) {
        if (term) {
          const ok = g.name.toLowerCase().includes(term)
            || g.article.toLowerCase().includes(term)
            || g.barcodes.some((b) => b.includes(term));
          if (!ok) continue;
        } else if (planSet.size && !planSet.has(g.id)) {
          continue;
        }
        matches.push({ ...g, inPlan: planSet.has(g.id) });
      }
      matches.sort((a, b) => (a.inPlan === b.inPlan ? a.name.localeCompare(b.name, 'ru') : a.inPlan ? -1 : 1));
      return json(res, 200, { items: matches.slice(0, 60), totalCatalog: cat.list.length, warming: !cat.full });
    }

    if (path === '/receiving/label-pdf' && req.method === 'GET') {
      if (typeof msExportPdf !== 'function') fail('Экспорт печатных форм МС не настроен', 501);
      const acc = q.get('acc') || '1';
      const st = storeInfoOf(acc);
      const type = String(q.get('type') ?? 'variant').trim();
      if (type !== 'variant' && type !== 'product') fail('Нужен тип variant или product');
      const goodId = String(q.get('id') ?? '').trim();
      if (!/^[0-9a-f-]{8,64}$/i.test(goodId)) fail('Некорректный идентификатор товара');
      const kind = q.get('kind') === 'box' ? 'box' : 'item';
      const count = Math.min(50, Math.max(1, Number(q.get('count')) || 1));

      const meta = await loadPrintMeta(acc);
      const tpl = kind === 'box' ? meta.boxTpl : meta.itemTpl;
      if (!tpl) fail(`Шаблон «${kind === 'box' ? 'На коробку' : 'Этикетки'}» не найден в МойСкладе`, 404);
      if (!meta.priceType) fail('В МойСкладе не найден тип цены для печати этикетки', 400);

      const exportBody = {
        organization: msMeta(`organization/${st.ref.org}`),
        count,
        salePrice: { priceType: meta.priceType },
        template: { meta: tpl.meta },
        extension: 'pdf',
      };
      const pdfBuf = await runMsAcc(acc, () => msExportPdf(`/entity/${type}/${goodId}/export/`, exportBody));
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'content-disposition': `inline; filename="label-${kind}.pdf"`,
        'cache-control': 'no-store',
        'x-template-name': encodeURIComponent(tpl.name || kind),
      });
      return res.end(pdfBuf);
    }

    if (path === '/receiving' && req.method === 'GET') {
      const id = Number(q.get('id'));
      const fresh = q.get('fresh') === '1';
      if (!Number.isSafeInteger(id) || id <= 0) fail('Нужен номер приёмки');
      let rec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(id);
      if (!rec) fail('Приёмка не найдена', 404);
      const [msSync, sheetRec] = await Promise.all([
        syncSessionWithMs(db, rec),
        syncSessionWithSheet(db, rec, fresh),
      ]);
      rec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(id) ?? sheetRec ?? msSync.rec;
      const named = await checkWhoNamed(rec.acc);
      return json(res, 200, {
        ...(await buildSessionResponse(db, rec)),
        ...(msSync.moveDeleted && { moveDeleted: true }),
        ...(msSync.emissionsChanged && { emissionsChanged: true }),
        ...(!named && { unnamed: meName() }),
      });
    }

    if (path === '/receiving/open' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const acc = String(body.acc || '1');
      const st = storeInfoOf(acc);
      const waybill = String(body.waybill ?? '').trim();
      const name = String(body.name ?? '').trim() || defaultReceivingName(meName(), waybill);
      const targetSlot = body.targetSlot !== undefined ? String(body.targetSlot).trim() : st.ref.receiving.defaultSlot;
      const note = String(body.note ?? '').trim();
      const placesTotal = Math.max(0, Number(body.placesTotal) || 0);
      const priority = String(body.priority ?? '').trim();
      const sheetNote = String(body.sheetNote ?? '').trim();
      const sheetRowNum = Math.max(0, Number(body.rowNum) || 0);
      const sheetPlacesDone = body.placesDone !== undefined && body.placesDone !== null && body.placesDone !== ''
        ? Math.max(0, Number(body.placesDone) || 0) : null;
      const sheetStatus = String(body.sheetStatus ?? '').trim();
      const sheetWorkers = String(body.sheetWorkers ?? '').trim();
      const now = Date.now();

      // Запускаем прогрев RAM-кэша каталога неблокирующе (ждём до 300 мс — на моке/быстром МС успеет целиком, на большом не держит UI).
      await Promise.race([warmCatalog(acc), new Promise((r) => setTimeout(r, 300))]);
      const named = await checkWhoNamed(acc);

      const info = db.prepare(`
        INSERT INTO receiving (
          acc, waybill, name, targetSlot, note, placesTotal, priority, sheetNote,
          sheetRowNum, sheetPlacesDone, sheetStatus, sheetWorkers,
          status, login, who, createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)
      `).run(
        acc, waybill, name, targetSlot, note, placesTotal, priority, sheetNote,
        sheetRowNum, sheetPlacesDone, sheetStatus, sheetWorkers,
        me.login, meName(), now, now,
      );
      const recId = Number(info.lastInsertRowid);

      // Если вебхук записи в таблицу подключён и есть накладная — тихо ставим «Приступили к разбору» (только если строка ещё пустая).
      if (waybill && sheetWriteEnabled()) {
        try {
          const started = await Promise.race([
            callSheetWebhook({
              action: 'start',
              requestId: `receiving:start:${recId}`,
              waybill,
              rowNum: sheetRowNum,
              worker: shortWorkerName(meName()),
            }),
            new Promise((r) => setTimeout(() => r(null), 2000)),
          ]);
          if (started?.ok) {
            db.prepare(`
              UPDATE receiving
              SET sheetRowNum = COALESCE(NULLIF(?, 0), sheetRowNum),
                  placesTotal = CASE WHEN ? > 0 THEN ? ELSE placesTotal END,
                  sheetPlacesDone = COALESCE(?, sheetPlacesDone),
                  sheetStatus = COALESCE(NULLIF(?, ''), sheetStatus),
                  sheetWorkers = COALESCE(NULLIF(?, ''), sheetWorkers)
              WHERE id = ?
            `).run(
              Number(started.rowNum) || 0,
              Number(started.placesTotal) || 0, Number(started.placesTotal) || 0,
              started.placesDone !== undefined && started.placesDone !== null ? Number(started.placesDone) : null,
              String(started.status ?? '').trim(),
              String(started.workers ?? '').trim(),
              recId,
            );
            sheetCache.at = 0;
          }
        } catch {}
      }

      const rec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(recId);
      return json(res, 200, { ...(await buildSessionResponse(db, rec)), ...(!named && { unnamed: meName() }) });
    }

    if (path === '/receiving/meta' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const id = Number(body.id);
      const rec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(id);
      if (!rec) fail('Приёмка не найдена', 404);
      const name = body.name !== undefined ? (String(body.name).trim() || rec.name) : rec.name;
      const targetSlot = body.targetSlot !== undefined ? String(body.targetSlot).trim() : rec.targetSlot;
      const note = body.note !== undefined ? String(body.note).trim() : rec.note;
      const waybill = body.waybill !== undefined ? String(body.waybill).trim() : rec.waybill;
      db.prepare('UPDATE receiving SET name = ?, targetSlot = ?, note = ?, waybill = ?, updatedAt = ? WHERE id = ?')
        .run(name, targetSlot, note, waybill, Date.now(), rec.id);
      const updated = db.prepare('SELECT * FROM receiving WHERE id = ?').get(rec.id);
      let noteWarning = '';
      let noteSynced = false;
      if (updated.moveDocId && note !== String(rec.note ?? '').trim()) {
        noteWarning = await syncMoveDescription(db, updated, { prevNote: rec.note ?? '' });
        noteSynced = !noteWarning;
      }
      return json(res, 200, {
        ...(await buildSessionResponse(db, updated)),
        ...(noteSynced && { noteSynced: true }),
        ...(noteWarning && { noteWarning }),
      });
    }

    if (path === '/receiving/scan' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const id = Number(body.id);
      const rec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(id);
      if (!rec) fail('Приёмка не найдена', 404);
      const qty = body.qty === undefined ? 1 : Number(body.qty);
      if (!Number.isSafeInteger(qty) || qty <= 0 || qty > 10000) fail('Нужно целое количество от 1 до 10000');
      const defect = body.defect ? 1 : 0;
      const chzDone = body.chzDone ? 1 : 0;
      const manual = body.manual ? 1 : 0;

      let good;
      let codeRaw = '';
      if (body.goodId) {
        const { entry: cat } = ensureCatalogEntry(rec.acc);
        good = cat.byId.get(String(body.goodId));
        if (!good) {
          // Фолбэк: подтянуть карточку по ID из активного МС.
          const r = await runMsAcc(rec.acc, () =>
            ms(`/entity/assortment?limit=2&expand=product,product.country&filter=id=${encodeURIComponent(String(body.goodId))}`));
          if (r?.rows?.[0]) {
            good = extractGoodMeta(r.rows[0]);
            addGoodToCatalog(rec.acc, good);
          }
        }
        if (!good) fail('Товар не найден в справочнике этого склада', 404);
        codeRaw = good.barcode || good.id;
      } else {
        const resolved = await resolveBarcodeForAcc(rec.acc, body.code);
        good = resolved.good;
        codeRaw = resolved.raw;
      }

      const now = Date.now();
      const info = db.prepare(`
        INSERT INTO receiving_scan (
          recId, goodId, goodType, sku, article, name, marked, boxQty, composition, country, brand,
          price, buyPrice, qty, sent, defect, chzDone, manual, codeRaw, login, who, at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        rec.id, good.id, good.type, good.barcode || '', good.article || '', good.name,
        good.marked ? 1 : 0, good.boxQty || 0, good.composition || '', good.country || '', good.brand || '',
        good.price || 0, good.buyPrice || 0, qty, defect, chzDone, manual || (body.goodId ? 1 : 0),
        codeRaw, me.login, meName(), now,
      );
      db.prepare('UPDATE receiving SET updatedAt = ? WHERE id = ?').run(now, rec.id);
      const freshRec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(rec.id);
      const state = await buildSessionResponse(db, freshRec);
      const lastItem = state.items.find((it) => it.goodId === good.id && it.defect === !!defect) ?? null;
      return json(res, 200, {
        ...state,
        scanId: Number(info.lastInsertRowid),
        last: lastItem,
      });
    }

    if (path === '/receiving/qty' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const id = Number(body.id);
      const rec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(id);
      if (!rec) fail('Приёмка не найдена', 404);
      const goodId = String(body.goodId ?? '').trim();
      const defect = body.defect ? 1 : 0;
      if (!goodId) fail('Нужен товар');

      const active = db.prepare(`
        SELECT * FROM receiving_scan
        WHERE recId = ? AND goodId = ? AND defect = ? AND undoneAt IS NULL
        ORDER BY at DESC, id DESC
      `).all(rec.id, goodId, defect);
      if (!active.length) fail('Позиция не найдена в приёмке', 404);

      const now = Date.now();
      if (body.chzDone !== undefined) {
        const val = body.chzDone ? 1 : 0;
        db.prepare('UPDATE receiving_scan SET chzDone = ? WHERE recId = ? AND goodId = ? AND defect = ? AND undoneAt IS NULL')
          .run(val, rec.id, goodId, defect);
      }

      if (body.setQty !== undefined || body.delta !== undefined) {
        const curQty = active.reduce((s, r) => s + r.qty, 0);
        const curSent = active.reduce((s, r) => s + r.sent, 0);
        const targetQty = body.setQty !== undefined ? Number(body.setQty) : curQty + Number(body.delta);
        if (!Number.isSafeInteger(targetQty) || targetQty < 0 || targetQty > 50000) fail('Некорректное количество');
        if (targetQty < curSent) fail(`Нельзя уменьшить ниже уже отправленного в МС (${curSent} шт.)`, 409);

        const diff = targetQty - curQty;
        if (diff > 0) {
          const refRow = active[0];
          const chzVal = body.chzDone !== undefined ? (body.chzDone ? 1 : 0) : refRow.chzDone;
          db.prepare(`
            INSERT INTO receiving_scan (
              recId, goodId, goodType, sku, article, name, marked, boxQty, composition, country, brand,
              price, buyPrice, qty, sent, defect, chzDone, manual, codeRaw, login, who, at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1, 'qty', ?, ?, ?)
          `).run(
            rec.id, refRow.goodId, refRow.goodType, refRow.sku, refRow.article, refRow.name,
            refRow.marked, refRow.boxQty, refRow.composition, refRow.country, refRow.brand,
            refRow.price, refRow.buyPrice, diff, defect, chzVal, me.login, meName(), now,
          );
        } else if (diff < 0) {
          let needDrop = -diff;
          for (const row of active) {
            if (needDrop <= 0) break;
            const avail = row.qty - row.sent;
            if (avail <= 0) continue;
            if (avail <= needDrop) {
              if (row.sent === 0) db.prepare('UPDATE receiving_scan SET undoneAt = ? WHERE id = ?').run(now, row.id);
              else db.prepare('UPDATE receiving_scan SET qty = sent WHERE id = ?').run(row.id);
              needDrop -= avail;
            } else {
              db.prepare('UPDATE receiving_scan SET qty = qty - ? WHERE id = ?').run(needDrop, row.id);
              needDrop = 0;
            }
          }
        }
      }

      db.prepare('UPDATE receiving SET updatedAt = ? WHERE id = ?').run(now, rec.id);
      const freshRec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(rec.id);
      const state = await buildSessionResponse(db, freshRec);
      const lastItem = state.items.find((it) => it.goodId === goodId && it.defect === !!defect) ?? null;
      return json(res, 200, { ...state, last: lastItem });
    }

    if (path === '/receiving/undo' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const id = Number(body.id);
      const rec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(id);
      if (!rec) fail('Приёмка не найдена', 404);
      const row = body.scanId
        ? db.prepare('SELECT * FROM receiving_scan WHERE id = ? AND recId = ? AND undoneAt IS NULL').get(Number(body.scanId), rec.id)
        : db.prepare('SELECT * FROM receiving_scan WHERE recId = ? AND undoneAt IS NULL AND sent = 0 ORDER BY at DESC, id DESC LIMIT 1').get(rec.id);
      if (!row) fail('Нет неотправленных сканов для отмены', 404);
      if (row.sent > 0) fail('Этот скан уже уехал в черновик МС — поправь в МойСкладе', 409);
      if (row.login !== me.login && !isLead(role)) fail('Чужой скан может снять только старший', 403);
      const now = Date.now();
      db.prepare('UPDATE receiving_scan SET undoneAt = ? WHERE id = ?').run(now, row.id);
      db.prepare('UPDATE receiving SET updatedAt = ? WHERE id = ?').run(now, rec.id);
      const freshRec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(rec.id);
      return json(res, 200, { ...(await buildSessionResponse(db, freshRec)), undone: { id: row.id, name: row.name, qty: row.qty } });
    }

    if (path === '/receiving/move' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const id = Number(body.id);
      const rec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(id);
      if (!rec) fail('Приёмка не найдена', 404);
      const st = storeInfoOf(rec.acc);
      const ref = st.ref;

      const whoRes = await docWhoFor(rec.acc, 'move', meName());
      if (whoRes.required && !whoRes.attr) {
        fail(`Имени «${meName()}» нет в справочнике «Сотрудник создания» склада «${st.accName}»`, 400);
      }

      const unsent = db.prepare(`
        SELECT * FROM receiving_scan
        WHERE recId = ? AND undoneAt IS NULL AND qty > sent
        ORDER BY id ASC
      `).all(rec.id);

      if (!unsent.length) {
        if (rec.moveDocId) {
          const noteWarning = rec.note ? await syncMoveDescription(db, rec, { prevNote: rec.note }) : '';
          return json(res, 200, {
            alreadySent: true,
            docId: rec.moveDocId,
            docName: rec.moveDocName,
            url: `https://online.moysklad.ru/app/#move/edit?id=${rec.moveDocId}`,
            ...(noteWarning && { noteWarning }),
            ...(await buildSessionResponse(db, rec)),
          });
        }
        fail('Нет отсканированных позиций для отправки в черновик', 400);
      }

      // Ячейки назначения (обычная и для брака)
      const slots = await storeSlots(ref.store, rec.acc);
      const findSlotId = (slotName) => {
        if (!slotName) return null;
        const found = slots.find((s) => slotKey(s.name) === slotKey(slotName));
        return found?.id ?? null;
      };
      const normalSlotId = rec.targetSlot ? findSlotId(rec.targetSlot) : null;
      if (rec.targetSlot && !normalSlotId) {
        fail(`Ячейки «${rec.targetSlot}» нет на складе «${st.accName}»`, 400);
      }
      const defectSlotId = findSlotId(ref.receiving.defectSlot) ?? normalSlotId;

      // Группируем неуехавшие сканы по (goodId, defect)
      const grouped = new Map();
      for (const s of unsent) {
        const key = `${s.goodId}:${s.defect ? 1 : 0}`;
        const add = s.qty - s.sent;
        const cur = grouped.get(key) ?? {
          goodId: s.goodId,
          goodType: s.goodType,
          price: Number(s.price) || 0,
          defect: !!s.defect,
          quantity: 0,
        };
        cur.quantity += add;
        grouped.set(key, cur);
      }

      const positions = [...grouped.values()].map((g) => {
        const slotId = g.defect ? defectSlotId : normalSlotId;
        return {
          quantity: g.quantity,
          price: g.price,
          assortment: msMeta(`${g.goodType}/${g.goodId}`),
          ...(slotId && { targetSlot: msMeta(`store/${ref.store}/slots/${slotId}`) }),
        };
      });

      const ver = Math.max(1, Number(rec.moveVersion) || 1);
      const extCode = rec.moveExternalCode || (ver > 1 ? `receiving:move:${rec.id}:v${ver}` : `receiving:move:${rec.id}`);
      const createIntent = ver > 1 ? `receiving:move:${rec.id}:create:v${ver}` : `receiving:move:${rec.id}:create`;
      const scanIds = unsent.map((s) => s.id);
      const batchHash = createHash('sha256').update(JSON.stringify(unsent.map((s) => [s.id, s.qty, s.sent]))).digest('hex').slice(0, 12);

      const wasExistingMove = Boolean(rec.moveDocId);
      let docId = rec.moveDocId;
      let docName = rec.moveDocName || rec.name;
      const existingEmUrls = db.prepare('SELECT docId FROM receiving_emission WHERE recId = ? AND deletedAt IS NULL ORDER BY seq ASC')
        .all(rec.id).map((e) => `https://online.moysklad.ru/app/#emissionorder/edit?id=${e.docId}`);

      await runMsAcc(rec.acc, async () => {
        if (!docId) {
          const attributes = [
            ...(whoRes.attr ? [whoRes.attr] : []),
            {
              meta: {
                href: `https://api.moysklad.ru/api/remap/1.2/entity/move/metadata/attributes/${ref.receiving.moveReceivingAttr}`,
                type: 'attributemetadata',
                mediaType: 'application/json',
              },
              id: ref.receiving.moveReceivingAttr,
              value: true,
            },
            ...(rec.waybill ? [{
              meta: {
                href: `https://api.moysklad.ru/api/remap/1.2/entity/move/metadata/attributes/${ref.receiving.moveWaybillAttr}`,
                type: 'attributemetadata',
                mediaType: 'application/json',
              },
              id: ref.receiving.moveWaybillAttr,
              value: rec.waybill,
            }] : []),
          ];
          const desc = appendEmissionLinks(rec.note, existingEmUrls);
          const moveBody = {
            name: rec.name,
            moment: msTime(Date.now()),
            applicable: false, // Строго черновик!
            organization: msMeta(`organization/${ref.orgLoss}`),
            sourceStore: msMeta(`store/${ref.receiving.ordersStore}`),
            targetStore: msMeta(`store/${ref.store}`),
            ...(desc && { description: desc }),
            externalCode: extCode,
            attributes,
            positions,
          };
          const created = await withWarehouseWriteIntent(createIntent, () => ms('/entity/move', moveBody));
          docId = created.id;
          docName = created.name || rec.name;
        } else {
          try {
            const curMove = await ms(`/entity/move/${docId}`);
            if (!curMove?.id || curMove.deleted) {
              resetDeletedMove(db, rec);
              fail('Прежний черновик был удалён в МойСкладе — нажми ещё раз, чтобы создать новый', 409, { moveDeleted: true });
            }
            if (curMove.applicable) {
              db.prepare('UPDATE receiving SET moveApplicable = 1 WHERE id = ?').run(rec.id);
              fail(`Перемещение «${curMove.name || docName}» уже проведено в МойСкладе — дозапись заблокирована. Поправь документ в МС вручную или сними проведение.`, 409, { moveApplicable: true });
            }
            db.prepare('UPDATE receiving SET moveApplicable = 0 WHERE id = ?').run(rec.id);
            await withWarehouseWriteIntent(`receiving:move:${rec.id}:append:v${ver}:${batchHash}`, () =>
              ms(`/entity/move/${docId}/positions`, positions));
          } catch (e) {
            if (isMsNotFoundError(e)) {
              resetDeletedMove(db, rec);
              fail('Прежний черновик был удалён в МойСкладе — нажми ещё раз, чтобы создать новый', 409, { moveDeleted: true });
            }
            throw e;
          }
        }
      });

      const now = Date.now();
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`
          UPDATE receiving
          SET moveDocId = ?, moveDocName = ?, moveExternalCode = ?, moveSentAt = ?, updatedAt = ?
          WHERE id = ?
        `).run(docId, docName, extCode, now, now, rec.id);
        const upd = db.prepare('UPDATE receiving_scan SET sent = qty WHERE id = ?');
        for (const sid of scanIds) upd.run(sid);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }

      if (rec.waybill) waybillCache.delete(`${rec.acc}|${rec.waybill}`);
      const freshRec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(rec.id);
      const noteWarning = wasExistingMove && freshRec.note
        ? await syncMoveDescription(db, freshRec, { prevNote: freshRec.note })
        : '';
      return json(res, 200, {
        docId,
        docName,
        addedPositions: positions.length,
        addedQty: positions.reduce((s, p) => s + p.quantity, 0),
        url: `https://online.moysklad.ru/app/#move/edit?id=${docId}`,
        ...(noteWarning && { noteWarning }),
        ...(await buildSessionResponse(db, freshRec)),
      });
    }

    if (path === '/receiving/diffs' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const acc = String(body.acc || '1');
      const waybill = String(body.waybill ?? '').trim();
      if (!waybill) fail('Нужен номер накладной');
      const st = storeInfoOf(acc);
      const ref = st.ref;

      // Не даём оформить расхождения, пока есть неотправленные сканы в «Потоке» по этой накладной.
      const { map: localUnsent } = localUnsentForWaybill(db, acc, waybill);
      if (localUnsent.size && !body.allowUnsent) {
        fail('По этой накладной есть неотправленные сканы — сначала сохрани черновик перемещения', 409);
      }

      const data = await loadWaybillData(acc, waybill, true);
      const recon = buildWaybillReconciliation({
        planByGood: data.planByGood,
        msMovesByGood: data.msMovesByGood,
        localUnsentByGood: new Map(),
        zakazyStock: data.zakazyStock,
        metaByGood: data.metaByGood,
      });

      const lossRows = recon.rows.filter((r) => r.delta < 0);
      const enterRows = recon.rows.filter((r) => r.delta > 0);
      if (!lossRows.length && !enterRows.length) {
        return json(res, 200, { created: [], message: 'Расхождений по накладной нет — всё сошлось до штуки' });
      }

      const created = [];
      const ddmm = new Date().toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: '2-digit' });

      if (lossRows.length) {
        const whoLoss = await docWhoFor(acc, 'loss', meName());
        if (whoLoss.required && !whoLoss.attr) {
          fail(`Имени «${meName()}» нет в справочнике списаний склада «${st.accName}»`, 400);
        }
        const positions = lossRows.map((r) => ({
          quantity: -r.delta,
          price: r.buyPrice || 0,
          assortment: msMeta(`${r.goodType}/${r.goodId}`),
        }));
        const sig = createHash('sha256').update(JSON.stringify(lossRows.map((r) => [r.goodId, -r.delta]))).digest('hex').slice(0, 10);
        const lossDel = db.prepare("SELECT COUNT(*) AS n FROM receiving_diff WHERE acc = ? AND waybill = ? AND kind = 'loss' AND deletedAt IS NOT NULL").get(acc, waybill).n;
        const extCode = lossDel > 0 ? `receiving:loss:${acc}:${waybill}:${sig}:v${lossDel + 1}` : `receiving:loss:${acc}:${waybill}:${sig}`;
        const docName = `${ddmm} расхождение ${waybill} (недостача)`;
        const lossBody = {
          name: docName,
          moment: msTime(Date.now()),
          applicable: false, // Строго черновик!
          organization: msMeta(`organization/${ref.orgLoss}`),
          store: msMeta(`store/${ref.receiving.ordersStore}`),
          project: msMeta(`project/${ref.receiving.projectDiff}`),
          description: `Недостача по накладной ${waybill} (сформировано в Потоке, ${meName()})`,
          externalCode: extCode,
          ...(whoLoss.attr && { attributes: [whoLoss.attr] }),
          positions,
        };
        const doc = await runMsAcc(acc, () =>
          withWarehouseWriteIntent(extCode, () => ms('/entity/loss', lossBody)));
        const totalQty = positions.reduce((s, p) => s + p.quantity, 0);
        if (!db.prepare('SELECT 1 FROM receiving_diff WHERE acc = ? AND waybill = ? AND externalCode = ?').get(acc, waybill, extCode)) {
          db.prepare(`
            INSERT INTO receiving_diff (acc, waybill, kind, docId, docName, externalCode, positionsCount, totalQty, login, who, at)
            VALUES (?, ?, 'loss', ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(acc, waybill, doc.id, doc.name || docName, extCode, positions.length, totalQty, me.login, meName(), Date.now());
        }
        created.push({
          kind: 'loss',
          id: doc.id,
          name: doc.name || docName,
          positions: positions.length,
          qty: totalQty,
          url: `https://online.moysklad.ru/app/#loss/edit?id=${doc.id}`,
        });
      }

      if (enterRows.length) {
        const whoEnter = await docWhoFor(acc, 'enter', meName());
        if (whoEnter.required && !whoEnter.attr) {
          fail(`Имени «${meName()}» нет в справочнике оприходований склада «${st.accName}»`, 400);
        }
        const positions = enterRows.map((r) => ({
          quantity: r.delta,
          price: r.buyPrice || 0,
          assortment: msMeta(`${r.goodType}/${r.goodId}`),
        }));
        const sig = createHash('sha256').update(JSON.stringify(enterRows.map((r) => [r.goodId, r.delta]))).digest('hex').slice(0, 10);
        const enterDel = db.prepare("SELECT COUNT(*) AS n FROM receiving_diff WHERE acc = ? AND waybill = ? AND kind = 'enter' AND deletedAt IS NOT NULL").get(acc, waybill).n;
        const extCode = enterDel > 0 ? `receiving:enter:${acc}:${waybill}:${sig}:v${enterDel + 1}` : `receiving:enter:${acc}:${waybill}:${sig}`;
        const docName = `${ddmm} расхождение ${waybill} (излишек)`;
        const enterBody = {
          name: docName,
          moment: msTime(Date.now()),
          applicable: false, // Строго черновик!
          organization: msMeta(`organization/${ref.orgLoss}`),
          store: msMeta(`store/${ref.receiving.ordersStore}`),
          project: msMeta(`project/${ref.receiving.projectDiff}`),
          description: `Излишек по накладной ${waybill} (сформировано в Потоке, ${meName()})`,
          externalCode: extCode,
          ...(whoEnter.attr && { attributes: [whoEnter.attr] }),
          positions,
        };
        const doc = await runMsAcc(acc, () =>
          withWarehouseWriteIntent(extCode, () => ms('/entity/enter', enterBody)));
        const totalQty = positions.reduce((s, p) => s + p.quantity, 0);
        if (!db.prepare('SELECT 1 FROM receiving_diff WHERE acc = ? AND waybill = ? AND externalCode = ?').get(acc, waybill, extCode)) {
          db.prepare(`
            INSERT INTO receiving_diff (acc, waybill, kind, docId, docName, externalCode, positionsCount, totalQty, login, who, at)
            VALUES (?, ?, 'enter', ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(acc, waybill, doc.id, doc.name || docName, extCode, positions.length, totalQty, me.login, meName(), Date.now());
        }
        created.push({
          kind: 'enter',
          id: doc.id,
          name: doc.name || docName,
          positions: positions.length,
          qty: totalQty,
          url: `https://online.moysklad.ru/app/#enter/edit?id=${doc.id}`,
        });
      }

      return json(res, 200, { created });
    }

    if (path === '/receiving/sheet-place' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const id = Number(body.id);
      const rec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(id);
      if (!rec) fail('Приёмка не найдена', 404);
      const waybill = String(body.waybill ?? rec.waybill ?? '').trim();
      if (!waybill) fail('У этой приёмки не указан номер накладной — заполни его в шапке');
      const delta = body.delta === undefined ? 1 : Number(body.delta);
      if (!Number.isSafeInteger(delta) || delta < 1 || delta > 20) fail('Нужно целое число мест от 1 до 20');
      if (sheetPlaceInflight.has(rec.id)) fail('Отметка в Google Таблице уже выполняется — подожди секунду', 409);

      sheetPlaceInflight.add(rec.id);
      try {
        const nextSeq = (Number(rec.sheetPlacesMarked) || 0) + 1;
        const requestId = `receiving:place:${rec.id}:${nextSeq}`;
        const sheetRes = await callSheetWebhook({
          action: 'place',
          requestId,
          waybill,
          rowNum: Number(rec.sheetRowNum) || 0,
          delta,
          worker: shortWorkerName(meName()),
        });
        const now = Date.now();
        const placesTotal = Number(sheetRes.placesTotal) > 0 ? Number(sheetRes.placesTotal) : (Number(rec.placesTotal) || 0);
        const placesDone = Number(sheetRes.placesDone);
        const status = String(sheetRes.status ?? '').trim() || computeSheetStatus(placesDone, placesTotal);
        const workers = String(sheetRes.workers ?? '').trim();
        const rowNum = Number(sheetRes.rowNum) || Number(rec.sheetRowNum) || 0;

        db.prepare(`
          UPDATE receiving
          SET waybill = ?,
              sheetRowNum = ?,
              placesTotal = ?,
              sheetPlacesMarked = sheetPlacesMarked + ?,
              sheetPlacesDone = ?,
              sheetStatus = ?,
              sheetWorkers = ?,
              sheetMarkedAt = ?,
              updatedAt = ?
          WHERE id = ?
        `).run(waybill, rowNum, placesTotal, delta, Number.isFinite(placesDone) ? placesDone : null, status, workers, now, now, rec.id);
        // Фиксируем фактического исполнителя отметки места, а не только автора тюка.
        db.prepare(`
          INSERT INTO receiving_place_log (recId, delta, login, who, at)
          VALUES (?, ?, ?, ?, ?)
        `).run(rec.id, delta, me?.login ?? '', meName(), now);

        sheetCache.at = 0;
        const freshRec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(rec.id);
        return json(res, 200, {
          ...(await buildSessionResponse(db, freshRec)),
          sheet: {
            rowNum,
            waybill,
            placesTotal,
            placesDone: Number.isFinite(placesDone) ? placesDone : null,
            status,
            workers,
            duplicate: !!sheetRes.duplicate,
          },
        });
      } finally {
        sheetPlaceInflight.delete(rec.id);
      }
    }

    if (path === '/receiving/delete' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const id = Number(body.id);
      const rec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(id);
      if (!rec) fail('Приёмка не найдена', 404);
      const { rec: synced } = await syncSessionWithMs(db, rec);
      if (synced.moveDocId) {
        fail('Сначала удали черновик перемещения в МойСкладе, затем удали тюк', 409);
      }
      const liveEm = db.prepare('SELECT COUNT(*) AS n FROM receiving_emission WHERE recId = ? AND deletedAt IS NULL').get(rec.id).n;
      if (liveEm > 0) {
        fail('Сначала удали заказы ЧЗ этого тюка в МойСкладе, затем удали тюк', 409);
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM receiving_scan WHERE recId = ?').run(rec.id);
        db.prepare('DELETE FROM receiving_emission WHERE recId = ?').run(rec.id);
        db.prepare('DELETE FROM receiving WHERE id = ?').run(rec.id);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return json(res, 200, { ok: true, deletedId: rec.id });
    }

    if (path === '/receiving/emission' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const id = Number(body.id);
      let rec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(id);
      if (!rec) fail('Приёмка не найдена', 404);
      if (emissionInflight.has(rec.id)) fail('Заказы ЧЗ уже создаются — подожди пару секунд', 409);

      emissionInflight.add(rec.id);
      try {
        const synced = await syncSessionWithMs(db, rec);
        rec = synced.rec;
        const st = storeInfoOf(rec.acc);
        const ref = st.ref;

        const scans = db.prepare('SELECT * FROM receiving_scan WHERE recId = ? ORDER BY at DESC, id DESC').all(rec.id);
        const { items } = summarizeReceivingScans(scans);
        const activeEm = db.prepare('SELECT * FROM receiving_emission WHERE recId = ? AND deletedAt IS NULL ORDER BY seq ASC').all(rec.id);

        const isExtra = Array.isArray(body.items);
        const addToSession = isExtra && !!body.addToSession;
        let pending;
        const resolvedGoods = new Map();

        if (isExtra) {
          if (!body.items.length || body.items.length > 100) fail('Укажи от 1 до 100 позиций для дозаказа ЧЗ');
          const reqQty = new Map();
          for (const row of body.items) {
            const gid = String(row?.goodId ?? '').trim();
            const qty = Number(row?.qty);
            if (!gid) fail('Не указан товар для дозаказа ЧЗ');
            if (!Number.isSafeInteger(qty) || qty <= 0 || qty > 10000) fail('Нужно целое количество от 1 до 10000');
            reqQty.set(gid, (reqQty.get(gid) || 0) + qty);
          }
          const { entry: cat } = ensureCatalogEntry(rec.acc);
          const scanByGood = new Map();
          for (const s of scans) if (!scanByGood.has(s.goodId)) scanByGood.set(s.goodId, s);
          pending = [];
          for (const [gid, qty] of reqQty.entries()) {
            let g = cat.byId.get(gid);
            if (!g) {
              const s = scanByGood.get(gid);
              if (s) {
                g = {
                  id: s.goodId, type: s.goodType || 'variant', barcode: s.sku || '', article: s.article || '',
                  name: s.name, marked: !!s.marked, boxQty: s.boxQty || 0, composition: s.composition || '',
                  country: s.country || '', brand: s.brand || '', price: s.price || 0, buyPrice: s.buyPrice || 0,
                };
              }
            }
            if (!g) {
              const r = await runMsAcc(rec.acc, () =>
                ms(`/entity/assortment?limit=2&expand=product,product.country&filter=id=${encodeURIComponent(gid)}`));
              if (r?.rows?.[0]) {
                g = extractGoodMeta(r.rows[0]);
                addGoodToCatalog(rec.acc, g);
              }
            }
            if (!g) fail('Товар не найден в справочнике этого склада', 404);
            if (!g.marked) fail(`Товар «${g.name}» не подлежит маркировке ЧЗ`, 400);
            resolvedGoods.set(gid, g);
            pending.push({ goodId: g.id, goodType: g.type || 'variant', name: g.name, sku: g.barcode || '', qty });
          }
          pending.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
        } else {
          pending = computeEmissionPending(items, activeEm);
          if (!pending.length) {
            return json(res, 200, {
              alreadyOrdered: true,
              created: [],
              message: 'Нет маркированных позиций для заказа ЧЗ',
              ...(await buildSessionResponse(db, rec)),
            });
          }
        }

        const chunks = chunkEmissionItems(pending, EMISSION_MAX_POSITIONS);
        let nextSeq = (db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM receiving_emission WHERE recId = ?').get(rec.id).m || 0) + 1;
        let nextExtraNum = isExtra
          ? (db.prepare('SELECT COUNT(*) AS c FROM receiving_emission WHERE recId = ? AND extra = 1').get(rec.id).c || 0) + 1
          : 0;
        const created = [];
        const createdUrls = [];

        for (const chunk of chunks) {
          const seq = nextSeq++;
          const docName = isExtra ? `${rec.name} - доп ${nextExtraNum++}` : `${rec.name} - ${seq}`;
          const extCode = `receiving:em:${rec.id}:${seq}`;
          const emBody = {
            name: docName,
            moment: msTime(Date.now()),
            externalCode: extCode,
            emissionType: 'LOCAL',
            trackingType: 'LP_CLOTHES',
            organization: msMeta(`organization/${ref.org}`),
            positions: chunk.map((g) => ({
              assortment: msMeta(`${g.goodType}/${g.goodId}`),
              quantity: g.qty,
            })),
          };
          const doc = await runMsAcc(rec.acc, () =>
            withWarehouseWriteIntent(extCode, () => ms('/entity/emissionorder', emBody)));
          const now = Date.now();
          const totalQty = chunk.reduce((s, g) => s + g.qty, 0);
          db.exec('BEGIN IMMEDIATE');
          try {
            db.prepare(`
              INSERT INTO receiving_emission (
                recId, acc, seq, docId, docName, externalCode, documentState, printedFully,
                positionsCount, totalQty, itemsJson, login, who, createdAt, updatedAt, extra
              ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              rec.id, rec.acc, seq, doc.id, doc.name || docName, extCode,
              String(doc.documentState ?? '').trim(), chunk.length, totalQty,
              JSON.stringify(chunk.map((g) => ({ goodId: g.goodId, name: g.name, qty: g.qty }))),
              me.login, meName(), now, now, isExtra ? 1 : 0,
            );
            if (addToSession) {
              const insScan = db.prepare(`
                INSERT INTO receiving_scan (
                  recId, goodId, goodType, sku, article, name, marked, boxQty, composition, country, brand,
                  price, buyPrice, qty, sent, defect, chzDone, manual, codeRaw, login, who, at
                ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 1, 'extra-chz', ?, ?, ?)
              `);
              for (const row of chunk) {
                const g = resolvedGoods.get(row.goodId);
                if (!g) continue;
                insScan.run(
                  rec.id, g.id, g.type || 'variant', g.barcode || '', g.article || '', g.name,
                  g.boxQty || 0, g.composition || '', g.country || '', g.brand || '',
                  g.price || 0, g.buyPrice || 0, row.qty, me.login, meName(), now,
                );
              }
              db.prepare('UPDATE receiving SET updatedAt = ? WHERE id = ?').run(now, rec.id);
            }
            db.exec('COMMIT');
          } catch (e) {
            db.exec('ROLLBACK');
            throw e;
          }
          const url = `https://online.moysklad.ru/app/#emissionorder/edit?id=${doc.id}`;
          createdUrls.push(url);
          created.push({
            seq,
            extra: isExtra,
            docId: doc.id,
            docName: doc.name || docName,
            documentState: String(doc.documentState ?? '').trim(),
            positionsCount: chunk.length,
            totalQty,
            url,
          });
        }

        // Дописываем комментарий и ссылки на созданные заказы ЧЗ в описание перемещения, если оно уже есть в МС.
        let linkWarning = '';
        if (rec.moveDocId && (createdUrls.length || rec.note)) {
          linkWarning = await syncMoveDescription(db, rec, {
            prevNote: rec.note ?? '',
            extraUrls: createdUrls,
            what: 'комментарий и ссылки ЧЗ',
          });
          if (linkWarning) linkWarning = `Заказы ЧЗ созданы, но ${linkWarning.toLowerCase()}`;
        }

        const freshRec = db.prepare('SELECT * FROM receiving WHERE id = ?').get(rec.id);
        return json(res, 200, {
          created,
          extra: isExtra,
          addedToSession: addToSession,
          ...(linkWarning && { linkWarning }),
          ...(await buildSessionResponse(db, freshRec)),
        });
      } finally {
        emissionInflight.delete(rec.id);
      }
    }

    return json(res, 404, { error: 'нет такой ручки приёмки' });
  }

  return {
    handle,
    clearCaches() {
      sheetCache = { at: 0, url: '', csv: '', inflight: null };
      catalogCache.clear();
      waybillCache.clear();
      printMetaCache.clear();
    },
  };
}
