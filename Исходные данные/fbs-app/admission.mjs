// Допуск после потери рабочей истории. Это отдельный барьер поверх ролей и WB_WRITE.
// Поддержана только одна адресная операция WB; агрегаты и фоновые записи запрещены.
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants, openSync, closeSync, fstatSync, readFileSync, writeFileSync,
  fsyncSync, existsSync, lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';

export const MARKING_ACTION = 'wb.order.marking.send';
const contexts = new AsyncLocalStorage();
const digest = value => createHash('sha256').update(value).digest('hex');
export const markingDigest = sgtin => digest(JSON.stringify({ sgtins: [sgtin] }));
const denied = () => Object.assign(new Error('Операция закрыта: нет точного действующего допуска нового заказа'),
  { code: 'FBS_ADMISSION_DENIED', status: 423 });
const time = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  ? Date.parse(value) : NaN;
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value);

function protectedFile(path) {
  if (!path || !isAbsolute(path) || lstatSync(path).isSymbolicLink()) throw denied();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const st = fstatSync(fd);
    // На сервере разрешены 0400/0600 и root:app 0440/0640, но не запись группой/чужими.
    if (!st.isFile() || st.size > 262144 || (process.platform !== 'win32' && (st.mode & 0o027))) throw denied();
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}

function readApproval(request) {
  try {
    const policy = protectedFile(process.env.FBS_ADMISSION_FILE);
    const boundary = time(process.env.FBS_NEW_ORDER_NOT_BEFORE);
    const now = Date.now();
    if (!plain(policy) || policy.version !== 1 || !Number.isFinite(boundary)
      || time(policy.notBefore) !== boundary || !Number.isFinite(time(policy.expiresAt))
      || time(policy.expiresAt) <= now || !Array.isArray(policy.approvals)) throw denied();
    const matches = policy.approvals.filter(a => plain(a) && a.platform === request.platform
      && a.account === request.account && a.orderId === request.orderId && a.action === request.action);
    if (matches.length !== 1) throw denied();
    const a = matches[0];
    // Дата и состояние только из серверного операторского среза. first_seen/HTTP не участвуют.
    if (!identifier(a.approvalId) || a.platform !== 'wb' || !['1', '2'].includes(a.account)
      || !/^\d+$/.test(a.orderId) || a.action !== MARKING_ACTION
      || !Number.isFinite(time(a.createdAt)) || time(a.createdAt) < boundary || time(a.createdAt) > now
      || !Number.isFinite(time(a.observedAt)) || time(a.observedAt) < time(a.createdAt)
      || time(a.observedAt) > now || now - time(a.observedAt) > 15 * 60000
      || a.operationState !== 'not_performed' || a.split !== false || a.cancelled !== false
      || a.returned !== false || a.outcomeKnown !== true || a.identityVerified !== true
      || typeof a.evidenceRef !== 'string' || !a.evidenceRef.trim()
      || !/^[a-f0-9]{64}$/.test(a.payloadSha256) || a.payloadSha256 !== request.payloadSha256
      || policy.approvals.filter(row => row?.approvalId === a.approvalId).length !== 1) throw denied();
    return { ...a, policyExpiresAt: policy.expiresAt };
  } catch { throw denied(); }
}

function claimOnce(approval) {
  try {
    const dir = process.env.FBS_ADMISSION_STATE_DIR;
    if (!dir || !isAbsolute(dir)) throw denied();
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || (process.platform !== 'win32' && (st.mode & 0o077))) throw denied();
    // Ключ операции не зависит от approvalId: новый файл политики не разрешает повтор того же действия.
    const key = digest(JSON.stringify([approval.platform, approval.account, approval.orderId, approval.action]));
    const path = join(dir, `${key}.attempt.json`);
    if (existsSync(path)) throw denied();
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, status: 'attempted_outcome_requires_readback',
        approvalId: approval.approvalId, platform: approval.platform, account: approval.account,
        orderId: approval.orderId, action: approval.action, payloadSha256: approval.payloadSha256,
        attemptedAt: new Date().toISOString() }) + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (process.platform !== 'win32') {
      const directory = openSync(dir, constants.O_RDONLY);
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
    // Даже отказ/таймаут/429 оставляет запись. Удаления и автоматического повтора здесь нет.
  } catch { throw denied(); }
}

export function withAdmittedMarking({ account, orderId, sgtin }, fn) {
  if (typeof sgtin !== 'string' || !sgtin || sgtin.length > 512) throw denied();
  const request = { platform: 'wb', account, orderId, action: MARKING_ACTION, payloadSha256: markingDigest(sgtin) };
  readApproval(request);
  return contexts.run({ request, consumed: false }, fn);
}

const WB_READ_POST = new Set(['/api/v3/orders/stickers', '/api/v3/orders/status', '/api/marketplace/v3/orders/meta']);
const OZ_READ = new Set(['/v4/posting/fbs/unfulfilled/list', '/v3/posting/fbs/list', '/v3/posting/fbs/get',
  '/v2/posting/fbs/get-by-barcode',
  '/v1/posting/fbs/restrictions', '/v3/product/info/list', '/v1/carriage/get', '/v1/returns/list',
  '/v2/carriage/delivery/list', '/v2/posting/fbs/package-label',
  '/v3/posting/fbs/package-label/create', '/v2/posting/fbs/package-label/get']);

// Вызывается непосредственно перед каждым из четырёх исходящих fetch в runtime.
// Разрешённый контекст создаётся только внутренним кодом, не cookie/header/body-флагом.
export function assertTransportAdmission({ kind, path, method = 'GET', body, account }) {
  const cleanPath = path.split('?')[0];
  if (['wb', 'ms'].includes(kind) && method === 'GET') return;
  if (kind === 'ms' && method === 'POST' && /^\/entity\/(product|variant)\/[^/?]+\/export\/?$/.test(cleanPath)) return;
  if (kind === 'wb' && method === 'POST' && WB_READ_POST.has(cleanPath)) return;
  if (kind === 'oz' && method === 'POST' && OZ_READ.has(cleanPath)) return;
  const ctx = contexts.getStore();
  const order = /^\/api\/v3\/orders\/(\d+)\/meta\/sgtin$/.exec(path);
  if (!ctx || ctx.consumed || kind !== 'wb' || method !== 'PUT' || !order
    || (process.env.WB_WRITE !== '1' && process.env.WB_SANDBOX !== '1')
    || account !== ctx.request.account || order[1] !== ctx.request.orderId
    || !plain(body) || Object.keys(body).length !== 1 || !Array.isArray(body.sgtins)
    || body.sgtins.length !== 1 || markingDigest(body.sgtins[0]) !== ctx.request.payloadSha256) throw denied();
  const approval = readApproval(ctx.request); // повторно после очереди: срок/отзыв мог измениться
  claimOnce(approval);
  ctx.consumed = true;
}

// Старые маршруты работают с поставками/дневными агрегатами и не доказывают допуск каждого ID.
// Единственное адресное исключение обрабатывается отдельно с прежней проверкой роли.
export function operationalRouteBlocked(path) {
  return /^\/(assembly|slots?|spread|task|receiving|returns|label|wb|ms|oz)(?:\/|$)/.test(path)
    && path !== '/assembly/guard/marking';
}

export const backgroundProcessingAllowed = () => false;
