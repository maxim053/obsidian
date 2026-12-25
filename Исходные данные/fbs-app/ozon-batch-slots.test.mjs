import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('Ozon: изменение ячеек требует точного подтверждения и сохраняет историю партии', async t => {
  const f = await batchFixture();
  let ledger;
  t.after(async () => { ledger?.close(); await f.close(); });
  const fixtureFetch = globalThis.fetch;
  const slots = [{ id: 'slot-a', name: 'A-101' }, { id: 'slot-b', name: 'B-202' }, { id: 'slot-c', name: 'C-303' }];
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url), path = u.pathname.replace('/api/remap/1.2', '');
    const reply = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
    if (u.hostname === 'api.moysklad.ru') {
      if (path === '/report/stock/byslot/current') return reply([{ assortmentId: 'shirt', slotId: 'slot-a', stock: 1000 }]);
      const match = /^\/entity\/store\/([^/]+)\/slots(?:\/([^/]+))?$/.exec(path);
      if (match) {
        const rows = slots.map(slot => ({ ...slot, meta: { type: 'slot', mediaType: 'application/json',
          href: `https://api.moysklad.ru/api/remap/1.2/entity/store/${match[1]}/slots/${slot.id}` } }));
        return reply(match[2] ? rows.find(slot => slot.id === match[2]) : { rows });
      }
    }
    return fixtureFetch(url, options);
  };
  const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  const blocked = r => { assert.ok([409, 423].includes(r.status), JSON.stringify(r)); return r; };
  const make = async (posting, quantity = 1) => {
    await f.add(posting, { quantity });
    const p = ok(await f.call('preview', { supply: 'oz:2026-10-15' }));
    const b = ok(await f.call('confirm', { previewId: p.id }));
    return ok(await f.call('demand', { batchId: b.id }));
  };
  const doc = b => f.documents.get(b.demand.documentId);
  let revision = 0;
  const setSlots = (b, distribution) => {
    const original = JSON.parse(f.db.prepare("SELECT body FROM oz_batch_operation WHERE batch=? AND kind='demand'").get(b.id).body);
    doc(b).positions = distribution.map(([id, quantity]) => ({ ...structuredClone(original.positions[0]), quantity,
      slot: { meta: { href: `${original.store.meta.href}/slots/${id}`, type: 'slot', mediaType: 'application/json' } } }));
    doc(b).updated = `2026-10-16 15:00:${String(++revision).padStart(2, '0')}.000`;
  };
  const reviews = b => f.db.prepare('SELECT * FROM oz_batch_slot_review WHERE batch=? ORDER BY rowid').all(b.id).map(row => ({ ...row }));
  const immutable = b => {
    ledger ??= new DatabaseSync(join(f.dir, 'state', 'new-orders.sqlite'), { readOnly: true });
    const original = f.db.prepare("SELECT * FROM oz_batch_operation WHERE batch=? AND kind='demand'").get(b.id);
    const resource = ledger.prepare("SELECT * FROM resource WHERE kind='ms.demand' AND id=?").get(b.demand.documentId);
    return {
      original,
      batch: f.db.prepare('SELECT * FROM oz_batch WHERE id=?').get(b.id),
      resource,
      operation: ledger.prepare('SELECT * FROM operation WHERE key=?').get(resource.creator),
      orders: ledger.prepare('SELECT * FROM operation_order WHERE operation_key=? ORDER BY order_id').all(resource.creator),
    };
  };
  const review = async b => {
    const result = ok(await f.call('retire-preview', { batchId: b.id }));
    assert.ok(result.slotReview?.token);
    assert.ok(result.slotReview.changes.length);
    return result.slotReview;
  };
  let first, before, approved, firstReview;

  await t.test('50 кодов: предпросмотр показывает ячейки, без подтверждения запись запрещена', async () => {
    first = await make('slots-50', 50);
    before = immutable(first);
    assert.equal(ok(await f.call('retire-preview', { batchId: first.id })).slotReview, null);
    setSlots(first, [['slot-b', 20], ['slot-c', 30]]);
    const count = f.writes.length;
    blocked(await f.call('retire', { batchId: first.id }));
    approved = await review(first);
    assert.equal(approved.changes.length, 1);
    assert.equal(approved.changes[0].article, 'АРТ-10');
    assert.match(approved.changes[0].name, /Рубашка/);
    assert.deepEqual(approved.changes[0].before, [{ slot: 'A-101', quantity: 50 }]);
    assert.deepEqual(approved.changes[0].after, [{ slot: 'B-202', quantity: 20 }, { slot: 'C-303', quantity: 30 }]);
    assert.equal(f.writes.length, count);
    assert.equal(reviews(first).length, 0);
    assert.deepEqual(immutable(first), before);
  });

  await t.test('токен устаревает при изменении точного распределения по ячейкам', async () => {
    const count = f.writes.length;
    setSlots(first, [['slot-b', 30], ['slot-c', 20]]);
    blocked(await f.call('retire', { batchId: first.id, slotToken: approved.token }));
    const changed = await review(first);
    assert.notEqual(changed.token, approved.token);
    approved = changed;
    assert.equal(f.writes.length, count);
    assert.equal(reviews(first).length, 0);
    assert.deepEqual(immutable(first), before);
  });

  await t.test('точное подтверждение выводит все 50 кодов и сохраняет исходное намерение', async () => {
    const count = f.writes.length;
    const started = Date.now();
    const result = ok(await f.call('retire', { batchId: first.id, slotToken: approved.token }));
    assert.equal(result.retire.state, 'confirmed');
    assert.equal(f.writes.length, count + 1);
    assert.equal(f.writes.at(-1).kind, 'retireorder');
    const withdrawal = f.documents.get(result.retire.documentId);
    const codes = withdrawal.positions.flatMap(p => p.trackingCodes.map(c => c.cis)).sort();
    assert.deepEqual(codes, first.snapshot.flatMap(r => r.codes.map(c => c.ki)).sort());
    assert.equal(codes.length, 50);
    assert.equal(withdrawal.positions.reduce((n, p) => n + p.quantity, 0), 50);
    assert.equal(reviews(first).length, 1);
    firstReview = structuredClone(reviews(first)[0]);
    assert.equal(firstReview.token, approved.token);
    assert.equal(firstReview.documentId, first.demand.documentId);
    assert.equal(firstReview.documentUpdated, doc(first).updated);
    assert.equal(firstReview.author, 'admin');
    assert.equal(firstReview.authorName, first.authorName);
    assert.ok(firstReview.createdAt >= started && firstReview.createdAt <= Date.now());
    assert.deepEqual(JSON.parse(firstReview.original), JSON.parse(before.original.body).positions);
    assert.deepEqual(JSON.parse(firstReview.actual), doc(first).positions);
    assert.deepEqual(immutable(first), before);
    assert.equal(ok(await f.call('retire-preview', { batchId: first.id })).slotReview, null);
  });

  await t.test('повтор и новый процесс используют сохранённое подтверждение без второго документа', async () => {
    const count = f.writes.length;
    ok(await f.call('retire', { batchId: first.id }));
    assert.equal(f.writes.length, count);
    await f.server.closeDb();
    writeFileSync(join(f.dir, 'synthetic-state.json'), JSON.stringify(f.save()));
    const child = spawnSync(process.execPath, ['test-support/ozon-batch-restart.mjs', f.dir, first.id, 'retire'],
      { encoding: 'utf8', timeout: 30000 });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.deepEqual(reviews(first), [firstReview]);
    assert.deepEqual(immutable(first), before);
  });

  await t.test('последующее изменение ячеек требует новой сверки и дописывает историю', async () => {
    const count = f.writes.length;
    setSlots(first, [['slot-c', 50]]);
    blocked(await f.call('retire', { batchId: first.id }));
    blocked(await f.call('retire', { batchId: first.id, slotToken: approved.token }));
    setSlots(first, [['slot-b', 30], ['slot-c', 20]]);
    blocked(await f.call('retire', { batchId: first.id, slotToken: approved.token }));
    const changed = await review(first);
    assert.notEqual(changed.token, approved.token);
    ok(await f.call('retire', { batchId: first.id, slotToken: changed.token }));
    assert.equal(f.writes.length, count);
    const history = reviews(first);
    assert.equal(history.length, 2);
    assert.deepEqual(history[0], firstReview);
    assert.deepEqual(immutable(first), before);
  });

  await t.test('подтверждение ячеек не разрешает менять товар, количество, цену или реквизиты', async st => {
    const b = await make('slots-invalid', 2);
    const source = immutable(b);
    setSlots(b, [['slot-b', 2]]);
    const token = (await review(b)).token;
    const valid = structuredClone(doc(b));
    const cases = [
      ['цена', d => d.positions[0].price++],
      ['количество', d => d.positions[0].quantity++],
      ['товар', d => { d.positions[0].assortment.meta.href += '-other'; }],
      ['название', d => { d.name += ' изменено'; }],
      ['внешний ключ', d => { d.externalCode += '-other'; }],
      ['организация', d => { d.organization.meta.href += '-other'; }],
      ['склад', d => { d.store.meta.href += '-other'; }],
      ['контрагент', d => { d.agent.meta.href += '-other'; }],
      ['проект', d => { d.project.meta.href += '-other'; }],
      ['проведение', d => { d.applicable = false; }],
      ['время документа', d => { d.moment = '2026-01-01 00:00:00.000'; }],
      ['НДС в цене', d => { d.vatIncluded = false; }],
      ['нет версии документа', d => { delete d.updated; }],
    ];
    for (const [name, mutate] of cases) await st.test(name, async () => {
      f.documents.set(b.demand.documentId, structuredClone(valid));
      mutate(doc(b));
      const count = f.writes.length;
      blocked(await f.call('retire-preview', { batchId: b.id }));
      blocked(await f.call('retire', { batchId: b.id, slotToken: token }));
      assert.equal(f.writes.length, count);
      assert.equal(reviews(b).length, 0);
      assert.deepEqual(immutable(b), source);
    });
    f.documents.set(b.demand.documentId, valid);
  });

  await t.test('смена маркировки или отмена после предпросмотра блокирует вывод', async st => {
    const b = await make('slots-eligibility');
    setSlots(b, [['slot-b', 1]]);
    const token = (await review(b)).token;
    const mark = f.db.prepare('SELECT * FROM mark WHERE orderId=?').get('slots-eligibility');
    for (const change of ['wbAt', 'ki', 'cancelled']) await st.test(change, async () => {
      if (change === 'wbAt') f.db.prepare('UPDATE mark SET wbAt=NULL WHERE orderId=?').run(mark.orderId);
      if (change === 'ki') f.db.prepare('UPDATE mark SET ki=? WHERE orderId=?').run(mark.ki.slice(0, -1) + 'X', mark.orderId);
      if (change === 'cancelled') f.postings.get('slots-eligibility').status = 'cancelled';
      try {
        const count = f.writes.length;
        const preview = await f.call('retire-preview', { batchId: b.id });
        if (change === 'cancelled') assert.equal(ok(preview).selection.codes, 0);
        else blocked(preview);
        const result = await f.call('retire', { batchId: b.id, slotToken: token });
        blocked(result);
        assert.equal(f.writes.length, count);
        assert.equal(reviews(b).length, 0);
      } finally {
        f.db.prepare('UPDATE mark SET wbAt=?,ki=? WHERE orderId=?').run(mark.wbAt, mark.ki, mark.orderId);
        f.postings.get('slots-eligibility').status = 'awaiting_deliver';
      }
    });
  });

  await t.test('нулевые секунды МойСклада допускаются, изменение минуты блокирует вывод', async () => {
    await f.add('slots-rounded-time');
    const preview = ok(await f.call('preview', { supply: 'oz:2026-10-15' }));
    let b = ok(await f.call('confirm', { previewId: preview.id }));
    const at = Math.floor(Date.now() / 60000) * 60000 + 18000;
    f.db.prepare('UPDATE oz_batch SET createdAt=? WHERE id=?').run(at, b.id);
    b = ok(await f.call('demand', { batchId: b.id }));
    const original = immutable(b), originalMoment = doc(b).moment;
    assert.match(originalMoment, /:18\.000$/);
    const rounded = originalMoment.slice(0, 16) + ':00.000';
    doc(b).moment = rounded;
    setSlots(b, [['slot-b', 1]]);
    const checked = await review(b);
    doc(b).moment = rounded.slice(0, 14) + (rounded.slice(14, 16) === '00' ? '01' : '00') + ':00.000';
    const count = f.writes.length;
    blocked(await f.call('retire-preview', { batchId: b.id }));
    blocked(await f.call('retire', { batchId: b.id, slotToken: checked.token }));
    assert.equal(f.writes.length, count);
    doc(b).moment = rounded;
    ok(await f.call('retire', { batchId: b.id, slotToken: checked.token }));
    assert.deepEqual(immutable(b), original);
    assert.equal(doc(b).moment, rounded);
  });

  await t.test('один товар с двумя ценами показывает отдельное распределение каждой цены', async () => {
    const b = await make('slots-prices', 2);
    const body = JSON.parse(f.db.prepare("SELECT body FROM oz_batch_operation WHERE batch=? AND kind='demand'").get(b.id).body);
    const position = body.positions[0];
    body.positions = [['slot-a', 100], ['slot-b', 200]].map(([id, price]) => ({ ...structuredClone(position), quantity: 1, price,
      slot: { meta: { href: `${body.store.meta.href}/slots/${id}`, type: 'slot', mediaType: 'application/json' } } }));
    // Согласованная синтетическая история: обычное создание сейчас использует одну цену товара.
    f.db.prepare("UPDATE oz_batch_operation SET body=? WHERE batch=? AND kind='demand'").run(JSON.stringify(body), b.id);
    Object.assign(doc(b), structuredClone(body));
    const sourceLedger = new DatabaseSync(join(f.dir, 'state', 'new-orders.sqlite'));
    try {
      const resource = sourceLedger.prepare("SELECT creator FROM resource WHERE kind='ms.demand' AND id=?").get(b.demand.documentId);
      const hash = createHash('sha256').update(JSON.stringify(['POST', '/entity/demand', body])).digest('hex');
      sourceLedger.prepare('UPDATE operation SET payload_hash=?,response_body=? WHERE key=?').run(hash, JSON.stringify(doc(b)), resource.creator);
    } finally { sourceLedger.close(); }
    const source = immutable(b), count = f.writes.length;
    doc(b).positions[0].price = 200;
    doc(b).positions[1].price = 100;
    doc(b).updated = '2026-10-16 16:00:00.000';
    const changed = await review(b);
    assert.deepEqual(changed.changes.map(({ price, before, after }) => ({ price, before, after })).sort((a, b) => a.price - b.price), [
      { price: 100, before: [{ slot: 'A-101', quantity: 1 }], after: [{ slot: 'B-202', quantity: 1 }] },
      { price: 200, before: [{ slot: 'B-202', quantity: 1 }], after: [{ slot: 'A-101', quantity: 1 }] },
    ]);
    blocked(await f.call('retire', { batchId: b.id }));
    const result = ok(await f.call('retire', { batchId: b.id, slotToken: changed.token }));
    assert.equal(result.retire.state, 'confirmed');
    assert.equal(f.writes.length, count + 1);
    assert.deepEqual(immutable(b), source);
  });

  await t.test('токен другой партии и роль сборщика не дают права подтвердить ячейки', async () => {
    const b = await make('slots-permissions');
    setSlots(b, [['slot-b', 1]]);
    const token = (await review(b)).token;
    const count = f.writes.length;
    blocked(await f.call('retire', { batchId: b.id, slotToken: approved.token }));
    ok(await f.request('/users', { create: true, login: 'picker', name: 'Сборщик', password: 'isolated-picker', role: 'picker' }));
    const login = await f.request('/login', { login: 'picker', password: 'isolated-picker' });
    const cookie = login.headers['set-cookie'].split(';')[0] + '; fbs_acc=oz';
    assert.equal((await f.request('/assembly/oz/batches/retire-preview', { batchId: b.id }, cookie)).status, 403);
    assert.equal((await f.request('/assembly/oz/batches/retire', { batchId: b.id, slotToken: token }, cookie)).status, 403);
    assert.equal(f.writes.length, count);
    assert.equal(reviews(b).length, 0);
  });
});
