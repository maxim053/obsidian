import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { batchFixture } from './ozon-batch-fixture.mjs';
const [dir, id, kind] = process.argv.slice(2);
const f = await batchFixture({ directory: dir, restored: JSON.parse(readFileSync(join(dir, 'synthetic-state.json'), 'utf8')) });
f.controls.beforeWrite = () => {
  // Provider has committed, both application ledgers still contain only the intent.
  writeFileSync(join(dir, 'provider-after-crash.json'), JSON.stringify(f.save()));
  process.exit(85); // Deliberately no finally/closeDb: actual abrupt process death and WAL recovery.
};
await f.call(kind, { batchId: id });
throw Error('Crash point was not reached');
