// Text extraction only, isolated from the HTTP event loop. Reuses the bundled pdf.js.
import { parentPort, workerData } from 'node:worker_threads';
try {
  // pdf.js 6 uses this newer standard method; Node 24 has the equivalent Buffer API.
  if (!Uint8Array.prototype.toHex) Object.defineProperty(Uint8Array.prototype, 'toHex', {
    value() { return Buffer.from(this.buffer, this.byteOffset, this.byteLength).toString('hex'); }, configurable: true,
  });
  const pdfjs = await import('./static/vendor/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('./static/vendor/pdf.worker.min.mjs', import.meta.url).href;
  const task = pdfjs.getDocument({ data: new Uint8Array(workerData), isEvalSupported: false,
    useSystemFonts: false, verbosity: 0 });
  try {
    const doc = await task.promise;
    if (doc.numPages < 1 || doc.numPages > 50) throw Error('Неподдерживаемое количество страниц');
    const pages = [];
    for (let page = 1; page <= doc.numPages; page++) {
      const p = await doc.getPage(page);
      const text = (await p.getTextContent()).items.filter(x => typeof x.str === 'string').map(x => x.str).join(' ').trim();
      // Confirmed on two real compact Ozon labels, 15 October 2026.
      // Other templates must fail visibly rather than extracting an arbitrary barcode.
      const full = /^ii\s*\d{7}\s*\d{4}$/.test(text) ? text.replace(/\s/g, '') : null;
      pages.push({ page, number: full, last4: full?.slice(-4) ?? null,
        error: full ? null : 'Номер стикера не распознан: неизвестный формат этикетки' });
    }
    parentPort.postMessage({ pages });
  } finally { await task.destroy(); }
} catch { parentPort.postMessage({ error: 'Не удалось извлечь номер стикера из PDF' }); }
