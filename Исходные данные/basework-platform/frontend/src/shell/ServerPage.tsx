import { useLayoutEffect, useRef } from 'react';
import { accountNavigation } from './account-navigation';

export type ServerPage = { element: HTMLElement; userId: string; kind: 'security' | 'admin' };

export function ServerPageContent({ page, visible }: { page: ServerPage; visible: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const parent = page.element.parentNode;
    // Переносим готовый DOM: сохраняются CSRF, значения полей и серверные обработчики форм.
    host.current!.appendChild(page.element);
    const cleanupNavigation = accountNavigation(page.element);
    page.element.hidden = false;
    const error = page.element.querySelector<HTMLElement>('[aria-invalid="true"], [role="alert"]');
    if (error) {
      if (!error.matches('input, select, textarea')) error.tabIndex = -1;
      error.focus();
    }
    return () => {
      cleanupNavigation();
      page.element.hidden = true;
      parent?.appendChild(page.element);
    };
  }, [page]);
  return <div ref={host} hidden={!visible} inert={!visible} />;
}
