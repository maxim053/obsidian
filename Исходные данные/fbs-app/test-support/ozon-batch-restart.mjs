import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { batchFixture } from './ozon-batch-fixture.mjs';
const dir = process.argv[2], batchId = process.argv[3], kind = process.argv[4] ?? 'demand';
const fixture = await batchFixture({ directory: dir, restored: JSON.parse(readFileSync(join(dir, 'synthetic-state.json'), 'utf8')) });
try {
  const result = await fixture.call(kind, { batchId });
  process.stdout.write(JSON.stringify({ result, writes: fixture.writes.length }) + '\n');
  if (result.status !== 200 || fixture.writes.length) process.exitCode = 1;
} finally { await fixture.close({ remove: false }); }
