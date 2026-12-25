import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

test('Ozon: история различает отмену, неоформленную отгрузку и неизвестный статус', async t => {
  const f = await batchFixture(); t.after(() => f.close());
  await f.add('cancelled-history', { status: 'cancelled', supply: 'oz:2026-10-16' });
  await f.add('returned-history', { status: 'returned', supply: 'oz:2026-10-17' });
  await f.add('active-history', { status: 'awaiting_deliver', supply: 'oz:2026-10-18' });
  await f.add('unknown-history', { status: '', supply: 'oz:2026-10-19' });
  for (const [day, pending, excluded, unknown] of [['16', false, 1, 0], ['17', false, 1, 0], ['18', true, 0, 0], ['19', false, 0, 1]]) {
    const result = await f.request('/assembly?supply=oz:2026-10-' + day);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const supply = result.body.supplies.find(s => s.id === 'oz:2026-10-' + day);
    assert.equal(supply.pendingDemand, pending); assert.equal(supply.excludedDemand, excluded); assert.equal(supply.unknownDemand, unknown);
    const row = result.body.ozShipped[0];
    assert.equal(row.demandRequired, unknown ? null : pending);
    assert.match(row.demandExplanation, unknown ? /не подтверждён/ : excluded ? /отгрузка не требуется/ : /ещё не создана/);
  }
  const preview = await f.call('preview', { supply: 'oz:2026-10-16' });
  assert.equal(preview.status, 200); assert.equal(preview.body.id, null);
  assert.match(preview.body.excluded[0].reason,/Отменено|Возвращено|отменено|возвращено/);
  assert.equal(f.writes.length, 0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM oz_ship').get().n, 4);
  const clock=Date.now;let reads=0;f.controls.onRead=()=>reads++;
  try {
    Date.now=()=>clock()+31_000;
    const poll=await f.request('/assembly/done?supply=oz:2026-10-16');
    assert.equal(poll.status,200);assert.equal(poll.body.ozShipped[0].demandRequired,false);assert.equal(reads,0);
  } finally {Date.now=clock;f.controls.onRead=null;}

});
