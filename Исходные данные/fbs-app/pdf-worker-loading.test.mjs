import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import vm from 'node:vm';
import { serveStatic } from './server.mjs';

const html = readFileSync(new URL('./static/index.html', import.meta.url), 'utf8');

function extractPdfLoaderSource() {
  const start = html.indexOf('let pdfjsReady = null;');
  const end = html.indexOf('\n// Принимает и одно задание, и список:', start);
  assert.ok(start > 0 && end > start, 'блок pdfToPng не найден в static/index.html');
  return html.slice(start, end);
}

function createPdfHarness({ fetchImpl, importImpl, getDocumentImpl } = {}) {
  const toasts = [];
  const blobs = [];
  let reloaded = 0;
  let blobSeq = 0;
  let destroyed = 0;
  const apiFn = () => {};
  const importedUrls = [];
  const fetchedUrls = [];

  const defaultDoc = () => ({
    numPages: 1,
    async getPage() {
      return {
        getViewport: () => ({ width: 464, height: 320 }),
        render: () => ({ promise: Promise.resolve() }),
      };
    },
  });

  const ctx = vm.createContext({
    DPMM: 8,
    atob,
    Uint8Array,
    Blob,
    Promise,
    Error,
    String,
    Math,
    URL: {
      createObjectURL(blob) {
        blobs.push(blob);
        return `blob:https://potok.local/worker-${++blobSeq}`;
      },
    },
    AbortSignal,
    pageUnloading: false,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout() {},
    location: { reload() { reloaded += 1; } },
    api: apiFn,
    toast: (msg, kind) => toasts.push({ msg, kind }),
    document: {
      createElement() {
        return {
          width: 0,
          height: 0,
          getContext: () => ({ fillStyle: '', fillRect() {} }),
          toDataURL: () => 'data:image/png;base64,ZmFrZS1wbmc=',
        };
      },
    },
    __import: async (specifier) => {
      importedUrls.push(specifier);
      if (importImpl) return importImpl(specifier, modObj);
      return modObj;
    },
    fetch: async (url, opts) => {
      fetchedUrls.push({ url, opts });
      return fetchImpl ? fetchImpl(url, opts) : {
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'text/javascript; charset=utf-8' }),
        text: async () => 'export const WorkerMessageHandler = {};',
      };
    },
  });

  const modObj = {
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument(params) {
      if (getDocumentImpl) return getDocumentImpl(params);
      return { promise: Promise.resolve(defaultDoc()), async destroy() { destroyed += 1; } };
    },
  };

  const src = extractPdfLoaderSource().replace('await import(url)', 'await __import(url)');
  assert.ok(src.includes('await __import(url)'), 'ожидался вызов import(url) в importPdfJs');
  const script = new vm.Script(`${src}\nglobalThis.__exports = { pdfToPng, loadPdfJs, fetchPdfWorkerUrl, importPdfJs };`, {
    filename: 'static/index.html#pdf-loader',
  });
  script.runInContext(ctx);
  return {
    ...ctx.__exports,
    modObj,
    toasts,
    blobs,
    importedUrls,
    fetchedUrls,
    get destroyed() { return destroyed; },
    get reloaded() { return reloaded; },
  };
}

test('pdfToPng: ретраит разовый обрыв fetch воркера, грузит Blob URL один раз и освобождает doc', async () => {
  let attempts = 0;
  const h = createPdfHarness({
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError('Failed to fetch');
      return {
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'text/javascript; charset=utf-8' }),
        text: async () => '/* worker bundle */',
      };
    },
  });

  const out1 = await h.pdfToPng(Buffer.from('%PDF-1.4').toString('base64'));
  const out2 = await h.pdfToPng(Buffer.from('%PDF-1.4').toString('base64'));
  const out3 = await h.pdfToPng(Buffer.from('%PDF-1.4').toString('base64'));

  assert.equal(out1.length, 1);
  assert.equal(out2.length, 1);
  assert.equal(out3.length, 1);
  assert.equal(attempts, 2, 'после одного сбоя повтор прошёл и воркер больше не качался');
  assert.equal(h.fetchedUrls.length, 2);
  assert.equal(h.importedUrls.length, 1);
  assert.equal(h.blobs.length, 1);
  assert.match(h.modObj.GlobalWorkerOptions.workerSrc, /^blob:https:\/\/potok\.local\/worker-1$/);
  assert.equal(h.destroyed, 3, 'каждый PDFDocumentLoadingTask закрывается через task.destroy()');
});

test('pdfToPng: полный обрыв связи не залипает и не вызывает getDocument до успешной загрузки воркера', async () => {
  let online = false;
  let getDocCalls = 0;
  const h = createPdfHarness({
    fetchImpl: async () => {
      if (!online) throw new TypeError('Failed to fetch');
      return {
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'text/javascript; charset=utf-8' }),
        text: async () => '/* worker ok */',
      };
    },
    getDocumentImpl: () => {
      getDocCalls += 1;
      return {
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => ({
            getViewport: () => ({ width: 464, height: 320 }),
            render: () => ({ promise: Promise.resolve() }),
          }),
          destroy: async () => {},
        }),
      };
    },
  });

  await assert.rejects(
    () => h.pdfToPng(Buffer.from('%PDF-1.4').toString('base64')),
    /Не удалось загрузить модуль печати этикеток/,
  );
  assert.equal(getDocCalls, 0, 'при сбое сети pdf.js не должен вызываться и отравлять _setupFakeWorkerGlobal');
  assert.equal(h.fetchedUrls.length, 3, 'три попытки с повторами');

  online = true;
  const rendered = await h.pdfToPng(Buffer.from('%PDF-1.4').toString('base64'));
  assert.equal(rendered.length, 1);
  assert.equal(getDocCalls, 1);
  assert.match(h.modObj.GlobalWorkerOptions.workerSrc, /^blob:/);
});

test('pdfToPng: при сбое import(pdf.min.mjs) повтор идёт с ?retry=N, минуя кэш битого модуля', async () => {
  let importCalls = 0;
  const h = createPdfHarness({
    importImpl: async (specifier, modObj) => {
      importCalls += 1;
      if (importCalls === 1) throw new TypeError(`Failed to fetch dynamically imported module: ${specifier}`);
      return modObj;
    },
  });

  const out = await h.pdfToPng(Buffer.from('%PDF-1.4').toString('base64'));
  assert.equal(out.length, 1);
  assert.deepEqual(h.importedUrls, ['/vendor/pdf.min.mjs', '/vendor/pdf.min.mjs?retry=1']);
});

test('pdfToPng: 401 на воркере не ретраится, помечается warn и уводит на повторный вход', async () => {
  const h = createPdfHarness({
    fetchImpl: async () => ({
      status: 401,
      ok: false,
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      text: async () => '<html>login</html>',
    }),
  });

  await assert.rejects(
    () => h.pdfToPng(Buffer.from('%PDF-1.4').toString('base64')),
    (err) => err.status === 401 && err.body?.warn === true && /Нужно войти заново/.test(err.message),
  );
  assert.equal(h.fetchedUrls.length, 1, 'на 401 не делаем бессмысленные ретраи');
  assert.equal(h.toasts.length, 1);
  assert.equal(h.toasts[0].kind, 'warn');
  assert.equal(h.reloaded, 1);
});

test('pdfToPng: HTML вместо JavaScript при HTTP 200 отклоняется и не попадает в Blob URL', async () => {
  const h = createPdfHarness({
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      text: async () => '<html>captive portal</html>',
    }),
  });

  await assert.rejects(
    () => h.pdfToPng(Buffer.from('%PDF-1.4').toString('base64')),
    /Не удалось загрузить модуль печати этикеток/,
  );
  assert.equal(h.blobs.length, 0);
});

test('serveStatic: gzip + ETag + 304 Not Modified + HEAD + защита путей', async (t) => {
  const srv = createServer((req, res) => {
    serveStatic(req, res, req.url).catch((e) => {
      res.writeHead(500);
      res.end(String(e));
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;
  const rawWorker = readFileSync(new URL('./static/vendor/pdf.worker.min.mjs', import.meta.url));

  // Используем node:http с явным path для точного контроля Accept-Encoding, сырых байтов и /../.
  const reqRaw = (path, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    import('node:http').then(({ request }) => {
      const r = request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      r.on('error', reject);
      r.end();
    });
  });

  // 1. Gzip для pdf.worker.min.mjs
  const gzRes = await reqRaw('/vendor/pdf.worker.min.mjs', { headers: { 'accept-encoding': 'gzip, deflate, br' } });
  assert.equal(gzRes.status, 200);
  assert.equal(gzRes.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(gzRes.headers['content-encoding'], 'gzip');
  assert.equal(gzRes.headers['cache-control'], 'no-cache');
  assert.equal(gzRes.headers['vary'], 'Accept-Encoding');
  assert.ok(gzRes.headers['etag'], 'должен отдаваться ETag');
  assert.ok(gzRes.body.length < 450_000, `gzip должен сжать 1.26 МБ ниже 450 КБ, получено ${gzRes.body.length}`);
  assert.deepEqual(gunzipSync(gzRes.body), rawWorker, 'распакованный gzip должен побайтово совпадать с файлом');

  // 2. 304 Not Modified по ETag
  const notMod = await reqRaw('/vendor/pdf.worker.min.mjs', {
    headers: { 'accept-encoding': 'gzip', 'if-none-match': gzRes.headers['etag'] },
  });
  assert.equal(notMod.status, 304);
  assert.equal(notMod.body.length, 0);
  assert.equal(notMod.headers['etag'], gzRes.headers['etag']);
  assert.equal(notMod.headers['cache-control'], 'no-cache');

  // 3. Query-параметр ?retry=1 отдаёт тот же файл в gzip
  const retryRes = await reqRaw('/vendor/pdf.min.mjs?retry=1', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.headers['content-encoding'], 'gzip');
  assert.equal(retryRes.headers['content-type'], 'text/javascript; charset=utf-8');

  // 4. Без Accept-Encoding и с gzip;q=0 — несжатый ответ
  for (const hdr of [{}, { 'accept-encoding': 'gzip;q=0' }]) {
    const plain = await reqRaw('/vendor/pdf.worker.min.mjs', { headers: hdr });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(plain.body.length, rawWorker.length);
  }

  // 5. HEAD отдаёт заголовки без тела
  const headRes = await reqRaw('/vendor/pdf.worker.min.mjs', {
    method: 'HEAD',
    headers: { 'accept-encoding': 'gzip' },
  });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers['content-encoding'], 'gzip');
  assert.equal(Number(headRes.headers['content-length']), gzRes.body.length);
  assert.equal(headRes.body.length, 0);

  // 6. Мелкий файл (< 1024 Б) не сжимается, но поддерживает ETag/304
  const man = await reqRaw('/manifest.json', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(man.status, 200);
  assert.equal(man.headers['content-encoding'], undefined);
  assert.ok(man.headers['etag']);
  const man304 = await reqRaw('/manifest.json', { headers: { 'if-none-match': man.headers['etag'] } });
  assert.equal(man304.status, 304);

  // 7. Защита от обхода пути и 404
  const forb = await reqRaw('/../server.mjs');
  assert.equal(forb.status, 403);
  const forbEnc = await reqRaw('/%2e%2e/server.mjs');
  assert.equal(forbEnc.status, 403);
  const miss = await reqRaw('/vendor/missing.mjs');
  assert.equal(miss.status, 404);
});
