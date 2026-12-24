import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { Dialog } from '../basework/Dialog';
import { useTheme } from '../basework/theme';
import { canRestoreAfterUpdate, catalogValid, compatible, message, nonce, route, type Application } from './protocol';
import './shell.css';
import { Desktop, ShellIcon } from './Desktop';
import { WorkspaceHeader } from '../basework/WorkspaceHeader';
import { isPlainLinkClick } from '../basework/navigation';
import { filterWorkspaces, orderWorkspaces, workspaceDescriptions } from '../basework/workspaceCatalog';
import { ServerPageContent, type ServerPage } from './ServerPage';
import { useOffice } from '../office/useOffice';
import { OfficeView } from '../office/OfficeView';
import { OfficeCallDock } from '../office/OfficeCallDock';

type Catalog = { user: { id: string; name: string }; applications: Application[]; csrfToken: string; canAdminister: boolean };
type Phase = 'loading' | 'ready' | 'denied' | 'unavailable' | 'incompatible';
const loadTimeoutMs = 4500;
const captions: Record<Phase, string> = { loading: 'Открываем приложение…', ready: '', denied: 'Доступ прекращён или не выдан.', unavailable: 'Приложение не отвечает. Можно повторить или открыть другое.', incompatible: 'Версия приложения несовместима с оболочкой.' };
async function request(url: string, init?: RequestInit) {
  const response = await fetch(url, { ...init, cache: 'no-store', signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? 'denied' : 'unavailable');
  return response.json();
}

export function Shell({ serverPage }: { serverPage?: ServerPage } = {}) {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [problem, setProblem] = useState('');
  const [path, setPath] = useState(location.pathname);
  const [phase, setPhase] = useState<Phase>('loading');
  const [retry, setRetry] = useState(0);
  const [mount, setMount] = useState(0);
  const [height, setHeight] = useState(500);
  const [notice, setNotice] = useState('');
  const [loadTiming, setLoadTiming] = useState({start:0,end:0});
  const [profile, setProfile] = useState(false);
  const [search, setSearch] = useState(false);
  const [query, setQuery] = useState('');
  const [serverPageInvalidated, setServerPageInvalidated] = useState(false);
  const theme = useTheme();
  useEffect(() => {
    const openSearch = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !event.isComposing) {
        event.preventDefault(); setQuery(''); setSearch(true);
      }
    };
    window.addEventListener('keydown', openSearch);
    return () => window.removeEventListener('keydown', openSearch);
  }, []);
  const frame = useRef<HTMLIFrameElement>(null);
  const frameInit = useRef<(() => void) | null>(null);
  const channel = useRef('');
  const dirty = useRef(false);
  const held = useRef(false);
  const frameApp = useRef<Application | null>(null);
  const updatePending = useRef<Application | null>(null);
  const revalidate = useRef(false);
  const data = useRef<Catalog | null>(null);
  const epoch = useRef(0);
  const signingOut = useRef(false);
  const knownUser = useRef('');
  const lastActivity = useRef(0);
  const tabId = useRef(nonce());
  const iframeSubPath = useRef('/overview');
  const lastPresenceAt = useRef(0);
  const lastPresenceKey = useRef('');
  const activePath = useRef(path);
  const last = useRef<Record<string, string>>({});
  const transition = useRef(false);
  const index = useRef(Number(history.state?.bwIndex) || 0);
  const pop = useRef<{ index: number; path: string; delta: number; returning: boolean } | null>(null);
  const pending = useRef<{ request: string; resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> } | null>(null);
  const selected = catalog ? route(path, catalog.applications) : null;
  const app = selected?.app;
  const selectedPath = selected?.path;
  const officeApp = !serverPage ? catalog?.applications.find(item => item.id === 'office') || null : null;
  const office = useOffice({
    enabled: Boolean(officeApp && catalog && !signingOut.current),
    userId: catalog?.user.id || '',
    csrfToken: catalog?.csrfToken || '',
    appOrigin: officeApp?.origin || '',
    appGeneration: officeApp?.generation || 0,
  });
  const officeCallBusy = useRef(false);
  officeCallBusy.current = Boolean(office.call);

  const completeUpdate = useCallback(() => {
    if (!updatePending.current || dirty.current || pending.current || !data.current) return;
    updatePending.current = null; revalidate.current = false;
    setCatalog(data.current); setNotice('');
  }, []);

  const presencePayload = useCallback(() => {
    const visible = !document.hidden;
    if (serverPage?.kind === 'admin') return { tab: tabId.current, section: 'admin', app: '', path: '/auth/central/', visible };
    if (serverPage?.kind === 'security') return { tab: tabId.current, section: 'security', app: '', path: location.pathname.slice(0, 200) || '/auth/security/', visible };
    const currentApp = data.current ? route(activePath.current, data.current.applications) : null;
    if (currentApp) return { tab: tabId.current, section: 'app', app: currentApp.app.id, path: (iframeSubPath.current || currentApp.path).slice(0, 200), visible };
    if (activePath.current === '/basework/notifications') return { tab: tabId.current, section: 'notifications', app: '', path: '/basework/notifications', visible };
    return { tab: tabId.current, section: 'desktop', app: '', path: '/basework/', visible };
  }, [serverPage]);

  const sendPresencePing = useCallback((force = false) => {
    if (!data.current || signingOut.current) return;
    const payload = presencePayload();
    const key = `${payload.section}:${payload.app}:${payload.path}:${payload.visible}`;
    const now = Date.now();
    if (!force && key === lastPresenceKey.current && now - lastPresenceAt.current < 28000) return;
    lastPresenceAt.current = now;
    lastPresenceKey.current = key;
    void request('/api/v1/central/presence/ping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRFToken': data.current.csrfToken },
      body: JSON.stringify({ ...payload, activity: false }),
    }).catch(() => {});
  }, [presencePayload]);

  const refresh = useCallback(async () => {
    if (signingOut.current) return;
    const own = ++epoch.current;
    try {
      const value: Catalog = await request('/api/v1/central/shell');
      if (own !== epoch.current) return;
      if (!catalogValid(value)) throw new Error('unavailable');
      if (serverPage && (value.user.id !== serverPage.userId || (serverPage.kind === 'admin' && !value.canAdminister))) {
        setServerPageInvalidated(true);
      }
      const sameUser = data.current?.user.id === value.user.id;
      if (data.current && !sameUser && !serverPage) {
        last.current = {}; setPath('/basework/'); activePath.current = '/basework/';
        history.replaceState({ bwIndex: index.current }, '', '/basework/'); setRetry(n => n + 1);
      }
      const previous = frameApp.current;
      const next = route(activePath.current, value.applications);
      const openForm = previous && route(activePath.current, [previous]);
      const nextApp = openForm && value.applications.find(item => item.id === openForm.app.id);
      data.current = value;
      if (sameUser && openForm && nextApp && openForm.app.generation !== nextApp.generation
          && held.current && dirty.current
          && !(revalidate.current && updatePending.current?.generation === nextApp.generation)) {
        // До подтверждения записи сохраняется именно прежний iframe, а не только флаг dirty.
        setCatalog({...value, applications:value.applications.map(a => a.id === nextApp.id ? openForm.app : a)});
        const freshUpdate = updatePending.current?.generation !== nextApp.generation;
        updatePending.current = nextApp; revalidate.current = false;
        if (freshUpdate) {
          frame.current?.contentWindow?.postMessage({v:1,type:'suspend',channel:channel.current},openForm.app.origin);
          if (canRestoreAfterUpdate(openForm.app, nextApp, openForm.path)) {
            setPhase('loading'); setRetry(n => n + 1);
          } else {
            setPhase('unavailable');
            setNotice('Обновление несовместимо с открытой формой. Несохранённый текст удерживается в этой вкладке; переход остановлен.');
          }
        }
      } else {
        if (revalidate.current || !sameUser || !next) {
          dirty.current = false; held.current = false; revalidate.current = false;
          setNotice('');
          if (next) setPhase('denied');
        }
        updatePending.current = null; setCatalog(value);
      }
      setProblem('');
      if (activePath.current === '/basework/profile') {
        activePath.current = '/basework/'; setPath('/basework/'); setProfile(true);
        history.replaceState({bwIndex:index.current},'', '/basework/');
      }
      if (knownUser.current !== value.user.id) {
        last.current = {};
        try {
          const stored = JSON.parse(sessionStorage.getItem('basework.routes.v1') || 'null');
          if (stored?.user === value.user.id && stored.paths && typeof stored.paths === 'object') for (const [key, p] of Object.entries(stored.paths)) {
            if (typeof p === 'string' && route(p, value.applications)?.app.id === key) last.current[key] = p;
          }
          const wanted = sessionStorage.getItem('basework.return.v1'); sessionStorage.removeItem('basework.return.v1');
          if (!serverPage && wanted && route(wanted, value.applications)) { activePath.current = wanted; setPath(wanted); history.replaceState({ bwIndex: index.current }, '', wanted); }
        } catch { /* Сохранение маршрутов необязательно для доступа. */ }
        knownUser.current = value.user.id;
      }
      sendPresencePing(false);
    } catch (error) {
      if (own !== epoch.current) return;
      const denied = (error as Error).message === 'denied';
      if (serverPage && denied) setServerPageInvalidated(true);
      if (!denied && data.current && held.current && dirty.current) {
        const current = route(activePath.current, data.current.applications);
        if (current) frame.current?.contentWindow?.postMessage({v:1,type:'suspend',channel:channel.current},current.app.origin);
        setPhase('unavailable');
      } else { data.current = null; setCatalog(null); setNotice(''); last.current = {}; dirty.current = false; held.current = false; updatePending.current = null; revalidate.current = false; }
      setProfile(false); setProblem((error as Error).message === 'denied' ? 'Для работы войдите в BaseWork.' : 'Центр недоступен. Доступ к приложениям приостановлен.');
    }
  }, [serverPage, sendPresencePing]);
  useEffect(() => {
    history.replaceState({ bwIndex: index.current }, '', location.href);
    void refresh();
    const timer = setInterval(refresh, 5000);
    const focus = () => { if (!document.hidden) void refresh(); sendPresencePing(true); };
    const visibility = () => { if (!document.hidden) void refresh(); sendPresencePing(true); };
    const leavePage = () => {
      if (!data.current || signingOut.current || typeof navigator.sendBeacon !== 'function') return;
      navigator.sendBeacon('/api/v1/central/presence/leave', new URLSearchParams({
        csrfmiddlewaretoken: data.current.csrfToken,
        tab: tabId.current,
      }));
    };
    window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', leavePage);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', focus);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', leavePage);
    };
  }, [refresh, sendPresencePing]);

  useEffect(() => {
    if (data.current) sendPresencePing(true);
  }, [path, sendPresencePing]);

  const activity = useCallback(() => {
    if (!data.current || signingOut.current || Date.now()-lastActivity.current<30000) return;
    lastActivity.current=Date.now();
    const presence = presencePayload();
    lastPresenceAt.current = lastActivity.current;
    lastPresenceKey.current = `${presence.section}:${presence.app}:${presence.path}:${presence.visible}`;
    void request('/api/v1/central/activity',{method:'POST',headers:{'Content-Type':'application/json','X-CSRFToken':data.current.csrfToken},body:JSON.stringify({ presence })}).catch(refresh);
  },[refresh, presencePayload]);
  useEffect(() => {
    const event = (e: Event) => { if (e.isTrusted) activity(); };
    // Переход фокуса внутрь iframe не приходит как pointerdown/keydown в родительское окно.
    const onBlur = () => { if (document.activeElement === frame.current) activity(); };
    window.addEventListener('pointerdown',event,{passive:true}); window.addEventListener('keydown',event); window.addEventListener('blur',onBlur);
    return () => { window.removeEventListener('pointerdown',event); window.removeEventListener('keydown',event); window.removeEventListener('blur',onBlur); };
  },[activity]);

  const flush = useCallback(async () => {
    if (!dirty.current || !frame.current) return true;
    if (pending.current) return false;
    const selected = data.current && route(activePath.current, data.current.applications);
    if (!selected) return false;
    return new Promise<boolean>(resolve => {
      const id = nonce();
      const done = (ok: boolean) => { if (pending.current?.request === id) pending.current = null; resolve(ok); };
      pending.current = { request: id, resolve: done, timer: setTimeout(() => done(false), 2000) };
      frame.current?.contentWindow?.postMessage({ v: 1, type: 'flush', channel: channel.current, request: id }, selected.app.origin);
    });
  }, []);
  const applyPath = useCallback((next: string) => {
    const found = data.current && route(next, data.current.applications);
    if (found) last.current[found.app.id] = next;
    iframeSubPath.current = found ? found.path : '/overview';
    try { if (data.current) sessionStorage.setItem('basework.routes.v1', JSON.stringify({user:data.current.user.id,paths:last.current})); } catch { /* Маршрут остаётся в памяти вкладки. */ }
    activePath.current = next; setPath(next); setNotice(''); setProfile(false);
  }, []);
  const go = useCallback(async (next: string) => {
    if (serverPage) { location.assign(next); return; }
    if (transition.current || next === activePath.current) return;
    transition.current = true;
    const ok = await flush();
    transition.current = false;
    if (!ok) { setNotice('Сохранение не подтверждено. Переход остановлен; текст остаётся в форме.'); return; }
    activity(); history.pushState({ bwIndex: ++index.current }, '', next); applyPath(next);
  }, [flush, applyPath, activity, serverPage]);
  useEffect(() => {
    const onPop = async (event: PopStateEvent) => {
      const target = Number(event.state?.bwIndex);
      if (pop.current) {
        const entry = pop.current;
        if (entry.returning && target === index.current) {
          entry.returning = false;
          if (await flush()) history.go(entry.delta);
          else { pop.current = null; setNotice('Сохранение не подтверждено. Переход остановлен; текст остаётся в форме.'); }
        } else if (!entry.returning && target === entry.index) {
          pop.current = null; index.current = target; applyPath(entry.path);
        }
        return;
      }
      if (!Number.isFinite(target) || target === index.current) return;
      const delta = target - index.current;
      pop.current = { index: target, path: location.pathname, delta, returning: true }; history.go(-delta);
    };
    const unload = (event: BeforeUnloadEvent) => { if (dirty.current || officeCallBusy.current) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('popstate', onPop); window.addEventListener('beforeunload', unload);
    return () => { window.removeEventListener('popstate', onPop); window.removeEventListener('beforeunload', unload); };
  }, [flush, applyPath]);

  useLayoutEffect(() => {
    frameApp.current = app || null;
    iframeSubPath.current = selectedPath || '/overview';
    const resume = held.current && dirty.current;
    if (!resume) { dirty.current = false; held.current = false; }
    setHeight(500);
    if (pending.current) { clearTimeout(pending.current.timer); pending.current.resolve(false); }
    if (!app || !selectedPath || app.id === 'office') return;
    last.current[app.id] = '/apps/' + app.id + selectedPath;
    if (!compatible(app)) { setPhase('incompatible'); return; }
    const own = nonce(); channel.current = own; setPhase('loading');
    let live = true, launching = false, attempt = '', booted = false;
    const started = Date.now(); setLoadTiming({start:started,end:0});
    const sendInit = () => {
      const target = frame.current;
      if (!target || target.contentDocument?.URL === 'about:blank' || Date.now() - started >= loadTimeoutMs) return;
      target.contentWindow?.postMessage({v:1,type:'init',channel:own,theme:document.documentElement.dataset.theme || 'light',path:selectedPath},app.origin);
    };
    // Скрипты приложения могут принимать init, пока событие load ещё ждёт шрифт.
    frameInit.current = sendInit;
    const initTimer = window.setInterval(sendInit, 250);
    const stopInit = () => {
      window.clearInterval(initTimer);
      if (frameInit.current === sendInit) frameInit.current = null;
    };
    const timer = setTimeout(() => fail('unavailable'), loadTimeoutMs);
    const fail = (kind: Phase) => { stopInit(); clearTimeout(timer); if (live) { setPhase(kind); setLoadTiming({start:started,end:Date.now()}); if (kind !== 'unavailable') { dirty.current = false; held.current = false; } else frame.current?.contentWindow?.postMessage({v:1,type:'suspend',channel:own},app.origin); } };
    const receive = async (event: MessageEvent) => {
      if (!live || event.origin !== app.origin || event.source !== frame.current?.contentWindow) return;
      const m = message(event.data, own); if (!m) return;
      if (m.type === 'ready' || m.type === 'loaded') {
        stopInit();
        if (!booted && Date.now() - started > loadTimeoutMs) { fail('unavailable'); return; }
      }
      if (m.type === 'ready') {
        if (m.contract !== app.contract) { fail('incompatible'); return; }
        if (launching || attempt === m.attempt) return;
        launching = true; attempt = String(m.attempt);
        try {
          const result = await request('/api/v1/central/launch', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': data.current!.csrfToken }, body: JSON.stringify({ app: app.id, origin: app.origin, attempt, challenge: m.challenge, channel: own, contract: 1 }) });
          if (live && channel.current === own) frame.current?.contentWindow?.postMessage({ v: 1, type: 'authorize', channel: own, code: result.code, attempt }, app.origin);
        } catch (error) { fail((error as Error).message === 'denied' ? 'denied' : 'unavailable'); }
        finally { launching = false; }
      }
      if (m.type === 'loaded') { if (m.version !== app.version) fail('incompatible'); else {
        clearTimeout(timer); held.current = true; booted = true; activity(); setLoadTiming({start:started,end:Date.now()}); setPhase('ready');
        if (updatePending.current) void flush().then(ok => {
          if (!live) return;
          if (ok) completeUpdate(); else setNotice('Обновление ожидает сохранения черновика. Текст остаётся в форме; повторите сохранение.');
        });
      } }
      if (m.type === 'error') {
        if (m.error === 'access_denied' && held.current && dirty.current) {
          clearTimeout(timer); setPhase('unavailable'); revalidate.current = true; void refresh();
        } else fail(m.error === 'incompatible' ? 'incompatible' : m.error === 'access_denied' || m.error === 'session_expired' ? 'denied' : 'unavailable');
      }
      if (m.type === 'dirty') { dirty.current = Boolean(m.dirty); if (m.dirty) activity(); else { setNotice(previous => previous.startsWith('Сохранение не подтверждено.') ? '' : previous); completeUpdate(); } }
      if (m.type === 'height') { setHeight(Number(m.height)); if (booted) activity(); }
      if (m.type === 'navigate' && route('/apps/' + app.id + m.path, data.current?.applications || [])) void go('/apps/' + app.id + m.path);
      if (m.type === 'activity' && typeof m.path === 'string' && route('/apps/' + app.id + m.path, [app])) { iframeSubPath.current = m.path; activity(); }
      const awaiting = pending.current;
      if (m.type === 'flushed' && awaiting && awaiting.request === m.request) { clearTimeout(awaiting.timer); awaiting.resolve(m.ok === true); activity(); }
    };
    window.addEventListener('message', receive);
    if (resume) sendInit();
    return () => { live = false; stopInit(); clearTimeout(timer); window.removeEventListener('message', receive); };
  }, [app?.id, app?.generation, app?.version, selectedPath, retry, go, flush, completeUpdate, refresh, activity]);
  useEffect(() => {
    const send = () => { if (app && channel.current) frame.current?.contentWindow?.postMessage({ v: 1, type: 'theme', channel: channel.current, theme: document.documentElement.dataset.theme || 'light' }, app.origin); };
    const observer = new MutationObserver(send); observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] }); send();
    return () => observer.disconnect();
  }, [app?.id]);

  async function leave(url: string) {
    if (!await flush()) { setNotice('Сохранение не подтверждено. Переход остановлен.'); return; }
    location.assign(url);
  }
  async function logout(all: boolean) {
    if (!await flush()) { setNotice('Сохранение не подтверждено. Выход остановлен.'); return; }
    office.disconnect();
    signingOut.current = true; ++epoch.current;
    try {
      await request('/api/v1/basework/' + (all ? 'logout-all' : 'logout'), { method: 'POST', headers: { 'X-CSRFToken': catalog!.csrfToken } });
      dirty.current = false; last.current = {}; lastPresenceAt.current = 0; lastPresenceKey.current = ''; setCatalog(null); data.current = null; setProfile(false);
      knownUser.current = ''; try { sessionStorage.removeItem('basework.routes.v1'); sessionStorage.removeItem('basework.return.v1'); } catch { /* Авторизация не зависит от хранилища UI. */ }
      if (serverPage) { setServerPageInvalidated(true); location.assign('/auth/basework/login'); return; }
      history.replaceState({ bwIndex: index.current }, '', '/basework/'); applyPath('/basework/'); signingOut.current = false; await refresh();
    } catch { setNotice('Выход не подтверждён. Повторите после восстановления связи.'); }
    finally { signingOut.current = false; }
  }
  const blockedUpdate = app && selectedPath && updatePending.current
    && !canRestoreAfterUpdate(app, updatePending.current, selectedPath);
  let phaseText = captions[phase];
  if (phase === 'unavailable' && dirty.current) {
    phaseText = blockedUpdate ? 'Ожидаем совместимый выпуск приложения.'
      : 'Приложение не отвечает. Восстановите связь, чтобы сохранить текст.';
  }
  function retryApplication() {
    if (revalidate.current || blockedUpdate) { void refresh(); return; }
    if (!(held.current && dirty.current)) setMount(n => n + 1);
    setPhase('loading'); setRetry(n => n + 1);
  }
  function follow(event: MouseEvent<HTMLAnchorElement>, href: string, closeSearch = false) {
    if (!isPlainLinkClick(event)) return;
    event.preventDefault();
    if (closeSearch) setSearch(false);
    void go(href);
  }
  const orderedApplications = catalog ? orderWorkspaces(catalog.applications) : [];
  const results = search ? filterWorkspaces(orderedApplications, query) : undefined;
  const Content = serverPage ? 'div' : 'main';
  return <div className="shell">
    <a className="shell-skip" href="#content">К содержимому</a>
    <WorkspaceHeader name={catalog?.user.name || ''} preference={theme.preference} choose={theme.choose} profileOpen={profile} showProfile={!!catalog} showSearch={!!catalog}
      onHome={e => follow(e, '/basework/')}
      onSearch={() => { setQuery(''); setSearch(true); }} onProfile={() => setProfile(true)} />
    {catalog && <nav className="shell-rail" aria-label="Основная навигация"><a href="/basework/" title="Рабочий стол" aria-label="Рабочий стол" aria-current={!app && !serverPage ? 'page' : undefined} onClick={e => follow(e, '/basework/')}><ShellIcon name="home" /></a>{orderedApplications.map(a => {
      const isOffice = a.id === 'office';
      const officeTitle = isOffice && office.call ? `${a.title} · идёт звонок` : isOffice && office.onlineOthers > 0 ? `${a.title} · в сети ещё ${office.onlineOthers}` : a.title;
      return <a key={a.id} className={isOffice ? 'has-office-badge' : undefined} href={'/apps/' + a.id + '/overview'} title={officeTitle} aria-label={officeTitle} aria-current={app?.id === a.id ? 'page' : undefined} onClick={e => follow(e, last.current[a.id] || '/apps/' + a.id + '/overview')}><ShellIcon name={a.id} />{isOffice && (office.call ? <span className="office-rail-badge is-call" aria-hidden="true">•</span> : office.onlineOthers > 0 ? <span className="office-rail-badge" aria-hidden="true">{office.onlineOthers}</span> : null)}</a>;
    })}</nav>}
    {search && <Dialog title="Найти приложение" onClose={() => setSearch(false)}>
      <input className="shell-search-input" data-dialog-focus type="search" aria-label="Поиск приложений" placeholder="Название приложения…" value={query} onChange={e => setQuery(e.target.value)} />
      {results && (results.length ? <nav className="shell-search-results" aria-label="Результаты поиска">
        {results.map(a => {
          const href = '/apps/' + a.id + '/overview';
          return <a key={a.id} href={href} onClick={e => follow(e, last.current[a.id] || href, true)}>
            <ShellIcon name={a.id} />
            <span><strong>{a.title}</strong><small>{workspaceDescriptions[a.id]}</small></span>
          </a>;
        })}
      </nav> : <p className="shell-search-empty" role="status">{catalog?.applications.length
        ? 'Приложения не найдены. Попробуйте другое название.'
        : 'Приложения пока не назначены. Обратитесь к администратору.'}</p>)}
    </Dialog>}
    <Content id="content" tabIndex={-1} data-load-start={loadTiming.start} data-load-end={loadTiming.end}>
      {notice && <p role="alert" className="shell-notice">{notice}</p>}
      {catalog && problem && <p role="alert" className="shell-notice">{problem}</p>}
      {!catalog ? <section className="shell-state"><h1>BaseWork</h1><p role="status">{problem || 'Проверяем вход…'}</p>{problem && <><a href="/auth/basework/login" onClick={() => { try { sessionStorage.setItem('basework.return.v1', activePath.current); } catch { /* Прямой путь остаётся доступен вручную. */ } }}>Войти</a><button onClick={refresh}>Повторить проверку</button></>}</section> :
        serverPage ? serverPageInvalidated && <section className="shell-state"><h1>Доступ изменился</h1><p>Обновите страницу, чтобы проверить действующую сессию и права.</p><button onClick={() => location.reload()}>Обновить страницу</button></section> :
        path === '/' || path === '/basework/' ? <Desktop applications={catalog.applications} open={a => void go(last.current[a.id] || '/apps/' + a.id + '/overview')} /> :
          !app ? <section className="shell-state"><h1>Страница недоступна</h1><p>Маршрут неизвестен или приложение вам не назначено.</p><button onClick={() => void go('/basework/')}>Все приложения</button></section> :
          app.id === 'office' ? <OfficeView office={office} /> : <>
            {phase !== 'ready' && <section className="shell-state" role="status"><h1>{app.title}</h1><p>{phaseText}</p>{phase !== 'loading' && <button onClick={retryApplication}>Повторить</button>}</section>}
            {(phase === 'loading' || phase === 'ready' || (phase === 'unavailable' && held.current && dirty.current)) && <iframe key={app.id + selectedPath + mount + app.generation} ref={frame} title={app.title} src={app.origin + app.embedPath} className={phase !== 'ready' ? 'shell-frame shell-frame-loading' : 'shell-frame'} style={{ height }} sandbox={'allow-scripts allow-same-origin allow-forms' + (app.id === 'faq' ? ' allow-downloads' : (app.id === 'internal-ads' || app.id === 'fbs-analytics' || app.id === 'external-ads-crm') ? ' allow-downloads allow-popups allow-popups-to-escape-sandbox' : (app.id === 'loads' || app.id === 'external-ads') ? ' allow-popups allow-popups-to-escape-sandbox' : '')} allow={(app.id === 'internal-ads' || app.id === 'external-ads' || app.id === 'external-ads-crm' || app.id === 'fbs-analytics') ? 'clipboard-write' : undefined} referrerPolicy="no-referrer" onLoad={() => frameInit.current?.()} />}
          </>}
      {serverPage && <ServerPageContent page={serverPage} visible={!!catalog && !problem && !serverPageInvalidated} />}
    </Content>
    {officeApp && <OfficeCallDock office={office} />}
    {profile && catalog && <Dialog title="Профиль" onClose={() => setProfile(false)}><p>{catalog.user.name}</p><div className="shell-profile"><label>Оформление<select aria-label="Тема" value={theme.preference} onChange={e => theme.choose(e.target.value as 'light' | 'dark' | 'system')}><option value="system">Как в системе</option><option value="light">Светлая</option><option value="dark">Тёмная</option></select></label><button data-dialog-focus onClick={() => void leave('/auth/security/')}>Пароль, MFA и сессии</button>{catalog.canAdminister && <button onClick={() => void leave('/auth/central/')}>Администрирование</button>}<button onClick={() => void logout(false)}>Выйти из этой сессии</button><button onClick={() => void logout(true)}>Выйти из всех сессий</button></div></Dialog>}
  </div>;
}

