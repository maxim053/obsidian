import { useMemo, useState } from 'react';
import type { OfficeStatus, OfficeUser } from './callManager';
import type { OfficeController } from './useOffice';
import './office.css';

const STATUS_META: Record<OfficeStatus, { label: string; order: number }> = {
  online: { label: 'В сети', order: 0 },
  busy: { label: 'В звонке', order: 1 },
  offline: { label: 'Не в сети', order: 2 },
};

export function initialsOf(name: string): string {
  const parts = String(name || '?').trim().split(/\s+/);
  return ((parts[0]?.[0] || '') + (parts[1]?.[0] || '')).toUpperCase() || '?';
}

function PhoneIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

function StatusBadge({ status, pill = false }: { status: OfficeStatus; pill?: boolean }) {
  const meta = STATUS_META[status] || STATUS_META.offline;
  return (
    <span className={`office-status is-${status}${pill ? ' is-pill' : ''}`}>
      {status === 'busy' ? <PhoneIcon size={13} /> : <span className={`office-dot is-${status}`} aria-hidden="true" />}
      {meta.label}
    </span>
  );
}

export function OfficeView({ office }: { office: OfficeController }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'online'>('all');

  const sorted = useMemo(() => {
    const meId = office.me?.id || '';
    return [...office.users].sort((a, b) => {
      if (a.id === meId) return -1;
      if (b.id === meId) return 1;
      const d = (STATUS_META[a.status]?.order ?? 2) - (STATUS_META[b.status]?.order ?? 2);
      return d || a.name.localeCompare(b.name, 'ru');
    });
  }, [office.users, office.me?.id]);

  const filtered = useMemo(() => {
    const q = query.trim().toLocaleLowerCase('ru-RU');
    return sorted.filter((u) => {
      if (filter === 'online' && u.status === 'offline') return false;
      if (q && !`${u.name} ${u.title} ${u.login}`.toLocaleLowerCase('ru-RU').includes(q)) return false;
      return true;
    });
  }, [sorted, filter, query]);

  const onlineTotal = office.users.filter((u) => u.status !== 'offline').length;

  if (office.connection === 'denied') {
    return (
      <section className="shell-state" role="status">
        <h1>Офис</h1>
        <p>Доступ к Офису прекращён или не выдан.</p>
      </section>
    );
  }

  if (office.connection === 'unavailable' && office.users.length === 0) {
    return (
      <section className="shell-state" role="status">
        <h1>Офис</h1>
        <p>Сервис Офиса сейчас не отвечает. Остальные разделы BaseWork продолжают работать.</p>
        <button type="button" onClick={office.retry}>Повторить</button>
      </section>
    );
  }

  const inCall = Boolean(office.call);
  const meId = office.me?.id || '';

  return (
    <section className="office-page" aria-labelledby="office-title">
      {office.connection === 'reconnecting' && (
        <div className="office-banner" role="status">
          Нет соединения с сервером Офиса. Переподключаемся…
        </div>
      )}

      <div className="office-head">
        <div>
          <h1 id="office-title">Офис</h1>
          <p className="office-muted">
            {office.connection === 'connecting' && office.users.length === 0
              ? 'Подключаемся к Офису…'
              : `В сети ${onlineTotal} из ${office.users.length}`}
          </p>
        </div>
        {!office.canCall && office.connection === 'ready' && (
          <span className="office-readonly-note">Режим просмотра статусов (звонки ограничены ролью)</span>
        )}
      </div>

      <div className="office-toolbar">
        <label className="office-search">
          <SearchIcon />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Поиск по имени или должности"
            aria-label="Поиск сотрудников"
          />
        </label>
        <div className="office-segmented" role="group" aria-label="Фильтр сотрудников">
          <button
            type="button"
            className="office-seg"
            aria-pressed={filter === 'all'}
            onClick={() => setFilter('all')}
          >
            Все
          </button>
          <button
            type="button"
            className="office-seg"
            aria-pressed={filter === 'online'}
            onClick={() => setFilter('online')}
          >
            В сети
          </button>
        </div>
      </div>

      <div className="office-list" aria-live="polite">
        {office.connection === 'connecting' && office.users.length === 0 ? (
          Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="office-skeleton" aria-hidden="true">
              <span className="office-sk-circle" />
              <div className="office-sk-lines">
                <span className="office-sk-line" />
                <span className="office-sk-line is-short" />
              </div>
            </div>
          ))
        ) : filtered.length === 0 ? (
          <div className="office-empty">
            {query.trim() ? 'Никого не нашли. Попробуйте изменить запрос.' : 'Сейчас никого нет в сети.'}
          </div>
        ) : (
          filtered.map((u: OfficeUser) => {
            const isMe = u.id === meId;
            const reason = !office.canCall
              ? 'Нет прав на звонки'
              : u.status === 'offline'
                ? 'Не в сети'
                : u.status === 'busy'
                  ? 'Сейчас в звонке'
                  : inCall
                    ? 'Вы уже в звонке'
                    : '';
            return (
              <div key={u.id} className={`office-person is-${u.status}`}>
                <span className="office-avatar" aria-hidden="true">
                  {initialsOf(u.name)}
                  <span className={`office-dot is-${u.status}`} />
                </span>
                <div className="office-person-main">
                  <div className="office-person-name">
                    {u.name}
                    {isMe && <span className="office-you"> (вы)</span>}
                  </div>
                  {u.title && <div className="office-person-title">{u.title}</div>}
                  <div className="office-person-status-mobile">
                    <StatusBadge status={u.status} />
                  </div>
                </div>
                <div className="office-person-status">
                  <StatusBadge status={u.status} pill />
                </div>
                <div className="office-person-action">
                  {!isMe && (
                    <button
                      type="button"
                      className={`office-btn ${reason ? 'office-btn-secondary' : 'office-btn-primary'} office-btn-call`}
                      disabled={Boolean(reason)}
                      title={reason || `Позвонить: ${u.name}`}
                      aria-label={`Позвонить: ${u.name}${reason ? ` (${reason.toLocaleLowerCase('ru-RU')})` : ''}`}
                      onClick={() => office.startCall(u)}
                    >
                      <PhoneIcon />
                      <span>Позвонить</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
