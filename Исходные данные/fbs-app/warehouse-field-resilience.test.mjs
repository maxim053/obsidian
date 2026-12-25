import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import vm from 'node:vm';
import { warehouseCycleFixture } from './test-support/warehouse-cycle-fixture.mjs';

const ok = (r) => {
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};

const makeKi = (serial13) => `010204807356479921${serial13}` + String.fromCharCode(29) + '91AAAA' + String.fromCharCode(29) + '92CRYPTO';
const waitReserveSettled = async (f, count = 0) => {
  for (let i = 0; i < 100 && f.db.prepare('SELECT count(*) c FROM reserve_pending_v2').get().c > count; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
};

const mode = process.env.FBS_RESILIENCE_CASE;
const cases = ['oz-batches', 'oz-ship', 'wb-marking', 'slot-work', 'wb-remake-demand', 'reserves-and-users', 'client-vm'];

if (!mode) {
  for (const name of cases) {
    test(`Устойчивость на складе (${name})`, () => {
      const env = { ...process.env, FBS_RESILIENCE_CASE: name };
      delete env.NODE_TEST_CONTEXT;
      const child = spawnSync(process.execPath, ['--test', import.meta.filename], { env, encoding: 'utf8', timeout: 45_000 });
      assert.equal(child.status, 0, child.stdout + child.stderr);
    });
  }
} else if (mode === 'oz-batches') {
  test(mode, async (t) => {
    const f = await warehouseCycleFixture();
    t.after(() => f.close());
    process.env.FBS_WORKERS_ENABLED = '1';
    const lead = await f.login('lead', 'oz');
    const assembly = ok(await f.request('/assembly', undefined, lead));
    const supply = assembly.supply.id;

    const upstream = globalThis.fetch;
    let force412Retire = false;
    globalThis.fetch = async (url, options = {}) => {
      const u = new URL(url);
      if (force412Retire && u.hostname === 'api.moysklad.ru' && u.pathname.endsWith('/entity/retireorder') && options.method === 'POST') {
        force412Retire = false;
        return new Response(JSON.stringify({ errors: [{ code: 1065, error: 'Недостаточно прав/поля' }] }), {
          status: 412,
          headers: { 'content-type': 'application/json' },
        });
      }
      return upstream(url, options);
    };

    ok(await f.request('/assembly/ki', { supply, orderId: 'CYCLE-002#10#1', sku: '2048073564799', ki: makeKi('OZONBATCH0001') }, lead));
    ok(await f.request('/assembly/ki', { supply, orderId: 'CYCLE-002#10#2', sku: '2048073564799', ki: makeKi('OZONBATCH0002') }, lead));
    for (let i = 0; i < 100 && !f.db.prepare('SELECT result FROM oz_ship WHERE posting=?').get('CYCLE-002')?.result; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(f.db.prepare('SELECT result FROM oz_ship WHERE posting=?').get('CYCLE-002')?.result);

    const preview1 = ok(await f.request('/assembly/oz/batches/preview', { supply }, lead));
    const batch1 = ok(await f.request('/assembly/oz/batches/confirm', { previewId: preview1.id }, lead));

    f.state.faults.push({ path: '/api/remap/1.2/entity/demand', method: 'POST', mode: 'status', status: 503, remaining: 1 });
    const failed503 = await f.request('/assembly/oz/batches/demand', { batchId: batch1.id }, lead);
    assert.ok(failed503.status >= 400);
    assert.equal(f.documents.size, 0);

    const recoveredDemand = ok(await f.request('/assembly/oz/batches/demand', { batchId: batch1.id }, lead));
    assert.equal(recoveredDemand.demand.state, 'confirmed');
    assert.equal(f.documents.size, 1);
    await waitReserveSettled(f);

    const retPreview = ok(await f.request('/assembly/oz/batches/retire-preview', { batchId: batch1.id }, lead));
    assert.ok(retPreview.selection?.token);
    force412Retire = true;
    const failed412 = await f.request('/assembly/oz/batches/retire', {
      batchId: batch1.id, retireToken: retPreview.selection.token, slotToken: retPreview.slotReview?.token,
    }, lead);
    assert.ok(failed412.status >= 400);
    const recoveredRetire = ok(await f.request('/assembly/oz/batches/retire', {
      batchId: batch1.id, retireToken: retPreview.selection.token, slotToken: retPreview.slotReview?.token,
    }, lead));
    assert.equal(recoveredRetire.retire.state, 'confirmed');
    assert.equal(f.documents.size, 2);

    ok(await f.request('/assembly/done', { supply, orderIds: ['CYCLE-003'] }, lead));
    for (let i = 0; i < 100 && !f.db.prepare('SELECT result FROM oz_ship WHERE posting=?').get('CYCLE-003')?.result; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const preview2 = ok(await f.request('/assembly/oz/batches/preview', { supply }, lead));
    const batch2 = ok(await f.request('/assembly/oz/batches/confirm', { previewId: preview2.id }, lead));
    f.state.faults.push({ path: '/api/remap/1.2/entity/demand', method: 'POST', mode: 'status', status: 500, remaining: 1 });
    const failed500 = await f.request('/assembly/oz/batches/demand', { batchId: batch2.id }, lead);
    assert.ok(failed500.status >= 400);
    const stillBlocked = await f.request('/assembly/oz/batches/demand', { batchId: batch2.id }, lead);
    assert.equal(stillBlocked.status, 409, JSON.stringify(stillBlocked.body));
    assert.equal(f.documents.size, 2);
    await waitReserveSettled(f);
  });
} else if (mode === 'oz-ship') {
  test(mode, async (t) => {
    const f = await warehouseCycleFixture();
    t.after(() => f.close());
    process.env.FBS_WORKERS_ENABLED = '1';
    const lead = await f.login('lead', 'oz');
    const assembly = ok(await f.request('/assembly', undefined, lead));
    const supply = assembly.supply.id;

    ok(await f.request('/assembly/done', { supply, orderIds: ['CYCLE-001#20#1'] }, lead));

    f.state.faults.push({ path: '/v6/fbs/posting/product/exemplar/set', method: 'POST', mode: 'status', status: 503, remaining: 1 });
    ok(await f.request('/assembly/ki', { supply, orderId: 'CYCLE-001#10#1', sku: '2048073564799', ki: makeKi('OZONEXEMP0001') }, lead));
    for (let i = 0; i < 100; i++) {
      const row = f.db.prepare('SELECT err FROM oz_ship WHERE posting=?').get('CYCLE-001');
      if (row?.err && !row.err.includes('Ожидается подтверждение')) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const afterExErr = f.db.prepare('SELECT err, result FROM oz_ship WHERE posting=?').get('CYCLE-001');
    assert.ok(afterExErr?.err && !afterExErr.err.includes('Ожидается подтверждение') && !afterExErr.result);
    assert.equal(f.postings.get('CYCLE-001').status, 'awaiting_packaging');

    f.state.faults.push({ path: '/v4/posting/fbs/ship', method: 'POST', mode: 'status', status: 503, remaining: 1 });
    const ship503 = await f.request('/assembly/oz/complete', { supply, orderId: 'CYCLE-001' }, lead);
    assert.equal(ship503.status, 409, JSON.stringify(ship503.body));
    assert.equal(f.postings.get('CYCLE-001').status, 'awaiting_packaging');

    const complete = ok(await f.request('/assembly/oz/complete', { supply, orderId: 'CYCLE-001' }, lead));
    assert.equal(complete.posting, 'CYCLE-001');
    assert.equal(f.postings.get('CYCLE-001').status, 'awaiting_deliver');
    assert.ok(f.db.prepare('SELECT result FROM oz_ship WHERE posting=?').get('CYCLE-001')?.result);
  });
} else if (mode === 'wb-marking') {
  test(mode, async (t) => {
    const f = await warehouseCycleFixture();
    t.after(() => f.close());
    process.env.FBS_WORKERS_ENABLED = '1';
    const lead = await f.login('lead', '1');

    const taken = ok(await f.request('/assembly/take', { count: 3 }, lead));
    const supply = taken.supplyId;
    await waitReserveSettled(f);

    f.state.faults.push({ path: '/api/v3/orders/910003/meta/sgtin', method: 'PUT', mode: 'status', status: 503, remaining: 1 });
    ok(await f.request('/assembly/ki', { supply, orderId: 910003, sku: '2048073564799', ki: makeKi('WB503RESEND01') }, lead));

    for (let i = 0; i < 100 && !f.state.events.some((e) => e.path === '/api/v3/orders/910003/meta/sgtin' && e.status === 503); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(f.db.prepare("SELECT wbAt FROM mark WHERE src='wb' AND orderId='910003'").get().wbAt, null);

    f.state.faults.push({ path: '/api/v3/orders/910003/meta/sgtin', method: 'PUT', mode: 'status', status: 503, remaining: 1 });
    const resendErr = ok(await f.request('/assembly/resend', { supply }, lead));
    assert.equal(resendErr.sent, 0);
    assert.equal(resendErr.left, 1);
    assert.ok(Array.isArray(resendErr.errors) && resendErr.errors.length === 1);
    assert.equal(resendErr.errors[0].orderId, '910003');
    assert.match(resendErr.errors[0].error, /503/);

    const resendOk = ok(await f.request('/assembly/resend', { supply }, lead));
    assert.equal(resendOk.sent, 1);
    assert.equal(resendOk.left, 0);
    assert.ok(f.db.prepare("SELECT wbAt FROM mark WHERE src='wb' AND orderId='910003'").get().wbAt > 0);
  });
} else if (mode === 'slot-work') {
  test(mode, async (t) => {
    const f = await warehouseCycleFixture();
    t.after(() => f.close());
    const picker = await f.login('picker', '1');

    const upstream = globalThis.fetch;
    let force412 = false;
    globalThis.fetch = async (url, options = {}) => {
      const u = new URL(url);
      if (force412 && u.hostname === 'api.moysklad.ru' && u.pathname.endsWith('/entity/move') && options.method === 'POST') {
        force412 = false;
        return new Response(JSON.stringify({ errors: [{ code: 1065, error: 'Недостаточно прав/поля' }] }), {
          status: 412,
          headers: { 'content-type': 'application/json' },
        });
      }
      return upstream(url, options);
    };

    // 1) 503 на первом вызове оставляет attempted (503), но второй вызов сверяет отсутствие и сразу проходит.
    f.state.faults.push({ path: '/api/remap/1.2/entity/move', method: 'POST', mode: 'status', status: 503, remaining: 1 });
    const r503 = await f.request('/slot/move', {
      from: 'A-111', to: 'B-222', items: [{ id: 'bag', acc: '1', qty: 1 }], workId: 'resilience-slot-503-01',
    }, picker);
    assert.equal(r503.status, 502);
    assert.equal(f.documents.size, 0);

    const okAfter503 = ok(await f.request('/slot/move', {
      from: 'A-111', to: 'B-222', items: [{ id: 'bag', acc: '1', qty: 1 }], workId: 'resilience-slot-503-02',
    }, picker));
    assert.equal(okAfter503.docs.length, 1);
    assert.equal(f.documents.size, 1);

    // 2) 412 (код 1065) сразу даёт workOutcome: 'not_started' и повтор проходит.
    force412 = true;
    const r412 = await f.request('/slot/move', {
      from: 'A-111', to: 'B-222', items: [{ id: 'bag', acc: '1', qty: 1 }], workId: 'resilience-slot-412-01',
    }, picker);
    assert.equal(r412.status, 502);
    assert.equal(r412.body.workOutcome, 'not_started');

    const okAfter412 = ok(await f.request('/slot/move', {
      from: 'A-111', to: 'B-222', items: [{ id: 'bag', acc: '1', qty: 1 }], workId: 'resilience-slot-412-02',
    }, picker));
    assert.equal(okAfter412.docs.length, 1);
    assert.equal(f.documents.size, 2);

    // 3) 500 сохраняет строгий блок (409 на новой работе).
    f.state.faults.push({ path: '/api/remap/1.2/entity/move', method: 'POST', mode: 'status', status: 500, remaining: 1 });
    const r500 = await f.request('/slot/move', {
      from: 'A-111', to: 'B-222', items: [{ id: 'bag', acc: '1', qty: 1 }], workId: 'resilience-slot-500-01',
    }, picker);
    assert.equal(r500.status, 502);
    assert.notEqual(r500.body.workOutcome, 'not_started');

    const blocked = await f.request('/slot/move', {
      from: 'A-111', to: 'B-222', items: [{ id: 'bag', acc: '1', qty: 1 }], workId: 'resilience-slot-500-02',
    }, picker);
    assert.equal(blocked.status, 409);
    assert.equal(f.documents.size, 2);
  });
} else if (mode === 'wb-remake-demand') {
  test(mode, async (t) => {
    const f = await warehouseCycleFixture();
    t.after(() => f.close());
    const lead = await f.login('lead', '1');

    const taken = ok(await f.request('/assembly/take', { count: 2 }, lead));
    const supply = taken.supplyId;
    await waitReserveSettled(f);
    const demandDoc = [...f.documents.values()].find((d) => d.kind === 'demand');
    assert.ok(demandDoc);
    assert.equal(demandDoc.positions.reduce((s, p) => s + p.quantity, 0), 2);

    await f.server.closeDb();
    demandDoc.positions = [{ ...demandDoc.positions[0], quantity: 1 }];
    const ledger = new DatabaseSync(join(f.dir, 'state', 'new-orders.sqlite'));
    try {
      ledger.prepare("UPDATE resource SET orders_json=? WHERE kind='ms.demand' AND account='1' AND id=?")
        .run(JSON.stringify(['910001']), demandDoc.id);
    } finally {
      ledger.close();
    }

    const res = ok(await f.request('/assembly/demand', { supply }, lead));
    assert.equal(res.orders, 2);
    assert.equal(demandDoc.positions.reduce((s, p) => s + p.quantity, 0), 2);
  });
} else if (mode === 'reserves-and-users') {
  test(mode, async (t) => {
    const f = await warehouseCycleFixture();
    t.after(() => f.close());
    process.env.FBS_WORKERS_ENABLED = '1';
    const lead = await f.login('lead', '1');
    const picker = await f.login('picker', '1');

    const upstream = globalThis.fetch;
    let emptyDict = false;
    globalThis.fetch = async (url, options = {}) => {
      const u = new URL(url);
      if (u.hostname === 'api.moysklad.ru') {
        if (u.pathname.endsWith('/entity/customerorder/customer-910001/positions')) {
          return new Response(JSON.stringify({ rows: [{ quantity: 1, reserve: 0 }] }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        if (u.pathname.includes('/entity/customentity/')) {
          return new Response(JSON.stringify({
            rows: emptyDict ? [] : [
              { name: 'Второй Сотрудник', meta: { href: 'https://api.moysklad.ru/api/remap/1.2/entity/customentity/synthetic-employee', type: 'customentity' } },
              { name: 'picker', meta: { href: 'https://api.moysklad.ru/api/remap/1.2/entity/customentity/synthetic-employee-2', type: 'customentity' } },
            ],
          }), { headers: { 'content-type': 'application/json' } });
        }
      }
      return upstream(url, options);
    };

    emptyDict = true;
    const warned = ok(await f.request('/users', { create: true, login: 'novice1', name: 'Новый Сотрудник', password: 'pass1234', role: 'picker' }, lead));
    assert.match(warned.warning, /нет в справочнике сотрудников МойСклада/);
    emptyDict = false;
    const clean = ok(await f.request('/users', { create: true, login: 'novice2', name: 'Второй Сотрудник', password: 'pass1234', role: 'picker' }, lead));
    assert.equal(clean.warning, undefined);

    const taken = ok(await f.request('/assembly/take', { count: 1 }, lead));
    const supply = taken.supplyId;
    await waitReserveSettled(f);

    f.state.orders[0].wbStatus = 'canceled';
    f.state.orders[0].supplierStatus = 'cancel';
    const customer = f.state.customers.find((c) => c.id === 'customer-910001');
    customer.applicable = true;
    customer.demands = [];

    await f.server.closeDb();
    const db = new DatabaseSync(join(f.dir, 'data', 'fbs.db'));
    try {
      db.prepare('INSERT INTO reserve_pending_v2(epoch,account,src,name,supply,createdAt,retryAt,tries,lastError) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(f.manifest.activationId, '1', 'wb', '910001', supply, Date.now(), Date.now() + 600_000, 3, 'МойСклад 429: лимит');
    } finally {
      db.close();
    }

    assert.equal((await f.request('/assembly/reserves', undefined, picker)).status, 403);
    const queueBefore = ok(await f.request('/assembly/reserves', undefined, lead));
    assert.equal(queueBefore.total, 1);
    assert.equal(queueBefore.items[0].name, '910001');
    assert.equal(queueBefore.items[0].lastError, 'МойСклад 429: лимит');

    const queueAfter = ok(await f.request('/assembly/reserves', {}, lead));
    assert.equal(queueAfter.total, 0);

    const ozLead = await f.login('lead', 'oz');
    const ozFeed = ok(await f.request('/assembly', undefined, ozLead));
    const ozSupply = ozFeed.supply.id;
    ok(await f.request('/assembly/done', { supply: ozSupply, orderIds: ['CYCLE-003'] }, ozLead));
    for (let i = 0; i < 100 && !f.db.prepare('SELECT result FROM oz_ship WHERE posting=?').get('CYCLE-003')?.result; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const p = ok(await f.request('/assembly/oz/batches/preview', { supply: ozSupply }, ozLead));
    const b = ok(await f.request('/assembly/oz/batches/confirm', { previewId: p.id }, ozLead));
    ok(await f.request('/assembly/oz/batches/demand', { batchId: b.id }, ozLead));
    await waitReserveSettled(f);
    const ozDoc = [...f.documents.values()].find((d) => d.kind === 'demand' && d.externalCode?.includes(b.id));
    assert.ok(ozDoc);
    ozDoc.positions[0].quantity = 99;
    await f.server.closeDb();
    const db2 = new DatabaseSync(join(f.dir, 'data', 'fbs.db'));
    try {
      db2.prepare('INSERT INTO reserve_pending_v2(epoch,account,src,name,supply,createdAt,retryAt,tries,lastError) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(f.manifest.activationId, 'oz', 'oz', 'CYCLE-003', b.id, Date.now(), 0, 0, null);
    } finally {
      db2.close();
    }
    const ozQueue = ok(await f.request('/assembly/reserves', {}, ozLead));
    assert.equal(ozQueue.total, 1);
    assert.match(ozQueue.items[0].lastError, new RegExp(`«${ozDoc.name}» \\(99 вместо 1 шт\\.\\)`));

    const slotInfo = ok(await f.request('/slot?name=A-111', undefined, picker));
    const bag = slotInfo.items.find((x) => x.id === 'bag' && x.acc === '1');
    assert.ok(bag && bag.stock >= 1);
    ok(await f.request('/slot/count', {
      slot: 'A-111', items: [{ id: 'bag', acc: '1', stock: bag.stock, counted: bag.stock - 1 }], workId: 'resilience-count-draft-01',
    }, picker));
    const lossDoc = [...f.documents.values()].find((d) => d.kind === 'loss');
    assert.ok(lossDoc);
    const repeatCount = await f.request('/slot/count', {
      slot: 'A-111', items: [{ id: 'bag', acc: '1', stock: bag.stock, counted: bag.stock - 1 }], workId: 'resilience-count-draft-02',
    }, picker);
    assert.equal(repeatCount.status, 409);
    assert.ok(repeatCount.body.error.includes(`«${lossDoc.name}»`), repeatCount.body.error);

    // Журнал клиентских ошибок: запись от сборщика, чтение и поиск только у старшего, автозапись логина/вытеснения.
    const postErr = await f.request('/client-errors', {
      source: 'toast', message: 'Неверный штрихкод', detail: 'scan=000', tab: 'pick', supply: 'WB-GI-1',
    }, picker);
    assert.equal(postErr.status, 204);

    const pickerRead = await f.request('/client-errors', undefined, picker);
    assert.equal(pickerRead.status, 403);

    const badLogin = await f.request('/login', { login: 'picker', password: 'secret-wrong-password' });
    assert.equal(badLogin.status, 401);

    const secondPicker = await f.login('picker', '1');
    const kicked = await f.request('/me', undefined, picker);
    assert.equal(kicked.status, 401);
    assert.equal(kicked.body.error, 'Под этой учёткой вошли с другого телефона');
    assert.equal((await f.request('/me', undefined, secondPicker)).status, 200);

    const leadErrors = ok(await f.request('/client-errors?limit=20', undefined, ozLead));
    assert.ok(leadErrors.total >= 3);
    const toastRow = leadErrors.items.find((x) => x.source === 'toast' && x.message === 'Неверный штрихкод');
    assert.ok(toastRow && toastRow.login === 'picker' && toastRow.tab === 'pick' && toastRow.supply === 'WB-GI-1');
    const loginRow = leadErrors.items.find((x) => x.source === 'login' && x.login === 'picker');
    assert.ok(loginRow && !JSON.stringify(loginRow).includes('secret-wrong-password'));
    const authRow = leadErrors.items.find((x) => x.source === 'auth' && x.login === 'picker');
    assert.ok(authRow && authRow.message === 'Под этой учёткой вошли с другого телефона');

    const filteredErrors = ok(await f.request('/client-errors?q=' + encodeURIComponent('ШТРИХКОД'), undefined, ozLead));
    assert.equal(filteredErrors.items.length, 1);
    assert.equal(filteredErrors.items[0].id, toastRow.id);
  });
} else if (mode === 'client-vm') {
  test(mode, async () => {
    const html = readFileSync(new URL('./static/index.html', import.meta.url), 'utf8');
    const extract = (startMarker, endMarker) => {
      const start = html.indexOf(startMarker);
      const end = html.indexOf(endMarker, start);
      assert.ok(start >= 0 && end > start, `Не найден фрагмент: ${startMarker}`);
      return html.slice(start, end);
    };

    const wakeCode = extract('let wakeSentinel = null;', '\n\nfunction show(');
    const bleCode = extract('let prn = null; // { device, chr, name }', '\n\n// BLE пишет мелкими кусками:');
    const printCode = extract('let printing = false;', '\n\n// Пробы печатают');
    const errReportCode = extract('let reportingClientError = false;', '\n\nfunction toast(');
    const errUiCode = extract('function fmtErrorAt(ms)', '\n\nif (navigator.bluetooth?.getDevices)');
    const docKeyCode = extract("document.addEventListener('keydown', (e) => {", '\n\n// Роль решает сервер:');
    const mkKeyCode = extract('let mkKeyAt = 0;', "\n$('#mkBody').onclick");

    const elements = new Map();
    const makeEl = (id) => ({
      id, textContent: '', innerHTML: '', value: '', disabled: false, hidden: false, open: false, closeCalled: 0,
      close() { this.open = false; this.closeCalled++; },
      previousElementSibling: { classList: { toggle() {} } },
    });
    for (const id of [
      '#mePrn', '#prnTest', '#prnFrame', '#prnFrameBox', '#prnConnect', '#prnOtherRow', '#stickerDlg', '#stickerMsg', '#camDlg',
      '#errorsSum', '#errorsList', '#errorsQ', '#errorsRefreshBtn', '#errorsBox',
      '#scanChk', '#marksDlg', '#code', '#mkQ',
    ]) {
      elements.set(id, makeEl(id));
    }

    let gattShouldFail = false;
    let disconnectCb = null;
    const writes = [];
    const fakeChr = {
      service: { uuid: '0000ff00-0000-1000-8000-00805f9b34fb' },
      uuid: '0000ff02-0000-1000-8000-00805f9b34fb',
      properties: { write: true },
    };
    const fakeDevice = {
      id: 'delta-01',
      name: 'Delta-BLE',
      addEventListener(ev, fn) { if (ev === 'gattserverdisconnected') disconnectCb = fn; },
      gatt: {
        connected: false,
        async connect() {
          if (gattShouldFail) throw new Error('Принтер выключен');
          this.connected = true;
          return { async getPrimaryServices() { return [{ async getCharacteristics() { return [fakeChr]; } }]; } };
        },
      },
    };

    let sysPrintCalls = 0;
    const toasts = [];
    const errorPosts = [];
    let failErrorFetch = false;
    const winListeners = {};
    let wakeRequests = 0;
    let wakeReleases = 0;
    const docListeners = {};
    const ctx = {
      tab: 'pick',
      buf: '',
      bufAt: 0,
      lastKey: '',
      lastKeyAt: 0,
      scanMeta: null,
      armedAll: () => null,
      chosen: 'WB-GI-1',
      lead: true,
      esc: (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c])),
      PRN_SERVICES: [],
      lastImages: [{ data: 'img1' }],
      enc: new TextEncoder(),
      cpclRaster: (r) => r,
      raster: async () => 'BITMAP',
      cpclFrame: () => 'FRAME',
      prnWrite: async (bytes) => writes.push(bytes.length),
      recordOzPrinted: async () => {},
      print: () => { sysPrintCalls++; },
      fetch: async (url, opts) => {
        if (failErrorFetch) throw new Error('offline');
        errorPosts.push({ url, opts, body: JSON.parse(opts.body) });
        return { status: 204, ok: true };
      },
      api: async () => ({ total: 1, items: [{ at: Date.now(), login: 'picker', who: 'Иван', accName: 'ИП 1', tab: 'pick', supply: 'WB-GI-1', source: 'toast', message: '<Сбой>', detail: 'line 1' }] }),
      window: { addEventListener: (ev, fn) => { winListeners[ev] = fn; } },
      toast: (msg, kind = 'ok') => {
        toasts.push({ msg, kind });
        if (kind === 'err') ctx.reportClientError('toast', msg);
      },
      $: (sel) => elements.get(sel) ?? null,
      localStorage: { store: {}, getItem(k) { return this.store[k] ?? null; }, setItem(k, v) { this.store[k] = String(v); } },
      navigator: {
        bluetooth: { async requestDevice() { return fakeDevice; }, async getDevices() { return [fakeDevice]; } },
        wakeLock: {
          async request() {
            wakeRequests++;
            return { released: false, addEventListener() {}, async release() { this.released = true; wakeReleases++; } };
          },
        },
      },
      document: { visibilityState: 'visible', addEventListener(ev, fn) { docListeners[ev] = fn; } },
    };
    vm.runInNewContext(`${wakeCode}\n${bleCode}\n${printCode}\n${errReportCode}\n${errUiCode}\n${docKeyCode}\n${mkKeyCode}\nthis.__inspect = () => ({ prn, prnDevice, wakeSentinel });`, ctx);

    await ctx.prnConnect(false);
    assert.ok(ctx.__inspect().prn && ctx.__inspect().prnDevice === fakeDevice);
    fakeDevice.gatt.connected = false;
    disconnectCb();
    assert.equal(ctx.__inspect().prn, null);

    gattShouldFail = true;
    elements.get('#stickerDlg').open = true;
    await ctx.printNow({ closeSingleOnBle: true });
    assert.equal(sysPrintCalls, 0);
    assert.equal(elements.get('#stickerDlg').open, true);
    assert.match(toasts.at(-1).msg, /Принтер не на связи/);

    gattShouldFail = false;
    await ctx.printNow({ closeSingleOnBle: true });
    assert.equal(sysPrintCalls, 0);
    assert.equal(writes.length, 1);
    assert.equal(elements.get('#stickerDlg').closeCalled, 1);

    await ctx.syncWakeLock();
    assert.equal(wakeRequests, 1);
    ctx.tab = 'me';
    await ctx.syncWakeLock();
    assert.equal(wakeReleases, 1);
    elements.get('#camDlg').open = true;
    await ctx.syncWakeLock();
    assert.equal(wakeRequests, 2);

    // Ошибки принтера тоже уходят в журнал; дальше проверяем дедупликацию, офлайн и UI-блок.
    assert.ok(errorPosts.some((p) => /Принтер не на связи/.test(p.body.message)));
    errorPosts.length = 0;

    // Перехват ошибок, дедупликация 3с, падение fetch без поломки UI и рендер #errorsBox.
    ctx.toast('Тест ошибка', 'err');
    ctx.toast('Тест ошибка', 'err');
    assert.equal(errorPosts.length, 1);
    assert.equal(errorPosts[0].url, '/client-errors');
    assert.equal(errorPosts[0].body.source, 'toast');
    assert.equal(errorPosts[0].body.supply, 'WB-GI-1');

    failErrorFetch = true;
    ctx.toast('Ошибка при офлайне', 'err');
    failErrorFetch = false;
    winListeners.unhandledrejection({ reason: new Error('Promise boom') });
    assert.equal(errorPosts.length, 2);
    assert.equal(errorPosts[1].body.source, 'promise');
    assert.equal(errorPosts[1].body.message, 'Promise boom');

    await ctx.loadClientErrors();
    assert.equal(elements.get('#errorsSum').textContent, 'Журнал ошибок (1)');
    assert.ok(elements.get('#errorsList').innerHTML.includes('&lt;Сбой&gt;'));

    // Событие keydown без e.key (например, автозаполнение Chrome) не должно ронять обработчики сканера/реестра.
    docListeners.keydown({ key: undefined, target: { tagName: 'BODY' }, preventDefault() {} });
    elements.get('#mkQ').onkeydown({ key: undefined, preventDefault() {} });
  });
}
