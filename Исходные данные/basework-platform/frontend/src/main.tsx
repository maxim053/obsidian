import './theme-v1.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BaseWork } from './basework/BaseWork';
import { Shell } from './shell/Shell';
import './basework/workspace.css';
import './shell/account-workspace.css';
import type { ServerPage } from './shell/ServerPage';
declare const __BASEWORK_EMBED__: boolean;

const element = document.getElementById('account-page');
const serverPage: ServerPage | undefined = element?.dataset.workspaceUser && (element.dataset.workspaceKind === 'security' || element.dataset.workspaceKind === 'admin')
  ? { element, userId: element.dataset.workspaceUser, kind: element.dataset.workspaceKind } : undefined;

createRoot(document.getElementById('root')!).render(<StrictMode>{__BASEWORK_EMBED__ ? <Shell serverPage={serverPage} /> : <BaseWork />}</StrictMode>);
