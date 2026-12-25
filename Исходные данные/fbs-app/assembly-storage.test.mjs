import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('Скан сборки: атомарность записи и принадлежность кода товару', async t => {
  const f = await batchFixture(); t.after(() => f.close());
  const supply = 'oz:2026-10-15', sku = '2048073564799';
  const scan = n => '010204807356479921' + String(n).padStart(13, '0') + '\x1d91ABCD\x1d92TEST';
  async function pending(posting) {
    await f.add(posting, { marked: false, status: 'awaiting_packaging' });
    f.postings.get(posting).products[0].sku = 10;
    f.db.prepare('DELETE FROM oz_ship WHERE posting=?').run(posting);
  }
  const row = posting => f.db.prepare("SELECT ki,scan FROM mark WHERE src='oz' AND orderId=?").get(posting);
  await t.test('отказ записи отметки не оставляет отдельно занятый КИ', async () => {
    await pending('storage-atomic');
    f.db.exec("CREATE TRIGGER fail_done BEFORE INSERT ON done WHEN NEW.key='oz:storage-atomic' BEGIN SELECT RAISE(ABORT,'synthetic disk write failure'); END");
    try {
      const r = await f.request('/assembly/ki', { supply, orderId: 'storage-atomic', sku, ki: scan(1) });
      assert.equal(r.status, 502);
      assert.equal(row('storage-atomic'), undefined, 'КИ и отметка должны откатиться вместе');
      assert.equal(f.db.prepare('SELECT count(*) n FROM done WHERE key=?').get('oz:storage-atomic').n, 0);
    } finally { f.db.exec('DROP TRIGGER fail_done'); }
  });
  await t.test('код другого товара не записывается через прямой API', async () => {
    await pending('wrong-product');
    const r = await f.request('/assembly/ki', { supply, orderId: 'wrong-product', sku,
      ki: '0101234567890123210000000000002\x1d91ABCD\x1d92TEST' });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(row('wrong-product'), undefined);
  });
  await t.test('обычный скан и повтор сохраняют ровно одну связку и полный DataMatrix', async () => {
    await pending('storage-ok');
    const body = { supply, orderId: 'storage-ok', sku, ki: scan(3) };
    assert.equal((await f.request('/assembly/ki', body)).status, 200);
    assert.equal((await f.request('/assembly/ki', body)).status, 409);
    assert.equal(row('storage-ok').scan, scan(3));
    assert.equal(f.db.prepare('SELECT count(*) n FROM done WHERE key=?').get('oz:storage-ok').n, 1);
    await f.server.closeDb();
    assert.equal(row('storage-ok').scan, scan(3));
  });
});
