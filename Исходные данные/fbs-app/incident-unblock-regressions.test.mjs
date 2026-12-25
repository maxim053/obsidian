import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const selected = process.env.FBS_UNBLOCK_CASE;

const CASES = [
  'ozon-labels-ship-recovery-and-batch-issue',
  'ozon-labels-fallback-and-batch-download',
  'warehouse-settled-move-force-and-docwho',
  'wb-settle-partial-open-supply',
  'wb-take-skip-foreign-order',
];

if (!selected) {
  for (const name of CASES) {
    test(`Боевые разблокировки: ${name}`, () => {
      const env = { ...process.env, FBS_UNBLOCK_CASE: name };
      delete env.NODE_TEST_CONTEXT;
      const r = spawnSync(process.execPath, ['--test', fileURLToPath(import.meta.url)], {
        encoding: 'utf8',
        timeout: 45_000,
        env,
      });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /pass 1\b/, r.stdout + r.stderr);
    });
  }

  test('UI разблокировки: pickDetectedBarcode, warn toast без репорта, GET JSON retry и busyTake по выбранной поставке', async () => {
    const html = readFileSync(new URL('./static/index.html', import.meta.url), 'utf8');

    // 1. pickDetectedBarcode (внутри openCamera) фильтрует ссылки и ставит data_matrix выше ean_13/qr_code
    const pickFn = html.match(/const pickDetectedBarcode = \(codes\) => \{[^]*?\n  \};/)[0];
    const camCtx = createContext({});
    runInContext(`${pickFn}\nglobalThis.pickDetectedBarcode = pickDetectedBarcode;`, camCtx);
    const picked = camCtx.pickDetectedBarcode([
      { format: 'qr_code', rawValue: 'https://t.me/demo_example_bot' },
      { format: 'ean_13', rawValue: '2048073564799' },
      { format: 'data_matrix', rawValue: '010462045861087121ABCDEF1234567' },
    ]);
    assert.equal(picked.format, 'data_matrix');
    assert.equal(camCtx.pickDetectedBarcode([{ format: 'qr_code', rawValue: 'http://example.invalid/abc' }]), null);

    // 2. toast('warn') показывает плашку, но не отправляет reportClientError; api() повторяет 1 раз GET с битым JSON и молчит при pageUnloading
    const reported = [];
    const elements = new Map();
    const mkEl = () => ({ textContent: '', className: '', hidden: false, disabled: false, children: [],
      firstElementChild: { textContent: '' }, lastElementChild: { textContent: '' },
      append(...xs) { this.children.push(...xs); }, replaceChildren(...xs) { this.children = xs; },
      querySelector() { return this.firstElementChild; }, querySelectorAll() { return []; } });
    const $ = (s) => { if (!elements.has(s)) elements.set(s, mkEl()); return elements.get(s); };
    let fetchCalls = 0, pageUnloading = false;
    const uiCtx = createContext({
      $,
      setTimeout, clearTimeout,
      pageUnloading: false,
      reportingClientError: false,
      buzz() {},
      reportClientError(src, msg) { reported.push({ src, msg }); },
      fetch: async () => {
        fetchCalls++;
        if (fetchCalls === 1) return { ok: true, status: 200, async json() { throw new SyntaxError('Unexpected EOF'); } };
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      },
    });
    const toastFn = html.match(/function toast\(text, kind = 'ok'\) \{[^]*?\n\}/)[0];
    const apiFn = html.match(/async function api\(path, opts\) \{[^]*?\n\}/)[0];
    runInContext(`${toastFn}\n${apiFn}`, uiCtx);
    uiCtx.toast('Маркированная вещь: сканируй ЧЗ', 'warn');
    assert.equal(reported.length, 0);
    assert.equal($('#toast').className, 'err');
    const res = await uiCtx.api('/assembly');
    assert.equal(res.ok, true);
    assert.equal(fetchCalls, 2);

    uiCtx.pageUnloading = true;
    pageUnloading = true;
    uiCtx.fetch = async () => ({ ok: true, status: 200, async json() { throw new SyntaxError('Aborted'); } });
    assert.deepEqual(JSON.parse(JSON.stringify(await uiCtx.api('/assembly/oz/batches'))), {});
    assert.ok(pageUnloading);

    // 3. busyTake не блокирует кнопки управления для ДРУГОЙ уже подтверждённой поставки
    const takeCtx = createContext({
      $,
      taking: false,
      takeQueueReady: true,
      chosen: 'WB-OTHER',
      pendingTakes: [{ supply: 'WB-PENDING', name: 'План', planned: 100, confirmed: 99, remaining: 1 }],
    });
    runInContext(html.match(/const busyTake = \(on\) => \{[^]*?\n\};/)[0], takeCtx);
    runInContext('busyTake(false)', takeCtx);
    assert.equal($('#takeBtn').disabled, true, 'новый запуск заблокирован до закрытия плана');
    assert.equal($('#deliverBtn').disabled, false, 'другая поставка остаётся доступной для передачи и отгрузки');
    takeCtx.chosen = 'WB-PENDING';
    runInContext('busyTake(false)', takeCtx);
    assert.equal($('#deliverBtn').disabled, true, 'сама незавершённая поставка заблокирована');
  });
}

if (selected === 'ozon-labels-ship-recovery-and-batch-issue') {
  test('Ozon: v3/create + v2/get ретраит pending и кеширует taskId, чинит зависший oz_ship, чистит issue подтверждённой партии', async (t) => {
    const { batchFixture } = await import('./test-support/ozon-batch-fixture.mjs');
    const f = await batchFixture();
    t.after(() => f.close());

    await f.add('OZ-RECOVER-1');
    // Эмулируем зависший 30с таймаут oz_ship с сохранёнными items, когда в Ozon заказ уже awaiting_deliver
    f.db.prepare("UPDATE oz_ship SET result=NULL, err='FBS: Ozon не подтвердил ship чтением за 30 с — нужна сверка, повторная сборка не выполнялась' WHERE posting='OZ-RECOVER-1'").run();
    f.db.prepare("UPDATE oz_ship SET at=?").run(Date.now() - 120_000);
    f.db.prepare("UPDATE mark SET wbAt=NULL WHERE orderId='OZ-RECOVER-1'").run();

    let createCalls = 0, getCalls = 0, getByBarcodeCalls = 0, msAssortmentNameCalls = 0;
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, options = {}) => {
      const u = new URL(url);
      if (u.hostname === 'api.moysklad.ru' && u.pathname.endsWith('/entity/assortment') && (u.searchParams.get('filter') ?? '').startsWith('name~')) {
        msAssortmentNameCalls++;
      }
      if (u.hostname === 'api-seller.ozon.ru' && u.pathname === '/v2/posting/fbs/get-by-barcode') {
        const bc = JSON.parse(options.body).barcode;
        getByBarcodeCalls++;
        if (bc === '402229327783000' || bc === '%101%51438586620') {
          return new Response(JSON.stringify({
            result: {
              posting_number: 'OZ-OLD-NOLABEL',
              barcodes: { upper_barcode: '%101%51438586620', lower_barcode: '402229327783000' },
            },
          }), { headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, headers: { 'content-type': 'application/json' } });
      }
      if (u.hostname === 'api-seller.ozon.ru' && u.pathname === '/v3/posting/fbs/get') {
        const body = JSON.parse(options.body);
        if (body.posting_number === 'OZ-CHZ-ONLY') {
          assert.equal(body.with?.barcodes, true, 'догрузка метаданных этикетки просит with.barcodes=true');
          return new Response(JSON.stringify({
            result: {
              posting_number: 'OZ-CHZ-ONLY',
              status: 'delivering',
              scanit: 'ii50144464053',
              barcodes: { upper_barcode: '602233105514000', lower_barcode: '602233105514000' },
            },
          }), { headers: { 'content-type': 'application/json' } });
        }
      }
      if (u.hostname === 'api-seller.ozon.ru' && u.pathname === '/v3/posting/fbs/package-label/create') {
        const reqBody = JSON.parse(options.body);
        assert.deepEqual(reqBody, { posting_numbers: ['OZ-RECOVER-1'] }, 'v3 package-label/create требует posting_numbers');
        createCalls++;
        return new Response(JSON.stringify({
          result: { tasks: [{ task_id: 55599, task_type: 'big_label' }, { task_id: 55501, task_type: 'small_label' }] },
        }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.hostname === 'api-seller.ozon.ru' && u.pathname === '/v2/posting/fbs/package-label/get') {
        assert.equal(JSON.parse(options.body).task_id, 55501, 'приоритет у compact small_label');
        getCalls++;
        // Первые 4 опроса первого запроса -> in_progress (получим 409 retry и закэшированный taskId), на 5-й -> completed!
        if (getCalls <= 4) {
          return new Response(JSON.stringify({ result: { status: 'in_progress', file_url: '', unprinted_postings: [] } }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({
          result: { status: 'completed', file_url: 'https://documents-s3.ozon.ru/oz-recover-1.pdf', unprinted_postings: [] },
        }), { headers: { 'content-type': 'application/json' } });
      }
      if (u.hostname === 'documents-s3.ozon.ru') {
        assert.equal(options.redirect, 'error');
        assert.equal(options.headers?.['Api-Key'], undefined);
        return new Response(readFileSync(new URL('./test-support/ozon-labels/single-0047.pdf', import.meta.url)), {
          headers: { 'content-type': 'application/pdf' },
        });
      }
      return baseFetch(url, options);
    };

    // Первый GET восстанавливает зависший oz_ship, создаёт 1 задачу и отвечает 409 retry из-за долгого in_progress
    const first = await f.request('/assembly/oz/label?id=OZ-RECOVER-1');
    assert.equal(first.status, 409, JSON.stringify(first.body));
    assert.equal(first.body.retry, true);
    assert.equal(createCalls, 1);
    assert.equal(f.db.prepare("SELECT err FROM oz_ship WHERE posting='OZ-RECOVER-1'").get().err, null, 'зависшая ошибка oz_ship снята чтением');
    assert.ok(f.db.prepare("SELECT wbAt FROM mark WHERE orderId='OZ-RECOVER-1'").get().wbAt, 'метка wbAt восстановлена');

    // Повторный GET переиспользует taskId (createCalls остается 1!) и скачивает PDF
    const second = await f.request('/assembly/oz/label?id=OZ-RECOVER-1');
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(createCalls, 1, 'повторный запрос переиспользует task_id');
    assert.ok(second.body.documents[0].pdf);

    // Третий GET отдаёт сохранённый PDF прямо из oz_label_document без новых запросов в Ozon
    const callsBeforeCache = getCalls;
    const third = await f.request('/assembly/oz/label?id=OZ-RECOVER-1');
    assert.equal(third.status, 200, JSON.stringify(third.body));
    assert.equal(getCalls, callsBeforeCache, 'чистая сохранённая этикетка отдаётся из БД без запроса в Ozon');
    assert.equal(third.body.documents[0].pdf, second.body.documents[0].pdf);

    // Восстановление из реестра «Коды маркировки»: список + полный scan для печати DataMatrix
    const marksSearch = await f.request('/assembly/marks?q=OZ-RECOVER-1');
    assert.equal(marksSearch.status, 200, JSON.stringify(marksSearch.body));
    const ozMarkRow = marksSearch.body.rows.find((r) => r.orderId === 'OZ-RECOVER-1');
    assert.equal(ozMarkRow?.src, 'oz');
    assert.ok(ozMarkRow?.ozLabels?.some((l) => l.last4 === '0047' && l.number === 'ii00000010047'), 'строка Ozon содержит метаданные этикетки');
    // Поиск по полному штрихкоду этикетки Ozon, по русской раскладке (шш...) и по последним 4 цифрам
    for (const q of ['ii00000010047', 'шш00000010047', '0047']) {
      const byLabel = await f.request(`/assembly/marks?q=${encodeURIComponent(q)}`);
      assert.equal(byLabel.status, 200, JSON.stringify(byLabel.body));
      assert.ok(byLabel.body.rows.some((r) => r.orderId === 'OZ-RECOVER-1'), `поиск по «${q}» должен находить OZ-RECOVER-1`);
    }
    // Поиск по ЧЗ с криптохвостом и в русской раскладке (латиница -> русская QWERTY) — в МойСклад name~ не ходит
    const msCallsBeforeChz = msAssortmentNameCalls;
    const ruMap = { q:'й',w:'ц',e:'у',r:'к',t:'е',y:'н',u:'г',i:'ш',o:'щ',p:'з',a:'ф',s:'ы',d:'в',f:'а',g:'п',h:'р',j:'о',k:'л',l:'д',z:'я',x:'ч',c:'с',v:'м',b:'и',n:'т',m:'ь',
      Q:'Й',W:'Ц',E:'У',R:'К',T:'Е',Y:'Н',U:'Г',I:'Ш',O:'Щ',P:'З',A:'Ф',S:'Ы',D:'В',F:'А',G:'П',H:'Р',J:'О',K:'Л',L:'Д',Z:'Я',X:'Ч',C:'С',V:'М',B:'И',N:'Т',M:'Ь' };
    const chzRu = `${ozMarkRow.ki}\x1d91EE06\x1d92TAIL`.replace(/[a-zA-Z]/g, (ch) => ruMap[ch] ?? ch);
    const byChzRu = await f.request(`/assembly/marks?q=${encodeURIComponent(chzRu)}`);
    assert.equal(byChzRu.status, 200, JSON.stringify(byChzRu.body));
    assert.ok(byChzRu.body.rows.some((r) => r.orderId === 'OZ-RECOVER-1'), 'поиск по ЧЗ в русской раскладке с хвостом должен находить запись');
    assert.equal(msAssortmentNameCalls, msCallsBeforeChz, 'поиск по ЧЗ не делает лишний запрос name~ в МойСклад');
    // Старый заказ Ozon без oz_label_document (этикетку печатали из ЛК Ozon): поиск по 15-значному и %101%... через get-by-barcode + кэш в oz_ship.barcodes
    f.db.prepare(`INSERT INTO mark(src,orderId,supply,sku,gtin,ki,scan,who,at,wbAt) VALUES('oz','OZ-OLD-NOLABEL','oz:2026-11-18','4600000000001','04600000000001','010460000000000121OLDNOLABEL001','010460000000000121OLDNOLABEL001\x1d91EE06\x1d92XX','lead',?,?)`).run(Date.now(), Date.now());
    f.db.prepare(`INSERT INTO oz_ship(posting,supply,at,result,err,items,printedBy) VALUES('OZ-OLD-NOLABEL','oz:2026-11-18',?,'["OZ-OLD-NOLABEL"]',NULL,'[{"offer_id":"O1","name":"Старый заказ"}]','lead')`).run(Date.now());
    const by15 = await f.request('/assembly/marks?q=402229327783000');
    assert.equal(by15.status, 200, JSON.stringify(by15.body));
    const oldRow = by15.body.rows.find((r) => r.orderId === 'OZ-OLD-NOLABEL');
    assert.ok(oldRow, 'поиск по 15-значному штрихкоду этикетки Ozon находит заказ без oz_label_document через get-by-barcode');
    assert.ok(oldRow.ozBarcodes?.includes('402229327783000') && oldRow.ozBarcodes?.includes('%101%51438586620'));
    assert.equal(getByBarcodeCalls, 1);
    // Повторный поиск по %101%... и 402229327783000 уже берётся из локального кэша oz_ship.barcodes без обращения к Ozon
    const byUpper = await f.request(`/assembly/marks?q=${encodeURIComponent('%101%51438586620')}`);
    assert.ok(byUpper.body.rows.some((r) => r.orderId === 'OZ-OLD-NOLABEL'), 'кэш oz_ship.barcodes находит заказ по %101%... локально');
    assert.equal(getByBarcodeCalls, 1, 'повторный поиск не ходит в get-by-barcode повторно');
    // Поиск по ЧЗ старого заказа Ozon без локальной этикетки догружает и кэширует scanit + upper_barcode из /v3/posting/fbs/get
    f.db.prepare(`INSERT INTO mark(src,orderId,supply,sku,gtin,ki,scan,who,at,wbAt) VALUES('oz','OZ-CHZ-ONLY','oz:2026-11-18','4600000000001','04600000000001','010460000000000121CHZONLY000001','010460000000000121CHZONLY000001\x1d91EE06\x1d92XX','lead',?,?)`).run(Date.now(), Date.now());
    f.db.prepare(`INSERT INTO oz_ship(posting,supply,at,result,err,items,printedBy) VALUES('OZ-CHZ-ONLY','oz:2026-11-18',?,'["OZ-CHZ-ONLY"]',NULL,'[{"offer_id":"C1","name":"По ЧЗ"}]','lead')`).run(Date.now());
    const byChzOnly = await f.request('/assembly/marks?q=010460000000000121CHZONLY000001');
    const chzOnlyRow = byChzOnly.body.rows.find((r) => r.orderId === 'OZ-CHZ-ONLY');
    assert.ok(chzOnlyRow, 'поиск по ЧЗ находит заказ Ozon без локальной этикетки');
    assert.ok(chzOnlyRow.ozBarcodes?.includes('ii50144464053') && chzOnlyRow.ozBarcodes?.includes('602233105514000'), 'подтянуты и закэшированы оба штрихкода этикетки Ozon');
    const savedCodes = JSON.parse(f.db.prepare("SELECT codes FROM oz_label_barcode WHERE posting='OZ-CHZ-ONLY'").get().codes);
    assert.ok(savedCodes.includes('ii50144464053') && savedCodes.includes('602233105514000'));
    // Составной orderId Ozon (#product#idx) + дочернее отправление + немаркированное отправление без записи в mark
    f.db.prepare(`INSERT INTO mark(src,orderId,supply,sku,gtin,ki,scan,who,at,wbAt) VALUES('oz','OZ-SPLIT-1#100#0','oz:2026-10-15','4600000000001','04600000000001','010460000000000121SPLIT00000001','010460000000000121SPLIT00000001\x1d91EE06\x1d92XX','lead',?,?)`).run(Date.now(), Date.now());
    f.db.prepare(`INSERT INTO oz_ship(posting,supply,at,result,err,items,printedBy) VALUES('OZ-SPLIT-1','oz:2026-10-15',?,'["OZ-SPLIT-1-CHILD"]',NULL,'[{"offer_id":"A1","name":"Куртка"}]','lead')`).run(Date.now());
    f.db.prepare(`INSERT INTO oz_label_document(account,posting,child,hash,pdf,pages,error,extracted,apiNumber,at,active)
      VALUES('oz','OZ-SPLIT-1','OZ-SPLIT-1-CHILD','h-split',?,?,'','', 'ii00000055443',?,1)`).run(
      Buffer.from('%PDF-1.4\n%%EOF'),
      JSON.stringify([{ page: 1, number: 'ii00000055443', last4: '5443', source: 'pdf.text' }]),
      Date.now(),
    );
    const byChild = await f.request('/assembly/marks?q=OZ-SPLIT-1-CHILD');
    assert.ok(byChild.body.rows.some((r) => r.orderId === 'OZ-SPLIT-1#100#0'), 'поиск по дочернему отправлению находит строку mark с #');
    const bySplitLabel = await f.request('/assembly/marks?q=ii00000055443');
    assert.ok(bySplitLabel.body.rows.some((r) => r.orderId === 'OZ-SPLIT-1#100#0'), 'поиск по этикетке находит строку mark с #');
    // Немаркированное отправление Ozon (нет в mark, есть в oz_ship + oz_label_document)
    f.db.prepare(`INSERT INTO oz_ship(posting,supply,at,result,err,items,printedBy) VALUES('OZ-UNMARKED-1','oz:2026-10-15',?,'["OZ-UNMARKED-1"]',NULL,'[{"offer_id":"B2","name":"Шапка без ЧЗ"}]','lead')`).run(Date.now());
    f.db.prepare(`INSERT INTO oz_label_document(account,posting,child,hash,pdf,pages,error,extracted,apiNumber,at,active)
      VALUES('oz','OZ-UNMARKED-1','OZ-UNMARKED-1','h-unm',?,?,'','', 'ii00000099112',?,1)`).run(
      Buffer.from('%PDF-1.4\n%%EOF'),
      JSON.stringify([{ page: 1, number: 'ii00000099112', last4: '9112', source: 'pdf.text' }]),
      Date.now(),
    );
    const unmarkedRes = await f.request('/assembly/marks?q=ii00000099112');
    assert.equal(unmarkedRes.status, 200, JSON.stringify(unmarkedRes.body));
    const unmRow = unmarkedRes.body.rows.find((r) => r.orderId === 'OZ-UNMARKED-1');
    assert.ok(unmRow, 'немаркированное отправление Ozon находится по штрихкоду этикетки');
    assert.equal(unmRow.ki, null);
    assert.equal(unmRow.ozName, 'Шапка без ЧЗ');
    assert.ok(unmRow.ozLabels?.some((l) => l.number === 'ii00000099112'));
    // Техническое слово pdf.text из JSON pages не должно давать ложных совпадений в findOzPostingsByQuery
    const pdfFalse = await f.request('/assembly/marks?q=pdf.text');
    assert.equal(pdfFalse.body.rows.some((r) => r.orderId === 'OZ-UNMARKED-1' || r.orderId === 'OZ-SPLIT-1#100#0'), false, 'технические ключи JSON pages не дают ложных совпадений');
    // Чистим синтетические строки перед сборкой партии ниже
    f.db.prepare("DELETE FROM mark WHERE orderId IN ('OZ-SPLIT-1#100#0','OZ-OLD-NOLABEL','OZ-CHZ-ONLY')").run();
    f.db.prepare("DELETE FROM oz_ship WHERE posting IN ('OZ-SPLIT-1','OZ-UNMARKED-1','OZ-OLD-NOLABEL','OZ-CHZ-ONLY')").run();
    f.db.prepare("DELETE FROM oz_label_document WHERE posting IN ('OZ-SPLIT-1','OZ-UNMARKED-1')").run();
    f.db.prepare("DELETE FROM oz_label_barcode WHERE posting IN ('OZ-OLD-NOLABEL','OZ-CHZ-ONLY')").run();
    const codeRes = await f.request('/assembly/marks/code?orderId=OZ-RECOVER-1');
    assert.equal(codeRes.status, 200, JSON.stringify(codeRes.body));
    assert.ok(codeRes.body.scan);
    assert.equal(codeRes.body.ki, ozMarkRow.ki);
    assert.equal((await f.request('/assembly/marks/code?orderId=NO-SUCH')).status, 404);

    // Партия с подтверждёнными операциями и старым error/oz_batch_issue не отдаёт мусор в list/get
    const preview = (await f.call('preview', { supply: 'oz:2026-10-15' })).body;
    const batch = (await f.call('confirm', { previewId: preview.id })).body;
    await f.call('demand', { batchId: batch.id });
    await f.call('retire', { batchId: batch.id });
    f.db.prepare("UPDATE oz_batch_operation SET error='старая ошибка' WHERE batch=?").run(batch.id);
    f.db.prepare('INSERT OR REPLACE INTO oz_batch_issue VALUES(?,?)').run(batch.id, 'старая проблема');
    const list = await f.call('');
    const view = list.body.batches.find((b) => b.id === batch.id);
    assert.equal(view.demand.error, null);
    assert.equal(view.retire.error, null);
    assert.equal(view.issue, null);
  });
}

if (selected === 'ozon-labels-fallback-and-batch-download') {
  test('Ozon этикетки: fallback small_label→big_label, статусы complete/success, кэш при NO_POSTINGS_FOR_BATCH_DOWNLOAD и понятный 409', async (t) => {
    const { batchFixture } = await import('./test-support/ozon-batch-fixture.mjs');
    const f = await batchFixture();
    t.after(() => f.close());

    for (const id of ['OZ-FALLBACK-EMPTY', 'OZ-FALLBACK-FAIL', 'OZ-CACHED-ERR', 'OZ-DELIVERING', 'OZ-CANCELLED']) {
      await f.add(id);
    }
    f.db.prepare('UPDATE oz_ship SET at=?').run(Date.now() - 120_000);

    const samplePdf = readFileSync(new URL('./test-support/ozon-labels/single-0047.pdf', import.meta.url));
    const unknownPdf = Buffer.from('%PDF-1.4\n% minimal\n%%EOF\n');
    // Записываем в БД активный PDF с ошибкой распознавания страницы (имитация big_label без ii...)
    f.db.prepare(`INSERT INTO oz_label_document(account,posting,child,hash,pdf,pages,error,extracted,apiNumber,at,active)
      VALUES('oz','OZ-CACHED-ERR','OZ-CACHED-ERR','hash-big',?,?,?,?,NULL,?,1)`)
      .run(
        unknownPdf,
        JSON.stringify([{ page: 1, number: null, last4: null, error: 'Номер стикера не распознан: неизвестный формат этикетки' }]),
        null,
        JSON.stringify({ pages: [{ page: 1, number: null, last4: null, error: 'Номер стикера не распознан: неизвестный формат этикетки' }] }),
        Date.now() - 60_000,
      );

    const seenTasks = [];
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, options = {}) => {
      const u = new URL(url);
      if (u.hostname === 'api-seller.ozon.ru' && u.pathname === '/v3/posting/fbs/package-label/create') {
        const num = JSON.parse(options.body).posting_numbers[0];
        if (num === 'OZ-FALLBACK-EMPTY') {
          return new Response(JSON.stringify({
            result: { tasks: [{ task_id: 70002, task_type: 'big_label' }, { task_id: 70001, task_type: 'small_label' }] },
          }), { headers: { 'content-type': 'application/json' } });
        }
        if (num === 'OZ-FALLBACK-FAIL') {
          return new Response(JSON.stringify({
            result: { tasks: [{ task_id: 70011, task_type: 'small_label' }, { task_id: 70012, task_type: 'big_label' }] },
          }), { headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ code: 3, message: 'NO_POSTINGS_FOR_BATCH_DOWNLOAD' }), {
          status: 400, headers: { 'content-type': 'application/json' },
        });
      }
      if (u.hostname === 'api-seller.ozon.ru' && u.pathname === '/v2/posting/fbs/package-label/get') {
        const taskId = JSON.parse(options.body).task_id;
        seenTasks.push(taskId);
        if (taskId === 70001) {
          return new Response(JSON.stringify({ result: { status: 'completed', file_url: '', unprinted_postings: [] } }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        if (taskId === 70002) {
          return new Response(JSON.stringify({
            result: { status: 'complete', file_url: 'https://documents-s3.ozon.ru/big-empty.pdf', unprinted_postings: [] },
          }), { headers: { 'content-type': 'application/json' } });
        }
        if (taskId === 70011) {
          return new Response(JSON.stringify({
            result: {
              status: 'completed', file_url: '',
              unprinted_postings: [{ posting_number: 'OZ-FALLBACK-FAIL', error_reason: 'SMALL_LABEL_NOT_SUPPORTED' }],
            },
          }), { headers: { 'content-type': 'application/json' } });
        }
        if (taskId === 70012) {
          return new Response(JSON.stringify({
            result: { status: 'success', file_url: 'https://documents-s3.ozon.ru/big-fail.pdf', unprinted_postings: [] },
          }), { headers: { 'content-type': 'application/json' } });
        }
      }
      if (u.hostname === 'api-seller.ozon.ru' && u.pathname === '/v3/posting/fbs/get') {
        const num = JSON.parse(options.body).posting_number;
        if (num === 'OZ-DELIVERING') {
          return new Response(JSON.stringify({ result: { posting_number: num, status: 'delivering', substatus: 'posting_on_way_to_city' } }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        if (num === 'OZ-CANCELLED') {
          return new Response(JSON.stringify({ result: { posting_number: num, status: 'cancelled', cancellation: { cancel_reason: 'buyer' } } }), {
            headers: { 'content-type': 'application/json' },
          });
        }
      }
      if (u.hostname === 'documents-s3.ozon.ru') {
        return new Response(samplePdf, { headers: { 'content-type': 'application/pdf' } });
      }
      return baseFetch(url, options);
    };

    const rEmpty = await f.request('/assembly/oz/label?id=OZ-FALLBACK-EMPTY');
    assert.equal(rEmpty.status, 200, JSON.stringify(rEmpty.body));
    assert.deepEqual(seenTasks.slice(0, 2), [70001, 70002], 'сначала small_label, при пустом file_url — fallback на big_label');
    assert.ok(rEmpty.body.documents[0].pdf);

    const rFail = await f.request('/assembly/oz/label?id=OZ-FALLBACK-FAIL');
    assert.equal(rFail.status, 200, JSON.stringify(rFail.body));
    assert.deepEqual(seenTasks.slice(2, 4), [70011, 70012], 'при unprinted small_label — fallback на big_label со статусом success');

    const rCached = await f.request('/assembly/oz/label?id=OZ-CACHED-ERR');
    assert.equal(rCached.status, 200, JSON.stringify(rCached.body));
    assert.equal(rCached.body.documents[0].pdf, unknownPdf.toString('base64'), 'при NO_POSTINGS_FOR_BATCH_DOWNLOAD отдаёт сохранённый PDF из БД');

    const rDeliv = await f.request('/assembly/oz/label?id=OZ-DELIVERING');
    assert.equal(rDeliv.status, 409, JSON.stringify(rDeliv.body));
    assert.equal(rDeliv.body.warn, true);
    assert.match(rDeliv.body.error, /нет в приложении.*сам Ozon/i);
    assert.match(rDeliv.body.error, /передано в доставку/i);

    const rCancel = await f.request('/assembly/oz/label?id=OZ-CANCELLED');
    assert.equal(rCancel.status, 409, JSON.stringify(rCancel.body));
    assert.equal(rCancel.body.warn, true);
    assert.match(rCancel.body.error, /нет в приложении.*сам Ozon/i);
    assert.match(rCancel.body.error, /отменено в Ozon/i);

    // Если отметка печати в приложении есть, но PDF по какой-то причине не сохранился — не говорим про печать через Ozon
    f.db.prepare("UPDATE oz_ship SET printedAt=?, printedBy='Админ' WHERE posting='OZ-CANCELLED'").run(Date.now() - 60_000);
    const rCancelPrinted = await f.request('/assembly/oz/label?id=OZ-CANCELLED');
    assert.equal(rCancelPrinted.status, 409, JSON.stringify(rCancelPrinted.body));
    assert.equal(rCancelPrinted.body.warn, true);
    assert.match(rCancelPrinted.body.error, /нет сохранённого PDF/i);
    assert.doesNotMatch(rCancelPrinted.body.error, /через сам Ozon/i);
    assert.match(rCancelPrinted.body.error, /отменено в Ozon/i);
  });
}

if (selected === 'warehouse-settled-move-force-and-docwho') {
  test('Склад: зачтённый move не блокирует после правок в МС, slotCount/spread имеют force, 12-значный UPC-A и URL в labelSearch', async (t) => {
    const { inventoryFixture } = await import('./test-support/inventory-fixture.mjs');
    const f = await inventoryFixture();
    t.after(() => f.close());
    f.state.stocks = [10, 1];

    let assortmentFilter = '';
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      const u = new URL(url);
      if (u.hostname === 'api.moysklad.ru') {
        const path = u.pathname.replace('/api/remap/1.2', '');
        if (path === '/entity/assortment') {
          assortmentFilter = u.searchParams.get('filter') ?? '';
        }
        // Симулируем справочник MS_MOVE_DICT без 'ADMIN' и перевёрнутое ФИО 'Смирнов Роман'
        if (path.startsWith('/entity/customentity/ea3684c6-')) {
          const flt = u.searchParams.get('filter') ?? '';
          if (flt === 'name=Роман Смирнов' || flt === 'name=ADMIN') return new Response(JSON.stringify({ rows: [] }), { headers: { 'content-type': 'application/json' } });
          return new Response(JSON.stringify({
            rows: [{ name: 'Смирнов Роман', meta: { type: 'customentity', href: 'https://test.invalid/roman' } }],
          }), { headers: { 'content-type': 'application/json' } });
        }
      }
      return baseFetch(url, opts);
    };

    const cookie = (await f.request('/login', { login: 'admin', password: 'inventory-test-only' })).cookie;
    await f.request('/users', { create: true, login: 'roman', name: 'Роман Смирнов', password: 'test-password', role: 'lead' }, cookie);
    const roman = (await f.request('/login', { login: 'roman', password: 'test-password' })).cookie;

    // 1. /label/search: 12-значный UPC-A ищет оба варианта barcode=, URL возвращает [] без МС
    await f.request('/label/search?q=012345678901', undefined, roman);
    assert.equal(assortmentFilter, 'barcode=012345678901;barcode=0012345678901');
    assortmentFilter = '';
    const urlRes = await f.request('/label/search?q=https://t.me/demo_example_bot', undefined, roman);
    assert.deepEqual(urlRes.body.items, []);
    assert.equal(assortmentFilter, '', 'ссылка с QR не ходит в МойСклад');

    // 2. Закрытый и зачтённый move: даже если в МС сам исторический документ удалили или изменили, новый /spread/move проходит!
    const scan = (n) => f.request('/spread/scan', {
      src: 'A-111', dst: 'B-222', acc: '1', code: '010462045861087121' + String(n).padStart(13, '0'),
    }, roman);
    assert.equal((await scan(1)).status, 200);
    assert.equal((await f.request('/spread/move', { src: 'A-111' }, roman)).status, 200, 'docWho нашёл перевёрнутое ФИО даже без ADMIN');
    // Удаляем исторический move в МойСкладе вручную (имитация ручного вмешательства в старый документ!)
    f.state.docs.length = 0;
    assert.equal((await scan(2)).status, 200);
    const secondMove = await f.request('/spread/move', { src: 'A-111' }, roman);
    assert.equal(secondMove.status, 200, JSON.stringify(secondMove.body));

    // 3. Черновик пересчёта slotCount: без force возвращает 409 canForce:true, с force:true проходит
    const r1 = await f.request('/slot/count', {
      slot: 'A-111',
      items: [{ id: 'good-1', acc: '1', stock: 10, counted: 9 }],
    }, roman);
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    const blockedCount = await f.request('/slot/count', {
      slot: 'A-111',
      items: [{ id: 'good-1', acc: '1', stock: 10, counted: 8 }],
    }, roman);
    assert.equal(blockedCount.status, 409);
    assert.equal(blockedCount.body.canForce, true);
    const forcedCount = await f.request('/slot/count', {
      slot: 'A-111',
      force: true,
      items: [{ id: 'good-1', acc: '1', stock: 10, counted: 8 }],
    }, roman);
    assert.equal(forcedCount.status, 200, JSON.stringify(forcedCount.body));
  });
}

if (selected === 'wb-settle-partial-open-supply') {
  test('WB: settlePartial финализирует открытый частичный запуск 100/101 по факту WB и разблокирует очередь', async (t) => {
    const { wbRecoveryFixture } = await import('./test-support/wb-recovery-fixture.mjs');
    const { ownedNewResource } = await import('./new-order-runtime.mjs');
    const f = await wbRecoveryFixture(t, { count: 101 });
    let supply2 = null;
    const accepted2 = new Set();
    let dropLastOrder = false;
    const missingOrderId = String(f.orders[100].id);
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      const u = new URL(url), p = u.pathname.replace('/api/remap/1.2', '');
      if (u.hostname === 'marketplace-api.wildberries.ru') {
        if (p === '/api/v3/supplies' && opts.method === 'POST') {
          if (f.supply) {
            supply2 = { id: 'WB-RECOVERY-2', name: JSON.parse(opts.body).name, createdAt: new Date(Date.now()).toISOString(), done: false };
            return new Response(JSON.stringify({ id: supply2.id }), { status: 201, headers: { 'content-type': 'application/json' } });
          }
        }
        if (p === '/api/v3/supplies' && (!opts.method || opts.method === 'GET')) {
          return new Response(JSON.stringify({ supplies: [f.supply, supply2].filter(Boolean), next: 0 }), { headers: { 'content-type': 'application/json' } });
        }
        if (p === '/api/v3/orders/new' && (!opts.method || opts.method === 'GET')) {
          return new Response(JSON.stringify({ orders: f.orders.filter((o) => !f.accepted.has(o.id) && !accepted2.has(o.id) && (!dropLastOrder || String(o.id) !== missingOrderId)) }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        if (p === '/api/v3/orders' && (!opts.method || opts.method === 'GET')) {
          return new Response(JSON.stringify({
            orders: f.orders
              .filter((o) => !dropLastOrder || String(o.id) !== missingOrderId)
              .map((o) => ({
                ...o,
                supplyId: f.accepted.has(o.id) ? f.supply.id : accepted2.has(o.id) ? supply2.id : '',
              })),
            next: 0,
          }), { headers: { 'content-type': 'application/json' } });
        }
        if (p === '/api/v3/orders/status' && opts.method === 'POST') {
          const reqBody = JSON.parse(opts.body);
          return new Response(JSON.stringify({
            orders: reqBody.orders.map((id) => ({
              id,
              supplierStatus: f.accepted.has(id) || accepted2.has(id) ? 'confirm' : 'new',
              wbStatus: 'waiting',
            })),
          }), { headers: { 'content-type': 'application/json' } });
        }
        if (p === '/api/marketplace/v3/supplies/WB-RECOVERY-2/orders') {
          for (const id of JSON.parse(opts.body).orders) accepted2.add(id);
          return new Response(null, { status: 204 });
        }
        if (p === '/api/marketplace/v3/supplies/WB-RECOVERY-2/order-ids') {
          return new Response(JSON.stringify({ orderIds: [...accepted2] }), { headers: { 'content-type': 'application/json' } });
        }
      }
      return baseFetch(url, opts);
    };

    f.control.rejectLast = true;
    const partial = await f.request('/assembly/take', { count: 101 });
    assert.equal(partial.status, 502);
    assert.equal(f.accepted.size, 100);
    assert.equal(f.supply.done, false, 'поставка ещё ОТКРЫТА в WB');

    // Даже если 101-й заказ пропал из выдачи WB, обычное продолжение называет конкретный ID,
    // а «Завершить по факту WB» всё равно закрывает поставку и создаёт отгрузку в МС
    dropLastOrder = true;
    const brokenResume = await f.request('/assembly/take', { resumeSupply: f.supply.id });
    assert.ok(brokenResume.status >= 400);
    assert.match(brokenResume.body.error, new RegExp(missingOrderId));

    // Старший нажимает «Завершить по факту WB» на открытой поставке
    const settled = await f.request('/assembly/take', { resumeSupply: f.supply.id, settlePartial: true });
    assert.equal(settled.status, 200, JSON.stringify(settled.body));
    assert.equal(settled.body.added, 100);
    assert.equal(settled.body.settledPartial, true);
    assert.equal(ownedNewResource('wb.supply', f.supply.id, '1').length, 100);
    assert.equal(f.demand.positions.reduce((n, x) => n + x.quantity, 0), 100);

    // План закрыт: следующий запуск 101-го заказа проходит свободно
    dropLastOrder = false;
    f.control.rejectLast = false;
    t.mock.timers.setTime(Date.now() + 5_000);
    const next = await f.request('/assembly/take', { count: 1 });
    assert.equal(next.status, 200, JSON.stringify(next.body));
    assert.equal(next.body.supplyId, 'WB-RECOVERY-2');
    assert.equal(next.body.added, 1);
  });
}

if (selected === 'wb-take-skip-foreign-order') {
  test('WB: заказ, попавший в другую поставку во время take, пропускается без срыва 2-й пачки и отгрузки МС', async (t) => {
    const { wbRecoveryFixture } = await import('./test-support/wb-recovery-fixture.mjs');
    const { ownedNewResource, wbTakePlans } = await import('./new-order-runtime.mjs');
    const f = await wbRecoveryFixture(t, { count: 102 });
    const stolenId = f.orders[101].id;
    let stolenMoved = false;
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      const u = new URL(url), p = u.pathname;
      if (u.hostname === 'marketplace-api.wildberries.ru') {
        if (p === '/api/v3/supplies' && opts.method === 'POST') {
          stolenMoved = true;
        }
        if (p === '/api/v3/orders/new' && (!opts.method || opts.method === 'GET')) {
          return new Response(JSON.stringify({
            orders: f.orders.filter((o) => !f.accepted.has(o.id) && !(stolenMoved && o.id === stolenId)),
          }), { headers: { 'content-type': 'application/json' } });
        }
        if (p === '/api/v3/orders' && (!opts.method || opts.method === 'GET')) {
          assert.ok(!u.searchParams.get('dateFrom')?.startsWith('1760'), 'dateFrom для wb.take берётся от плана, а не с давнего cutoff');
          return new Response(JSON.stringify({
            orders: f.orders.map((o) => ({
              ...o,
              supplyId: f.accepted.has(o.id) ? f.supply.id : (stolenMoved && o.id === stolenId ? 'WB-OTHER-SUPPLY' : ''),
            })),
            next: 0,
          }), { headers: { 'content-type': 'application/json' } });
        }
        if (p === '/api/v3/orders/status' && opts.method === 'POST') {
          const reqBody = JSON.parse(opts.body);
          return new Response(JSON.stringify({
            orders: reqBody.orders.map((id) => ({
              id,
              supplierStatus: (f.accepted.has(id) || (stolenMoved && id === stolenId)) ? 'confirm' : 'new',
              wbStatus: 'waiting',
            })),
          }), { headers: { 'content-type': 'application/json' } });
        }
      }
      return baseFetch(url, opts);
    };

    const res = await f.request('/assembly/take', { count: 102 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.added, 101);
    assert.equal(f.accepted.size, 101);
    assert.equal(f.accepted.has(stolenId), false);
    assert.equal(ownedNewResource('wb.supply', f.supply.id, '1').length, 101);
    assert.equal(f.demand.positions.reduce((n, x) => n + x.quantity, 0), 101);
    assert.deepEqual(wbTakePlans('1'), []);
  });
}

if (!selected) {
  test('GS1 DataMatrix генератор: вектор 123456 и полный ЧЗ с разделителем GS', async () => {
    const { encodeGs1DataMatrix } = await import('./static/datamatrix.mjs');
    const vec = encodeGs1DataMatrix('123456', { gs1: false });
    assert.equal(vec.size, 10);
    assert.equal(vec.matrix.length, 10);
    assert.ok(vec.matrix[9].every((b) => b === 1), 'нижняя граница L-finder сплошная');
    assert.ok(vec.matrix.every((row) => row[0] === 1), 'левая граница L-finder сплошная');

    const chz = `0104610123456789215abcde\x1d91EE06\x1d92dGVzdC1jcnlwdG8tdGFpbC1leGFtcGxlLTEyMzQ1Njc4OTA=`;
    const dm = encodeGs1DataMatrix(chz, { gs1: true });
    assert.ok(dm.size >= 32 && dm.size <= 48, `ожидался размер 32..48, получен ${dm.size}`);
    assert.equal(dm.matrix.length, dm.size);
    assert.ok(dm.matrix[dm.size - 1].every((b) => b === 1));
    assert.ok(dm.matrix.every((row) => row[0] === 1));
  });
}
