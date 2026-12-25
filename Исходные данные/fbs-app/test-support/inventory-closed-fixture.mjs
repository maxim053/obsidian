// Real local HTTP server; every provider request is forbidden in this closed-route fixture.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';

export async function inventoryFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'fbs-inventory-'));
  const before = { ...process.env }, realFetch = globalThis.fetch;
  for (const key of Object.keys(process.env)) if (/^(FBS_|WB_|MS_|OZON_|DATA_DIR|APP_PIN|SESSION_SECRET)/.test(key)) delete process.env[key];
  Object.assign(process.env, { DATA_DIR: dir, APP_PIN_LEAD: 'inventory-test-only', SESSION_SECRET: 'synthetic-inventory',
    WB_TOKEN_1: 'test-only', WB_TOKEN_2: 'test-only', MS_TOKEN: 'test-only', FBS_WORKERS_ENABLED: '0' });
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push([String(url), options?.method]);
    throw new Error('Unexpected provider request blocked by inventory fixture');
  };
  const { handler, closeDb } = await import('../server.mjs');
  const server = createServer((req, res) => {
    handler(req, res).catch(e => {
      res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: e.message }));
    });
  });
  const BAD_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
  const heldPorts = [];
  try {
    for (;;) {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      const { port } = server.address();
      if (!BAD_PORTS.has(port)) break;
      await new Promise(resolve => server.close(resolve));
      const blocker = createServer();
      await new Promise(resolve => blocker.listen(port, '127.0.0.1', resolve)).catch(() => {});
      heldPorts.push(blocker);
    }
  } finally {
    await Promise.all(heldPorts.map(b => new Promise(resolve => b.close(resolve))));
  }
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, body, cookie = '') {
    const response = await realFetch(base + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0], body: text ? JSON.parse(text) : null };
  }
  return { base, request, calls, dir, async close() {
    server.closeAllConnections(); await new Promise(r => server.close(r)); await closeDb();
    globalThis.fetch = realFetch;
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before); await rm(dir, { recursive: true, force: true });
  } };
}
