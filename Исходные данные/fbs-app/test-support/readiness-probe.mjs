import { mkdtemp, mkdir, writeFile, unlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';

const dir = await mkdtemp(join(tmpdir(), 'fbs-readiness-'));
for (const key of Object.keys(process.env)) if (/^(FBS_|WB_|MS_|OZON_|DATA_DIR|APP_PIN|SESSION_SECRET)/.test(key)) delete process.env[key];
const data = join(dir, 'data');
Object.assign(process.env, { DATA_DIR: data, SESSION_SECRET: 'readiness-test', APP_PIN_LEAD: 'readiness-password' });
let networkCalls = 0;
globalThis.fetch = async () => { networkCalls++; throw new Error('Внешняя сеть запрещена'); };
const mode = process.argv[2];
if (mode === 'database') await writeFile(data, 'не каталог');
else if(mode!=='login') {
  await mkdir(data); const state = join(dir, 'state'); await mkdir(state);
  const notBefore = new Date(Date.now() - 60_000).toISOString(), manifest = join(dir, 'activation.json');
  await writeFile(manifest, JSON.stringify({ version: 2, enabled: true, activationId: 'readiness-isolated',
    notBefore, warehouseEnabled: true, accounts: [{ id: '1', platform: 'wb' }], actions: [] }), { mode: 0o600 });
  Object.assign(process.env, { FBS_ACTIVATION_FILE: manifest, FBS_NEW_ORDER_NOT_BEFORE: notBefore, FBS_ADMISSION_STATE_DIR: state });
  await writeFile(join(state, mode === 'new-orders' ? 'new-orders.sqlite' : 'warehouse.sqlite'), 'повреждённая учебная база');
}
const runtime = await import('../server.mjs');
async function call(path) {
  const req = Readable.from([]); Object.assign(req, { url: path, method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } });
  const result = {};
  await runtime.handler(req, { writeHead(status) { result.status = status; }, end(body) { result.body = body ? String(body) : ''; } });
  return result;
}
try {
  if(mode==='login') {
    await call('/health/ready');
    const d=new DatabaseSync(join(data,'fbs.db'));
    d.prepare('UPDATE user SET hash=NULL').run();d.close();
  }
  const manifest = await call('/manifest.json'), unavailable = await call('/health/ready');
  let recovered;
  if (mode === 'database') { await unlink(data); await mkdir(data); recovered = await call('/health/ready'); }
  console.log(JSON.stringify({ manifest, unavailable, recovered, networkCalls }));
} finally { await runtime.closeDb(); await rm(dir, { recursive: true, force: true }); }
