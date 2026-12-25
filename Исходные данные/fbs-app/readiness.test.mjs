import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

for (const mode of ['database', 'new-orders', 'warehouse', 'login']) test(`Готовность: недоступность ${mode} даёт 503 без внешних запросов`, async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('./test-support/readiness-probe.mjs', import.meta.url)), mode]);
  const result = JSON.parse(stdout.trim().split('\n').at(-1));
  assert.equal(result.manifest.status, 200);
  assert.equal(result.unavailable.status, 503);
  assert.equal(JSON.parse(result.unavailable.body).ready, false);
  assert.equal(result.networkCalls, 0);
  if (mode === 'database') assert.equal(result.recovered.status, 200);
});
