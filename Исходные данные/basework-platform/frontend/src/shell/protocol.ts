export type Application = { id: string; title: string; origin: string; embedPath: string; contract: number; version: string; themeVersion: string; capabilities: string[]; routes: string[]; generation: number };
export type Message = Record<string, unknown> & { v: 1; type: string; channel: string };
const fields: Record<string, string[]> = {
  ready: ['attempt', 'challenge', 'contract'], loaded: ['version'], navigate: ['path'],
  height: ['height'], error: ['error'], flushed: ['request', 'ok'], dirty: ['dirty'],
  activity: ['path'],
};
export const errors = ['access_denied', 'center_unavailable', 'application_unavailable', 'incompatible', 'session_expired'];
export function message(value: unknown, channel: string): Message | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const m = value as Message;
  const keys = fields[m.type];
  if (!keys || m.v !== 1 || m.channel !== channel || Object.keys(m).sort().join() !== ['v', 'type', 'channel', ...keys].sort().join()) return null;
  try { if (JSON.stringify(m).length > 2000) return null; } catch { return null; }
  if (m.type === 'ready' && !(typeof m.attempt === 'string' && /^[\w-]{43}$/.test(m.attempt) && typeof m.challenge === 'string' && /^[a-f0-9]{64}$/.test(m.challenge) && Number.isInteger(m.contract))) return null;
  if (m.type === 'loaded' && !(typeof m.version === 'string' && /^\d+\.\d+\.\d+$/.test(m.version))) return null;
  if (m.type === 'navigate' && !(typeof m.path === 'string' && /^\/[a-z0-9/-]{1,160}$/.test(m.path))) return null;
  if (m.type === 'activity' && !(typeof m.path === 'string' && /^\/[a-z0-9/-]{1,160}$/.test(m.path))) return null;
  if (m.type === 'height' && !(Number.isInteger(m.height) && Number(m.height) >= 200 && Number(m.height) <= 6000)) return null;
  if (m.type === 'error' && !errors.includes(String(m.error))) return null;
  if (m.type === 'flushed' && !(typeof m.request === 'string' && /^[a-f0-9]{32}$/.test(m.request) && typeof m.ok === 'boolean')) return null;
  if (m.type === 'dirty' && typeof m.dirty !== 'boolean') return null;
  return m;
}
export function route(path: string, apps: Application[]): { app: Application; path: string } | null {
  if (!/^\/apps\/[a-z][a-z0-9-]{1,23}\/[a-z0-9/-]+$/.test(path) || path.includes('//') || path.length > 200) return null;
  const [, , id, ...rest] = path.split('/');
  const app = apps.find(a => a.id === id);
  const sub = '/' + rest.join('/');
  if (!app || !app.routes.some(pattern => new RegExp('^' + pattern.replaceAll(':id', '[a-z0-9][a-z0-9-]{0,63}') + '$').test(sub))) return null;
  return { app, path: sub };
}
export function compatible(app: Application) {
  return app.contract === 1 && app.themeVersion.startsWith('1.') && app.embedPath === '/embed/' && ['embed.v1', 'draft.v1'].every(c => app.capabilities.includes(c));
}
export function canRestoreAfterUpdate(previous: Application, next: Application, path: string) {
  return previous.id === next.id && previous.origin === next.origin && previous.embedPath === next.embedPath
    && previous.contract === next.contract && compatible(next)
    && route('/apps/' + next.id + path, [next]) !== null;
}
export const nonce = () => crypto.randomUUID().replaceAll('-', '');

export function catalogValid(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const c = value as Record<string, any>;
  return typeof c.user?.id === 'string' && /^[a-f0-9-]{36}$/.test(c.user.id) && typeof c.user.name === 'string'
    && typeof c.csrfToken === 'string' && c.csrfToken.length >= 32 && typeof c.canAdminister === 'boolean'
    && Array.isArray(c.applications) && c.applications.length <= 64 && c.applications.every((a: Application) => {
      if (!a || !/^[a-z][a-z0-9-]{1,23}$/.test(a.id) || typeof a.title !== 'string' || !Number.isInteger(a.generation)) return false;
      try { if (new URL(a.origin).origin !== a.origin || !a.origin.startsWith('https://')) return false; } catch { return false; }
      return Number.isInteger(a.contract) && typeof a.version === 'string' && typeof a.themeVersion === 'string'
        && typeof a.embedPath === 'string' && Array.isArray(a.capabilities) && a.capabilities.every(v => typeof v === 'string')
        && Array.isArray(a.routes) && a.routes.every(v => typeof v === 'string' && /^\/[a-z][a-z0-9-]*(\/(?:[a-z][a-z0-9-]*|:id)){0,3}$/.test(v));
    }) && new Set(c.applications.map((a: Application) => a.id)).size === c.applications.length;
}
