import { readFileSync } from 'node:fs';
import { batchFixture } from './ozon-batch-fixture.mjs';
const [directory, snapshot] = process.argv.slice(2);
const f = await batchFixture({ directory, restored: JSON.parse(readFileSync(snapshot, 'utf8')) });
try {
  const r = await f.request('/assembly/done?supply=oz:2026-10-15');
  console.log('LABEL_READBACK=' + JSON.stringify(r.body.ozShipped));
} finally { await f.close({ remove: false }); }
