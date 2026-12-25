import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('Учётные записи: пароль, отзыв сессии и серверные роли', async t => {
  const f = await batchFixture(); t.after(() => f.close());
  const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  const login = async (name, password) => {
    const r = await f.request('/login', { login: name, password });
    assert.equal(r.status, 204, JSON.stringify(r.body));
    return r.headers['set-cookie'].split(';')[0] + '; fbs_acc=oz';
  };
  const create = (name, role = 'picker') => f.request('/users', { create: true, login: name, role, name: `Учебный ${name}`, password: 'test-password' });
  await t.test('новую учётку нельзя создать с отсутствующим или пустым паролем', async () => {
    for (const password of [undefined, '', 'abc']) {
      const r = await f.request('/users', { create: true, login: 'invalid-pass', role: 'picker', password });
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.equal(f.db.prepare('SELECT count(*) n FROM user WHERE login=?').get('invalid-pass').n, 0);
    }
  });
  await t.test('второй вход вытесняет первый, logout гасит скопированную cookie', async () => {
    ok(await create('devices'));
    const first = await login('devices', 'test-password'), second = await login('devices', 'test-password');
    assert.equal((await f.request('/me', undefined, first)).status, 401);
    assert.equal((await f.request('/me', undefined, second)).status, 200);
    assert.equal((await f.request('/logout', {}, second)).status, 204);
    assert.equal((await f.request('/me', undefined, second)).status, 401);
  });
  await t.test('смена пароля отзывает старую сессию, новый вход работает', async () => {
    ok(await create('password-reset'));
    const old = await login('password-reset', 'test-password');
    ok(await f.request('/users', { login: 'password-reset', password: 'new-test-password' }));
    assert.equal((await f.request('/me', undefined, old)).status, 401);
    const fresh = await login('password-reset', 'new-test-password');
    assert.equal((await f.request('/me', undefined, fresh)).status, 200);
  });
  await t.test('выключение и повторное включение не оживляют старую сессию', async () => {
    ok(await create('disabled-user'));
    const old = await login('disabled-user', 'test-password');
    ok(await f.request('/users', { login: 'disabled-user', disabled: true }));
    assert.equal((await f.request('/me', undefined, old)).status, 401);
    ok(await f.request('/users', { login: 'disabled-user', disabled: false }));
    assert.equal((await f.request('/me', undefined, old)).status, 401);
    assert.equal((await f.request('/me', undefined, await login('disabled-user', 'test-password'))).status, 200);
  });
  await t.test('прямые API соблюдают лесенку ролей и текущую роль из БД', async () => {
    ok(await create('senior-user', 'lead')); ok(await create('picker-user'));
    const senior = await login('senior-user', 'test-password'), picker = await login('picker-user', 'test-password');
    assert.equal((await f.request('/users', undefined, picker)).status, 403);
    assert.equal((await f.request('/users', { login: 'senior-user', role: 'admin' }, senior)).status, 400);
    assert.equal((await f.request('/users', { login: 'admin', password: 'forbidden' }, senior)).status, 403);
    ok(await f.request('/users', { login: 'picker-user', password: 'allowed-new-password' }, senior));
    assert.equal((await f.request('/users', { login: 'admin', disabled: true })).status, 400);
    assert.equal((await f.request('/users', { login: 'admin', role: 'picker' })).status, 400);
    ok(await f.request('/users', { login: 'senior-user', role: 'picker' }));
    assert.equal((await f.request('/users', undefined, senior)).status, 403);
    const me = ok(await f.request('/me', undefined, senior)); assert.equal(me.role, 'picker');
    assert.ok(ok(await f.request('/users')).users.every(u => !('hash' in u) && !('sid' in u)));
  });
  await t.test('выключение старшего во время сверки останавливает внешнюю запись', async () => {
    ok(await create('writer-user', 'lead'));
    const writer = await login('writer-user', 'test-password');
    await f.add('AUTH-GUARD');
    const preview = ok(await f.call('preview', { supply: 'oz:2026-10-15' }));
    const batch = ok(await f.call('confirm', { previewId: preview.id }));
    f.controls.onRead = () => f.db.prepare('UPDATE user SET disabled=1 WHERE login=?').run('writer-user');
    const count = f.writes.length;
    try {
      const result = await f.request('/assembly/oz/batches/demand', { batchId: batch.id }, writer);
      assert.notEqual(result.status, 200, JSON.stringify(result.body));
      assert.match(result.body.error, /доступ|сесси|полномочи/i);
      assert.equal(f.writes.length, count, 'отзыв доступа не допускает POST документа');
      f.controls.onRead = null;
      ok(await f.call('demand', { batchId: batch.id }));
      assert.equal(f.writes.length, count + 1, 'действующий администратор продолжает прежнюю партию');
    } finally { f.controls.onRead = null; }
  });
});
