import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('Ozon: вывод исключает отмены, сохраняя исходную партию и отгрузку', async t => {
  const f = await batchFixture();
  t.after(() => f.close());
  const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  const blocked = r => assert.ok([409, 423].includes(r.status), JSON.stringify(r));
  const make = async (postings, supply) => {
    for (const [id, quantity] of postings) await f.add(id, { quantity, supply });
    const p = ok(await f.call('preview', { supply }));
    const b = ok(await f.call('confirm', { previewId: p.id }));
    return ok(await f.call('demand', { batchId: b.id }));
  };
  const preview = async b => ok(await f.call('retire-preview', { batchId: b.id }));
  const run = (b, p) => f.call('retire', { batchId: b.id, retireToken: p?.selection.token });
  const cancel = id => {
    f.postings.get(id).status = 'cancelled';
    f.postings.get(id).cancellation.cancel_reason = 'Покупатель отказался при вручении: товар не подошёл';
  };
  let batch, before, selection;
  const immutable = b => ({
    batch: f.db.prepare('SELECT * FROM oz_batch WHERE id=?').get(b.id),
    members: f.db.prepare('SELECT * FROM oz_batch_member WHERE batch=? ORDER BY posting').all(b.id),
    codes: f.db.prepare('SELECT * FROM oz_batch_code WHERE batch=? ORDER BY ki').all(b.id),
    demand: f.db.prepare("SELECT * FROM oz_batch_operation WHERE batch=? AND kind='demand'").get(b.id),
    document: structuredClone(f.documents.get(b.demand.documentId)),
  });

  await t.test('44 отправления, 50 кодов: два отказа оставляют 48 кодов и показывают причины', async () => {
    const postings = Array.from({ length: 44 }, (_, i) => [`retire-${String(i).padStart(2, '0')}`, i < 6 ? 2 : 1]);
    batch = await make(postings, 'oz:2026-10-16');
    before = immutable(batch);
    cancel('retire-42'); cancel('retire-43');
    selection = await preview(batch);
    assert.equal(selection.selection.codes, 48);
    assert.deepEqual(selection.selection.excluded.map(r => r.posting), ['retire-42', 'retire-43']);
    assert.ok(selection.selection.excluded.every(r => /Покупатель отказался/.test(r.reason)));
    assert.deepEqual(immutable(batch), before);
    assert.equal(f.writes.filter(w => w.kind === 'retireorder').length, 0);
    blocked(await run(batch));
    assert.equal(f.writes.filter(w => w.kind === 'retireorder').length, 0);
  });

  await t.test('документ содержит ровно 48 нужных кодов; повтор не создаёт документ', async () => {
    const result = ok(await run(batch, selection));
    assert.equal(result.codes, 50);
    assert.equal(result.retire.codes, 48);
    assert.match(result.retire.explanation, /retire-42/);
    const doc = f.documents.get(result.retire.documentId);
    const codes = doc.positions.flatMap(p => p.trackingCodes.map(c => c.cis)).sort();
    assert.deepEqual(codes, batch.snapshot.filter(r => !['retire-42', 'retire-43'].includes(r.posting)).flatMap(r => r.codes.map(c => c.ki)).sort());
    assert.equal(new Set(codes).size, 48);
    assert.equal(doc.positions.reduce((n, p) => n + p.quantity, 0), 48);
    const count = f.writes.length;
    ok(await run(batch, selection));
    assert.equal(f.writes.length, count);
    assert.deepEqual(immutable(batch), before);
    const ledger = new DatabaseSync(join(f.dir, 'state', 'new-orders.sqlite'), { readOnly: true });
    try {
      const resource = ledger.prepare("SELECT orders_json FROM resource WHERE kind='ms.retireorder' AND id=?").get(doc.id);
      assert.equal(JSON.parse(resource.orders_json).length, 42);
      assert.ok(!JSON.parse(resource.orders_json).includes('retire-42'));
    } finally { ledger.close(); }
  });

  await t.test('новая отмена после предпросмотра требует повторного подтверждения', async () => {
    const b = await make([['changed-a', 1], ['changed-b', 1]], 'oz:2026-10-17');
    const p = await preview(b), count = f.writes.length;
    cancel('changed-a');
    blocked(await run(b, p));
    assert.equal(f.writes.length, count);
    const fresh = await preview(b);
    assert.equal(fresh.selection.codes, 1);
    ok(await run(b, fresh));
  });

  await t.test('неизвестный ответ Ozon и изменение маркировки не считаются отменой', async () => {
    const b = await make([['invalid-a', 1], ['invalid-b', 1]], 'oz:2026-10-18');
    const count = f.writes.length;
    f.postings.get('invalid-a').status = '';
    blocked(await f.call('retire-preview', { batchId: b.id }));
    f.postings.get('invalid-a').status = 'awaiting_deliver';
    cancel('invalid-b');
    f.db.prepare("UPDATE mark SET wbAt=NULL WHERE orderId='invalid-b'").run();
    blocked(await f.call('retire-preview', { batchId: b.id }));
    assert.equal(f.writes.length, count);
  });

  await t.test('все отправления отменены: 0 кодов, без пустого документа', async () => {
    const b = await make([['all-cancelled', 1]], 'oz:2026-10-19');
    cancel('all-cancelled');
    const p = await preview(b), count = f.writes.length;
    assert.equal(p.selection.codes, 0);
    ok(await run(b, p));
    assert.equal(f.writes.length, count);
    assert.equal(f.db.prepare("SELECT 1 FROM oz_batch_operation WHERE batch=? AND kind='retireorder'").get(b.id), undefined);
  });

  await t.test('потеря ответа вывода восстанавливает один документ с прежними исключениями', async () => {
    const b = await make([['lost-good', 1], ['lost-cancelled', 1]], 'oz:2026-10-20');
    const saved = immutable(b);
    cancel('lost-cancelled');
    const p = await preview(b);
    f.controls.lose = 'retireorder';
    assert.equal((await run(b, p)).status, 502);
    const count = f.writes.length;
    await f.server.closeDb();
    ok(await run(b, p));
    assert.equal(f.writes.length, count);
    assert.deepEqual(immutable(b), saved);
  });
});
