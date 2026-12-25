import { createServer } from 'node:http';
import { batchFixture } from './ozon-batch-fixture.mjs';
const f = await batchFixture();
await f.add('DEMO-001', { quantity: 2 });
await f.add('DEMO-002', { marked: false });
const http = createServer(async (req, res) => {
  try {
    // Only synthetic local controls. Provider ship/marking/label endpoints remain blocked.
    if (req.url === '/__fixture/next' && req.method === 'POST') {
      await f.add('DEMO-003'); res.end('{}'); return;
    }
    if (req.url === '/__fixture/fail-retire' && req.method === 'POST') { f.controls.lose = 'retireorder'; res.end('{}'); return; }
    if (req.url === '/__fixture/state') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ writes: f.writes.length, documents: [...f.documents.values()].map(d => ({ id: d.id, kind: d.kind, code: d.externalCode,
        units: d.positions.reduce((n,p) => n+p.quantity,0) })) })); return;
    }
    req.headers.cookie = f.cookie;
    await f.server.handler(req, res);
  } catch(e) { res.statusCode = 500; res.end(JSON.stringify({ error: e.message })); }
});
const port = Number(process.env.OZ_BATCH_UI_PORT ?? 18767);
http.on('error', e => console.error(e));
http.listen(port, '127.0.0.1', () => console.log(`Isolated batch UI: http://127.0.0.1:${port}`));
process.on('SIGTERM', () => http.close(async () => { await f.close(); process.exit(0); }));
