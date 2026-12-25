import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ozDays } from './server.mjs';

test('Ozon: московский день и количество сохраняются на границах суток, года и февраля', () => {
  const cases = [
    ['2026-12-31T20:59:59.999Z', '2026-12-31'],
    ['2026-12-31T21:00:00.000Z', '2027-01-01'],
    ['2026-12-31T23:59:59+03:00', '2026-12-31'],
    ['2024-02-28T21:00:00Z', '2024-02-29'],
    ['2024-02-29T20:59:59.999Z', '2024-02-29'],
    ['2024-02-29T21:00:00Z', '2024-03-01'],
  ];
  const previous = process.env.TZ;
  try {
    for (const timezone of ['UTC', 'Pacific/Honolulu', 'Asia/Tokyo']) {
      process.env.TZ = timezone;
      for (const [shipment, expected] of cases) {
        const rows = ozDays([1, 2].map(quantity => ({ shipment_date: shipment,
          in_process_at: '2024-01-01T00:00:00Z', products: [{ quantity }] })));
        assert.equal(rows.length, 1, `${shipment}, ${timezone}`);
        assert.equal(rows[0].id, `oz:${expected}`, `${shipment}, ${timezone}`);
        assert.equal(rows[0].day, expected);
        assert.equal(rows[0].postings, 2);
        assert.equal(rows[0].units, 3);
        assert.equal(rows[0].cutoff, shipment);
      }
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});
