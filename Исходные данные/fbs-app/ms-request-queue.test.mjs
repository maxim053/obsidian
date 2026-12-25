import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createMsRequestQueue } from './ms-request-queue.mjs';

test('МойСклад: слот держится до конца тела, очередь отменяется и продолжает работу', async t => {
  let active = 0, maximum = 0, calls = 0;
  const held = [];
  const upstream = createServer((req, res) => {
    calls++; active++; maximum = Math.max(maximum, active);
    res.on('close', () => active--);
    if (req.url === '/error') { res.destroy(); return; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"ok":');
    if (req.url === '/held') held.push(res);
    else setTimeout(() => res.end('true}'), 40);
  });
  const BAD_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
  const heldPorts = [];
  try {
    for (;;) {
      await new Promise((resolve, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', resolve); });
      const { port } = upstream.address();
      if (!BAD_PORTS.has(port)) break;
      await new Promise(resolve => upstream.close(resolve));
      const blocker = createServer();
      await new Promise(resolve => blocker.listen(port, '127.0.0.1', resolve)).catch(() => {});
      heldPorts.push(blocker);
    }
  } finally {
    await Promise.all(heldPorts.map(b => new Promise(resolve => b.close(resolve))));
  }
  t.after(async () => { held.forEach(res => res.end('true}')); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const base = `http://127.0.0.1:${upstream.address().port}`;
  await t.test('восемь медленных ответов занимают не больше трёх слотов', async () => {
    const queue = createMsRequestQueue(3);
    const responses = await Promise.all(Array.from({ length: 8 }, () => queue.fetch(base + '/slow', { signal: AbortSignal.timeout(3000) })));
    assert.equal(maximum, 3);
    assert.ok((await Promise.all(responses.map(r => r.json()))).every(x => x.ok));
    assert.deepEqual(queue.state(), { busy: 0, waiting: 0, limit: 3 });
  });
  await t.test('просроченный ожидающий не отправляется и не блокирует следующего', async () => {
    const queue = createMsRequestQueue(1), before = calls;
    const first = queue.fetch(base + '/held', { signal: AbortSignal.timeout(3000) });
    while (!held.length) await new Promise(resolve => setTimeout(resolve, 5));
    const expired = queue.fetch(base + '/must-not-send', { signal: AbortSignal.timeout(25) });
    await assert.rejects(expired, { name: 'TimeoutError' });
    assert.equal(calls, before + 1);
    held.shift().end('true}'); await first;
    assert.equal((await queue.fetch(base + '/after')).status, 200);
    assert.deepEqual(queue.state(), { busy: 0, waiting: 0, limit: 1 });
  });
  await t.test('ошибка транспорта и обрыв тела освобождают слот', async () => {
    const queue = createMsRequestQueue(1);
    await assert.rejects(queue.fetch(base + '/error'));
    const interrupted = queue.fetch(base + '/held', { signal: AbortSignal.timeout(40) });
    await assert.rejects(interrupted, { name: 'TimeoutError' });
    assert.equal((await queue.fetch(base + '/after')).status, 200);
    assert.deepEqual(queue.state(), { busy: 0, waiting: 0, limit: 1 });
  });
  await t.test('отзыв допуска во время ожидания не отправляет запрос и освобождает слот', async () => {
    const queue=createMsRequestQueue(1), before=calls;
    let granted=true;
    const first=queue.fetch(base+'/held',{signal:AbortSignal.timeout(3000)});
    // В held может оставаться закрытый ответ из предыдущего теста.
    while(calls===before) await new Promise(resolve=>setTimeout(resolve,5));
    const pending=queue.fetch(base+'/revoked',{},()=>{if(!granted) throw new Error('Допуск отозван');});
    const rejected=assert.rejects(pending,/Допуск отозван/);
    granted=false;
    held.at(-1).end('true}');await first;await rejected;
    assert.equal(calls,before+1);
    assert.equal((await queue.fetch(base+'/after')).status,200);
    assert.deepEqual(queue.state(),{busy:0,waiting:0,limit:1});
  });

  await t.test('частотный лимитер держит окно запросов и не расходует квоту на отозванный допуск', async () => {
    const stamps = [];
    const queue = createMsRequestQueue(3, async () => {
      stamps.push(performance.now());
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }, { maxRequests: 2, windowMs: 120 });

    await assert.rejects(
      queue.fetch('https://example.test/revoked', {}, () => { throw new Error('stop'); }),
      /stop/,
    );
    await Promise.all([
      queue.fetch('https://example.test/1'),
      queue.fetch('https://example.test/2'),
      queue.fetch('https://example.test/3'),
    ]);
    assert.equal(stamps.length, 3);
    assert.ok(stamps[2] - stamps[0] >= 110, `третий запрос ушёл слишком рано: ${stamps[2] - stamps[0]} мс`);
    assert.deepEqual(queue.state(), { busy: 0, waiting: 0, limit: 3 });
  });

  await t.test('ответ 429 и низкий x-ratelimit-remaining ставят общую паузу всей очереди', async () => {
    const sent = [];
    let n = 0;
    const queue = createMsRequestQueue(3, async () => {
      sent.push(performance.now());
      n += 1;
      if (n === 1) {
        return new Response('{}', {
          status: 429,
          headers: { 'x-lognex-reset': '120', 'x-lognex-retry-after': '80' },
        });
      }
      if (n === 2) {
        return new Response('{"ok":true}', {
          status: 200,
          headers: { 'x-ratelimit-remaining': '1', 'x-lognex-reset': '120' },
        });
      }
      return new Response('{"ok":true}', { status: 200, headers: { 'x-ratelimit-remaining': '41' } });
    }, { maxRequests: 10, windowMs: 1000, minCooldownMs: 100 });

    const r1 = await queue.fetch('https://example.test/a');
    assert.equal(r1.status, 429);
    assert.ok(queue.rateState().cooldownMs >= 100, 'после 429 очередь на паузе');
    assert.equal(queue.rateState().streak429, 1);

    const r2 = await queue.fetch('https://example.test/b');
    assert.equal(r2.status, 200);
    assert.ok(sent[1] - sent[0] >= 100, `второй запрос не выждал 429 cooldown: ${sent[1] - sent[0]} мс`);
    assert.equal(queue.rateState().streak429, 0, 'после 200 серия 429 сброшена');
    assert.ok(queue.rateState().cooldownMs >= 100, 'низкий remaining < 4 ставит превентивную паузу');

    const r3 = await queue.fetch('https://example.test/c');
    assert.equal(r3.status, 200);
    assert.ok(sent[2] - sent[1] >= 100, `третий запрос не выждал превентивную паузу: ${sent[2] - sent[1]} мс`);
  });

  await t.test('429 без rate-заголовков (код 1073) включает растущий cooldown очереди', async () => {
    let n = 0;
    const queue = createMsRequestQueue(2, async () => {
      n += 1;
      return new Response('{"errors":[{"code":1073}]}', { status: n <= 2 ? 429 : 200 });
    }, { maxRequests: 10, windowMs: 1000, minCooldownMs: 80, maxCooldownMs: 500 });

    assert.equal((await queue.fetch('https://example.test/1')).status, 429);
    const firstCooldown = queue.rateState().cooldownMs;
    assert.ok(firstCooldown >= 50 && firstCooldown <= 120, `ожидали ~80 мс, получили ${firstCooldown}`);

    assert.equal((await queue.fetch('https://example.test/2')).status, 429);
    const secondCooldown = queue.rateState().cooldownMs;
    assert.ok(secondCooldown >= 120, `повторный 429 должен растить паузу (~160 мс), получили ${secondCooldown}`);
    assert.equal(queue.rateState().streak429, 2);

    assert.equal((await queue.fetch('https://example.test/3')).status, 200);
    assert.equal(queue.rateState().streak429, 0);
  });
});
