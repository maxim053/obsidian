import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {wbRecoveryFixture} from './test-support/wb-recovery-fixture.mjs';

const scenario = process.env.FBS_WB_COMPLETION_CASE;
if (!scenario) {
  for (const mode of ['retained', 'removed', 'active-code', 'active-sticker']) {
    test('WB: вывод и доставка после отмены — ' + mode, () => {
      const env = {...process.env, FBS_WB_COMPLETION_CASE: mode};
      delete env.NODE_TEST_CONTEXT;
      const child = spawnSync(process.execPath, ['--test', import.meta.filename], {
        env, encoding: 'utf8', timeout: 30000,
      });
      assert.equal(child.status, 0, child.stdout + child.stderr);
      assert.match(child.stdout, /tests 1\b/);
    });
  }
} else {
  test('Подтверждённая отмена исключается из проверки готовности: ' + scenario, async t => {
    const f = await wbRecoveryFixture(t);
    assert.equal((await f.request('/assembly/take', {count: 3})).status, 200);
    f.cancelled.add(990001);
    f.control.removed = scenario !== 'retained';
    const d = f.db();
    try {
      for (const id of [990001, 990002]) {
        d.prepare('INSERT INTO mark(src,orderId,supply,sku,ki,at,wbAt,stickerA) VALUES(?,?,?,?,?,?,?,?)')
          .run('wb', String(id), f.supply.id, '1234567890123',
            `010123456789012321CODE${id}XXXXX`, Date.now(),
            id === 990001 || scenario === 'active-code' ? null : Date.now(),
            id === 990001 || scenario === 'active-sticker' ? null : 'этикетка');
        d.prepare('INSERT INTO done(supply,key,who,at,lost) VALUES(?,?,?,?,?)')
          .run(f.supply.id, 'wb:' + id, 'Сборщик', Date.now(), 0);
      }
    } finally { d.close(); }
    const retired = await f.request('/assembly/retire', {supply: f.supply.id});
    assert.equal(retired.status, 200, JSON.stringify(retired));
    assert.equal(retired.body.added, 1);
    assert.equal(retired.body.cancelled, 1);
    assert.deepEqual(f.retirement.positions.flatMap(p => p.trackingCodes.map(c => c.cis)),
      ['010123456789012321CODE990002XXXXX']);
    const before = f.writes.length;
    await f.runtime.closeDb();
    assert.equal((await f.request('/assembly/retire', {supply: f.supply.id})).status, 200);
    assert.equal(f.writes.length, before, 'Повтор после перезапуска не дублирует вывод');
    const delivered = await f.request('/assembly/deliver', {supply: f.supply.id});
    if (scenario.startsWith('active-')) {
      assert.equal(delivered.status, 409, JSON.stringify(delivered));
      assert.equal(delivered.body.needForce, true);
      assert.equal(delivered.body.noWb, scenario === 'active-code' ? 1 : 0);
      assert.equal(delivered.body.noSticker, scenario === 'active-sticker' ? 1 : 0);
      assert.equal(f.writes.length, before);
      assert.equal(f.supply.done, false);
    } else {
      assert.equal(delivered.status, 200, JSON.stringify(delivered));
      assert.equal(delivered.body.delivered, true);
      assert.equal(f.supply.done, true);
      assert.equal(f.writes.filter(w => w.p.endsWith('/deliver')).length, 1);
    }
  });
}
