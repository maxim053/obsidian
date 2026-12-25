import { createHash } from 'node:crypto';

// Неполная страница и повтор не превращаются в подтверждение пустого документа.
export async function readPagedRows(read, path, { limit = 1000, error = message => new Error(message) } = {}) {
  const rows = [], seen = new Set();
  let total;
  for (let offset = 0; ; offset += limit) {
    const page = await read(`${path}${path.includes('?') ? '&' : '?'}limit=${limit}&offset=${offset}`);
    if (!Array.isArray(page?.rows) || page.rows.length > limit) throw error('МойСклад: нет полного ответа списка позиций');
    if (page.meta?.size !== undefined) {
      if (!Number.isSafeInteger(page.meta.size) || page.meta.size < 0 || (total !== undefined && total !== page.meta.size)) {
        throw error('МойСклад: размер списка изменился во время чтения — нужна сверка');
      }
      total = page.meta.size;
    }
    if (page.rows.length === limit) {
      const stamp = createHash('sha256').update(JSON.stringify(page.rows)).digest('hex');
      if (seen.has(stamp)) throw error('МойСклад: повтор страницы позиций — полный состав не получен');
      seen.add(stamp);
    }
    rows.push(...page.rows);
    if (total !== undefined && rows.length > total) throw error('МойСклад: противоречивый размер списка позиций');
    if (page.rows.length < limit || rows.length === total) {
      if (total !== undefined && rows.length !== total) throw error('МойСклад: неполный состав позиций — нужна сверка');
      return rows;
    }
  }
}
