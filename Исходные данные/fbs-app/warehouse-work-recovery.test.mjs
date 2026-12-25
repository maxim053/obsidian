import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { inventoryFixture } from './test-support/inventory-fixture.mjs';

test('Склад: сохранённое намерение переживает сутки, рестарт и добавление к вчерашней истории', async t => {
  const f = await inventoryFixture(); t.after(() => f.close());
  f.state.stocks = [20, 1];
  const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
  const call = (path, body) => f.request(path, body, cookie);
  const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  const code = n => '010462045861087121' + String(n).padStart(13, '0');
  const scan = (n, rest = {}) => call('/spread/scan', { src: 'A-111', dst: 'B-222', acc: '1', code: code(n), ...rest });
  const upstream = globalThis.fetch;
  let failure = null;
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url), pending = failure;
    if (pending && u.hostname === 'api.moysklad.ru' && options.method === 'POST' && pending.matches(u.pathname)) {
      failure = null;
      if (pending.before) throw Error('Учебный обрыв до записи');
      await upstream(url, options);
      throw Error('Учебная потеря ответа после записи');
    }
    return upstream(url, options);
  };
  t.after(() => { globalThis.fetch = upstream; });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const nextDay = () => t.mock.timers.tick(25 * 3600000);
  const documents = type => f.state.docs.filter(d => d.type === type);
  const quantity = doc => doc.positions.reduce((sum, p) => sum + p.quantity, 0);

  await t.test('создание перемещения: потерянный ответ, блок снятия скана, рестарт и повтор завтра', async () => {
    ok(await scan(1));
    failure = { matches: path => path.endsWith('/entity/move') };
    assert.equal((await call('/spread/move', { src: 'A-111' })).status, 502);
    assert.equal(documents('move').length, 1);
    const db = new DatabaseSync(join(f.dir, 'fbs.db'), { readOnly: true });
    const row = db.prepare('select id, at from spread where ki = ?').get(code(1)); db.close();
    assert.equal((await call(`/spread/undo?id=${row.id}&at=${row.at}`, {})).status, 409);
    await (await import('./server.mjs')).closeDb();
    f.state.stocks[0] = 19; nextDay();
    ok(await call('/spread/move', { src: 'A-111' }));
    assert.equal(documents('move').length, 1);
    assert.equal(quantity(documents('move')[0]), 1);
    assert.equal((await call('/spread/move', { src: 'A-111' })).status, 400);
  });

  await t.test('вчерашний sent не скрывает потерянное сегодняшнее дописывание', async () => {
    ok(await scan(2)); ok(await call('/spread/move', { src: 'A-111' }));
    assert.equal(documents('move').length, 2);
    ok(await scan(3));
    failure = { matches: path => /\/entity\/move\/[^/]+\/positions$/.test(path) };
    assert.equal((await call('/spread/move', { src: 'A-111' })).status, 502);
    assert.equal(quantity(documents('move')[1]), 2);
    nextDay();
    ok(await call('/spread/move', { src: 'A-111' }));
    assert.equal(documents('move').length, 2);
    assert.equal(quantity(documents('move')[1]), 2);
    assert.equal((await call('/spread/move', { src: 'A-111' })).status, 400);
  });

  await t.test('приход после потерянного ответа не создаёт второй черновик завтра', async () => {
    ok(await scan(10, { acc: '2' }));
    ok(await scan(11, { acc: '2', enter: true }));
    failure = { matches: path => path.endsWith('/entity/enter') };
    assert.equal((await call('/spread/move', { src: 'A-111' })).status, 502);
    assert.equal(documents('enter').length, 1);
    nextDay(); ok(await call('/spread/move', { src: 'A-111' }));
    assert.equal(documents('enter').length, 1); assert.equal(quantity(documents('enter')[0]), 1);
  });

  await t.test('задание на перемещение использует тот же сохранённый запрос после смены дня', async () => {
    const created = ok(await call('/task', { goodId: 'good-1', dst: 'B-222', qty: 1 }));
    const id = created.task.id;
    ok(await call('/task/scan', { id, src: 'A-111', acc: '1', code: code(20) }));
    const count = documents('move').length;
    failure = { matches: path => path.endsWith('/entity/move') };
    assert.equal((await call('/task/move', { id })).status, 502);
    assert.equal((await call('/task/close', { id, force: true })).status, 409);
    nextDay(); ok(await call('/task/move', { id }));
    assert.equal(documents('move').length, count + 1);
    const state = ok(await call('/task?id=' + id)); assert.equal(state.sent, 1);
  });

  await t.test('неподтверждённое отсутствие документа не разрешает новый POST завтра', async () => {
    ok(await scan(30));
    failure = { before: true, matches: path => path.endsWith('/entity/move') };
    const count = documents('move').length;
    assert.equal((await call('/spread/move', { src: 'A-111' })).status, 502);
    nextDay();
    const blocked = await call('/spread/move', { src: 'A-111' });
    assert.ok(blocked.status >= 400, JSON.stringify(blocked.body));
    assert.match(blocked.body.error, /неизвестен|сверк/);
    assert.equal(documents('move').length, count);
  });
});
