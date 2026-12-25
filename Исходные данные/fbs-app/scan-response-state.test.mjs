import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { batchFixture } from './test-support/ozon-batch-fixture.mjs';

const html = readFileSync(new URL('./static/index.html', import.meta.url), 'utf8');
const source = name => html.match(new RegExp(`async function ${name}\\([^]*?\\n\\}`))[0];

test('КИ: конфликт и подтверждённое сохранение различаются после навигации и при замене', async t => {
  const f = await batchFixture(); t.after(() => f.close());
  const supply = 'oz:2026-10-15', sku = '2048073564799';
  const scan = serial => '01' + sku.padStart(14, '0') + '21' + serial + '\x1d91ABCD\x1d92TEST';
  const modes = ['conflict-navigated', 'saved-navigated', 'conflict-cancel', 'conflict-replace', 'saved-new-scan', 'conflict-new-scan'];
  for (const mode of modes) {
    await t.test(mode, async () => {
      const posting = mode;
      await f.add(posting, { marked: true, status: 'awaiting_packaging' });
      const before = f.db.prepare("SELECT ki FROM mark WHERE src='oz' AND orderId=?").get(posting).ki;
      const code = scan('999999999999' + String(modes.indexOf(mode)));
      if (mode.startsWith('saved-')) f.db.prepare("DELETE FROM mark WHERE src='oz' AND orderId=?").run(posting);
      const order = { id: posting, gtin: sku.padStart(14, '0'), skus: [sku] };
      const messages = [], statuses = [], accepted = [], dialogs = [];
      const state = { chosen: supply, tab: 'pick', stickerSequence: 0, orders: [order], done: new Map(), pending: new Set(), doneSequence: 0, who: 'Учебный сотрудник',
        gtinOf: value => value.slice(2, 16), freeOrder: list => list[0], markKey: item => 'oz:' + item.id,
        groupOf: () => null, lockOf: () => null, repaint() {}, highlight() {}, $: () => ({ open: false }),
        myPlatform: 'oz', ozName: () => 'Учебный товар', stTime: () => '12:00',
        confirm: message => { dialogs.push(message); return mode === 'conflict-replace'; },
        accept: item => accepted.push(item.id), toast: (text, kind) => messages.push({ text, kind }),
        api: async (path, opts) => {
          const r = await f.request(path, JSON.parse(opts.body)); statuses.push(r.status);
          if (mode.endsWith('navigated')) state.tab = 'menu';
          if (mode.endsWith('new-scan')) { state.stickerSequence++; messages.push({ text: 'Нет задания на новый скан', kind: 'err' }); }
          if (r.status >= 400) throw Object.assign(Error(r.body.error), { body: r.body });
          return r.body;
        } };
      await runInNewContext(source('claim') + '\n' + source('onChz') + '\nonChz(' + JSON.stringify(code) + ')', state);
      const success = mode.startsWith('saved-') || mode === 'conflict-replace';
      assert.deepEqual(statuses, mode === 'conflict-replace' ? [409, 200] : [success ? 200 : 409]);
      assert.equal(f.db.prepare("SELECT ki FROM mark WHERE src='oz' AND orderId=?").get(posting).ki, success ? code.split('\x1d')[0] : before);
      assert.equal(f.db.prepare('SELECT count(*) n FROM done WHERE key=?').get('oz:' + posting).n, success ? 1 : 0);
      assert.equal(state.done.has('oz:' + posting), success);
      assert.equal(state.pending.size, 0);
      assert.equal(dialogs.length, mode.endsWith('navigated') || mode.endsWith('new-scan') ? 0 : 1);
      assert.deepEqual(accepted, mode === 'conflict-replace' ? [posting] : []);
      if (mode === 'conflict-navigated') {
        assert.ok(messages.some(m => m.kind === 'err' && m.text.includes(posting) && /не записан/.test(m.text)));
        assert.ok(messages.every(m => m.kind !== 'ok'));
      } else if (mode === 'saved-navigated') {
        assert.ok(messages.some(m => m.kind === 'ok' && m.text.includes(posting) && /сохранён/.test(m.text)));
      }
      if (mode.endsWith('new-scan')) assert.deepEqual(messages, [{ text: 'Нет задания на новый скан', kind: 'err' }]);
    });
  }
  assert.equal(f.writes.length, 0);
});
