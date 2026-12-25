import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newSupplyName, pickDemands, runAs } from './server.mjs';

test('имя поставки: кабинет сервера и московская дата на границе суток и года', (t) => {
  const keys = ['WB_TOKEN_1', 'WB_TOKEN_2', 'OZON_CLIENT_ID', 'OZON_API_KEY'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => { for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  } });
  process.env.WB_TOKEN_1 = process.env.WB_TOKEN_2 = 'synthetic';
  const at = new Date('2026-12-31T21:04:05Z');
  assert.equal(runAs('1', () => newSupplyName(at)), '01.01.2027 Альфа 00:04:05');
  assert.equal(runAs('2', () => newSupplyName(at)), '01.01.2027 Бета 00:04:05');
  for (const key of keys) delete process.env[key];
  assert.equal(runAs('', () => newSupplyName(at)), '01.01.2027 WB 00:04:05');
});

test('время в имени не объединяет отгрузки разных поставок даже без списка соседних', () => {
  const name = '15.10.2026 Альфа 14:32:08';
  const rows = [name, `${name} 1`, `${name} 2`, '15.10.2026 Альфа 14:32:09',
    '15.10.2026 Альфа 14:33:08', '15.10.2026 Бета 14:32:08'].map((name) => ({ name }));
  assert.deepEqual(pickDemands(rows, name).map((r) => r.name), [name, `${name} 1`, `${name} 2`]);
  const minutes = ['15.10.2026 Альфа 14:32', '15.10.2026 Альфа 14:33'].map((name) => ({ name }));
  assert.deepEqual(pickDemands(minutes, minutes[0].name), [minutes[0]]);
});
