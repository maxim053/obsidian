import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';

export function initOzLabels(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS oz_label_document (
    account TEXT NOT NULL, posting TEXT NOT NULL, child TEXT NOT NULL, hash TEXT NOT NULL,
    pdf BLOB NOT NULL, pages TEXT NOT NULL, error TEXT, extracted TEXT, apiNumber TEXT, at INTEGER NOT NULL, active INTEGER NOT NULL,
    PRIMARY KEY(account, posting, child, hash)
  )`);
  const cols = db.prepare('PRAGMA table_info(oz_label_document)').all().map(c => c.name);
  for (const col of ['extracted', 'apiNumber']) if (!cols.includes(col)) db.exec(`ALTER TABLE oz_label_document ADD COLUMN ${col} TEXT`);
  // Кэш штрихкодов этикеток Ozon (scanit, upper_barcode, lower_barcode) отдельно от oz_ship,
  // чтобы чтение этикеток и поиск в реестре не мутировали состояние сборки/печати oz_ship.
  db.exec(`CREATE TABLE IF NOT EXISTS oz_label_barcode (
    posting TEXT PRIMARY KEY, codes TEXT NOT NULL, at INTEGER NOT NULL
  )`);
}

const MAX_LABEL_WORKERS = 2;
let activeLabelWorkers = 0;
const waitingLabelWorkers = [];

function runWithWorkerSlot(fn) {
  return new Promise((resolve, reject) => {
    const start = () => {
      activeLabelWorkers++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        activeLabelWorkers--;
        waitingLabelWorkers.shift()?.();
      });
    };
    if (activeLabelWorkers < MAX_LABEL_WORKERS) start();
    else waitingLabelWorkers.push(start);
  });
}

export function extractOzLabel(pdf) {
  if (!Buffer.isBuffer(pdf) || pdf.length > 10 * 1024 * 1024 || pdf.subarray(0, 5).toString() !== '%PDF-')
    return Promise.resolve({ error: 'Не удалось извлечь номер: ответ не является поддерживаемым PDF' });
  return runWithWorkerSlot(() => new Promise(resolve => {
    let settled = false;
    const worker = new Worker(new URL('./ozon-label-worker.mjs', import.meta.url), {
      workerData: pdf, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128 }, stdout: true, stderr: true,
    });
    // Do not log PDF text or library diagnostics (which may contain customer data).
    worker.stdout.resume(); worker.stderr.resume();
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      Promise.resolve(worker.terminate()).catch(() => {}).finally(() => resolve(result));
    };
    const timer = setTimeout(() => finish({ error: 'Истекло время извлечения номера стикера' }), 15000);
    worker.once('message', finish);
    worker.once('error', () => finish({ error: 'Не удалось извлечь номер стикера из PDF' }));
    worker.once('exit', code => { if (code !== 0) finish({ error: 'Извлечение номера стикера остановлено' }); });
  }));
}

export function ozLabelMetadata(db, account, posting) {
  return db.prepare(`SELECT child,hash,pages,error FROM oz_label_document
    WHERE account=? AND posting=? AND active=1 ORDER BY child,hash`).all(account, posting)
    .flatMap(row => {
      const pages = JSON.parse(row.pages);
      return (pages.length ? pages : [{ page: null, number: null, last4: null, error: row.error }])
        .map(p => ({ ...p, child: row.child, document: row.hash,
          id: `${row.child}:${row.hash}:${p.page ?? 'unknown'}` }));
    });
}

export async function saveOzLabel(db, account, posting, child, pdf, scanit = null) {
  const hash = createHash('sha256').update(pdf).digest('hex');
  const old = db.prepare(`SELECT extracted FROM oz_label_document
    WHERE account=? AND posting=? AND child=? AND hash=?`).get(account, posting, child, hash);
  const extracted = old?.extracted ? JSON.parse(old.extracted) : await extractOzLabel(pdf);
  const apiNumber = typeof scanit === 'string' && /^ii\d{11}$/.test(scanit) ? scanit : null;
  const pages = (extracted.pages ?? []).map(p => {
    const label = { ...p, source: p.number ? 'pdf.text' : null };
    // A posting-level field cannot identify multiple labels by page order.
    if (apiNumber && extracted.pages.length === 1) {
      if (p.number && p.number !== apiNumber) return { ...p, number: null, last4: null, source: null,
        error: 'Номер Ozon не совпадает с номером в PDF — нужна сверка этикетки' };
      return { ...p, number: apiNumber, last4: apiNumber.slice(-4), source: 'ozon.scanit', error: null,
        ...(p.error ? { warning: 'Номер получен из Ozon; текст PDF не распознан' } : {}) };
    }
    return label;
  });
  const result = { ...extracted, pages };
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE oz_label_document SET active=0 WHERE account=? AND posting=? AND child=?').run(account, posting, child);
    db.prepare(`INSERT INTO oz_label_document(account,posting,child,hash,pdf,pages,error,extracted,apiNumber,at,active)
      VALUES(?,?,?,?,?,?,?,?,?,?,1) ON CONFLICT(account,posting,child,hash) DO UPDATE SET
      active=1,pages=excluded.pages,error=excluded.error,extracted=excluded.extracted,apiNumber=excluded.apiNumber`)
      .run(account, posting, child, hash, pdf, JSON.stringify(pages), result.error ?? null,
        JSON.stringify(extracted), apiNumber, Date.now());
    if (!result.error && pages.length && pages.every(p => p.number && !p.error && !p.warning)) {
      for (const row of db.prepare('SELECT hash,pages FROM oz_label_document WHERE account=? AND posting=? AND child=? AND hash<>? AND active=0 AND error IS NULL')
        .all(account, posting, child, hash)) {
        const oldPages = JSON.parse(row.pages);
        if (oldPages.length && oldPages.every(p => p.number && !p.error && !p.warning)) {
          db.prepare('DELETE FROM oz_label_document WHERE account=? AND posting=? AND child=? AND hash=? AND active=0')
            .run(account, posting, child, row.hash);
        }
      }
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { child, document: hash, pdf: pdf.toString('base64'), pages: result.pages ?? [], error: result.error ?? null };
}
