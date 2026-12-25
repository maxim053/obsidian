import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { MARKING_ACTION, markingDigest, withAdmittedMarking, assertTransportAdmission,
  operationalRouteBlocked, backgroundProcessingAllowed } from './admission.mjs';

test('список Ozon v4 разрешён только как читающий POST', () => {
  assert.doesNotThrow(() => assertTransportAdmission({ kind: 'oz', path: '/v4/posting/fbs/unfulfilled/list', method: 'POST' }));
  assert.throws(() => assertTransportAdmission({ kind: 'oz', path: '/v4/posting/fbs/unfulfilled/list', method: 'PUT' }));
});

test('допуск новых заказов: отказ по умолчанию, точная операция и сохранение запрета повторов', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fbs-admission-'));
  const state = join(dir, 'attempts'); mkdirSync(state, { mode: 0o700 });
  const policyFile = join(dir, 'policy.json');
  const beforeEnv = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^(WB_|OZON_|MS_|FBS_|DATA_DIR|APP_PIN|SESSION_SECRET)/.test(key)) delete process.env[key];
  const now = Date.now();
  const boundary = new Date(now - 3600000).toISOString();
  Object.assign(process.env, { FBS_ADMISSION_FILE: policyFile, FBS_ADMISSION_STATE_DIR: state,
    FBS_NEW_ORDER_NOT_BEFORE: boundary, DATA_DIR: join(dir, 'data'), APP_PIN_LEAD: 'synthetic-only',
    SESSION_SECRET: 'synthetic-only', WB_TOKEN_1: 'synthetic-only', WB_TOKEN_2: 'synthetic-only',
    OZON_CLIENT_ID: 'synthetic-only', OZON_API_KEY: 'synthetic-only', WB_WRITE: '1', OZON_WRITE: '1' });
  const sgtin = 'synthetic-marking-code';
  const request = { account: '1', orderId: '900001', sgtin };
  const approval = () => ({ approvalId: 'synthetic-approval-1', platform: 'wb', account: '1', orderId: '900001',
    action: MARKING_ACTION, createdAt: new Date(now - 1800000).toISOString(), observedAt: new Date(now).toISOString(),
    operationState: 'not_performed', split: false, cancelled: false, returned: false,
    outcomeKnown: true, identityVerified: true, evidenceRef: 'synthetic-fixture', payloadSha256: markingDigest(sgtin) });
  const policy = (a = [approval()]) => ({ version: 1, notBefore: boundary,
    expiresAt: new Date(now + 3600000).toISOString(), approvals: a });
  const save = value => writeFileSync(policyFile, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  const check = () => withAdmittedMarking(request, () => true);
  const transport = () => assertTransportAdmission({ kind: 'wb', path: '/api/v3/orders/900001/meta/sgtin',
    method: 'PUT', body: { sgtins: [sgtin] }, account: '1' });
  const realFetch = globalThis.fetch;
  let network = 0;
  globalThis.fetch = async () => { network++; throw new Error('unexpected network blocked'); };
  let runtime;
  t.after(async () => {
    await runtime?.closeDb(); globalThis.fetch = realFetch;
    for (const key of Object.keys(process.env)) if (!(key in beforeEnv)) delete process.env[key];
    Object.assign(process.env, beforeEnv);
    rmSync(dir, { recursive: true, force: true });
  });

  await t.test('отсутствующий, битый, пустой и просроченный реестр', () => {
    assert.throws(check, /нет точного/);
    for (const value of ['{', policy([]), { ...policy(), expiresAt: boundary },
      { ...policy(), notBefore: new Date(now - 7200000).toISOString() }]) { save(value); assert.throws(check, /нет точного/); }
  });
  await t.test('старое/неизвестное/исполненное, отмена, возврат, split и устаревший срез', () => {
    for (const patch of [{ createdAt: new Date(now - 7200000).toISOString() }, { createdAt: undefined },
      { operationState: 'performed' }, { operationState: 'unknown' }, { split: true }, { outcomeKnown: false },
      { identityVerified: false }, { cancelled: true }, { returned: true },
      { observedAt: new Date(now - 20 * 60000).toISOString() }]) {
      save(policy([{ ...approval(), ...patch }])); assert.throws(check, /нет точного/);
    }
  });
  await t.test('кабинет, платформа, действие, дочерний номер и payload не расширяют допуск', () => {
    for (const patch of [{ account: '2' }, { platform: 'oz' }, { action: 'oz.ship' },
      { orderId: '900001-1' }, { payloadSha256: markingDigest('other') }]) {
      save(policy([{ ...approval(), ...patch }])); assert.throws(check, /нет точного/);
    }
    save(policy([approval(), approval()])); assert.throws(check, /нет точного/);
  });
  await t.test('без внутреннего контекста transport закрывает все внешние записи', () => {
    save(policy());
    for (const args of [
      { kind: 'wb', path: '/api/v3/orders/900001/meta/sgtin', method: 'PUT', body: { sgtins: [sgtin] }, account: '1' },
      { kind: 'wb', path: '/api/v3/supplies/S/deliver', method: 'PATCH' },
      { kind: 'oz', path: '/v4/posting/fbs/ship', method: 'POST' },
      { kind: 'ms', path: '/entity/customerorder', method: 'POST', body: [] },
      { kind: 'ms', path: '/entity/demand/X', method: 'DELETE' },
      { kind: 'unknown', path: '/anything', method: 'GET' },
    ]) assert.throws(() => assertTransportAdmission(args), /нет точного/);
    assert.equal(network, 0);
  });
  await t.test('положительный точный mock, изменение контекста и повтор запрещены', () => {
    save(policy()); let writes = 0;
    withAdmittedMarking(request, () => {
      assert.throws(() => assertTransportAdmission({ kind: 'wb', path: '/api/v3/orders/900002/meta/sgtin',
        method: 'PUT', body: { sgtins: [sgtin] }, account: '1' }), /нет точного/);
      assert.throws(() => assertTransportAdmission({ kind: 'wb', path: '/api/v3/orders/900001/meta/sgtin',
        method: 'PUT', body: { sgtins: [sgtin] }, account: '2' }), /нет точного/);
      transport(); writes++;
      assert.throws(transport, /нет точного/);
    });
    assert.equal(writes, 1); assert.equal(readdirSync(state).length, 1);
    assert.throws(() => withAdmittedMarking(request, transport), /нет точного/);
  });
  await t.test('после рестарта и нового approvalId нельзя повторить попытку с неизвестным исходом', () => {
    save(policy([{ ...approval(), approvalId: 'new-approval' }]));
    const moduleUrl = pathToFileURL(resolve('admission.mjs')).href;
    const source = `import {withAdmittedMarking,assertTransportAdmission} from ${JSON.stringify(moduleUrl)};
      let denied=false;try{withAdmittedMarking(${JSON.stringify(request)},()=>assertTransportAdmission({kind:'wb',path:'/api/v3/orders/900001/meta/sgtin',method:'PUT',body:{sgtins:['synthetic-marking-code']},account:'1'}))}catch(e){denied=e.code==='FBS_ADMISSION_DENIED'};
      if(!denied)process.exit(2);`;
    execFileSync(process.execPath, ['--input-type=module', '-e', source], { env: process.env, stdio: 'pipe' });
    assert.equal(readdirSync(state).length, 1);
  });
  await t.test('реестр перечитывается после очереди, отзыв не использует старый допуск', () => {
    save(policy([{ ...approval(), orderId: '900010' }]));
    withAdmittedMarking({ ...request, orderId: '900010' }, () => {
      save(policy([]));
      assert.throws(() => assertTransportAdmission({ kind: 'wb', path: '/api/v3/orders/900010/meta/sgtin',
        method: 'PUT', body: { sgtins: [sgtin] }, account: '1' }), /нет точного/);
    });
  });

  runtime = await import('./server.mjs');
  const requestHttp = async (url, method = 'GET', body = {}, cookie = '') => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { url, method, headers: { cookie }, socket: { remoteAddress: '127.0.0.1' } });
    const result = {};
    await runtime.handler(req, { writeHead(status, headers = {}) { result.status = status; result.cookie = headers['set-cookie']?.split(';')[0]; },
      end(text) { result.body = text ? JSON.parse(text) : null; } });
    return result;
  };
  await t.test('GET label и старые операционные маршруты не открывают SQLite/не вызывают сеть', async () => {
    for (const url of ['/assembly/oz/label?id=900001', '/assembly/done', '/assembly/take', '/assembly/demand',
      '/assembly/retire', '/slot/check', '/spread/move', '/task/move', '/wb/api/v3/stocks/1', '/ms/entity/demand']) {
      assert.equal((await requestHttp(url, url.includes('label') ? 'GET' : 'POST')).status, 423);
    }
    assert.equal(existsSync(join(process.env.DATA_DIR, 'fbs.db')), false);
    assert.equal(network, 0); assert.equal(backgroundProcessingAllowed(), false);
    assert.equal(operationalRouteBlocked('/assembly/oz/label'), true);
  });
  await t.test('Ozon transport не открывается старым OZON_WRITE', async () => {
    await assert.rejects(runtime.runAs('oz', () => runtime.oz('/v4/posting/fbs/ship', { posting_number: '001-1' })), /нет точного/);
    await assert.rejects(runtime.unpostOrders([{ id: 'old-order' }]), /нет точного/);
    assert.equal(network, 0);
  });
  await t.test('адресный HTTP: штатная роль и WB_WRITE, пустой реестр, затем один точный mock', async () => {
    const login = await requestHttp('/login', 'POST', { login: 'admin', password: 'synthetic-only' });
    assert.equal(login.status, 204);
    const cookie = `${login.cookie}; fbs_acc=1`;
    const body = { orderId: '900020', sgtin };
    const rolesDb = new DatabaseSync(join(process.env.DATA_DIR, 'fbs.db'));
    rolesDb.prepare("update user set role='picker' where login='admin'").run();
    assert.equal((await requestHttp('/assembly/guard/marking', 'POST', body, cookie)).status, 403);
    rolesDb.prepare("update user set role='admin' where login='admin'").run();
    rolesDb.close();
    save(policy([]));
    assert.equal((await requestHttp('/assembly/guard/marking', 'POST', body, cookie)).status, 423);
    save(policy([{ ...approval(), orderId: body.orderId, approvalId: 'http-approval' }]));
    delete process.env.WB_WRITE;
    assert.equal((await requestHttp('/assembly/guard/marking', 'POST', body, cookie)).status, 405);
    process.env.WB_WRITE = '1';
    let writes = 0;
    globalThis.fetch = async (url, options) => {
      assert.equal(url, 'https://marketplace-api.wildberries.ru/api/v3/orders/900020/meta/sgtin');
      assert.equal(options.method, 'PUT'); assert.deepEqual(JSON.parse(options.body), { sgtins: [sgtin] });
      writes++; return new Response(null, { status: 204 });
    };
    assert.equal((await requestHttp('/assembly/guard/marking', 'POST', body, cookie)).status, 200);
    assert.equal((await requestHttp('/assembly/guard/marking', 'POST', body, cookie)).status, 423);
    assert.equal(writes, 1);
    save(policy([{ ...approval(), orderId: '900021', approvalId: 'lost-response' }]));
    globalThis.fetch = async () => { writes++; throw new Error('synthetic response lost after write'); };
    assert.equal((await requestHttp('/assembly/guard/marking', 'POST', { ...body, orderId: '900021' }, cookie)).status, 502);
    assert.equal((await requestHttp('/assembly/guard/marking', 'POST', { ...body, orderId: '900021' }, cookie)).status, 423);
    assert.equal(writes, 2, 'потерянный ответ не повторяется');
    const db = new DatabaseSync(join(process.env.DATA_DIR, 'fbs.db'));
    for (const name of ['mark', 'done', 'oz_ship', 'reserve_pending', 'oz_demand_pending']) {
      assert.equal(db.prepare(`select count(*) n from ${name}`).get().n, 0);
    }
    db.close();
  });
  await t.test('native startup не исполняет существующую очередь резерва', async () => {
    await runtime.closeDb();
    const dbFile = join(process.env.DATA_DIR, 'fbs.db');
    const db = new DatabaseSync(dbFile);
    db.prepare('insert into reserve_pending(src,name,supply,retryAt) values(?,?,?,?)').run('wb', 'old-order', 'old-supply', 0);
    db.close();
    const sentinel = join(dir, 'network-attempt');
    const preload = join(dir, 'block-network.mjs');
    writeFileSync(preload, `import{writeFileSync}from'node:fs';globalThis.fetch=async()=>{writeFileSync(${JSON.stringify(sentinel)},'attempt');throw Error('network blocked')};`);
    const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, resolve('server.mjs')],
      { env: { ...process.env, PORT: '0', HOST: '127.0.0.1' }, stdio: 'pipe', windowsHide: true });
    let output = ''; child.stdout.on('data', chunk => { output += chunk; });
    await new Promise((resolveWait, reject) => {
      child.once('error', reject);
      setTimeout(() => { child.kill(); resolveWait(); }, 1500);
    });
    await new Promise(resolveExit => child.exitCode !== null ? resolveExit() : child.once('exit', resolveExit));
    assert.match(output, /localhost:/); assert.equal(existsSync(sentinel), false);
    const after = new DatabaseSync(dbFile);
    assert.equal(after.prepare('select count(*) n from reserve_pending').get().n, 1);
    after.close();
  });
});
