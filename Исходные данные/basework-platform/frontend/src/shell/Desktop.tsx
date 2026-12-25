import type { Application } from './protocol';
import { WorkspaceIcon } from '../basework/WorkspaceIcon';
import { isPlainLinkClick } from '../basework/navigation';
import { orderWorkspaces, workspaceDescriptions } from '../basework/workspaceCatalog';

export const ShellIcon = WorkspaceIcon;

export function Desktop({ applications, open }: {
  applications: Application[];
  open: (application: Application) => void;
}) {
  const rooms = applications.find(application => application.id === 'rooms');
  const ordered = orderWorkspaces(applications);
  const today = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow', weekday: 'long', day: 'numeric', month: 'long',
  }).format(new Date());

  return <section className="shell-catalog">
    <div className="shell-heading">
      <h1>Рабочий стол</h1>
      <time><WorkspaceIcon name="calendar" size={18} />{today.charAt(0).toLocaleUpperCase('ru-RU') + today.slice(1)}</time>
    </div>
    {rooms && <section className="shell-room-panel">
      <div className="shell-room-map">
        <h2>Переговорки</h2>
        <div className="shell-room-art" role="img" aria-label="Условная схема двух переговорок" />
        <span className="workspace-room-label workspace-room-large">Большая</span>
        <span className="workspace-room-label workspace-room-small">Малая</span>
        <small><WorkspaceIcon name="map" size={15} />Условная схема офиса</small>
      </div>
      <div className="shell-room-action">
        <h2>Расписание встреч</h2>
        <p><span>Занятость комнат и ваши встречи</span><span>доступны в приложении переговорок.</span></p>
        <button onClick={() => open(rooms)}>Открыть календарь</button>
      </div>
    </section>}
    <h2>Приложения</h2>
    {ordered.length ? <nav aria-label="Каталог приложений">
      {ordered.map(application => <a key={application.id}
        href={'/apps/' + application.id + '/overview'}
        onClick={event => {
          if (!isPlainLinkClick(event)) return;
          event.preventDefault();
          open(application);
        }}>
        <WorkspaceIcon name={application.id} />
        <span>
          <strong>{application.id === 'faq' ? 'Справочник команды' : application.title}</strong>
          <small>{workspaceDescriptions[application.id]}</small>
        </span>
      </a>)}
    </nav> : <p>Приложения пока не назначены. Обратитесь к администратору.</p>}
  </section>;
}
