// Раздел «Возвраты» (адаптивный: телефон + ПК).
// Подразделы: mp («Маркетплейсы + сайт» — активен), amb («АМБ»), office («Офис»).
// Фото хранятся файлами в DATA_DIR/returns/ (не BLOB в fbs.db, чтобы deploy/backup.py не упирался в 120 с).
// Все записи в МойСклад идут строго через warehouse-runtime.mjs (enter/move черновиками applicable: false).
import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream, existsSync, mkdirSync, readFileSync,
  statfsSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';

export const RETURNS_SECTIONS = Object.freeze([
  { id: 'mp', name: 'Маркетплейсы + сайт', ready: true },
  { id: 'amb', name: 'АМБ', ready: false },
  { id: 'office', name: 'Офис', ready: false },
]);

export const RETURNS_SOURCES = Object.freeze([
  { id: 'wb', name: 'Wildberries', short: 'WB' },
  { id: 'oz', name: 'Ozon', short: 'Ozon' },
  { id: 'site', name: 'Сайт', short: 'Сайт' },
]);

export const RETURNS_PHOTO_BODY_MAX = Math.round(1.5 * 1024 * 1024); // 1.5 МБ (ниже лимита Caddy 2MB)
const PHOTO_RAW_MAX = Math.round(1.2 * 1024 * 1024);
const THUMB_RAW_MAX = 150 * 1024;
const DISK_FREE_MIN_RATIO = 0.10; // Стоп раньше healthcheck (5%), чтобы не уронить closed-fbs
const EMISSION_MAX_POSITIONS = 10;
const DRIVE_TICK_MS = 30_000;
const CLEANUP_INTERVAL_MS = 6 * 3600_000;
const DEFAULT_KEEP_LOCAL_DAYS = 14;
const BACKOFF_MS = [10_000, 30_000, 120_000, 600_000, 1_800_000];
const GOOD_CACHE_TTL_MS = 5 * 60_000;

const mskDayFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' });
const mskTimeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const mskDateTimeFmt = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function fail(message, status = 400, extra = {}) {
  throw Object.assign(new Error(message), { status, ...extra });
}

export function dayKeyMsk(ms = Date.now()) {
  return mskDayFmt.format(new Date(Number(ms) || Date.now()));
}

export function monthKeyMsk(day) {
  // Формат ММ-ГГГГ по договорённости (например, «12-2026»).
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(String(day ?? ''));
  return m ? `${m[2]}-${m[1]}` : '';
}

export function sanitizeFolderPart(raw, maxLen = 40) {
  return String(raw ?? '')
    .replace(/[\r\n\t/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
    .replace(/[. ]+$/, '');
}

export function buildDriveFolderSegments(item, session) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(session?.day ?? ''))
    ? session.day
    : dayKeyMsk(item.createdAt);
  const month = monthKeyMsk(day) || monthKeyMsk(dayKeyMsk());
  // Структура папок: Возвраты / ММ-ГГГГ / ГГГГ-ММ-ДД / <ШК> /
  const card = sanitizeFolderPart(item.barcode || item.article || item.cis?.slice(-10) || `item-${item.id}`, 48)
    || `item-${item.id}`;
  return { month, day, card, pathKey: `${month}/${day}`, cardPathKey: `${month}/${day}/${card}` };
}

export function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

function decodeBase64Payload(raw, maxBytes, label) {
  if (typeof raw !== 'string' || !raw.trim()) fail(`Пустой файл (${label})`, 400);
  const cleaned = raw.trim().replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
    fail(`Некорректные данные изображения (${label})`, 400);
  }
  const approx = Math.floor((cleaned.length * 3) / 4);
  if (approx > maxBytes + 32) fail(`Файл ${label} слишком большой`, 413);
  const buf = Buffer.from(cleaned, 'base64');
  if (!buf.length) fail(`Пустой файл (${label})`, 400);
  if (buf.length > maxBytes) fail(`Файл ${label} превышает лимит (${Math.round(maxBytes / 1024)} КБ)`, 413);
  return buf;
}

export function normalizeReturnScan(rawInput, { fromRuLayout, stripChz, gtinOf, readableKi }) {
  const original = String(rawInput ?? '').replace(/^[\r\n\t ]+|[\r\n\t ]+$/g, '');
  if (!original) fail('Пустой скан', 400);

  // Сохраняем \u001d (GS) при исправлении русской раскладки HID-сканера.
  const tryChz = (val) => {
    const clean = val.replace(/^[\x1d\x00-\x08\x0b\x0c\x0e-\x1c]+/, '');
    if (!/^01\d{14}21/.test(clean)) return null;
    const cis = stripChz(clean);
    const gtin = gtinOf(cis);
    if (!gtin || cis.length !== 31 || !readableKi(cis)) return null;
    return { kind: 'chz', rawCode: clean, cis, gtin, lookupCode: gtin };
  };

  const direct = tryChz(original);
  if (direct) return direct;

  if (typeof fromRuLayout === 'function') {
    const mapped = original.split('\u001d').map((part) => fromRuLayout(part)).join('\u001d');
    const fixed = tryChz(mapped);
    if (fixed) return fixed;
  }

  const trimmed = (typeof fromRuLayout === 'function' ? fromRuLayout(original) : original)
    .replace(/[\r\n\t\x00-\x1f]/g, '')
    .trim();
  if (!trimmed) fail('Пустой скан', 400);
  return { kind: 'barcode', rawCode: trimmed, cis: null, gtin: null, lookupCode: trimmed };
}

function extractGoodMeta(r) {
  const type = r.meta?.type === 'product' ? 'product' : 'variant';
  const tracking = r.product?.trackingType ?? r.trackingType;
  const marked = Boolean(tracking && tracking !== 'NOT_TRACKED');
  const buyPrice = Number(r.buyPrice?.value ?? r.product?.buyPrice?.value ?? 0) || 0;
  const barcodes = [];
  for (const b of r.barcodes ?? []) {
    for (const v of Object.values(b ?? {})) {
      const s = String(v ?? '').trim();
      if (s && !barcodes.includes(s)) barcodes.push(s);
    }
  }
  // Бренд берём из доп. поля «Бренд» (как в приёмке), фоллбэк — верхняя группа pathName.
  const attrs = [...(r.attributes ?? []), ...(r.product?.attributes ?? [])];
  const brandAttr = attrs.find((a) => /^бренд$/i.test(String(a?.name ?? '').trim()));
  const brandVal = brandAttr?.value && typeof brandAttr.value === 'object'
    ? String(brandAttr.value.name ?? '').trim()
    : String(brandAttr?.value ?? '').trim();
  const pathRoot = String(r.product?.pathName ?? r.pathName ?? '').split('/')[0].trim();
  return {
    id: r.id,
    type,
    name: String(r.name ?? '').trim() || r.id,
    brand: brandVal || pathRoot,
    article: String(r.article ?? r.product?.article ?? '').trim(),
    code: String(r.code ?? r.product?.code ?? '').trim(),
    barcode: barcodes[0] ?? '',
    barcodes,
    marked,
    buyPrice,
  };
}

function safeJsonArray(raw) {
  try {
    const v = JSON.parse(raw || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function initReturns(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS return_category (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL DEFAULT 'any',
      name TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT '#64748b',
      sortOrder INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS return_session (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      section TEXT NOT NULL DEFAULT 'mp',
      source TEXT NOT NULL DEFAULT 'wb',
      acc TEXT NOT NULL,
      day TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      note TEXT NOT NULL DEFAULT '',
      login TEXT NOT NULL,
      who TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      deletedAt INTEGER
    );
    CREATE INDEX IF NOT EXISTS return_session_sec_day ON return_session (section, day DESC, id DESC);
    CREATE INDEX IF NOT EXISTS return_session_acc ON return_session (acc, deletedAt);

    CREATE TABLE IF NOT EXISTS return_item (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sessionId INTEGER NOT NULL,
      rawCode TEXT NOT NULL,
      cis TEXT,
      barcode TEXT NOT NULL DEFAULT '',
      hasChz INTEGER NOT NULL DEFAULT 0,
      chzDamaged INTEGER NOT NULL DEFAULT 0,
      marked INTEGER NOT NULL DEFAULT 0,
      goodId TEXT NOT NULL,
      goodType TEXT NOT NULL DEFAULT 'variant',
      itemName TEXT NOT NULL,
      brand TEXT NOT NULL DEFAULT '',
      article TEXT NOT NULL DEFAULT '',
      buyPrice INTEGER NOT NULL DEFAULT 0,
      verdict TEXT NOT NULL DEFAULT 'pending',
      categoryId INTEGER,
      categoryName TEXT NOT NULL DEFAULT '',
      comment TEXT NOT NULL DEFAULT '',
      inspectedAt INTEGER,
      inspectedBy TEXT,
      inspectedWho TEXT,
      enrolledAt INTEGER,
      enrolledBy TEXT,
      enrolledWho TEXT,
      driveFolderId TEXT,
      driveFolderUrl TEXT,
      createdAt INTEGER NOT NULL,
      login TEXT NOT NULL,
      who TEXT NOT NULL,
      deletedAt INTEGER
    );
    CREATE INDEX IF NOT EXISTS return_item_session ON return_item (sessionId, deletedAt, id);
    CREATE UNIQUE INDEX IF NOT EXISTS return_item_cis_active ON return_item (cis) WHERE cis IS NOT NULL AND deletedAt IS NULL;
    CREATE INDEX IF NOT EXISTS return_item_created ON return_item (createdAt, deletedAt);
    CREATE INDEX IF NOT EXISTS return_item_inspected ON return_item (inspectedAt, deletedAt);

    CREATE TABLE IF NOT EXISTS return_doc (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sessionId INTEGER NOT NULL,
      acc TEXT NOT NULL,
      kind TEXT NOT NULL,
      seq INTEGER NOT NULL,
      docId TEXT NOT NULL,
      docName TEXT NOT NULL,
      externalCode TEXT NOT NULL,
      documentState TEXT NOT NULL DEFAULT '',
      printedFully INTEGER NOT NULL DEFAULT 0,
      itemsCount INTEGER NOT NULL DEFAULT 0,
      itemIdsJson TEXT NOT NULL DEFAULT '[]',
      login TEXT NOT NULL,
      who TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      deletedAt INTEGER
    );
    CREATE INDEX IF NOT EXISTS return_doc_session ON return_doc (sessionId, kind, deletedAt, seq);
    CREATE INDEX IF NOT EXISTS return_doc_created ON return_doc (createdAt, deletedAt);

    CREATE TABLE IF NOT EXISTS return_photo (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      itemId INTEGER NOT NULL,
      sessionId INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL DEFAULT 'extra',
      fileName TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      idempotencyKey TEXT,
      relPath TEXT NOT NULL,
      thumbPath TEXT,
      localRemovedAt INTEGER,
      driveStatus TEXT NOT NULL DEFAULT 'local_only',
      driveFileId TEXT,
      driveFileUrl TEXT,
      driveAttempts INTEGER NOT NULL DEFAULT 0,
      driveNextAt INTEGER NOT NULL DEFAULT 0,
      driveError TEXT NOT NULL DEFAULT '',
      uploadedAt INTEGER,
      createdAt INTEGER NOT NULL,
      login TEXT NOT NULL,
      who TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS return_photo_item ON return_photo (itemId, seq, id);
    CREATE INDEX IF NOT EXISTS return_photo_session ON return_photo (sessionId, id);
    CREATE INDEX IF NOT EXISTS return_photo_queue ON return_photo (driveStatus, driveNextAt, id);
    CREATE UNIQUE INDEX IF NOT EXISTS return_photo_idem ON return_photo (idempotencyKey) WHERE idempotencyKey IS NOT NULL;
    CREATE INDEX IF NOT EXISTS return_photo_created ON return_photo (createdAt);

    CREATE TABLE IF NOT EXISTS return_drive_folder (
      pathKey TEXT PRIMARY KEY,
      folderId TEXT NOT NULL,
      updatedAt INTEGER NOT NULL
    );
  `);

  // Безопасная миграция существующих БД (добавляем brand и role без пересоздания таблиц).
  const itemCols = new Set(db.prepare('PRAGMA table_info(return_item)').all().map((c) => c.name));
  if (!itemCols.has('brand')) db.exec("ALTER TABLE return_item ADD COLUMN brand TEXT NOT NULL DEFAULT ''");
  const photoCols = new Set(db.prepare('PRAGMA table_info(return_photo)').all().map((c) => c.name));
  if (!photoCols.has('role')) db.exec("ALTER TABLE return_photo ADD COLUMN role TEXT NOT NULL DEFAULT 'extra'");
}

export function msDocUrl(kind, docId) {
  if (!docId) return '';
  if (kind === 'enter') return `https://online.moysklad.ru/app/#enter/edit?id=${docId}`;
  if (kind === 'move_defect' || kind === 'move_markdown') return `https://online.moysklad.ru/app/#move/edit?id=${docId}`;
  if (kind === 'emission') return `https://online.moysklad.ru/app/#emissionorder/edit?id=${docId}`;
  return '';
}

function checkDiskSpace(dataDir) {
  try {
    const st = statfsSync(dataDir);
    if (st.blocks > 0 && (st.bfree / st.blocks) < DISK_FREE_MIN_RATIO) {
      fail('На диске сервера меньше 10% свободного места — загрузка фото приостановлена', 507);
    }
  } catch (e) {
    if (e.status === 507) throw e;
  }
}

function buildInfoTxt(item, session, accName) {
  const srcName = RETURNS_SOURCES.find((s) => s.id === session.source)?.name || session.source;
  const verdictName = item.verdict === 'defect' ? 'Брак' : item.verdict === 'markdown' ? 'Уценка' : item.verdict;
  return [
    `Возврат #${item.id} (партия #${session.id}: ${session.name})`,
    `Дата (МСК): ${mskDateTimeFmt.format(new Date(item.createdAt)).replace(',', '')}`,
    `Кабинет: ${accName || session.acc}`,
    `Источник: ${srcName}`,
    `Товар: ${item.itemName}`,
    item.brand ? `Бренд: ${item.brand}` : null,
    item.article ? `Артикул: ${item.article}` : null,
    item.barcode ? `ШК: ${item.barcode}` : null,
    item.cis ? `ЧЗ (CIS): ${item.cis}` : 'ЧЗ: нет / повреждён',
    `Вердикт: ${verdictName}`,
    item.categoryName ? `Примечание / причина: ${item.categoryName}` : null,
    (item.comment && item.comment !== item.categoryName) ? `Комментарий: ${item.comment}` : null,
    `Принял: ${item.who}`,
    item.inspectedWho ? `Осмотрел: ${item.inspectedWho}` : null,
  ].filter(Boolean).join('\n') + '\n';
}

export function createReturnsController(deps) {
  const {
    getDb, getDataDir, ms, msRef, msStores, runMsAcc, docWhoFor, storeSlots, msMeta, msTime,
    withWarehouseWriteIntent, meName, isLead, barcodeFilter, fromRuLayout, stripChz,
    gtinOf, readableKi, slotKey, readBody, json,
    postDriveWebhook = async (url, payload) => {
      // Apps Script Web App отвечает 302 → GET на script.googleusercontent.com с JSON.
      const r = await fetch(url, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(45_000),
      });
      const text = await r.text();
      let data = null;
      try { data = JSON.parse(text); } catch {}
      if (!r.ok) throw new Error(data?.error || `Apps Script ответил HTTP ${r.status}`);
      if (!data || typeof data !== 'object') {
        throw new Error('Apps Script вернул не JSON (проверь доступ Web App: «Все» и запуск от своего имени)');
      }
      if (!data.ok) throw new Error(data.error || 'Apps Script отклонил загрузку фото');
      return data;
    },
    checkDisk = checkDiskSpace,
    nowFn = () => Date.now(),
  } = deps;

  const goodCache = new Map(); // `${profile}|${code}` -> { at, good }
  const docInflight = new Set(); // `${sessionId}:${kind}`
  let workerTimer = null;
  let workerBusy = false;
  let workerPendingKick = false;
  let lastCleanupAt = 0;

  const driveWebhookUrl = () => String(process.env.RETURNS_DRIVE_WEBHOOK_URL ?? '').trim();
  const driveWebhookToken = () => String(process.env.RETURNS_DRIVE_WEBHOOK_TOKEN ?? '').trim();
  const driveEnabled = () => Boolean(driveWebhookUrl());
  const keepLocalDays = () => {
    const n = Number(process.env.RETURNS_KEEP_LOCAL_DAYS);
    return Number.isFinite(n) && n >= 0 ? Math.min(365, Math.floor(n)) : DEFAULT_KEEP_LOCAL_DAYS;
  };
  const returnsRoot = () => resolve(getDataDir(), 'returns');

  function safeLocalFile(relPath) {
    if (!relPath || typeof relPath !== 'string') return null;
    const root = returnsRoot();
    const full = resolve(root, relPath);
    if (!full.startsWith(root + sep)) return null;
    return full;
  }

  function removeFileQuiet(relPath) {
    const full = safeLocalFile(relPath);
    if (!full) return;
    try { if (existsSync(full)) unlinkSync(full); } catch {}
  }

  function normalizeAcc(raw) {
    const s = String(raw ?? '').trim();
    return s === 'oz' ? '2' : s;
  }

  function storeInfoOf(acc) {
    const id = normalizeAcc(acc);
    const st = msStores().find((s) => s.acc === id);
    const ref = msRef(id);
    if (!st || !ref?.returns) fail(`Склад «${id}» не настроен для возвратов`, 400);
    return { acc: st.acc, accName: st.accName || `Кабинет ${id}`, store: ref.store, ref };
  }

  function collectCoveredIds(docs, kind) {
    const set = new Set();
    for (const d of docs) {
      if (d.deletedAt || d.kind !== kind) continue;
      for (const id of safeJsonArray(d.itemIdsJson)) set.add(Number(id));
    }
    return set;
  }

  function formatDoc(d) {
    return {
      id: d.id,
      kind: d.kind,
      seq: d.seq,
      docId: d.docId,
      docName: d.docName,
      externalCode: d.externalCode,
      documentState: d.documentState || '',
      printedFully: !!d.printedFully,
      itemsCount: Number(d.itemsCount) || 0,
      itemIds: safeJsonArray(d.itemIdsJson).map(Number),
      url: msDocUrl(d.kind, d.docId),
      who: d.who,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    };
  }

  function formatPhoto(p) {
    return {
      id: p.id,
      itemId: p.itemId,
      seq: p.seq,
      role: p.role || 'extra',
      fileName: p.fileName,
      mime: p.mime,
      size: Number(p.size) || 0,
      hasLocal: !p.localRemovedAt,
      hasThumb: Boolean(p.thumbPath),
      url: p.localRemovedAt ? (p.driveFileUrl || '') : `/returns/photo?id=${p.id}`,
      thumbUrl: p.thumbPath ? `/returns/photo?id=${p.id}&thumb=1` : `/returns/photo?id=${p.id}`,
      driveStatus: p.driveStatus,
      driveFileId: p.driveFileId || null,
      driveFileUrl: p.driveFileUrl || null,
      driveError: p.driveError || '',
      driveAttempts: Number(p.driveAttempts) || 0,
      uploadedAt: p.uploadedAt || null,
      createdAt: p.createdAt,
      who: p.who,
      login: p.login,
    };
  }

  async function syncSessionDocs(db, session) {
    const docs = db.prepare('SELECT * FROM return_doc WHERE sessionId = ? AND deletedAt IS NULL ORDER BY id ASC').all(session.id);
    if (!docs.length) return;
    const now = nowFn();
    for (const d of docs) {
      const entity = d.kind === 'enter' ? 'enter'
        : (d.kind === 'move_defect' || d.kind === 'move_markdown') ? 'move'
          : d.kind === 'emission' ? 'emissionorder' : null;
      if (!entity) continue;
      try {
        const remote = await runMsAcc(d.acc, () => ms(`/entity/${entity}/${d.docId}`));
        if (!remote?.id || remote.deleted) {
          db.prepare('UPDATE return_doc SET deletedAt = ?, updatedAt = ? WHERE id = ?').run(now, now, d.id);
          continue;
        }
        if (entity === 'emissionorder') {
          const nextState = String(remote.documentState ?? '').trim();
          let printedFully = Number(d.printedFully) || 0;
          if (nextState === 'SUZ_COMPLETED' && !printedFully) {
            try {
              const posRes = await runMsAcc(d.acc, () => ms(`/entity/emissionorder/${d.docId}/positions?limit=20`));
              const rows = posRes?.rows ?? [];
              if (rows.length && rows.every((p) => p.status === 'EMISSION_PRINTED_FULLY')) printedFully = 1;
            } catch {}
          }
          if (nextState !== d.documentState || printedFully !== (Number(d.printedFully) || 0)) {
            db.prepare('UPDATE return_doc SET documentState = ?, printedFully = ?, updatedAt = ? WHERE id = ?')
              .run(nextState, printedFully, now, d.id);
          }
        }
      } catch (e) {
        if (e.status === 404) {
          db.prepare('UPDATE return_doc SET deletedAt = ?, updatedAt = ? WHERE id = ?').run(now, now, d.id);
        }
      }
    }
  }

  function buildSessionState(db, session) {
    const docs = db.prepare('SELECT * FROM return_doc WHERE sessionId = ? AND deletedAt IS NULL ORDER BY kind ASC, seq ASC, id ASC').all(session.id);
    const itemsRaw = db.prepare('SELECT * FROM return_item WHERE sessionId = ? AND deletedAt IS NULL ORDER BY id DESC').all(session.id);
    const photosRaw = db.prepare('SELECT * FROM return_photo WHERE sessionId = ? ORDER BY seq ASC, id ASC').all(session.id);

    const photosByItem = new Map();
    let photosPending = 0;
    let photosError = 0;
    let photosUploaded = 0;
    for (const p of photosRaw) {
      const fp = formatPhoto(p);
      if (!photosByItem.has(p.itemId)) photosByItem.set(p.itemId, []);
      photosByItem.get(p.itemId).push(fp);
      if (p.driveStatus === 'pending' || p.driveStatus === 'uploading') photosPending++;
      else if (p.driveStatus === 'error') photosError++;
      else if (p.driveStatus === 'uploaded') photosUploaded++;
    }

    const enteredIds = collectCoveredIds(docs, 'enter');
    const defectMovedIds = collectCoveredIds(docs, 'move_defect');
    const markdownMovedIds = collectCoveredIds(docs, 'move_markdown');
    const emissionIds = collectCoveredIds(docs, 'emission');

    const counts = {
      total: itemsRaw.length,
      chz: 0,
      noChz: 0,
      chzDamaged: 0,
      unentered: 0,
      entered: 0,
      pending: 0,
      ok: 0,
      defect: 0,
      markdown: 0,
      enrollReady: 0,
      enrollDone: 0,
      emissionPending: 0,
      defectPending: 0,
      defectNeedPhoto: 0,
      markdownPending: 0,
      markdownNeedPhoto: 0,
      photosTotal: photosRaw.length,
      photosPending,
      photosError,
      photosUploaded,
    };

    const items = itemsRaw.map((it) => {
      const photos = photosByItem.get(it.id) ?? [];
      const entered = enteredIds.has(it.id);
      const movedDefect = defectMovedIds.has(it.id);
      const movedMarkdown = markdownMovedIds.has(it.id);
      const emissionOrdered = emissionIds.has(it.id);
      const hasChz = !!it.hasChz;
      const marked = !!it.marked;
      const chzDamaged = !!it.chzDamaged;
      const hasMainPhoto = photos.some((p) => p.role === 'main');
      const hasDetailPhoto = photos.some((p) => p.role === 'detail');
      const photosReady = hasMainPhoto && hasDetailPhoto;

      if (hasChz) counts.chz++; else counts.noChz++;
      if (chzDamaged) counts.chzDamaged++;
      if (entered) counts.entered++; else counts.unentered++;
      if (it.verdict === 'pending') counts.pending++;
      else if (it.verdict === 'ok') counts.ok++;
      else if (it.verdict === 'defect') counts.defect++;
      else if (it.verdict === 'markdown') counts.markdown++;

      if (it.verdict === 'ok' && hasChz) {
        if (it.enrolledAt) counts.enrollDone++; else counts.enrollReady++;
      }
      if (it.verdict === 'ok' && marked && !hasChz && !emissionOrdered) {
        counts.emissionPending++;
      }
      if (it.verdict === 'defect' && !movedDefect) {
        if (!photosReady) counts.defectNeedPhoto++;
        else if (entered) counts.defectPending++;
      }
      if (it.verdict === 'markdown' && !movedMarkdown) {
        if (!photosReady) counts.markdownNeedPhoto++;
        else if (entered) counts.markdownPending++;
      }

      return {
        id: it.id,
        sessionId: it.sessionId,
        rawCode: it.rawCode,
        cis: it.cis || null,
        barcode: it.barcode,
        hasChz,
        chzDamaged,
        marked,
        goodId: it.goodId,
        goodType: it.goodType,
        itemName: it.itemName,
        brand: it.brand || '',
        article: it.article,
        buyPrice: Number(it.buyPrice) || 0,
        verdict: it.verdict,
        categoryId: it.categoryId || null,
        categoryName: it.categoryName || '',
        comment: it.comment || '',
        inspectedAt: it.inspectedAt || null,
        inspectedWho: it.inspectedWho || '',
        enrolledAt: it.enrolledAt || null,
        enrolledWho: it.enrolledWho || '',
        driveFolderId: it.driveFolderId || null,
        driveFolderUrl: it.driveFolderUrl || null,
        createdAt: it.createdAt,
        who: it.who,
        login: it.login,
        entered,
        movedDefect,
        movedMarkdown,
        emissionOrdered,
        lockedForDelete: entered || movedDefect || movedMarkdown || emissionOrdered,
        lockedForVerdict: movedDefect || movedMarkdown || emissionOrdered,
        hasMainPhoto,
        hasDetailPhoto,
        photosReady,
        photos,
      };
    });

    const accName = msStores().find((s) => s.acc === session.acc)?.accName || session.acc;
    const ipName = session.acc === '1' ? 'ИП Альфа' : session.acc === '2' ? 'ИП Бета' : accName;
    const srcInfo = RETURNS_SOURCES.find((s) => s.id === session.source);
    return {
      session: {
        id: session.id,
        section: session.section,
        source: session.source,
        sourceName: srcInfo?.name || session.source,
        sourceShort: srcInfo?.short || session.source,
        acc: session.acc,
        accName,
        ipName,
        day: session.day,
        name: session.name,
        status: session.status,
        note: session.note || '',
        who: session.who,
        login: session.login,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      },
      counts,
      items,
      docs: docs.map(formatDoc),
      driveEnabled: driveEnabled(),
    };
  }

  function barcodeQueryFor(code) {
    const terms = new Set(String(barcodeFilter(code) || '').split(';').filter(Boolean));
    if (/^0\d{13}$/.test(code)) terms.add(`barcode=${code.slice(1)}`);
    if (/^00\d{12}$/.test(code)) terms.add(`barcode=${code.slice(2)}`);
    return [...terms].join(';') || `barcode=${code}`;
  }

  async function findGoodByBarcode(acc, lookupCode) {
    const st = storeInfoOf(acc);
    const cacheKey = `${st.ref.profile || acc}|${lookupCode}`;
    const cached = goodCache.get(cacheKey);
    if (cached && nowFn() - cached.at < GOOD_CACHE_TTL_MS) return cached.good;

    const filter = barcodeQueryFor(lookupCode);
    const found = await runMsAcc(acc, () =>
      ms(`/entity/assortment?limit=5&expand=product&filter=${encodeURIComponent(filter)}`));
    const rows = (found?.rows ?? []).filter((r) => r.meta?.type === 'product' || r.meta?.type === 'variant');
    if (rows.length > 1) {
      fail('Код относится к нескольким товарам — выбери нужный через поиск', 409, { conflict: true, code: lookupCode });
    }
    if (rows.length === 1) {
      const good = extractGoodMeta(rows[0]);
      if (goodCache.size > 2000) goodCache.clear();
      goodCache.set(cacheKey, { at: nowFn(), good });
      return good;
    }

    // Проверяем второй склад, чтобы предупредить о неверно выбранном кабинете.
    for (const other of msStores()) {
      if (other.acc === acc || !msRef(other.acc)?.returns) continue;
      const otherRes = await runMsAcc(other.acc, () =>
        ms(`/entity/assortment?limit=2&expand=product&filter=${encodeURIComponent(filter)}`)).catch(() => null);
      const hit = (otherRes?.rows ?? []).find((r) => r.meta?.type === 'product' || r.meta?.type === 'variant');
      if (hit) {
        fail(
          `Товар «${hit.name}» найден на складе «${other.accName}», а открыта партия «${st.accName}»`,
          409,
          { wrongStore: other.acc, wrongStoreName: other.accName, foundName: hit.name },
        );
      }
    }
    fail(`Товар по коду «${lookupCode}» не найден в МойСкладе`, 404, { notFound: true, code: lookupCode });
  }

  function findOriginHint(db, cis) {
    if (!cis) return null;
    try {
      const m = db.prepare('SELECT src, orderId, supply, who, at FROM mark WHERE ki = ? LIMIT 1').get(cis);
      if (m) {
        return { source: 'mark', src: m.src, orderId: m.orderId, supply: m.supply, who: m.who, at: m.at };
      }
    } catch {}
    try {
      const o = db.prepare('SELECT acc, posting, batchId FROM oz_batch_code WHERE ki = ? LIMIT 1').get(cis);
      if (o) {
        return { source: 'oz_batch_code', src: 'oz', acc: o.acc, posting: o.posting };
      }
    } catch {}
    return null;
  }

  async function requireSlotId(acc, storeId, storeLabel, wantedName) {
    const slots = await storeSlots(storeId, acc);
    const found = slots.find((s) => slotKey(s.name) === slotKey(wantedName));
    if (!found?.id) {
      fail(`На складе «${storeLabel}» нет ячейки «${wantedName}» — создай её в МойСкладе`, 409);
    }
    return found.id;
  }

  async function withDocLock(sessionId, kind, fn) {
    const key = `${sessionId}:${kind}`;
    if (docInflight.has(key)) fail('Документ уже формируется — подожди пару секунд', 409);
    docInflight.add(key);
    try { return await fn(); } finally { docInflight.delete(key); }
  }

  function nextDocSeq(db, sessionId, kind) {
    return (db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM return_doc WHERE sessionId = ? AND kind = ?')
      .get(sessionId, kind).m || 0) + 1;
  }

  function ddmmOf(day) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? ''));
    return m ? `${m[3]}.${m[2]}` : dayKeyMsk().slice(5).split('-').reverse().join('.');
  }

  function runCleanup(db) {
    const now = nowFn();
    const days = keepLocalDays();
    const cutoff = now - days * 86_400_000;
    const rows = db.prepare(`
      SELECT id, relPath
      FROM return_photo
      WHERE driveStatus = 'uploaded' AND driveFileId IS NOT NULL AND localRemovedAt IS NULL AND uploadedAt <= ?
      LIMIT 200
    `).all(cutoff);
    let removed = 0;
    for (const r of rows) {
      removeFileQuiet(r.relPath);
      db.prepare('UPDATE return_photo SET localRemovedAt = ? WHERE id = ?').run(now, r.id);
      removed++;
    }
    lastCleanupAt = now;
    return removed;
  }

  async function processOneDrivePhoto(db) {
    if (!driveEnabled()) return false;
    const now = nowFn();
    const photo = db.prepare(`
      SELECT * FROM return_photo
      WHERE (driveStatus = 'pending' AND driveNextAt <= ?)
         OR (driveStatus = 'uploading' AND driveNextAt <= ?)
      ORDER BY driveNextAt ASC, id ASC
      LIMIT 1
    `).get(now, now - 120_000);
    if (!photo) return false;

    db.prepare("UPDATE return_photo SET driveStatus = 'uploading', driveNextAt = ? WHERE id = ?").run(now, photo.id);

    try {
      if (photo.localRemovedAt) throw new Error('Локальный оригинал уже удалён');
      const full = safeLocalFile(photo.relPath);
      if (!full || !existsSync(full)) throw new Error('Локальный файл фото не найден на диске');

      const item = db.prepare('SELECT * FROM return_item WHERE id = ?').get(photo.itemId);
      const session = db.prepare('SELECT * FROM return_session WHERE id = ?').get(photo.sessionId);
      if (!item || !session || item.deletedAt || session.deletedAt) {
        db.prepare("UPDATE return_photo SET driveStatus = 'local_only', driveError = 'Карточка удалена' WHERE id = ?").run(photo.id);
        return true;
      }

      const buf = readFileSync(full);
      const segs = buildDriveFolderSegments(item, session);
      const cachedMonth = db.prepare('SELECT folderId FROM return_drive_folder WHERE pathKey = ?').get(segs.month);
      const cachedDay = db.prepare('SELECT folderId FROM return_drive_folder WHERE pathKey = ?').get(segs.pathKey);
      const cachedCard = db.prepare('SELECT folderId FROM return_drive_folder WHERE pathKey = ?').get(segs.cardPathKey);
      const accName = msStores().find((s) => s.acc === session.acc)?.accName || session.acc;
      const includeInfo = !item.driveFolderId;

      const payload = {
        ...(driveWebhookToken() && { token: driveWebhookToken() }),
        requestId: `ret:${session.id}:i:${item.id}:p:${photo.id}`,
        fileName: photo.fileName,
        mimeType: photo.mime,
        size: buf.length,
        data: buf.toString('base64'),
        monthFolder: segs.month,
        dayFolder: segs.day,
        cardFolder: segs.card,
        monthFolderId: cachedMonth?.folderId || '',
        dayFolderId: cachedDay?.folderId || '',
        cardFolderId: item.driveFolderId || cachedCard?.folderId || '',
        ...(includeInfo && { infoFileName: `info_id${item.id}.txt`, infoText: buildInfoTxt(item, session, accName) }),
      };

      const reply = await postDriveWebhook(driveWebhookUrl(), payload);
      const doneAt = nowFn();
      const upsertFolder = db.prepare(`
        INSERT INTO return_drive_folder (pathKey, folderId, updatedAt) VALUES (?, ?, ?)
        ON CONFLICT(pathKey) DO UPDATE SET folderId = excluded.folderId, updatedAt = excluded.updatedAt
      `);
      if (reply.monthFolderId) upsertFolder.run(segs.month, String(reply.monthFolderId), doneAt);
      if (reply.dayFolderId) upsertFolder.run(segs.pathKey, String(reply.dayFolderId), doneAt);
      if (reply.cardFolderId) {
        upsertFolder.run(segs.cardPathKey, String(reply.cardFolderId), doneAt);
        db.prepare('UPDATE return_item SET driveFolderId = ?, driveFolderUrl = ? WHERE id = ?')
          .run(String(reply.cardFolderId), String(reply.cardFolderUrl || ''), item.id);
      }

      db.prepare(`
        UPDATE return_photo
        SET driveStatus = 'uploaded', driveFileId = ?, driveFileUrl = ?, driveError = '', uploadedAt = ?, driveNextAt = 0
        WHERE id = ?
      `).run(String(reply.fileId || ''), String(reply.fileUrl || ''), doneAt, photo.id);
      return true;
    } catch (err) {
      const attempts = (Number(photo.driveAttempts) || 0) + 1;
      const msg = String(err?.message || err || 'Ошибка выгрузки').slice(0, 300);
      const terminal = attempts >= BACKOFF_MS.length;
      const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
      db.prepare(`
        UPDATE return_photo
        SET driveStatus = ?, driveAttempts = ?, driveNextAt = ?, driveError = ?
        WHERE id = ?
      `).run(terminal ? 'error' : 'pending', attempts, nowFn() + delay, msg, photo.id);
      return false;
    }
  }

  async function drainDriveQueue() {
    if (workerBusy) { workerPendingKick = true; return; }
    workerBusy = true;
    try {
      const db = await getDb();
      if (nowFn() - lastCleanupAt >= CLEANUP_INTERVAL_MS) {
        try { runCleanup(db); } catch {}
      }
      if (!driveEnabled()) return;
      for (let i = 0; i < 20; i++) {
        const progressed = await processOneDrivePhoto(db);
        if (!progressed) break;
      }
    } catch (e) {
      console.error(`returns drive worker: ${e.message}`);
    } finally {
      workerBusy = false;
      if (workerPendingKick && workerTimer) {
        workerPendingKick = false;
        setImmediate(() => { drainDriveQueue().catch(() => {}); });
      }
    }
  }

  function kickDriveWorker() {
    if (!driveEnabled()) return;
    setImmediate(() => { drainDriveQueue().catch(() => {}); });
  }

  function startWorker() {
    if (workerTimer) return true;
    workerTimer = setInterval(() => { drainDriveQueue().catch(() => {}); }, DRIVE_TICK_MS);
    workerTimer.unref();
    kickDriveWorker();
    return true;
  }

  function stopWorker() {
    if (workerTimer) clearInterval(workerTimer);
    workerTimer = null;
    workerPendingKick = false;
  }

  function loadSessionOr404(db, idRaw) {
    const id = Number(idRaw);
    if (!Number.isInteger(id) || id <= 0) fail('Неверный номер партии', 400);
    const session = db.prepare('SELECT * FROM return_session WHERE id = ? AND deletedAt IS NULL').get(id);
    if (!session) fail('Партия возврата не найдена', 404);
    return session;
  }

  async function handle(req, res, path, q, me, role) {
    const db = await getDb();

    if (path === '/returns/meta' && req.method === 'GET') {
      const stores = msStores()
        .filter((s) => msRef(s.acc)?.returns)
        .map((s) => ({ acc: s.acc, name: s.accName }));
      return json(res, 200, {
        sections: RETURNS_SECTIONS,
        sources: RETURNS_SOURCES,
        stores,
        driveEnabled: driveEnabled(),
        keepLocalDays: keepLocalDays(),
        maxPhotoBytes: PHOTO_RAW_MAX,
      });
    }

    if (path === '/returns/list' && req.method === 'GET') {
      const section = String(q.get('section') || 'mp').trim();
      const acc = q.get('acc') ? normalizeAcc(q.get('acc')) : '';
      const status = String(q.get('status') || '').trim();
      const search = String(q.get('q') || '').trim().toLowerCase();
      const limit = Math.max(1, Math.min(200, Number(q.get('limit')) || 80));

      const where = ['deletedAt IS NULL'];
      const params = [];
      if (section && section !== 'all') { where.push('section = ?'); params.push(section); }
      if (acc) { where.push('acc = ?'); params.push(acc); }
      if (status === 'open' || status === 'closed') { where.push('status = ?'); params.push(status); }
      params.push(limit);

      const rows = db.prepare(`SELECT * FROM return_session WHERE ${where.join(' AND ')} ORDER BY day DESC, id DESC LIMIT ?`).all(...params);
      const storesMap = new Map(msStores().map((s) => [s.acc, s.accName]));
      const out = [];
      for (const s of rows) {
        if (search && !`${s.name} ${s.note} ${s.who} ${s.day}`.toLowerCase().includes(search)) continue;
        const st = db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN verdict = 'ok' THEN 1 ELSE 0 END) AS ok,
            SUM(CASE WHEN verdict = 'defect' THEN 1 ELSE 0 END) AS defect,
            SUM(CASE WHEN verdict = 'markdown' THEN 1 ELSE 0 END) AS markdown,
            SUM(CASE WHEN verdict = 'pending' THEN 1 ELSE 0 END) AS pending
          FROM return_item WHERE sessionId = ? AND deletedAt IS NULL
        `).get(s.id);
        const ph = db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN driveStatus IN ('pending','uploading') THEN 1 ELSE 0 END) AS pending,
            SUM(CASE WHEN driveStatus = 'error' THEN 1 ELSE 0 END) AS err
          FROM return_photo WHERE sessionId = ?
        `).get(s.id);
        const docsCnt = db.prepare('SELECT COUNT(*) AS n FROM return_doc WHERE sessionId = ? AND deletedAt IS NULL').get(s.id).n;
        const srcInfo = RETURNS_SOURCES.find((x) => x.id === s.source);
        out.push({
          id: s.id,
          section: s.section,
          source: s.source,
          sourceShort: srcInfo?.short || s.source,
          acc: s.acc,
          accName: storesMap.get(s.acc) || s.acc,
          day: s.day,
          name: s.name,
          status: s.status,
          note: s.note || '',
          who: s.who,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          total: Number(st.total) || 0,
          ok: Number(st.ok) || 0,
          defect: Number(st.defect) || 0,
          markdown: Number(st.markdown) || 0,
          pending: Number(st.pending) || 0,
          photos: Number(ph.total) || 0,
          photosPending: Number(ph.pending) || 0,
          photosError: Number(ph.err) || 0,
          docsCount: Number(docsCnt) || 0,
        });
      }
      return json(res, 200, { sessions: out, driveEnabled: driveEnabled() });
    }

    if (path === '/returns' && req.method === 'GET') {
      const session = loadSessionOr404(db, q.get('id'));
      if (q.get('fresh') === '1') await syncSessionDocs(db, session);
      return json(res, 200, buildSessionState(db, session));
    }

    if (path === '/returns/open' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const section = String(body.section || 'mp').trim();
      const secObj = RETURNS_SECTIONS.find((s) => s.id === section);
      if (!secObj) fail('Неизвестный подраздел возвратов', 400);
      if (!secObj.ready) fail(`Подраздел «${secObj.name}» пока в разработке`, 400);

      const source = String(body.source || 'wb').trim();
      const srcObj = RETURNS_SOURCES.find((s) => s.id === source);
      if (!srcObj) fail('Неизвестный источник возврата', 400);

      const st = storeInfoOf(body.acc);
      const now = nowFn();
      const day = dayKeyMsk(now);
      const defaultName = `${ddmmOf(day)} возврат ${srcObj.short}`;
      const name = String(body.name ?? '').trim().slice(0, 120) || defaultName;
      const note = String(body.note ?? '').trim().slice(0, 500);

      const resIns = db.prepare(`
        INSERT INTO return_session (section, source, acc, day, name, status, note, login, who, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)
      `).run(section, source, st.acc, day, name, note, me.login, meName(), now, now);
      const session = db.prepare('SELECT * FROM return_session WHERE id = ?').get(resIns.lastInsertRowid);
      return json(res, 200, buildSessionState(db, session));
    }

    if (path === '/returns/meta' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const session = loadSessionOr404(db, body.id);
      const name = body.name !== undefined ? String(body.name).trim().slice(0, 120) : session.name;
      if (!name) fail('Название партии не может быть пустым', 400);
      const note = body.note !== undefined ? String(body.note).trim().slice(0, 500) : session.note;
      const source = body.source !== undefined ? String(body.source).trim() : session.source;
      if (!RETURNS_SOURCES.some((s) => s.id === source)) fail('Неизвестный источник', 400);
      const status = body.status !== undefined ? String(body.status).trim() : session.status;
      if (status !== 'open' && status !== 'closed') fail('Неверный статус партии', 400);

      db.prepare('UPDATE return_session SET name = ?, note = ?, source = ?, status = ?, updatedAt = ? WHERE id = ?')
        .run(name, note, source, status, nowFn(), session.id);
      return json(res, 200, buildSessionState(db, loadSessionOr404(db, session.id)));
    }

    if (path === '/returns/delete' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const session = loadSessionOr404(db, body.id);
      if (session.login !== me.login && !isLead(role)) {
        fail('Удалить чужую партию может только старший или админ', 403);
      }
      await syncSessionDocs(db, session);
      const liveDocs = db.prepare('SELECT COUNT(*) AS n FROM return_doc WHERE sessionId = ? AND deletedAt IS NULL').get(session.id).n;
      if (liveDocs > 0) {
        fail('В МойСкладе есть живые документы по этой партии — сначала удали их там и обнови', 409);
      }
      const now = nowFn();
      const photos = db.prepare('SELECT id, relPath, thumbPath FROM return_photo WHERE sessionId = ?').all(session.id);
      for (const p of photos) {
        removeFileQuiet(p.relPath);
        removeFileQuiet(p.thumbPath);
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM return_photo WHERE sessionId = ?').run(session.id);
        db.prepare('UPDATE return_item SET deletedAt = ? WHERE sessionId = ? AND deletedAt IS NULL').run(now, session.id);
        db.prepare('UPDATE return_session SET deletedAt = ?, updatedAt = ? WHERE id = ?').run(now, now, session.id);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return json(res, 200, { deleted: true, id: session.id });
    }

    if (path === '/returns/search' && req.method === 'GET') {
      const st = storeInfoOf(q.get('acc'));
      const term = String(q.get('q') || '').trim();
      if (term.length < 2) return json(res, 200, { items: [] });
      const live = await runMsAcc(st.acc, () =>
        ms(`/entity/assortment?limit=25&expand=product&search=${encodeURIComponent(term)}`));
      const items = (live?.rows ?? [])
        .filter((r) => r.meta?.type === 'product' || r.meta?.type === 'variant')
        .map(extractGoodMeta);
      return json(res, 200, { items });
    }

    if (path === '/returns/scan' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const session = loadSessionOr404(db, body.id);
      if (session.status !== 'open') fail('Партия закрыта — сначала переоткрой её', 409);

      let good;
      let parsed = null;
      if (body.goodId) {
        const gType = body.goodType === 'product' ? 'product' : 'variant';
        const gId = String(body.goodId).trim();
        if (!/^[0-9a-f-]{8,64}$/i.test(gId)) fail('Неверный идентификатор товара', 400);
        const raw = await runMsAcc(session.acc, () => ms(`/entity/${gType}/${gId}${gType === 'variant' ? '?expand=product' : ''}`));
        if (!raw?.id) fail('Товар не найден', 404);
        good = extractGoodMeta(raw);
        parsed = { kind: 'manual', rawCode: good.barcode || good.article || good.id, cis: null, gtin: null, lookupCode: good.barcode };
      } else {
        parsed = normalizeReturnScan(body.code, { fromRuLayout, stripChz, gtinOf, readableKi });
        if (parsed.cis) {
          const dup = db.prepare(`
            SELECT i.id, i.sessionId, s.name AS sessionName
            FROM return_item i
            JOIN return_session s ON s.id = i.sessionId
            WHERE i.cis = ? AND i.deletedAt IS NULL
            LIMIT 1
          `).get(parsed.cis);
          if (dup) {
            fail(
              dup.sessionId === session.id
                ? 'Этот код ЧЗ уже отсканирован в этой партии'
                : `Этот код ЧЗ уже есть в партии #${dup.sessionId} («${dup.sessionName}»)`,
              409,
              { duplicate: true, sessionId: dup.sessionId, itemId: dup.id },
            );
          }
        }
        good = await findGoodByBarcode(session.acc, parsed.lookupCode);
      }

      const hasChz = parsed.kind === 'chz' ? 1 : 0;
      const chzDamaged = hasChz ? 0 : (good.marked ? 1 : 0);
      const barcode = parsed.kind === 'barcode' ? parsed.lookupCode : (good.barcode || parsed.gtin || '');
      const now = nowFn();

      let itemId;
      try {
        const ins = db.prepare(`
          INSERT INTO return_item (
            sessionId, rawCode, cis, barcode, hasChz, chzDamaged, marked,
            goodId, goodType, itemName, brand, article, buyPrice, verdict,
            createdAt, login, who
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
        `).run(
          session.id, parsed.rawCode, parsed.cis, barcode, hasChz, chzDamaged, good.marked ? 1 : 0,
          good.id, good.type, good.name, good.brand || '', good.article, good.buyPrice,
          now, me.login, meName(),
        );
        itemId = Number(ins.lastInsertRowid);
      } catch (e) {
        if (/UNIQUE/i.test(String(e.message))) {
          fail('Этот код ЧЗ уже отсканирован в активных возвратах', 409, { duplicate: true });
        }
        throw e;
      }

      db.prepare('UPDATE return_session SET updatedAt = ? WHERE id = ?').run(now, session.id);
      const originHint = parsed.cis ? findOriginHint(db, parsed.cis) : null;
      const state = buildSessionState(db, loadSessionOr404(db, session.id));
      const added = state.items.find((x) => x.id === itemId) ?? null;
      return json(res, 200, { ...state, added, originHint });
    }

    if (path === '/returns/item-delete' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const session = loadSessionOr404(db, body.id);
      const itemId = Number(body.itemId);
      const item = db.prepare('SELECT * FROM return_item WHERE id = ? AND sessionId = ? AND deletedAt IS NULL').get(itemId, session.id);
      if (!item) fail('Позиция не найдена', 404);
      const docs = db.prepare('SELECT * FROM return_doc WHERE sessionId = ? AND deletedAt IS NULL').all(session.id);
      for (const d of docs) {
        if (safeJsonArray(d.itemIdsJson).map(Number).includes(itemId)) {
          fail(`Позиция уже в документе «${d.docName}» — сначала удали черновик в МойСкладе и обнови`, 409);
        }
      }
      const photos = db.prepare('SELECT relPath, thumbPath FROM return_photo WHERE itemId = ?').all(itemId);
      for (const p of photos) { removeFileQuiet(p.relPath); removeFileQuiet(p.thumbPath); }
      const now = nowFn();
      db.prepare('DELETE FROM return_photo WHERE itemId = ?').run(itemId);
      db.prepare('UPDATE return_item SET deletedAt = ? WHERE id = ?').run(now, itemId);
      db.prepare('UPDATE return_session SET updatedAt = ? WHERE id = ?').run(now, session.id);
      return json(res, 200, buildSessionState(db, loadSessionOr404(db, session.id)));
    }

    if (path === '/returns/verdict' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const session = loadSessionOr404(db, body.id);
      const itemId = Number(body.itemId);
      const item = db.prepare('SELECT * FROM return_item WHERE id = ? AND sessionId = ? AND deletedAt IS NULL').get(itemId, session.id);
      if (!item) fail('Позиция не найдена', 404);

      const verdict = body.verdict !== undefined ? String(body.verdict).trim() : item.verdict;
      if (!['pending', 'ok', 'defect', 'markdown'].includes(verdict)) fail('Неверный вердикт осмотра', 400);

      if (verdict !== item.verdict) {
        const docs = db.prepare('SELECT * FROM return_doc WHERE sessionId = ? AND deletedAt IS NULL').all(session.id);
        for (const d of docs) {
          if (d.kind === 'enter') continue;
          if (safeJsonArray(d.itemIdsJson).map(Number).includes(itemId)) {
            fail(`Нельзя сменить вердикт: позиция уже в документе «${d.docName}»`, 409);
          }
        }
      }

      let categoryId = item.categoryId;
      let categoryName = item.categoryName || '';
      if (body.categoryName !== undefined) {
        categoryId = null;
        categoryName = String(body.categoryName ?? '').trim().slice(0, 250);
      }

      const comment = body.comment !== undefined ? String(body.comment).trim().slice(0, 500) : (item.comment || '');
      const now = nowFn();
      const inspectedAt = verdict === 'pending' ? null : (item.verdict === 'pending' || !item.inspectedAt ? now : item.inspectedAt);
      const inspectedBy = verdict === 'pending' ? null : (item.verdict === 'pending' || !item.inspectedBy ? me.login : item.inspectedBy);
      const inspectedWho = verdict === 'pending' ? null : (item.verdict === 'pending' || !item.inspectedWho ? meName() : item.inspectedWho);

      db.prepare(`
        UPDATE return_item
        SET verdict = ?, categoryId = ?, categoryName = ?, comment = ?,
            inspectedAt = ?, inspectedBy = ?, inspectedWho = ?
        WHERE id = ?
      `).run(verdict, categoryId, categoryName, comment, inspectedAt, inspectedBy, inspectedWho, itemId);
      db.prepare('UPDATE return_session SET updatedAt = ? WHERE id = ?').run(now, session.id);
      return json(res, 200, buildSessionState(db, loadSessionOr404(db, session.id)));
    }

    if (path === '/returns/photo' && req.method === 'POST') {
      checkDisk(getDataDir());
      const rawBuf = await readBody(req, RETURNS_PHOTO_BODY_MAX);
      const body = JSON.parse(rawBuf?.toString('utf8') || '{}');
      const session = loadSessionOr404(db, body.id);
      const itemId = Number(body.itemId);
      const item = db.prepare('SELECT * FROM return_item WHERE id = ? AND sessionId = ? AND deletedAt IS NULL').get(itemId, session.id);
      if (!item) fail('Позиция не найдена', 404);

      const idemRaw = String(body.idempotencyKey ?? '').trim().slice(0, 120);
      const idempotencyKey = idemRaw || null;
      if (idempotencyKey) {
        const existing = db.prepare('SELECT * FROM return_photo WHERE idempotencyKey = ?').get(idempotencyKey);
        if (existing) {
          return json(res, 200, {
            duplicate: true,
            photo: formatPhoto(existing),
            ...buildSessionState(db, session),
          });
        }
      }

      const imgBuf = decodeBase64Payload(body.data, PHOTO_RAW_MAX, 'фото');
      const detected = detectImageMime(imgBuf);
      if (!detected) fail('Поддерживаются только изображения JPEG, PNG или WebP', 400);

      let thumbBuf = null;
      if (body.thumb) {
        const candidate = decodeBase64Payload(body.thumb, THUMB_RAW_MAX, 'превью');
        if (detectImageMime(candidate)) thumbBuf = candidate;
      }

      const sha = createHash('sha256').update(imgBuf).digest('hex');
      const now = nowFn();
      const day = dayKeyMsk(now);
      const photoRole = ['main', 'detail', 'extra'].includes(String(body.role || '').trim())
        ? String(body.role).trim()
        : 'extra';
      const seq = (db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM return_photo WHERE itemId = ?').get(itemId).m || 0) + 1;
      const uid = randomUUID().slice(0, 8);
      const roleTag = photoRole === 'extra' ? String(seq).padStart(2, '0') : `${String(seq).padStart(2, '0')}_${photoRole}`;
      const relDir = `${day}/item-${itemId}`;
      const relPath = `${relDir}/${roleTag}_${uid}.${detected.ext}`;
      const thumbPath = thumbBuf ? `${relDir}/${roleTag}_${uid}_t.jpg` : null;
      const fileName = `id${itemId}_${roleTag}_${uid}.${detected.ext}`;

      const fullDir = resolve(returnsRoot(), relDir);
      mkdirSync(fullDir, { recursive: true });
      const fullFile = safeLocalFile(relPath);
      const fullThumb = thumbPath ? safeLocalFile(thumbPath) : null;
      if (!fullFile) fail('Недопустимый путь файла', 400);

      writeFileSync(fullFile, imgBuf);
      if (fullThumb && thumbBuf) writeFileSync(fullThumb, thumbBuf);

      const initialStatus = driveEnabled() ? 'pending' : 'local_only';
      let photoId;
      try {
        const ins = db.prepare(`
          INSERT INTO return_photo (
            itemId, sessionId, seq, role, fileName, mime, size, sha256, idempotencyKey,
            relPath, thumbPath, driveStatus, driveNextAt, createdAt, login, who
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
        `).run(
          itemId, session.id, seq, photoRole, fileName, detected.mime, imgBuf.length, sha, idempotencyKey,
          relPath, thumbPath, initialStatus, now, me.login, meName(),
        );
        photoId = Number(ins.lastInsertRowid);
      } catch (e) {
        removeFileQuiet(relPath);
        removeFileQuiet(thumbPath);
        throw e;
      }

      db.prepare('UPDATE return_session SET updatedAt = ? WHERE id = ?').run(now, session.id);
      kickDriveWorker();
      const saved = db.prepare('SELECT * FROM return_photo WHERE id = ?').get(photoId);
      return json(res, 200, { photo: formatPhoto(saved), ...buildSessionState(db, loadSessionOr404(db, session.id)) });
    }

    if (path === '/returns/photo' && req.method === 'GET') {
      const photoId = Number(q.get('id'));
      if (!Number.isInteger(photoId) || photoId <= 0) fail('Неверный id фото', 400);
      const photo = db.prepare('SELECT * FROM return_photo WHERE id = ?').get(photoId);
      if (!photo) fail('Фото не найдено', 404);

      const wantThumb = q.get('thumb') === '1';
      if (!wantThumb && photo.localRemovedAt) {
        return json(res, 410, {
          error: 'Оригинал удалён с сервера после выгрузки на Google Диск',
          driveUrl: photo.driveFileUrl || '',
        });
      }
      const rel = wantThumb && photo.thumbPath ? photo.thumbPath : photo.relPath;
      const full = safeLocalFile(rel);
      if (!full || !existsSync(full)) fail('Файл фото отсутствует на диске', 404);

      res.writeHead(200, {
        'content-type': wantThumb && photo.thumbPath ? 'image/jpeg' : photo.mime,
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'",
      });
      createReadStream(full).pipe(res);
      return;
    }

    if (path === '/returns/photo-delete' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const session = loadSessionOr404(db, body.id);
      const photoId = Number(body.photoId);
      const photo = db.prepare('SELECT * FROM return_photo WHERE id = ? AND sessionId = ?').get(photoId, session.id);
      if (!photo) fail('Фото не найдено', 404);
      if (photo.login !== me.login && session.login !== me.login && !isLead(role)) {
        fail('Удалить чужое фото может только старший или админ', 403);
      }
      removeFileQuiet(photo.relPath);
      removeFileQuiet(photo.thumbPath);
      db.prepare('DELETE FROM return_photo WHERE id = ?').run(photoId);
      db.prepare('UPDATE return_session SET updatedAt = ? WHERE id = ?').run(nowFn(), session.id);
      return json(res, 200, {
        wasOnDrive: photo.driveStatus === 'uploaded',
        ...buildSessionState(db, loadSessionOr404(db, session.id)),
      });
    }

    if (path === '/returns/photo-retry' && req.method === 'POST') {
      if (!driveEnabled()) fail('Google Диск не подключён (не задан RETURNS_DRIVE_WEBHOOK_URL)', 400);
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      if (body.photoId) {
        db.prepare(`
          UPDATE return_photo
          SET driveStatus = 'pending', driveAttempts = 0, driveNextAt = 0, driveError = ''
          WHERE id = ? AND driveStatus IN ('error','local_only') AND localRemovedAt IS NULL
        `).run(Number(body.photoId));
      } else if (body.id) {
        const session = loadSessionOr404(db, body.id);
        db.prepare(`
          UPDATE return_photo
          SET driveStatus = 'pending', driveAttempts = 0, driveNextAt = 0, driveError = ''
          WHERE sessionId = ? AND driveStatus IN ('error','local_only') AND localRemovedAt IS NULL
        `).run(session.id);
      } else {
        db.prepare(`
          UPDATE return_photo
          SET driveStatus = 'pending', driveAttempts = 0, driveNextAt = 0, driveError = ''
          WHERE driveStatus IN ('error','local_only') AND localRemovedAt IS NULL
        `).run();
      }
      kickDriveWorker();
      if (body.id) return json(res, 200, buildSessionState(db, loadSessionOr404(db, body.id)));
      return json(res, 200, { queued: true });
    }

    if (path === '/returns/enter' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const session = loadSessionOr404(db, body.id);
      return await withDocLock(session.id, 'enter', async () => {
        const st = storeInfoOf(session.acc);
        const ref = st.ref;
        const docs = db.prepare('SELECT * FROM return_doc WHERE sessionId = ? AND deletedAt IS NULL').all(session.id);
        const covered = collectCoveredIds(docs, 'enter');
        const pending = db.prepare('SELECT * FROM return_item WHERE sessionId = ? AND deletedAt IS NULL ORDER BY id ASC')
          .all(session.id).filter((it) => !covered.has(it.id));
        if (!pending.length) {
          return json(res, 200, { alreadyDone: true, message: 'Все позиции уже оприходованы', ...buildSessionState(db, session) });
        }

        const whoEnter = await docWhoFor(session.acc, 'enter', meName());
        if (whoEnter.required && !whoEnter.attr) {
          fail(`Имени «${meName()}» нет в справочнике «Сотрудник создания» склада «${st.accName}»`, 400);
        }
        const returnSlotName = ref.returns.returnSlot || 'Для возвратов';
        const returnSlotId = await requireSlotId(session.acc, ref.store, st.accName, returnSlotName);

        const grouped = new Map();
        for (const it of pending) {
          const cur = grouped.get(it.goodId) ?? {
            goodId: it.goodId, goodType: it.goodType, buyPrice: Number(it.buyPrice) || 0, qty: 0,
          };
          cur.qty++;
          grouped.set(it.goodId, cur);
        }
        const positions = [...grouped.values()].map((g) => ({
          quantity: g.qty,
          price: g.buyPrice,
          assortment: msMeta(`${g.goodType}/${g.goodId}`),
          slot: msMeta(`store/${ref.store}/slots/${returnSlotId}`),
        }));

        const seq = nextDocSeq(db, session.id, 'enter');
        const itemIds = pending.map((it) => it.id);
        const sig = createHash('sha256').update(JSON.stringify(itemIds)).digest('hex').slice(0, 10);
        const extCode = `returns:enter:${session.id}:s${seq}:${sig}`;
        const docName = seq === 1 ? session.name : `${session.name} (${seq})`;
        const noteLines = pending
          .map((it) => {
            const n = String(it.categoryName || it.comment || '').trim();
            if (!n) return '';
            const code = it.barcode || it.article || '';
            return `• ${it.itemName}${code ? ` (${code})` : ''}: ${n}`;
          })
          .filter(Boolean);
        const enterBody = {
          name: docName,
          moment: msTime(nowFn()),
          applicable: false, // Строго черновик до обкатки
          organization: msMeta(`organization/${ref.orgLoss}`),
          store: msMeta(`store/${ref.store}`),
          ...(ref.returns.projectReturn && { project: msMeta(`project/${ref.returns.projectReturn}`) }),
          description: [
            `Возврат #${session.id} (${meName()})`,
            session.note || '',
            ...noteLines,
          ].filter(Boolean).join('\n').slice(0, 4000),
          externalCode: extCode,
          ...(whoEnter.attr && { attributes: [whoEnter.attr] }),
          positions,
        };

        const doc = await runMsAcc(session.acc, () =>
          withWarehouseWriteIntent(extCode, () => ms('/entity/enter', enterBody)));
        const now = nowFn();
        db.prepare(`
          INSERT INTO return_doc (sessionId, acc, kind, seq, docId, docName, externalCode, itemsCount, itemIdsJson, login, who, createdAt, updatedAt)
          VALUES (?, ?, 'enter', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(session.id, session.acc, seq, doc.id, doc.name || docName, extCode, itemIds.length, JSON.stringify(itemIds), me.login, meName(), now, now);
        db.prepare('UPDATE return_session SET updatedAt = ? WHERE id = ?').run(now, session.id);

        return json(res, 200, {
          created: { id: doc.id, name: doc.name || docName, url: msDocUrl('enter', doc.id), itemsCount: itemIds.length },
          ...buildSessionState(db, loadSessionOr404(db, session.id)),
        });
      });
    }

    if (path === '/returns/move' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const session = loadSessionOr404(db, body.id);
      const mode = String(body.kind || '').trim();
      if (mode !== 'defect' && mode !== 'markdown') fail('Укажи тип перемещения: defect или markdown', 400);
      const docKind = mode === 'defect' ? 'move_defect' : 'move_markdown';

      return await withDocLock(session.id, docKind, async () => {
        const st = storeInfoOf(session.acc);
        const ref = st.ref;
        const docs = db.prepare('SELECT * FROM return_doc WHERE sessionId = ? AND deletedAt IS NULL').all(session.id);
        const entered = collectCoveredIds(docs, 'enter');
        const moved = collectCoveredIds(docs, docKind);
        const candidates = db.prepare('SELECT * FROM return_item WHERE sessionId = ? AND deletedAt IS NULL AND verdict = ? ORDER BY id ASC')
          .all(session.id, mode)
          .filter((it) => !moved.has(it.id));

        if (!candidates.length) {
          return json(res, 200, { alreadyDone: true, message: 'Нет новых позиций для перемещения', ...buildSessionState(db, session) });
        }
        const notEntered = candidates.filter((it) => !entered.has(it.id));
        if (notEntered.length) {
          fail(`Сначала создай оприходование: не оприходовано ${notEntered.length} шт.`, 409);
        }

        const photoRoles = new Map();
        for (const r of db.prepare('SELECT itemId, role FROM return_photo WHERE sessionId = ?').all(session.id)) {
          const set = photoRoles.get(r.itemId) ?? new Set();
          set.add(r.role || 'extra');
          photoRoles.set(r.itemId, set);
        }
        const missingPhotos = [];
        for (const it of candidates) {
          const roles = photoRoles.get(it.id) ?? new Set();
          const miss = [];
          if (!roles.has('main')) miss.push('главное');
          if (!roles.has('detail')) miss.push('детали');
          if (miss.length) missingPhotos.push(`${it.itemName} (нет: ${miss.join(', ')})`);
        }
        if (missingPhotos.length) {
          fail(
            `Добавь обязательные фото «Главное» и «Детали» перед перемещением: ${missingPhotos.slice(0, 3).join('; ')}${missingPhotos.length > 3 ? '…' : ''}`,
            400,
          );
        }

        const whoMove = await docWhoFor(session.acc, 'move', meName());
        if (whoMove.required && !whoMove.attr) {
          fail(`Имени «${meName()}» нет в справочнике «Сотрудник создания» склада «${st.accName}»`, 400);
        }

        const returnSlotName = ref.returns.returnSlot || 'Для возвратов';
        const srcSlotId = await requireSlotId(session.acc, ref.store, st.accName, returnSlotName);
        let targetStoreId = ref.store;
        let dstSlotId = null;
        let projectId = ref.returns.projectDefect;
        let label = 'брак';

        if (mode === 'defect') {
          const defectSlotName = ref.returns.defectSlot || 'для Брака';
          dstSlotId = await requireSlotId(session.acc, ref.store, st.accName, defectSlotName);
        } else {
          if (!ref.returns.avitoStore) fail(`Для склада «${st.accName}» не настроен склад «Брак Авито( продажа)»`, 400);
          targetStoreId = ref.returns.avitoStore;
          projectId = ref.returns.projectAvito;
          label = 'уценка (Авито)';
        }

        const grouped = new Map();
        for (const it of candidates) {
          const cur = grouped.get(it.goodId) ?? {
            goodId: it.goodId, goodType: it.goodType, buyPrice: Number(it.buyPrice) || 0, qty: 0,
          };
          cur.qty++;
          grouped.set(it.goodId, cur);
        }
        const positions = [...grouped.values()].map((g) => ({
          quantity: g.qty,
          price: g.buyPrice,
          assortment: msMeta(`${g.goodType}/${g.goodId}`),
          sourceSlot: msMeta(`store/${ref.store}/slots/${srcSlotId}`),
          ...(dstSlotId && { targetSlot: msMeta(`store/${targetStoreId}/slots/${dstSlotId}`) }),
        }));

        // Передаём построчно примечания (причины) и ссылки на фото по каждой позиции в комментарий документа МС.
        const itemLines = candidates.map((it) => {
          const note = String(it.categoryName || it.comment || '').trim();
          const code = it.barcode || it.article || '';
          const parts = [`• ${it.itemName}${code ? ` (${code})` : ''}`];
          if (note) parts.push(`— ${note}`);
          if (it.driveFolderUrl) parts.push(`[фото: ${it.driveFolderUrl}]`);
          return parts.join(' ');
        });
        const seq = nextDocSeq(db, session.id, docKind);
        const itemIds = candidates.map((it) => it.id);
        const sig = createHash('sha256').update(JSON.stringify(itemIds)).digest('hex').slice(0, 10);
        const extCode = `returns:${docKind}:${session.id}:s${seq}:${sig}`;
        const docName = seq === 1 ? `${session.name} — ${label}` : `${session.name} — ${label} (${seq})`;

        const moveBody = {
          name: docName,
          moment: msTime(nowFn()),
          applicable: false, // Строго черновик до обкатки
          organization: msMeta(`organization/${ref.orgLoss}`),
          sourceStore: msMeta(`store/${ref.store}`),
          targetStore: msMeta(`store/${targetStoreId}`),
          ...(projectId && { project: msMeta(`project/${projectId}`) }),
          description: [
            `Возврат #${session.id}: ${label} (${meName()})`,
            session.note || '',
            ...itemLines,
          ].filter(Boolean).join('\n').slice(0, 4000),
          externalCode: extCode,
          ...(whoMove.attr && { attributes: [whoMove.attr] }),
          positions,
        };

        const doc = await runMsAcc(session.acc, () =>
          withWarehouseWriteIntent(extCode, () => ms('/entity/move', moveBody)));
        const now = nowFn();
        db.prepare(`
          INSERT INTO return_doc (sessionId, acc, kind, seq, docId, docName, externalCode, itemsCount, itemIdsJson, login, who, createdAt, updatedAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(session.id, session.acc, docKind, seq, doc.id, doc.name || docName, extCode, itemIds.length, JSON.stringify(itemIds), me.login, meName(), now, now);
        db.prepare('UPDATE return_session SET updatedAt = ? WHERE id = ?').run(now, session.id);

        return json(res, 200, {
          created: { id: doc.id, name: doc.name || docName, url: msDocUrl(docKind, doc.id), itemsCount: itemIds.length },
          ...buildSessionState(db, loadSessionOr404(db, session.id)),
        });
      });
    }

    if (path === '/returns/emission' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const session = loadSessionOr404(db, body.id);
      return await withDocLock(session.id, 'emission', async () => {
        const st = storeInfoOf(session.acc);
        const ref = st.ref;
        const docs = db.prepare('SELECT * FROM return_doc WHERE sessionId = ? AND deletedAt IS NULL').all(session.id);
        const ordered = collectCoveredIds(docs, 'emission');
        const candidates = db.prepare(`
          SELECT * FROM return_item
          WHERE sessionId = ? AND deletedAt IS NULL AND verdict = 'ok' AND marked = 1 AND hasChz = 0
          ORDER BY id ASC
        `).all(session.id).filter((it) => !ordered.has(it.id));

        if (!candidates.length) {
          return json(res, 200, { alreadyDone: true, message: 'Нет годных маркированных позиций без ЧЗ', ...buildSessionState(db, session) });
        }

        const grouped = new Map();
        for (const it of candidates) {
          const cur = grouped.get(it.goodId) ?? { goodId: it.goodId, goodType: it.goodType, name: it.itemName, itemIds: [] };
          cur.itemIds.push(it.id);
          grouped.set(it.goodId, cur);
        }
        const list = [...grouped.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru'));
        const created = [];
        let seq = nextDocSeq(db, session.id, 'emission');

        for (let i = 0; i < list.length; i += EMISSION_MAX_POSITIONS) {
          const chunk = list.slice(i, i + EMISSION_MAX_POSITIONS);
          const curSeq = seq++;
          const itemIds = chunk.flatMap((g) => g.itemIds);
          const sig = createHash('sha256').update(JSON.stringify(itemIds)).digest('hex').slice(0, 10);
          const extCode = `returns:em:${session.id}:s${curSeq}:${sig}`;
          const docName = `${session.name} ЧЗ - ${curSeq}`;
          const emBody = {
            name: docName,
            moment: msTime(nowFn()),
            externalCode: extCode,
            emissionType: 'LOCAL',
            trackingType: 'LP_CLOTHES',
            organization: msMeta(`organization/${ref.org}`),
            positions: chunk.map((g) => ({
              assortment: msMeta(`${g.goodType}/${g.goodId}`),
              quantity: g.itemIds.length,
            })),
          };
          const doc = await runMsAcc(session.acc, () =>
            withWarehouseWriteIntent(extCode, () => ms('/entity/emissionorder', emBody)));
          const now = nowFn();
          db.prepare(`
            INSERT INTO return_doc (sessionId, acc, kind, seq, docId, docName, externalCode, documentState, printedFully, itemsCount, itemIdsJson, login, who, createdAt, updatedAt)
            VALUES (?, ?, 'emission', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
          `).run(
            session.id, session.acc, curSeq, doc.id, doc.name || docName, extCode,
            String(doc.documentState ?? '').trim(), itemIds.length, JSON.stringify(itemIds), me.login, meName(), now, now,
          );
          created.push({ id: doc.id, name: doc.name || docName, url: msDocUrl('emission', doc.id), itemsCount: itemIds.length });
        }

        db.prepare('UPDATE return_session SET updatedAt = ? WHERE id = ?').run(nowFn(), session.id);
        return json(res, 200, { created, ...buildSessionState(db, loadSessionOr404(db, session.id)) });
      });
    }

    if (path === '/returns/export-cis' && req.method === 'GET') {
      const session = loadSessionOr404(db, q.get('id'));
      const format = q.get('format') === 'csv' ? 'csv' : 'txt';
      const mode = q.get('mode') === 'raw' ? 'raw' : 'cis';
      const scope = q.get('scope') === 'all' ? 'all' : 'pending';
      const goodId = String(q.get('goodId') || '').trim();

      const rows = db.prepare(`
        SELECT id, cis, rawCode, goodId, itemName, enrolledAt
        FROM return_item
        WHERE sessionId = ? AND deletedAt IS NULL AND verdict = 'ok' AND hasChz = 1 AND cis IS NOT NULL
        ORDER BY itemName ASC, id ASC
      `).all(session.id).filter((r) => {
        if (scope === 'pending' && r.enrolledAt) return false;
        if (goodId && r.goodId !== goodId) return false;
        return true;
      });

      const lines = rows.map((r) => (mode === 'raw' ? r.rawCode : r.cis)).filter(Boolean);
      const bodyText = lines.join('\r\n') + (lines.length ? '\r\n' : '');
      const ipSlug = session.acc === '1' ? 'mastyugina' : session.acc === '2' ? 'krysin' : session.acc;
      const fname = `returns-${ipSlug}-${session.id}-km.${format}`;
      res.writeHead(200, {
        'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'text/plain; charset=utf-8',
        'content-disposition': `attachment; filename="${fname}"`,
        'cache-control': 'no-store',
      });
      res.end(bodyText);
      return;
    }

    if (path === '/returns/mark-enrolled' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req))?.toString() || '{}');
      const session = loadSessionOr404(db, body.id);
      const undo = body.undo === true;
      const ids = Array.isArray(body.itemIds) ? body.itemIds.map(Number).filter((n) => Number.isInteger(n) && n > 0) : null;
      const now = nowFn();

      if (undo) {
        if (ids?.length) {
          const ph = ids.map(() => '?').join(',');
          db.prepare(`UPDATE return_item SET enrolledAt = NULL, enrolledBy = NULL, enrolledWho = NULL WHERE sessionId = ? AND deletedAt IS NULL AND id IN (${ph})`)
            .run(session.id, ...ids);
        } else {
          db.prepare('UPDATE return_item SET enrolledAt = NULL, enrolledBy = NULL, enrolledWho = NULL WHERE sessionId = ? AND deletedAt IS NULL')
            .run(session.id);
        }
      } else if (ids?.length) {
        const ph = ids.map(() => '?').join(',');
        db.prepare(`
          UPDATE return_item
          SET enrolledAt = COALESCE(enrolledAt, ?), enrolledBy = COALESCE(enrolledBy, ?), enrolledWho = COALESCE(enrolledWho, ?)
          WHERE sessionId = ? AND deletedAt IS NULL AND verdict = 'ok' AND hasChz = 1 AND id IN (${ph})
        `).run(now, me.login, meName(), session.id, ...ids);
      } else {
        db.prepare(`
          UPDATE return_item
          SET enrolledAt = ?, enrolledBy = ?, enrolledWho = ?
          WHERE sessionId = ? AND deletedAt IS NULL AND verdict = 'ok' AND hasChz = 1 AND enrolledAt IS NULL
        `).run(now, me.login, meName(), session.id);
      }

      db.prepare('UPDATE return_session SET updatedAt = ? WHERE id = ?').run(now, session.id);
      return json(res, 200, buildSessionState(db, loadSessionOr404(db, session.id)));
    }

    if ((path === '/returns/report' || path === '/returns/report-csv') && req.method === 'GET') {
      const today = dayKeyMsk(nowFn());
      const defaultFrom = dayKeyMsk(nowFn() - 29 * 86_400_000);
      const rawFrom = String(q.get('from') || '').trim();
      const rawTo = String(q.get('to') || '').trim();
      const search = String(q.get('q') || '').trim().toLowerCase();
      const from = /^\d{4}-\d{2}-\d{2}$/.test(rawFrom) ? rawFrom : (search ? '' : defaultFrom);
      const to = /^\d{4}-\d{2}-\d{2}$/.test(rawTo) ? rawTo : (search ? '' : today);
      const acc = q.get('acc') ? normalizeAcc(q.get('acc')) : '';
      const verdict = String(q.get('verdict') || 'defects').trim();
      const brandFilter = String(q.get('brand') || '').trim().toLowerCase();

      const where = ['i.deletedAt IS NULL', 's.deletedAt IS NULL'];
      const params = [];
      if (from) { where.push('s.day >= ?'); params.push(from); }
      if (to) { where.push('s.day <= ?'); params.push(to); }
      if (acc) { where.push('s.acc = ?'); params.push(acc); }
      if (verdict === 'defects') where.push("i.verdict IN ('defect','markdown')");
      else if (['ok', 'defect', 'markdown', 'pending'].includes(verdict)) { where.push('i.verdict = ?'); params.push(verdict); }

      const rows = db.prepare(`
        SELECT i.*, s.acc, s.source, s.day AS sessionDay, s.name AS sessionName
        FROM return_item i
        JOIN return_session s ON s.id = i.sessionId
        WHERE ${where.join(' AND ')}
        ORDER BY i.createdAt DESC, i.id DESC
      `).all(...params);

      const storesMap = new Map(msStores().map((s) => [s.acc, s.accName]));
      const brandSet = new Set();
      const matched = [];
      for (const r of rows) {
        const brandLbl = String(r.brand || '').trim() || 'Без бренда';
        brandSet.add(brandLbl);
        if (brandFilter && brandLbl.toLowerCase() !== brandFilter) continue;
        const reason = String(r.categoryName || r.comment || '').trim();
        if (search) {
          const hay = `${r.barcode} ${r.article} ${r.itemName} ${brandLbl} ${r.cis || ''} ${reason} ${r.sessionName} ${r.who}`.toLowerCase();
          if (!hay.includes(search)) continue;
        }
        matched.push({ ...r, brandLbl, reason });
      }

      const photosByItem = new Map();
      if (matched.length) {
        const ids = matched.map((r) => r.id);
        for (let i = 0; i < ids.length; i += 400) {
          const chunk = ids.slice(i, i + 400);
          const ph = chunk.map(() => '?').join(',');
          const pRows = db.prepare(`SELECT * FROM return_photo WHERE itemId IN (${ph}) ORDER BY seq ASC, id ASC`).all(...chunk);
          for (const p of pRows) {
            if (!photosByItem.has(p.itemId)) photosByItem.set(p.itemId, []);
            photosByItem.get(p.itemId).push(formatPhoto(p));
          }
        }
      }

      const brandsMap = new Map();
      const goodsMap = new Map();
      const total = { items: matched.length, ok: 0, defect: 0, markdown: 0, pending: 0, photos: 0, withDrive: 0, brands: 0, goods: 0 };

      const itemsFull = matched.map((r) => {
        const photos = photosByItem.get(r.id) ?? [];
        if (r.verdict === 'ok') total.ok++;
        else if (r.verdict === 'defect') total.defect++;
        else if (r.verdict === 'markdown') total.markdown++;
        else total.pending++;
        total.photos += photos.length;
        if (r.driveFolderUrl || photos.some((p) => p.driveFileUrl)) total.withDrive++;

        const bKey = r.brandLbl.toLowerCase();
        let bBox = brandsMap.get(bKey);
        if (!bBox) {
          bBox = { brand: r.brandLbl, total: 0, ok: 0, defect: 0, markdown: 0, pending: 0, photos: 0 };
          brandsMap.set(bKey, bBox);
        }
        bBox.total++; bBox.photos += photos.length;
        if (r.verdict === 'ok') bBox.ok++;
        else if (r.verdict === 'defect') bBox.defect++;
        else if (r.verdict === 'markdown') bBox.markdown++;
        else bBox.pending++;

        const gKey = `${r.goodId}|${r.barcode}`;
        let gBox = goodsMap.get(gKey);
        if (!gBox) {
          gBox = {
            goodId: r.goodId, itemName: r.itemName, brand: r.brandLbl, article: r.article || '', barcode: r.barcode || '',
            total: 0, ok: 0, defect: 0, markdown: 0, photos: 0, reasonsMap: new Map(),
          };
          goodsMap.set(gKey, gBox);
        }
        gBox.total++; gBox.photos += photos.length;
        if (r.verdict === 'ok') gBox.ok++;
        else if (r.verdict === 'defect') gBox.defect++;
        else if (r.verdict === 'markdown') gBox.markdown++;
        if (r.reason) {
          const rk = r.reason.replace(/\s+/g, ' ').toLowerCase();
          const cur = gBox.reasonsMap.get(rk) ?? { label: r.reason.replace(/\s+/g, ' '), n: 0 };
          cur.n++;
          gBox.reasonsMap.set(rk, cur);
        }

        const accName = storesMap.get(r.acc) || r.acc;
        const srcInfo = RETURNS_SOURCES.find((x) => x.id === r.source);
        return {
          id: r.id,
          sessionId: r.sessionId,
          sessionName: r.sessionName,
          day: r.sessionDay,
          acc: r.acc,
          accName,
          ipName: r.acc === '1' ? 'ИП Альфа' : r.acc === '2' ? 'ИП Бета' : accName,
          source: r.source,
          sourceShort: srcInfo?.short || r.source,
          itemName: r.itemName,
          brand: r.brandLbl,
          article: r.article || '',
          barcode: r.barcode || '',
          cis: r.cis || '',
          verdict: r.verdict,
          reason: r.reason,
          who: r.who,
          inspectedWho: r.inspectedWho || '',
          driveFolderUrl: r.driveFolderUrl || '',
          createdAt: r.createdAt,
          photos,
        };
      });

      const brands = [...brandsMap.values()].sort((a, b) => b.total - a.total || a.brand.localeCompare(b.brand, 'ru'));
      const goods = [...goodsMap.values()].map((g) => {
        const topReasons = [...g.reasonsMap.values()]
          .sort((a, b) => b.n - a.n)
          .slice(0, 5)
          .map((x) => (x.n > 1 ? `${x.label} (${x.n})` : x.label))
          .join('; ');
        return {
          goodId: g.goodId, itemName: g.itemName, brand: g.brand, article: g.article, barcode: g.barcode,
          total: g.total, ok: g.ok, defect: g.defect, markdown: g.markdown, photos: g.photos, reasons: topReasons,
        };
      }).sort((a, b) => b.total - a.total || a.itemName.localeCompare(b.itemName, 'ru'));
      total.brands = brands.length;
      total.goods = goods.length;

      if (path === '/returns/report-csv') {
        const tab = String(q.get('tab') || 'items').trim();
        const csvCell = (v) => {
          let s = String(v ?? '');
          if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
          return `"${s.replace(/"/g, '""')}"`;
        };
        const verdictRu = { ok: 'Годный', defect: 'Брак', markdown: 'Уценка', pending: 'Ожидает' };
        let header; let outRows;
        if (tab === 'brands') {
          header = ['Бренд', 'Всего', 'Брак', 'Уценка', 'Годные', 'Фото'];
          outRows = brands.map((b) => [b.brand, b.total, b.defect, b.markdown, b.ok, b.photos]);
        } else if (tab === 'goods') {
          header = ['Бренд', 'Товар', 'Артикул', 'ШК', 'Всего', 'Брак', 'Уценка', 'Годные', 'Фото', 'Причины'];
          outRows = goods.map((g) => [g.brand, g.itemName, g.article, g.barcode, g.total, g.defect, g.markdown, g.ok, g.photos, g.reasons]);
        } else {
          header = ['День', 'ИП', 'Источник', 'Партия', 'Бренд', 'Товар', 'Артикул', 'ШК', 'ЧЗ', 'Вердикт', 'Примечание / причина', 'Фото шт', 'Папка на Google Диске', 'Ссылки на фото', 'Принял', 'Осмотрел'];
          outRows = itemsFull.map((it) => [
            it.day, it.ipName, it.sourceShort, it.sessionName, it.brand, it.itemName, it.article, it.barcode, it.cis,
            verdictRu[it.verdict] || it.verdict, it.reason, it.photos.length,
            it.driveFolderUrl, it.photos.map((p) => p.driveFileUrl).filter(Boolean).join(' '),
            it.who, it.inspectedWho,
          ]);
        }
        const csvText = `\uFEFF${[header, ...outRows].map((row) => row.map(csvCell).join(';')).join('\r\n')}\r\n`;
        const fname = `returns-report-${tab}-${from || 'all'}_${to || 'now'}.csv`;
        res.writeHead(200, {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="${fname}"`,
          'cache-control': 'no-store',
        });
        res.end(csvText);
        return;
      }

      return json(res, 200, {
        period: { from, to },
        total,
        availableBrands: [...brandSet].sort((a, b) => a.localeCompare(b, 'ru')),
        brands,
        goods,
        items: itemsFull.slice(0, 200),
        truncated: itemsFull.length > 200,
      });
    }

    fail('Маршрут возвратов не найден', 404);
  }

  return {
    handle,
    startWorker,
    stopWorker,
    drainDriveQueue,
    runCleanup,
    clearCaches: () => { goodCache.clear(); },
  };
}
