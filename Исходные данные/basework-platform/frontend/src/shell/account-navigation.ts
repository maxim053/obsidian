export function accountNavigation(root: HTMLElement) {
  const tabs = [...root.querySelectorAll<HTMLButtonElement>('[data-account-tab]')];
  const panes = [...root.querySelectorAll<HTMLElement>('[data-account-pane]')];
  const contexts = [...root.querySelectorAll<HTMLElement>('[data-account-context]')];
  if (!tabs.length) return () => {};

  function select(tab: HTMLButtonElement) {
    const key = tab.dataset.accountTab!;
    root.dataset.accountActive = key;
    for (const button of tabs) {
      const active = button === tab;
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
    }
    // Поля остаются в DOM: смена вкладки сохраняет выбор, ввод и обработчики.
    for (const pane of panes) pane.hidden = pane.dataset.accountPane !== key;
    for (const context of contexts) context.hidden = !context.dataset.accountContext!.split(' ').includes(key);
  }
  const click = (event: Event) => select(event.currentTarget as HTMLButtonElement);
  const keydown = (event: KeyboardEvent) => {
    const index = tabs.indexOf(event.currentTarget as HTMLButtonElement);
    let next = index;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    select(tabs[next]);
    tabs[next].focus();
  };
  for (const tab of tabs) {
    tab.addEventListener('click', click);
    tab.addEventListener('keydown', keydown);
  }
  select(tabs.find(tab => tab.dataset.accountTab === root.dataset.accountActive) || tabs[0]);
  for (const list of root.querySelectorAll<HTMLElement>('[data-account-tabs]')) list.hidden = false;
  return () => {
    for (const tab of tabs) {
      tab.removeEventListener('click', click);
      tab.removeEventListener('keydown', keydown);
    }
    for (const element of [...panes, ...contexts]) element.hidden = false;
    for (const list of root.querySelectorAll<HTMLElement>('[data-account-tabs]')) list.hidden = true;
  };
}
