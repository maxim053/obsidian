import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { nonce } from '../shell/protocol';
import { CallManager, type CallState, type NoticeKind, type OfficeStatus, type OfficeUser } from './callManager';
import { unlockAudio } from './tones';

export type OfficeConnection = 'idle' | 'connecting' | 'ready' | 'reconnecting' | 'unavailable' | 'denied';

export type OfficeNotice = {
  id: number;
  text: string;
  kind: NoticeKind;
};

export type OfficeController = {
  enabled: boolean;
  connection: OfficeConnection;
  me: OfficeUser | null;
  canCall: boolean;
  users: OfficeUser[];
  onlineOthers: number;
  call: CallState | null;
  notices: OfficeNotice[];
  audioRef: RefObject<HTMLAudioElement | null>;
  startCall: (peer: OfficeUser) => void;
  acceptCall: () => void;
  declineCall: () => void;
  hangupCall: () => void;
  toggleMute: () => void;
  retry: () => void;
  disconnect: () => void;
};

type UseOfficeArgs = {
  enabled: boolean;
  userId: string;
  csrfToken: string;
  appOrigin: string;
  appGeneration: number;
};

type ExchangeResult = {
  token: string;
  expires: number;
  user: OfficeUser;
  canCall?: boolean;
};

async function postJson<T>(url: string, body: Record<string, unknown>, extraHeaders?: Record<string, string>): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(extraHeaders || {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(res.status === 401 || res.status === 403 ? 'denied' : 'unavailable');
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }
  return data as T;
}

export function useOffice({ enabled, userId, csrfToken, appOrigin, appGeneration }: UseOfficeArgs): OfficeController {
  const [connection, setConnection] = useState<OfficeConnection>('idle');
  const [me, setMe] = useState<OfficeUser | null>(null);
  const [canCall, setCanCall] = useState(true);
  const [users, setUsers] = useState<OfficeUser[]>([]);
  const [call, setCall] = useState<CallState | null>(null);
  const [notices, setNotices] = useState<OfficeNotice[]>([]);
  const [retrySeq, setRetrySeq] = useState(0);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const tokenRef = useRef('');
  const expiresAtRef = useRef(0);
  const csrfRef = useRef(csrfToken);
  const originRef = useRef(appOrigin);
  const noticeSeqRef = useRef(0);
  const titleTimerRef = useRef<number | null>(null);
  const titleBaseRef = useRef(typeof document !== 'undefined' ? document.title : 'BaseWork');
  const systemNoticeRef = useRef<Notification | null>(null);
  const everConnectedRef = useRef(false);

  csrfRef.current = csrfToken;
  originRef.current = appOrigin;

  const stopAttention = useCallback(() => {
    if (titleTimerRef.current !== null) {
      window.clearInterval(titleTimerRef.current);
      titleTimerRef.current = null;
    }
    if (typeof document !== 'undefined') document.title = titleBaseRef.current;
    if (systemNoticeRef.current) {
      systemNoticeRef.current.close();
      systemNoticeRef.current = null;
    }
  }, []);

  const notifyIncoming = useCallback((from: Pick<OfficeUser, 'id' | 'name' | 'title'>) => {
    stopAttention();
    if (typeof document === 'undefined') return;
    titleBaseRef.current = document.title;
    let on = false;
    titleTimerRef.current = window.setInterval(() => {
      on = !on;
      document.title = on ? `Звонок: ${from.name}` : titleBaseRef.current;
    }, 1000);
    if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      const n = new Notification('Входящий звонок — BaseWork Офис', {
        body: from.name,
        tag: 'bw-office-call',
        requireInteraction: true,
      });
      n.onclick = () => {
        window.focus();
        n.close();
      };
      systemNoticeRef.current = n;
    }
  }, [stopAttention]);

  const pushNotice = useCallback((text: string, kind: NoticeKind) => {
    const id = ++noticeSeqRef.current;
    setNotices((prev) => [...prev.slice(-3), { id, text, kind }]);
    window.setTimeout(() => {
      setNotices((prev) => prev.filter((item) => item.id !== id));
    }, 5500);
  }, []);

  const wsSend = useCallback((msg: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }, []);

  const runHandoff = useCallback(async (): Promise<ExchangeResult> => {
    const channel = nonce();
    const { attempt, challenge } = await postJson<{ attempt: string; challenge: string }>(
      '/office/basework/attempt',
      { channel },
    );
    const { code } = await postJson<{ code: string }>(
      '/api/v1/central/launch',
      { app: 'office', origin: originRef.current, attempt, challenge, channel, contract: 1 },
      { 'X-CSRFToken': csrfRef.current },
    );
    const exchanged = await postJson<ExchangeResult>(
      '/office/basework/exchange',
      { attempt, code, channel, contract: 1 },
    );
    tokenRef.current = exchanged.token;
    expiresAtRef.current = Number(exchanged.expires || 0) * 1000;
    if (typeof exchanged.canCall === 'boolean') setCanCall(exchanged.canCall);
    return exchanged;
  }, []);

  const fetchIce = useCallback(async (): Promise<RTCIceServer[]> => {
    const doFetch = (tok: string) =>
      fetch('/office/api/ice', {
        cache: 'no-store',
        credentials: 'same-origin',
        headers: tok ? { Authorization: `Bearer ${tok}` } : {},
      });
    let res = await doFetch(tokenRef.current);
    if (res.status === 401) {
      const next = await runHandoff();
      res = await doFetch(next.token);
    }
    if (!res.ok) throw new Error('ice_failed');
    const data = (await res.json()) as { iceServers?: RTCIceServer[] };
    return data.iceServers || [];
  }, [runHandoff]);

  const managerRef = useRef<CallManager | null>(null);
  if (!managerRef.current) {
    managerRef.current = new CallManager({
      send: wsSend,
      fetchIce,
      getAudioEl: () => audioRef.current,
      onChange: (nextCall) => {
        setCall(nextCall);
        if (!nextCall || nextCall.phase !== 'incoming') {
          stopAttention();
        }
      },
      onNotice: pushNotice,
      onIncoming: notifyIncoming,
    });
  }

  const closeActive = useCallback(() => {
    stopAttention();
    managerRef.current?.cleanup();
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.close();
    }
    tokenRef.current = '';
    expiresAtRef.current = 0;
    everConnectedRef.current = false;
  }, [stopAttention]);

  useEffect(() => {
    if (!enabled || !userId || !appOrigin) {
      closeActive();
      setConnection('idle');
      setMe(null);
      setUsers([]);
      return;
    }

    let live = true;
    let reconnectTimer: number | null = null;
    let refreshTimer: number | null = null;
    let reconnectDelay = 1200;
    let refreshing = false;

    const refreshTokenNow = async () => {
      if (!live || refreshing) return;
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      refreshing = true;
      try {
        const next = await runHandoff();
        if (live && wsRef.current === ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'auth:refresh', token: next.token }));
        }
      } catch (err) {
        if (err instanceof Error && err.message === 'denied' && live) {
          closeActive();
          setConnection('denied');
        }
      } finally {
        refreshing = false;
      }
    };

    const maybeRefreshToken = () => {
      if (!live || refreshing) return;
      if (!expiresAtRef.current || Date.now() < expiresAtRef.current - 55000) return;
      void refreshTokenNow();
    };

    const unlockOnce = () => unlockAudio();
    window.addEventListener('pointerdown', unlockOnce, { once: true, passive: true });
    window.addEventListener('keydown', unlockOnce, { once: true, passive: true });
    const onWake = () => {
      if (!document.hidden) maybeRefreshToken();
    };
    window.addEventListener('focus', onWake);
    document.addEventListener('visibilitychange', onWake);

    const openSocket = (token: string) => {
      if (!live) return;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const socket = new WebSocket(`${proto}://${location.host}/office/ws`);
      wsRef.current = socket;

      socket.onopen = () => {
        if (!live || wsRef.current !== socket) {
          socket.close();
          return;
        }
        reconnectDelay = 1200;
        socket.send(JSON.stringify({ type: 'auth', token }));
      };

      socket.onmessage = (ev) => {
        if (!live || wsRef.current !== socket) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        const type = String(msg.type || '');
        if (type === 'auth:ok') return;
        if (type === 'auth:need-refresh') {
          void refreshTokenNow();
          return;
        }
        if (type === 'hello') {
          everConnectedRef.current = true;
          const helloMe = msg.me as OfficeUser;
          const helloUsers = (msg.users as OfficeUser[]) || [];
          setMe(helloMe);
          if (typeof helloMe?.canCall === 'boolean') setCanCall(helloMe.canCall);
          setUsers(helloUsers);
          setConnection('ready');
          return;
        }
        if (type === 'directory') {
          const list = (msg.users as OfficeUser[]) || [];
          setUsers(list);
          setMe((prev) => {
            if (!prev) return prev;
            const updated = list.find((u) => u.id === prev.id);
            if (updated && typeof updated.canCall === 'boolean') setCanCall(updated.canCall);
            return updated ? { ...prev, ...updated } : prev;
          });
          return;
        }
        if (type === 'presence') {
          const uid = String(msg.userId || '');
          const st = String(msg.status || 'offline') as OfficeStatus;
          setUsers((prev) => prev.map((u) => (u.id === uid ? { ...u, status: st } : u)));
          return;
        }
        if (type.startsWith('call:') || type === 'rtc:signal') {
          managerRef.current?.handle(msg);
        }
      };

      socket.onclose = (ev) => {
        if (wsRef.current !== socket) return;
        wsRef.current = null;
        managerRef.current?.connectionLost();
        if (!live) return;
        setConnection(everConnectedRef.current ? 'reconnecting' : 'unavailable');
        const delay = ev.code === 4001 ? 400 : reconnectDelay;
        reconnectDelay = Math.min(reconnectDelay * 2, 15000);
        reconnectTimer = window.setTimeout(() => {
          void boot();
        }, delay);
      };
    };

    const boot = async () => {
      if (!live) return;
      setConnection(everConnectedRef.current ? 'reconnecting' : 'connecting');
      try {
        const res = await runHandoff();
        if (!live) return;
        setMe(res.user);
        openSocket(res.token);
      } catch (err) {
        if (!live) return;
        const msg = err instanceof Error ? err.message : 'unavailable';
        if (msg === 'denied') {
          setConnection('denied');
          return;
        }
        setConnection(everConnectedRef.current ? 'reconnecting' : 'unavailable');
        reconnectTimer = window.setTimeout(() => {
          void boot();
        }, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, 20000);
      }
    };

    // Фоновое продление 120-секундной сессии BaseWork (запас 55с + серверный auth:need-refresh).
    refreshTimer = window.setInterval(maybeRefreshToken, 5000);

    void boot();

    return () => {
      live = false;
      window.removeEventListener('pointerdown', unlockOnce);
      window.removeEventListener('keydown', unlockOnce);
      window.removeEventListener('focus', onWake);
      document.removeEventListener('visibilitychange', onWake);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (refreshTimer !== null) window.clearInterval(refreshTimer);
      closeActive();
    };
  }, [enabled, userId, appOrigin, appGeneration, retrySeq, runHandoff, closeActive]);

  const startCall = useCallback((peer: OfficeUser) => {
    unlockAudio();
    if ('Notification' in window && Notification.permission === 'default') {
      void Notification.requestPermission().catch(() => {});
    }
    void managerRef.current?.startCall(peer);
  }, []);

  const acceptCall = useCallback(() => {
    unlockAudio();
    void managerRef.current?.accept();
  }, []);

  const declineCall = useCallback(() => {
    unlockAudio();
    managerRef.current?.decline();
  }, []);

  const hangupCall = useCallback(() => {
    unlockAudio();
    managerRef.current?.hangup();
  }, []);

  const toggleMute = useCallback(() => {
    managerRef.current?.toggleMute();
  }, []);

  const retry = useCallback(() => {
    setRetrySeq((n) => n + 1);
  }, []);

  const disconnect = useCallback(() => {
    managerRef.current?.hangup();
    closeActive();
  }, [closeActive]);

  const onlineOthers = users.filter((u) => u.id !== userId && u.status !== 'offline').length;

  return {
    enabled,
    connection,
    me,
    canCall,
    users,
    onlineOthers,
    call,
    notices,
    audioRef,
    startCall,
    acceptCall,
    declineCall,
    hangupCall,
    toggleMute,
    retry,
    disconnect,
  };
}
