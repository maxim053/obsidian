import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('WB: чтение поставок отличает пустоту от ошибки и ограничивает пагинацию', async t => {
  const f = await batchFixture(); t.after(() => f.close());
  process.env.WB_TOKEN_1 = 'synthetic-wb';
  f.manifest.accounts.push({ id: '1', platform: 'wb' });
  writeFileSync(f.activation, JSON.stringify(f.manifest));
  const cookie = f.cookie.replace('fbs_acc=oz', 'fbs_acc=1');
  let page, cursors;
  const downstream = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const u = new URL(url);
    if (u.hostname === 'marketplace-api.wildberries.ru' && ['/api/v3/supplies', '/api/v3/orders/new'].includes(u.pathname)) {
      cursors.push(u.searchParams.get('next'));
      assert.ok(cursors.length <= 3, 'Пагинация не должна зацикливаться');
      const result = page(cursors.length);
      return new Response(typeof result === 'string' ? result : JSON.stringify(result), { headers: { 'content-type': 'application/json' } });
    }
    return downstream(url, options);
  };
  const request = fn => { page = fn; cursors = []; return f.request('/assembly', undefined, cookie); };
  const full = Array.from({ length: 1000 }, (_, i) => ({ id: `ARCHIVE-${i}`, name: `Архив ${i}`, done: true }));
  await t.test('неполный HTTP 200 и битый JSON не становятся пустой лентой', async () => {
    for (const value of [{}, { supplies: null }, { supplies: {} }, '{']) {
      const r = await request(() => value);
      assert.equal(r.status, 502, JSON.stringify(r.body));
      assert.match(r.body.error, /WB.*(?:ответ|список)/);
      assert.equal(cursors.length, 1);
    }
  });
  await t.test('повтор курсора прекращается на второй странице', async () => {
    const r = await request(() => ({ supplies: full, next: 42 }));
    assert.equal(r.status, 502);
    assert.match(r.body.error, /WB.*(?:курсор|пагинац)/);
    assert.deepEqual(cursors, ['0', '42']);
  });
  await t.test('явная пустота остаётся успешной после ошибок', async () => {
    const r = await request(() => ({ supplies: [], next: 0 }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.orders, []); assert.deepEqual(r.body.supplies, []);
  });
  await t.test('большой курсор сохраняет все цифры до следующей страницы', async () => {
    const exact = '1792470482084400001';
    const r = await request(n => n === 1 ? '{"supplies":' + JSON.stringify(full) + ',"next":' + exact + '}' : { supplies: [], next: 0 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(cursors, ['0', exact]);
  });
  await t.test('повреждённая очередь новых заданий не означает ноль заказов', async () => {
    page = () => ({}); cursors = [];
    const bad = await f.request('/assembly/new', undefined, cookie);
    assert.equal(bad.status, 502); assert.match(bad.body.error, /полного ответа/);
    page = () => ({ orders: [] }); cursors = [];
    const empty = await f.request('/assembly/new', undefined, cookie);
    assert.equal(empty.status, 200); assert.equal(empty.body.count, 0);
  });
});
