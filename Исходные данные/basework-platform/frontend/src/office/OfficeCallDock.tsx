import { useEffect, useState } from 'react';
import { initialsOf } from './OfficeView';
import type { OfficeController } from './useOffice';

function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${m}:${sec}` : `${m}:${sec}`;
}

export function OfficeCallDock({ office }: { office: OfficeController }) {
  const [now, setNow] = useState(() => Date.now());
  const c = office.call;

  useEffect(() => {
    if (!c || c.phase !== 'active' || !c.startedAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [c?.id, c?.phase, c?.startedAt]);

  const peer = c ? { ...c.peer, ...(office.users.find((u) => u.id === c.peer.id) || {}) } : null;
  const ringing = Boolean(c && (c.phase === 'ringing' || c.phase === 'incoming'));
  const canMute = Boolean(c && (c.phase === 'connecting' || c.phase === 'active' || c.phase === 'reconnecting'));

  return (
    <>
      <audio ref={office.audioRef} autoPlay playsInline />

      {office.notices.length > 0 && (
        <div className="office-toasts" aria-live="polite">
          {office.notices.map((n) => (
            <div key={n.id} className={`office-toast is-${n.kind}`} role={n.kind === 'error' ? 'alert' : 'status'}>
              {n.text}
            </div>
          ))}
        </div>
      )}

      {c && peer && (
        <aside
          className={`office-call-dock${c.phase === 'incoming' ? ' is-incoming' : ''}`}
          aria-live="assertive"
          aria-label={c.phase === 'incoming' ? `Входящий звонок от ${peer.name}` : `Звонок: ${peer.name}`}
        >
          {c.phase === 'incoming' && <div className="office-call-label">Входящий звонок</div>}
          <div className="office-call-head">
            <span className={ringing ? 'office-pulse-ring' : ''}>
              <span className="office-avatar is-lg" aria-hidden="true">
                {initialsOf(peer.name)}
              </span>
            </span>
            <div className="office-call-who">
              <div className="office-call-name">{peer.name}</div>
              <div className={`office-call-state${c.phase === 'active' ? ' is-live' : c.phase === 'reconnecting' ? ' is-warn' : ''}`}>
                {c.phase === 'mic' && 'Включаем микрофон…'}
                {c.phase === 'ringing' && 'Вызов…'}
                {c.phase === 'incoming' && (peer.title || 'Звонит вам')}
                {c.phase === 'connecting' && 'Соединение…'}
                {c.phase === 'active' && `Разговор · ${fmtDuration(now - (c.startedAt || now))}`}
                {c.phase === 'reconnecting' && 'Связь прерывается…'}
              </div>
            </div>
          </div>

          <div className="office-call-actions">
            {c.phase === 'incoming' ? (
              <>
                <button type="button" className="office-btn office-btn-secondary" onClick={office.declineCall}>
                  Отклонить
                </button>
                <button type="button" className="office-btn office-btn-primary" autoFocus onClick={office.acceptCall}>
                  Принять
                </button>
              </>
            ) : (
              <>
                {canMute && (
                  <button
                    type="button"
                    className="office-btn office-btn-secondary"
                    aria-pressed={c.muted}
                    onClick={office.toggleMute}
                  >
                    {c.muted ? 'Микрофон выкл.' : 'Микрофон'}
                  </button>
                )}
                <button type="button" className="office-btn office-btn-danger" onClick={office.hangupCall}>
                  {canMute ? 'Завершить' : 'Отменить'}
                </button>
              </>
            )}
          </div>
        </aside>
      )}
    </>
  );
}
