// Immutable Ozon batches. No provider credentials or background writes in this module.
import { randomUUID, createHash } from 'node:crypto';
import { readPagedRows } from './paged-rows.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = message => Object.assign(new Error(message), { status: 409 });
const parse = value => JSON.parse(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const day = at => new Date(at).toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });
const localTime = at => new Date(at).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', hourCycle: 'h23' });

export function initOzBatches(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS oz_batch_preview (
    id TEXT PRIMARY KEY, account TEXT NOT NULL, epoch TEXT NOT NULL, supply TEXT NOT NULL,
    createdAt INTEGER NOT NULL, snapshot TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS oz_batch (
    id TEXT PRIMARY KEY, account TEXT NOT NULL, epoch TEXT NOT NULL, supply TEXT NOT NULL,
    number INTEGER NOT NULL, day TEXT NOT NULL, createdAt INTEGER NOT NULL, moscow TEXT NOT NULL,
    author TEXT NOT NULL, authorName TEXT NOT NULL, snapshot TEXT NOT NULL, preview TEXT NOT NULL UNIQUE,
    UNIQUE(account, day, number));
    CREATE TABLE IF NOT EXISTS oz_batch_member (
    account TEXT NOT NULL, posting TEXT NOT NULL, batch TEXT NOT NULL,
    PRIMARY KEY(account, posting));
    CREATE TABLE IF NOT EXISTS oz_batch_code (
    ki TEXT PRIMARY KEY, batch TEXT NOT NULL, orderId TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS oz_batch_operation (
    batch TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL,
    documentId TEXT, error TEXT, updatedAt INTEGER NOT NULL, PRIMARY KEY(batch, kind));
    CREATE TABLE IF NOT EXISTS oz_batch_legacy (
    supply TEXT PRIMARY KEY, plan TEXT NOT NULL, documentId TEXT NOT NULL, reconciledAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS oz_batch_slot_review (
    token TEXT PRIMARY KEY, batch TEXT NOT NULL, documentId TEXT NOT NULL,
    original TEXT NOT NULL, actual TEXT NOT NULL, author TEXT NOT NULL, authorName TEXT NOT NULL, createdAt INTEGER NOT NULL,
    documentUpdated TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS oz_batch_issue (batch TEXT PRIMARY KEY, message TEXT NOT NULL);`);
}

export const batchPostings = batch => batch.snapshot.map(r => r.posting).sort();
export function batchView(db, row) {
  const snapshot = parse(row.snapshot);
  const operations = db.prepare('SELECT kind,state,documentId,error FROM oz_batch_operation WHERE batch=?').all(row.id);
  const operation = kind => {
    const found = operations.find(o => o.kind === kind);
    if (!found) {
      return { kind, state: kind === 'retireorder' && !snapshot.some(r => r.codes.length) ? 'not_required' : 'ready',
        documentId: null, error: null };
    }
    return found.state === 'confirmed' ? { ...found, error: null } : found;
  };
  const demand = operation('demand'), retire = operation('retireorder');
  const settled = demand.state === 'confirmed' && ['confirmed', 'not_required'].includes(retire.state);
  const intent = db.prepare("SELECT body FROM oz_batch_operation WHERE batch=? AND kind='retireorder'").get(row.id);
  if (intent) {
    const body = parse(intent.body);
    retire.codes = (body.positions ?? []).reduce((n, p) => n + (p.trackingCodes ?? []).length, 0);
    retire.explanation = body.description ?? '';
  }
  return { ...row, snapshot, postings: snapshot.length, units: snapshot.reduce((n, r) => n + r.units.length, 0),
    codes: snapshot.reduce((n, r) => n + r.codes.length, 0), demand, retire,
    issue: settled ? null : (db.prepare('SELECT message FROM oz_batch_issue WHERE batch=?').get(row.id)?.message ?? null) };
}

// All I/O is injected, so the actual HTTP workflow can run against isolated databases/APIs.
export function createOzBatches(io) {
  const busy = new Set();
  const identity = () => ({ account: io.account(), epoch: io.epoch() });
  const get = async id => {
    const db = await io.db();
    const row = db.prepare('SELECT * FROM oz_batch WHERE id=? AND account=?').get(id, io.account());
    if (!row) throw fail('Партия не найдена в этом кабинете');
    return batchView(db, row);
  };
  const current = batch => {
    const { account, epoch } = identity();
    if (batch.account !== account || batch.epoch !== epoch) throw fail('Партия принадлежит другому кабинету или периоду активации — нужна сверка');
  };

  async function freshRows(rows) {
    const out = [], excluded = [];
    const catalog = await io.prepareSnapshots(rows);
    for (const row of rows) {
      try {
        const snapshot = await io.snapshot(row, catalog);
        if (snapshot.cancelled) excluded.push({ posting: row.posting, reason: snapshot.reason || 'Отменено или возвращено в Ozon', cancelled: true });
        else out.push(snapshot);
      } catch (e) { excluded.push({ posting: row.posting, reason: e.message }); }
    }
    return { snapshot: out.sort((a, b) => a.posting.localeCompare(b.posting)), excluded };
  }

  async function preview(supply) {
    if (!/^oz:\d{4}-\d{2}-\d{2}$/.test(supply ?? '')) throw fail('Выберите день сборки Ozon');
    const db = await io.db(), who = identity();
    await io.legacyCheck(supply);
    const rows = db.prepare(`SELECT s.* FROM oz_ship s WHERE s.supply=? AND s.result IS NOT NULL
      AND s.err IS NULL AND s.demandAt IS NULL AND NOT EXISTS
      (SELECT 1 FROM oz_batch_member m WHERE m.account=? AND m.posting=s.posting) ORDER BY s.posting`).all(supply, who.account);
    const { snapshot, excluded } = await freshRows(rows);
    const retired = await io.legacyCodes(supply);
    const selected = snapshot.filter(r => {
      if (r.codes.some(c => retired.has(c.ki) || db.prepare('SELECT 1 FROM oz_batch_code WHERE ki=?').get(c.ki))) {
        excluded.push({ posting: r.posting, reason: 'Коды уже оформлены или закреплены за другой партией — нужна сверка' });
        return false;
      }
      return true;
    });
    if (!selected.length) return { id: null, snapshot: [], postings: 0, units: 0, excluded };
    // A preview token records precisely what the senior sees; later arrivals cannot join it.
    const id = randomUUID();
    db.prepare('INSERT INTO oz_batch_preview VALUES(?,?,?,?,?,?)')
      .run(id, who.account, who.epoch, supply, Date.now(), JSON.stringify(selected));
    return { id, supply, snapshot: selected, postings: selected.length,
      units: selected.reduce((n, r) => n + r.units.length, 0), excluded };
  }

  async function confirm(previewId) {
    const db = await io.db(), who = identity();
    const existing = db.prepare('SELECT id FROM oz_batch WHERE preview=? AND account=?').get(previewId, who.account);
    if (existing) { const batch = await get(existing.id); current(batch); return batch; }
    const p = db.prepare('SELECT * FROM oz_batch_preview WHERE id=? AND account=? AND epoch=?').get(previewId, who.account, who.epoch);
    if (!p) throw fail('Предпросмотр не найден — откройте состав новой партии');
    await io.legacyCheck(p.supply);
    const saved = parse(p.snapshot), retired = await io.legacyCodes(p.supply);
    const rows = saved.map(r => db.prepare('SELECT * FROM oz_ship WHERE posting=?').get(r.posting));
    if (rows.some(r => !r)) throw fail('Журнал сборки изменился — откройте состав заново');
    const checked = await freshRows(rows);
    if (checked.excluded.length || !same(saved, checked.snapshot) || saved.some(r => r.codes.some(c => retired.has(c.ki)))) {
      throw fail('Состав, маркировка или отмены изменились — откройте состав заново');
    }
    if (!same(who, identity())) throw fail('Период активации изменился — откройте состав заново');
    const at = Date.now(), date = day(at), id = randomUUID();
    // No await inside this transaction. UNIQUE(account,posting) arbitrates two phones/processes.
    db.exec('BEGIN IMMEDIATE');
    try {
      const repeat = db.prepare('SELECT id FROM oz_batch WHERE preview=?').get(previewId);
      if (repeat) { db.exec('COMMIT'); return get(repeat.id); }
      const number = db.prepare('SELECT coalesce(max(number),0)+1 n FROM oz_batch WHERE account=? AND day=?').get(who.account, date).n;
      db.prepare('INSERT INTO oz_batch VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, who.account, who.epoch, p.supply, number, date, at, localTime(at), io.author().login, io.author().name, p.snapshot, previewId);
      for (const row of saved) {
        const live = db.prepare('SELECT * FROM oz_ship WHERE posting=?').get(row.posting);
        if (!live || live.demandAt || io.rowStamp(live) !== row.shipStamp) throw fail('Журнал сборки изменился — откройте состав заново');
        io.checkLocal(db, row);
        db.prepare('INSERT INTO oz_batch_member VALUES(?,?,?)').run(who.account, row.posting, id);
        for (const c of row.codes) db.prepare('INSERT INTO oz_batch_code VALUES(?,?,?)').run(c.ki, id, c.orderId);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      if (String(e.message).includes('UNIQUE')) throw fail('Отправление уже закреплено за партией с другого телефона. Обновите список партий');
      throw e;
    }
    return get(id);
  }

  async function validate(batch, retire = false) {
    current(batch);
    const db = await io.db();
    const rows = batch.snapshot.map(r => db.prepare('SELECT * FROM oz_ship WHERE posting=?').get(r.posting));
    if (rows.some(r => !r)) throw fail('В журнале сборки отсутствует отправление партии. Запись остановлена — нужна сверка');
    if (rows.some((r, i) => io.rowStamp(r) !== batch.snapshot[i].shipStamp)) {
      throw fail('Журнал сборки исходной партии изменился — нужна сверка');
    }
    const checked = await freshRows(rows);
    const excluded = new Set(retire ? checked.excluded.filter(r => r.cancelled).map(r => r.posting) : []);
    if (checked.excluded.some(r => !excluded.has(r.posting))
      || !same(batch.snapshot.filter(r => !excluded.has(r.posting)), checked.snapshot)) {
      throw fail('Состав партии, маркировка или статус Ozon изменились. Запись остановлена — нужна сверка' +
        (checked.excluded.length ? `: ${checked.excluded.map(x => `${x.posting}: ${x.reason}`).join('; ')}` : ''));
    }
    for (const r of batch.snapshot) {
      io.checkLocal(db, r);
      if (db.prepare('SELECT batch FROM oz_batch_member WHERE account=? AND posting=?').get(batch.account, r.posting)?.batch !== batch.id
        || r.codes.some(c => db.prepare('SELECT batch FROM oz_batch_code WHERE ki=?').get(c.ki)?.batch !== batch.id)) {
        throw fail('Принадлежность отправления или кода партии не подтверждена');
      }
    }
    const snapshot = batch.snapshot.filter(r => !excluded.has(r.posting));
    return { ...batch, snapshot, codes: snapshot.reduce((n, r) => n + r.codes.length, 0),
      ...(retire && { fullPostings: batchPostings(batch), excluded: checked.excluded,
        retireToken: hash([batch.id, snapshot, checked.excluded]) }) };
  }

  async function positions(kind, id) {
    return readPagedRows(io.ms, `/entity/${kind}/${id}/positions`, { error: fail });
  }
  function verifyHeader(kind, body, doc) {
    if (!doc?.id || doc.externalCode !== body.externalCode || doc.name !== body.name
      || doc.organization?.meta?.href !== body.organization.meta.href
      || (kind === 'demand' && (doc.applicable !== true || doc.store?.meta?.href !== body.store.meta.href
        || doc.agent?.meta?.href !== body.agent.meta.href))
      || (kind === 'retireorder' && ['retireOrderType', 'supportingTransaction', 'supportingTransactionNumber',
        'supportingTransactionDate', 'trackingType', ...(body.description ? ['description'] : [])].some(k => doc[k] !== body[k]))) {
      throw fail('Реквизиты документа партии не совпали — запись остановлена, нужна сверка');
    }
  }
  async function verify(kind, body, doc) {
    verifyHeader(kind, body, doc);
    const got = await positions(kind, doc.id);
    if (io.positionStamp(got) !== io.positionStamp(body.positions) || (kind === 'retireorder' && codeStamp(got) !== codeStamp(body.positions))) {
      throw fail('Состав документа партии не совпал — повторное списание остановлено, нужна сверка');
    }
  }
  const codeStamp = rows => JSON.stringify(rows.flatMap(p => (p.trackingCodes ?? []).map(c =>
    [p.assortment?.meta?.href?.split('?')[0], c.cis, c.type])).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));

  const href = value => value?.meta?.href?.split('?')[0] ?? '';
  const withoutSlots = rows => rows.map(p => ({ ...p, slot: undefined }));
  async function demandSlots(batch) {
    current(batch);
    const db = await io.db();
    const demand = db.prepare("SELECT * FROM oz_batch_operation WHERE batch=? AND kind='demand'").get(batch.id);
    if (demand?.state !== 'confirmed') throw fail('Сначала подтвердите отгрузку этой партии');
    const body = parse(demand.body), doc = await io.ms(`/entity/demand/${demand.documentId}`);
    if (doc?.id !== demand.documentId) throw fail('Документ отгрузки партии заменён — нужна сверка');
    verifyHeader('demand', body, doc);
    // При сохранении отгрузка может вернуться с нулевыми секундами; дату и минуту сохраняем строго.
    const sameMoment = doc.moment === body.moment || (typeof body.moment === 'string'
      && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(body.moment)
      && doc.moment === body.moment.slice(0, 16) + ':00.000');
    if (href(doc.project) !== href(body.project)
      || !sameMoment || ['vatEnabled', 'vatIncluded'].some(k => doc[k] !== body[k])) {
      throw fail('Реквизиты отгрузки изменились — вывод остановлен, нужна сверка');
    }
    const revision = d => hash([d?.id, d?.updated, ...Object.keys(body).filter(k => k !== 'positions')
      .map(k => d?.[k]?.meta ? href(d[k]) : d?.[k])]);
    const actual = await positions('demand', doc.id);
    const latest = await io.ms(`/entity/demand/${demand.documentId}`);
    if (revision(latest) !== revision(doc)) {
      throw fail('Отгрузка изменяется во время сверки — закончите редактирование и повторите вывод');
    }
    // Разрешение касается только ячеек; товар, цена и количество остаются неизменными.
    if (io.positionStamp(withoutSlots(actual)) !== io.positionStamp(withoutSlots(body.positions))) {
      throw fail('Товары, количества или цены отгрузки изменились — вывод остановлен, нужна сверка');
    }
    for (const p of actual) if (p.slot && (!href(p.slot).startsWith(href(body.store) + '/slots/')
      || !/^[\w-]+$/.test(href(p.slot).slice((href(body.store) + '/slots/').length)))) {
      throw fail('Ячейка отгрузки не относится к складу партии — нужна сверка');
    }
    if (io.positionStamp(actual) === io.positionStamp(body.positions)) return null;
    if (typeof doc.updated !== 'string' || !doc.updated.trim()) throw fail('МойСклад не вернул версию изменённой отгрузки — нужна сверка');
    const token = hash([batch.id, batch.account, batch.epoch, doc.id, doc.updated, demand.body, io.positionStamp(actual)]);
    return { token, documentId: doc.id, documentUpdated: doc.updated, original: body.positions, actual,
      accepted: !!db.prepare('SELECT token FROM oz_batch_slot_review WHERE token=? AND batch=?').get(token, batch.id) };
  }
  async function retirePreview(id) {
    const batch = await get(id); current(batch);
    const selected = await validate(batch, true);
    const selection = { codes: selected.codes, excluded: selected.excluded, token: selected.retireToken };
    const review = await demandSlots(batch);
    if (!review || review.accepted) return { slotReview: null, selection };
    const names = new Map();
    async function places(rows) {
      const totals = new Map();
      for (const p of rows) totals.set(href(p.slot), (totals.get(href(p.slot)) ?? 0) + p.quantity);
      const out = [];
      for (const [address, quantity] of [...totals].sort()) {
        if (address && !names.has(address)) names.set(address, await io.slotName(address));
        out.push({ slot: address ? names.get(address) : 'Без ячейки', quantity });
      }
      return out;
    }
    const changes = [], productPrice = p => JSON.stringify([href(p.assortment), p.price ?? 0]);
    for (const key of [...new Set(review.original.map(productPrice))]) {
      const before = review.original.filter(p => productPrice(p) === key);
      const after = review.actual.filter(p => productPrice(p) === key);
      if (io.positionStamp(before) === io.positionStamp(after)) continue;
      const [address, price] = JSON.parse(key);
      const unit = batch.snapshot.flatMap(r => r.units).find(u => u.href.split('?')[0] === address);
      changes.push({ name: unit?.name ?? 'Товар партии', article: unit?.article ?? '', price,
        before: await places(before), after: await places(after) });
    }
    return { slotReview: { token: review.token, changes }, selection };
  }
  async function acceptDemandSlots(batch, token) {
    const review = await demandSlots(batch);
    if (!review || review.accepted) return;
    if (token !== review.token) throw fail('Ячейки отгрузки изменились — откройте вывод заново и подтвердите корректировку');
    const db = await io.db(), author = io.author();
    current(batch);
    // Исходный запрос и журнал допуска не переписываем; подтверждаем только прочитанный состав ячеек.
    db.prepare('INSERT OR IGNORE INTO oz_batch_slot_review VALUES(?,?,?,?,?,?,?,?,?)')
      .run(review.token, batch.id, review.documentId, JSON.stringify(review.original), JSON.stringify(review.actual),
        author.login, author.name, Date.now(), review.documentUpdated);
  }

  async function execute(id, kind, slotToken, retireToken) {
    if (!['demand', 'retireorder'].includes(kind)) throw fail('Неизвестное действие партии');
    const batch = await get(id); current(batch);
    if (busy.has(id)) throw fail('Эта партия уже оформляется — дождитесь результата');
    busy.add(id);
    try {
      const selected = kind === 'retireorder' ? await validate(batch, true) : batch;
      const checkSelection = async () => {
        const fresh = await validate(batch, true);
        if (fresh.retireToken !== selected.retireToken
          || (fresh.excluded.length && retireToken !== fresh.retireToken)) {
          throw fail('Состав вывода изменился — откройте вывод заново и подтвердите исключённые отправления');
        }
      };
      if (kind === 'retireorder') {
        await checkSelection();
        await acceptDemandSlots(batch, slotToken);
        if (!selected.codes) { (await io.db()).prepare('DELETE FROM oz_batch_issue WHERE batch=?').run(id); return get(id); }
      }
      return await io.admit(selected, async () => {
        const db = await io.db();
        if (kind === 'retireorder') await checkSelection();
        else await validate(batch);
        if (kind === 'retireorder') {
          await acceptDemandSlots(batch, slotToken);
          if (!batch.codes) { db.prepare('DELETE FROM oz_batch_issue WHERE batch=?').run(id); return get(id); }
        }
        let op = db.prepare('SELECT * FROM oz_batch_operation WHERE batch=? AND kind=?').get(id, kind);
        if (!op) {
          const body = await io.body(selected, kind);
          // Concurrent processes may both prepare, but only one stored body becomes the intent.
          db.prepare("INSERT OR IGNORE INTO oz_batch_operation VALUES(?,?,?,'prepared',NULL,NULL,?)")
            .run(id, kind, JSON.stringify(body), Date.now());
          op = db.prepare('SELECT * FROM oz_batch_operation WHERE batch=? AND kind=?').get(id, kind);
        }
        const body = parse(op.body);
        if (kind === 'retireorder' && codeStamp(body.positions) !== codeStamp((await io.body(selected, kind)).positions)) {
          throw fail('Состав сохранённого вывода отличается от актуальных кодов — нужна сверка, повторная запись остановлена');
        }
        const found = await io.ms(`/entity/${kind}?filter=externalCode=${encodeURIComponent(body.externalCode)}`);
        if (!Array.isArray(found.rows) || found.rows.length > 1 || (found.meta?.size ?? 0) > 1) throw fail('Найдено несколько документов партии — нужна сверка');
        let doc = found.rows[0];
        if (doc) {
          if (op.documentId && doc.id !== op.documentId) throw fail('Документ партии заменён — нужна сверка');
          await verify(kind, body, doc);
          await io.reconcile(kind, body, doc);
          if (op.state === 'confirmed') { db.prepare('DELETE FROM oz_batch_issue WHERE batch=?').run(id); return get(id); }
        } else {
          if (op.state === 'attempted' && await io.reconcileAbsent?.(kind, body)) {
            db.prepare("UPDATE oz_batch_operation SET state='prepared',error=NULL,updatedAt=? WHERE batch=? AND kind=? AND state='attempted'")
              .run(Date.now(), id, kind);
            op = db.prepare('SELECT * FROM oz_batch_operation WHERE batch=? AND kind=?').get(id, kind);
          }
          // A missing document after any attempt is ambiguous, not permission to create another.
          if (op.state !== 'prepared') throw fail('Исход записи неизвестен, документ пока не найден. Повторное создание остановлено — нужна сверка в МойСкладе');
          if (kind === 'retireorder') await checkSelection();
          else await validate(batch);
          if (kind === 'retireorder') await acceptDemandSlots(batch, slotToken);
          const claimed = db.prepare("UPDATE oz_batch_operation SET state='attempted',updatedAt=? WHERE batch=? AND kind=? AND state='prepared'")
            .run(Date.now(), id, kind);
          if (!claimed.changes) throw fail('Запись этой партии уже начата с другого телефона — обновите состояние');
          doc = await io.ms(`/entity/${kind}`, body);
          if (!doc?.id) throw fail('МойСклад не вернул ID — нужна сверка');
          // Read the header and every page, including when POST returned an incomplete object.
          doc = await io.ms(`/entity/${kind}/${doc.id}`);
          await verify(kind, body, doc);
        }
        const finish = d => d.prepare("UPDATE oz_batch_operation SET state='confirmed',documentId=?,error=NULL,updatedAt=? WHERE batch=? AND kind=?")
          .run(doc.id, Date.now(), id, kind);
        if (kind === 'demand') await io.confirmDemand(batch, finish);
        else finish(db);
        db.prepare('DELETE FROM oz_batch_issue WHERE batch=?').run(id);
        return get(id);
      });
    } catch (e) {
      (await io.db()).prepare('INSERT INTO oz_batch_issue VALUES(?,?) ON CONFLICT(batch) DO UPDATE SET message=excluded.message').run(id, e.message);
      (await io.db()).prepare('UPDATE oz_batch_operation SET error=?,updatedAt=? WHERE batch=? AND kind=?')
        .run(e.message, Date.now(), id, kind);
      throw e;
    } finally { busy.delete(id); }
  }

  async function list() {
    const db = await io.db();
    return { batches: db.prepare('SELECT * FROM oz_batch WHERE account=? ORDER BY createdAt DESC,number DESC').all(io.account()).map(r => batchView(db, r)),
      legacy: db.prepare(`SELECT s.supply,count(*) postings,sum(CASE WHEN s.demandAt IS NOT NULL THEN 1 ELSE 0 END) processed,
        EXISTS(SELECT 1 FROM oz_demand_pending p WHERE p.supply=s.supply) pending FROM oz_ship s
        WHERE NOT EXISTS(SELECT 1 FROM oz_batch_member m WHERE m.account=? AND m.posting=s.posting)
        GROUP BY s.supply ORDER BY s.supply DESC`).all(io.account()) };
  }
  return { preview, confirm, execute, retirePreview, list, get, validate, verify, positions };
}

export const ozShipStamp = row => hash([row.posting, row.supply, row.at, row.result, row.err, row.items]);
