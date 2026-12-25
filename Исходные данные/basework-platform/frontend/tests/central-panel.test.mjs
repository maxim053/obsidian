import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const template = readFileSync(new URL('../../backend/central/templates/central/panel.html', import.meta.url), 'utf8');
const source = template.slice(template.indexOf('  function invitePath('), template.indexOf('async function run('));

function panel({ request, load }) {
  const nodes = {
    invitation: { hidden: true },
    'invite-login': { textContent: '' },
    'invite-code': { value: '' },
  };
  const context = vm.createContext({
    state: { revision: 3, users: [{ id: 'test-owner', username: 'test-employee' }] },
    saving: false,
    request, load,
    el: id => nodes[id],
    status: text => { context.message = text; },
  });
  vm.runInContext(source, context);
  return { context, nodes };
}

test('Подтверждённый код сохраняется, если последующее обновление панели не удалось', async () => {
  const { context, nodes } = panel({
    request: async () => ({ code: 'synthetic-one-time-code' }),
    load: async () => { throw new Error('Сеть недоступна'); },
  });
  const result = await context.mutate('invitation', { user: 'test-owner' });
  assert.equal(result.code, 'synthetic-one-time-code');
  assert.equal(nodes.invitation.hidden, false);
  assert.equal(nodes['invite-code'].value, result.code);
  assert.equal(nodes['invite-login'].textContent, 'Логин: test-employee');
  assert.match(context.message, /подтверждено/);
  assert.match(context.message, /обновить/);
  assert.equal(context.saving, false);
});

test('При неизвестном исходе запроса код не выдумывается и запрос не повторяется', async () => {
  let calls = 0;
  const { context, nodes } = panel({
    request: async () => { calls++; throw new Error('Ответ потерян'); },
    load: async () => assert.fail('Нет подтверждения записи'),
  });
  await assert.rejects(context.mutate('invitation', { user: 'test-owner' }), /Ответ потерян/);
  assert.equal(calls, 1);
  assert.equal(nodes.invitation.hidden, true);
  assert.equal(nodes['invite-code'].value, '');
  assert.equal(context.saving, false);
});

test('Двойное нажатие не выдаёт второй одноразовый код', async () => {
  let finish;
  let calls = 0;
  const { context } = panel({
    request: () => { calls++; return new Promise(resolve => { finish = resolve; }); },
    load: async () => {},
  });
  const first = context.mutate('invitation', { user: 'test-owner' });
  assert.equal(await context.mutate('invitation', { user: 'test-owner' }), undefined);
  finish({ code: 'synthetic-one-time-code' });
  await first;
  assert.equal(calls, 1);
});

function accessPanel() {
  const events = new Map(), timers = [], pending = [];
  const nodes = {
    'invite-code': { value: 'synthetic-code' }, invitation: { hidden: false },
    person: {}, audit: { replaceChildren() {}, append() {} }, 'history-more': {}, status: {},
  };
  const code = nodes['invite-code'];
  const section = { hidden: false, replaceChildren() {
    for (const id of ['invite-code', 'invitation', 'person', 'audit']) delete nodes[id];
  } };
  nodes.panel = section;
  const initial = { actor_id: 'test-owner', main: true, csrfToken: 'synthetic-csrf', users: [], applications: [], groups: [], audit: [] };
  let calls = 0, reloads = 0, responder = async () => initial;
  const on = (name, handler) => events.set(name, handler);
  const context = vm.createContext({
    el: id => nodes[id] || null,
    document: { hidden: false, addEventListener: on }, addEventListener: on,
    setInterval: handler => timers.push(handler),
    location: { reload: () => { reloads++; } },
    request: (...args) => { calls++; return responder(...args); },
    options() {}, render() {}, renderGroup() {}, selectedUser: () => undefined,
    status: text => { nodes.status.textContent = text; },
    run: action => { const task = action(); pending.push(task); },
  });
  const declaration = template.match(/  let state, csrf,[^\n]+/)[0];
  const load = template.slice(template.indexOf('async function load('), template.indexOf('  function render('));
  const lifecycle = template.slice(template.indexOf('  function clear('), template.lastIndexOf('})();'));
  vm.runInContext(declaration + '\n' + load + '\n' + lifecycle, context);
  return { context, section, code, nodes, initial,
    respond: fn => { responder = fn; },
    calls: () => calls, reloads: () => reloads,
    poll: () => timers[0](), event: (name, value = {}) => events.get(name)(value),
    settle: async () => { while (pending.length) await pending.shift(); },
  };
}

test('Повторные опросы после отзыва не обращаются к удалённым полям и не открывают панель', async () => {
  const page = accessPanel(); await page.settle();
  page.respond(async () => { throw new Error('Нет разрешения на это действие.'); });
  await page.poll();
  assert.equal(page.section.hidden, true);
  assert.equal(page.code.value, '');
  assert.equal(page.nodes.person, undefined);
  const calls = page.calls();
  await assert.doesNotReject(page.poll());
  await assert.doesNotReject(page.event('focus'));
  await assert.doesNotReject(page.event('visibilitychange'));
  assert.doesNotThrow(() => page.event('pagehide'));
  page.respond(async () => page.initial);
  await page.poll();
  assert.equal(page.calls(), calls);
  assert.equal(page.section.hidden, true);
  assert.equal(page.nodes.status.textContent, 'Нет разрешения на это действие.');
});

test('Возврат к закрытой панели из истории требует новой загрузки страницы', async () => {
  const page = accessPanel(); await page.settle();
  page.respond(async () => ({ ...page.initial, main: false }));
  await page.poll();
  page.event('pageshow', { persisted: true });
  await page.settle();
  assert.equal(page.reloads(), 1);
  assert.equal(page.section.hidden, true);
});

test('Два одновременно завершившихся опроса закрывают панель без повторной ошибки', async () => {
  const page = accessPanel(); await page.settle();
  const rejects = [];
  page.respond(() => new Promise((resolve, reject) => rejects.push(reject)));
  const first = page.poll(), second = page.event('focus');
  rejects[0](new Error('Доступ отозван'));
  await first;
  rejects[1](new Error('Повторный отказ'));
  await assert.doesNotReject(second);
  assert.equal(page.section.hidden, true);
  assert.equal(page.nodes.status.textContent, 'Доступ отозван');
});

test('Запоздавшее обновление списка не возвращает закрытую панель', async () => {
  const page = accessPanel(); await page.settle();
  let finish;
  page.respond(() => new Promise(resolve => { finish = resolve; }));
  const loading = page.context.load();
  page.respond(async () => { throw new Error('Доступ отозван'); });
  await page.poll();
  finish(page.initial);
  await assert.doesNotReject(loading);
  assert.equal(page.section.hidden, true);
  assert.equal(page.nodes.person, undefined);
  assert.equal(page.nodes.status.textContent, 'Доступ отозван');
});

test('Обычный опрос и возврат к действующей панели сохраняют прежний сценарий', async () => {
  const page = accessPanel(); await page.settle();
  await page.poll();
  assert.equal(page.section.hidden, false);
  page.event('pagehide');
  assert.equal(page.code.value, '');
  assert.equal(page.nodes.invitation.hidden, true);
  page.event('pageshow', { persisted: true });
  await page.settle();
  assert.equal(page.reloads(), 0);
  assert.equal(page.section.hidden, false);
  assert.ok(page.nodes.person);
});

test('Опрос не удаляет поля во время уже начатого сохранения', async () => {
  const page = accessPanel(); await page.settle();
  let fail;
  page.respond(() => new Promise((resolve, reject) => { fail = reject; }));
  const polling = page.poll();
  vm.runInContext('saving = true', page.context);
  fail(new Error('Доступ отозван'));
  await polling;
  assert.ok(page.nodes.person);
  vm.runInContext('saving = false', page.context);
  page.respond(async () => { throw new Error('Доступ отозван'); });
  await page.poll();
  assert.equal(page.nodes.person, undefined);
  assert.equal(page.section.hidden, true);
});

test('До первого списка и в скрытой вкладке дополнительный опрос не запускается', async () => {
  const page = accessPanel();
  const initialCalls = page.calls();
  await page.poll();
  assert.equal(page.calls(), initialCalls);
  await page.settle();
  page.context.document.hidden = true;
  await page.event('visibilitychange');
  assert.equal(page.calls(), initialCalls);
  assert.equal(page.section.hidden, false);
});

function actionPanel() {
  const messages = [], attributes = new Map();
  const button = {
    id: 'save', disabled: false, isConnected: true,
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: name => attributes.delete(name),
  };
  const nodes = { prepared: { value: '' }, activate: button, enable: {}, manifest: {}, 'prepared-empty': {} };
  const context = vm.createContext({
    saving: false, state: { prepared: [], primary: true }, el: id => nodes[id],
    feedbackFor: () => (text, error) => messages.push({ text, error }),
    status: text => messages.push({ text }),
  });
  vm.runInContext(template.slice(template.indexOf('async function run('), template.indexOf('  function onAction(')), context);
  vm.runInContext(template.slice(template.indexOf('function renderManifest('), template.indexOf('  async function mutate(')), context);
  return { context, button, messages, attributes, nodes };
}

test('Ожидание и отказ действия показываются локально, кнопка снова доступна', async () => {
  const { context, button, messages, attributes } = actionPanel();
  let fail;
  const running = context.run(() => new Promise((resolve, reject) => { fail = reject; }), button);
  assert.equal(button.disabled, true);
  assert.equal(attributes.get('aria-busy'), 'true');
  assert.equal(messages[0].text, 'Выполняем…');
  fail(new Error('Нет разрешения'));
  await running;
  assert.equal(messages.at(-1).text, 'Нет разрешения');
  assert.equal(messages.at(-1).error, true);
  assert.equal(button.disabled, false);
  assert.equal(attributes.has('aria-busy'), false);
});

test('Пустой список подключения блокирует активацию и показывает объяснение', async () => {
  const { context, button, nodes } = actionPanel();
  button.id = 'activate';
  context.renderManifest();
  assert.equal(button.disabled, true);
  assert.equal(nodes.prepared.disabled, true);
  assert.equal(nodes['prepared-empty'].hidden, false);
  button.disabled = false;
  await context.run(async () => context.renderManifest(), button);
  assert.equal(button.disabled, true);
});

test('Отказ назначения объясняет, как сотруднику завершить установку пароля', async () => {
  const { context, button, messages } = actionPanel();
  context.csrf = 'synthetic-csrf';
  context.fetch = async () => ({
    ok: false, status: 400,
    json: async () => ({ error: 'central_administrator_password_required' }),
  });
  vm.runInContext(template.slice(template.indexOf('const errorText ='), template.indexOf('  function status(')), context);
  await context.run(() => context.request('change', { operation: 'administrator' }), button);
  assert.match(messages.at(-1).text, /ещё не установил пароль.*по одноразовому коду/);
  assert.equal(messages.at(-1).error, true);
  assert.equal(button.disabled, false);
});

test('При появлении подготовленного варианта активация снова доступна', () => {
  const { context, button, nodes } = actionPanel();
  context.renderManifest();
  context.state.prepared = [{ id: 'synthetic', manifest: { actions: ['open'] } }];
  nodes.prepared.value = 'synthetic';
  context.renderManifest();
  assert.equal(button.disabled, false);
  assert.equal(nodes.prepared.disabled, false);
  assert.equal(nodes['prepared-empty'].hidden, true);
});

test('История скрывает отмену для выведенного bloggers и подписывает его по-русски', () => {
  const rows = [];
  const createElement = tag => {
    const node = {
      tag, children: [], textContent: '', className: '',
      append(...items) { this.children.push(...items); },
    };
    return node;
  };
  const nodes = {
    audit: { replaceChildren() { rows.length = 0; }, append(tr) { rows.push(tr); } },
    'history-more': { hidden: false },
  };
  const context = vm.createContext({
    state: {
      primary: true, users: [{ id: 'u1', name: 'Администратор' }], applications: [{ id: 'external-ads', manifest: { title: 'Внешняя реклама' } }],
      roles: [], groups: [],
    },
    auditEvents: [
      { id: 'e1', occurred_at: '2026-11-12T10:00:00Z', actor_id: 'u1', operation: 'assignment', application_id: 'bloggers', details: { before: null, after: { active: true } } },
      { id: 'e2', occurred_at: '2026-11-12T10:05:00Z', actor_id: 'u1', operation: 'assignment', application_id: 'external-ads', details: { before: null, after: { active: true } } },
    ],
    auditCursor: null,
    el: id => nodes[id],
    document: { createElement },
    run: () => {}, undoEvent: () => {},
  });
  const block = template.slice(template.indexOf('  const labels ='), template.indexOf('  function status('))
    + '\n' + template.slice(template.indexOf('  function personName('), template.indexOf('  async function undoEvent('));
  vm.runInContext(block, context);
  context.renderHistory();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].children[3].textContent, 'Блогеры (перенесено во Внешнюю рекламу)');
  assert.equal(rows[0].children[4].children.length, 0);
  assert.equal(rows[1].children[3].textContent, 'Внешняя реклама');
  assert.equal(rows[1].children[4].children[0].textContent, 'Отменить');
});

test('Роли по умолчанию предвыбираются для нового сотрудника и настраиваются главным администратором', () => {
  const makeContainer = () => {
    const labels = [];
    return {
      labels,
      querySelectorAll: () => ({ forEach: fn => labels.forEach(fn) }),
      append(node) { labels.push(node); },
    };
  };
  const nodes = {
    'default-roles': makeContainer(),
    'new-user-roles': makeContainer(),
    'save-default-roles': { disabled: false },
    'edit-role': { value: '' },
    'role-code': { value: '', disabled: false },
    'role-name': { value: '' },
    'role-actions': makeContainer(),
  };
  const context = vm.createContext({
    state: {
      main: true,
      primary: true,
      applications: [
        { id: 'faq', manifest: { title: 'Справочник', delegable_actions: ['open', 'read'] } },
        { id: 'rooms', manifest: { title: 'Переговорки', delegable_actions: ['open', 'read', 'booking.create'] } },
      ],
      roles: [
        { id: 'r-faq', application_id: 'faq', code: 'reader', name: 'Читатель', delegable: true, active: true, actions: ['open', 'read'] },
        { id: 'r-rooms', application_id: 'rooms', code: 'editor', name: 'Сотрудник', delegable: true, active: true, actions: ['open', 'read'] },
        { id: 'r-admin', application_id: 'faq', code: 'application_admin', name: 'Админ', delegable: false, active: true, actions: ['open'] },
      ],
      default_roles: ['r-faq', 'r-rooms'],
    },
    el: id => nodes[id],
    selectedApp: () => ({ id: 'faq', manifest: { delegable_actions: ['open', 'read'] } }),
    document: {
      createElement(tag) {
        return { tag, children: [], append(...items) { this.children.push(...items); }, remove() {} };
      },
      createTextNode(text) { return { text }; },
    },
  });
  const block = template.slice(template.indexOf('  function checks('), template.indexOf('  function renderManifest('));
  vm.runInContext(block, context);
  context.renderDefaultRoles();
  assert.equal(nodes['default-roles'].labels.length, 2);
  assert.equal(nodes['new-user-roles'].labels.length, 2);
  assert.deepEqual(
    nodes['new-user-roles'].labels.map(l => [l.children[0].value, l.children[0].checked, l.children[1].text.trim()]),
    [
      ['r-rooms', true, 'Переговорки — Сотрудник'],
      ['r-faq', true, 'Справочник — Читатель'],
    ],
  );
  assert.equal(nodes['save-default-roles'].disabled, false);
  context.state.primary = false;
  context.renderDefaultRoles();
  assert.equal(nodes['save-default-roles'].disabled, true);
});

test('История отображает изменение и выдачу начальных ролей по-русски', () => {
  const rows = [];
  const createElement = tag => ({
    tag, children: [], textContent: '', className: '',
    append(...items) { this.children.push(...items); },
  });
  const nodes = {
    audit: { replaceChildren() { rows.length = 0; }, append(tr) { rows.push(tr); } },
    'history-more': { hidden: false },
  };
  const context = vm.createContext({
    state: {
      primary: true,
      users: [{ id: 'u1', name: 'Администратор' }],
      applications: [
        { id: 'basework', manifest: { title: 'BaseWork' } },
        { id: 'faq', manifest: { title: 'Справочник' } },
        { id: 'rooms', manifest: { title: 'Переговорки' } },
      ],
      roles: [
        { id: 'r-faq', application_id: 'faq', name: 'Читатель' },
        { id: 'r-rooms', application_id: 'rooms', name: 'Сотрудник' },
      ],
      groups: [],
    },
    auditEvents: [
      { id: 'e1', occurred_at: '2026-11-16T08:00:00Z', actor_id: null, operation: 'default_roles_backfill', application_id: 'basework', details: { roles: ['r-faq', 'r-rooms'], granted_users: 4 } },
      { id: 'e2', occurred_at: '2026-11-16T08:05:00Z', actor_id: 'u1', operation: 'default_roles', application_id: 'basework', details: { before: { roles: ['r-faq'] }, after: { roles: ['r-faq', 'r-rooms'] } } },
    ],
    auditCursor: null,
    el: id => nodes[id],
    document: { createElement },
    run: () => {}, undoEvent: () => {},
  });
  const block = template.slice(template.indexOf('  const labels ='), template.indexOf('  function status('))
    + '\n' + template.slice(template.indexOf('  function personName('), template.indexOf('  async function undoEvent('));
  vm.runInContext(block, context);
  context.renderHistory();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].children[1].textContent, 'Система');
  assert.equal(rows[0].children[2].children[0].textContent, 'Выданы начальные роли сотрудникам');
  assert.equal(rows[0].children[2].children[1].textContent, 'Роли: Справочник — Читатель, Переговорки — Сотрудник · сотрудников: 4');
  assert.equal(rows[1].children[2].children[0].textContent, 'Изменены роли по умолчанию');
  assert.match(rows[1].children[2].children[1].children[1].textContent, /Стало: Роли: Справочник — Читатель, Переговорки — Сотрудник/);
});

test('Создание сотрудника автоматически выдаёт приглашение, а переключение скрывает старый код', async () => {
  const nodes = {
    invitation: { hidden: true },
    'invite-login': { textContent: '' },
    'invite-code': { value: '' },
    'invite-message': { value: '' },
    'invite-link': { href: '/auth/basework/access' },
    'invite-copy-status': { textContent: '' },
    'new-user': { querySelector: () => null },
    'new-login': { value: 'Sokolova_M.' },
    'new-name': { value: 'Соколова М.' },
    'new-user-roles': { querySelectorAll: () => [{ value: 'r-faq' }] },
    person: { value: '' },
    'copy-invite-code': {},
    'copy-invite-message': {},
  };
  const calls = [];
  let currentUsers = [];
  const context = vm.createContext({
    state: { revision: 1, users: currentUsers },
    saving: false,
    location: { origin: 'https://basework.test' },
    navigator: { clipboard: { writeText: async text => { context.copied = text; } } },
    el: id => nodes[id] || null,
    status: text => { context.statusText = text; },
    render() { context.rendered = true; },
    renderAdminControls() { context.controlsRendered = true; },
    run: fn => { context.lastRun = fn(text => { context.reported = text; }); return context.lastRun; },
    load: async () => { context.state.users = currentUsers; context.state.revision++; },
    request: async (path, body) => {
      calls.push({ path, body });
      if (body.operation === 'user') {
        currentUsers = [{ id: 'u-new', username: 'Sokolova_M.' }];
        return { user: 'u-new', revision: 2 };
      }
      if (body.operation === 'invitation') {
        return { invitation: 'inv-1', code: 'synthetic-code-24h', revision: 3 };
      }
      throw new Error('Unexpected call');
    },
  });
  const mutateBlock = template.slice(template.indexOf('  function invitePath('), template.indexOf('async function run('));
  const createStart = template.indexOf("el('new-user').onsubmit");
  const createBlock = template.slice(createStart, template.indexOf("if(el('save-default-roles'))", createStart));
  const copyAndClearBlock = template.slice(template.indexOf('function copyText('), template.indexOf("addEventListener('pagehide'"));
  vm.runInContext(mutateBlock + '\n' + createBlock + '\n' + copyAndClearBlock, context);

  let prevented = false;
  nodes['new-user'].onsubmit({ preventDefault() { prevented = true; }, submitter: null });
  await context.lastRun;
  assert.equal(prevented, true);
  assert.deepEqual(calls.map(c => c.body.operation), ['user', 'invitation']);
  assert.equal(nodes.invitation.hidden, false);
  assert.equal(nodes['invite-login'].textContent, 'Логин: Sokolova_M.');
  assert.equal(nodes['invite-code'].value, 'synthetic-code-24h');
  assert.equal(nodes['invite-link'].href, '/auth/basework/access?username=Sokolova_M%2E');
  assert.match(nodes['invite-message'].value, /Привет! Тебе создан доступ в BaseWork\./);
  assert.match(nodes['invite-message'].value, /https:\/\/basework\.test\/auth\/basework\/access\?username=Sokolova_M%2E/);
  assert.match(nodes['invite-message'].value, /Одноразовый код:\nsynthetic-code-24h/);
  assert.equal(nodes.person.value, 'u-new');
  assert.equal(nodes['new-login'].value, '');
  assert.equal(nodes['new-name'].value, '');

  nodes['copy-invite-message'].onclick();
  await Promise.resolve();
  assert.equal(context.copied, nodes['invite-message'].value);
  assert.equal(nodes['invite-copy-status'].textContent, 'Приглашение скопировано.');

  context.clear();
  assert.equal(nodes.invitation.hidden, true);
  assert.equal(nodes['invite-code'].value, '');
  assert.equal(nodes['invite-message'].value, '');
  assert.equal(nodes['invite-link'].href, '/auth/basework/access');
  assert.equal(nodes['invite-copy-status'].textContent, '');
});

test('Вкладка «Онлайн» отображает статусы, приложения, фильтры, периоды и журнал сеансов', async () => {
  const makeNode = (tag = 'div') => {
    const classes = new Set();
    return {
      tag,
      children: [],
      textContent: '',
      value: '',
      hidden: false,
      colSpan: 1,
      dataset: {},
      options: [],
      className: '',
      classList: {
        toggle(name, flag) { if (flag) classes.add(name); else classes.delete(name); },
        has(name) { return classes.has(name); },
      },
      append(...items) {
        for (const item of items) {
          if (item && typeof item === 'object' && item.tag === 'option') this.options.push(item);
          this.children.push(item);
        }
      },
      replaceChildren() { this.children.length = 0; this.options.length = 0; },
    };
  };
  const presetToday = makeNode('button'); presetToday.dataset.presencePreset = 'today';
  const preset7d = makeNode('button'); preset7d.dataset.presencePreset = '7d';
  const nodes = {
    'pane-presence': makeNode(),
    'presence-online-count': makeNode('span'),
    'presence-summary': makeNode(),
    'presence-users': makeNode('tbody'),
    'presence-visits': makeNode('tbody'),
    'presence-visit-user': makeNode('select'),
    'presence-filter': makeNode('select'),
    'presence-search': makeNode('input'),
    'presence-date': makeNode('input'),
    'presence-status': makeNode('p'),
    'presence-refresh': makeNode('button'),
    'tab-presence': { addEventListener() {} },
    'tab-people': { click() {} },
    'selected-user-presence': makeNode('p'),
    person: { value: 'u1' },
  };
  nodes['presence-filter'].value = 'all';
  const requests = [];
  const sampleOverview = {
    server_time: '2026-11-17T03:30:00+03:00',
    target_date: '2026-11-17',
    start_date: '2026-11-17',
    days: 1,
    summary: {
      online_count: 1, idle_count: 1, session_only_count: 1, offline_count: 1,
      invited_count: 0, blocked_count: 0, total_users: 4,
      period_online_seconds: 5400, period_active_seconds: 3600,
    },
    users: [
      {
        id: 'u1', name: 'Администратор', username: 'admin', active: true, invited: false, is_admin: true, is_primary: true,
        status: 'online', idle_seconds: 0, live_sessions: 1,
        tabs: [
          { tab_id: 'aaaa1111', section: 'app', app_code: 'rooms', app_title: 'Переговорки', app_path: '/overview', visible: true, last_activity_at: '2026-11-17T03:29:40+03:00' },
          { tab_id: 'bbbb2222', section: 'admin', app_code: '', app_title: '', app_path: '/auth/central/', visible: false, last_activity_at: '2026-11-17T03:25:00+03:00' },
        ],
        last_seen_at: '2026-11-17T03:29:40+03:00', last_activity_at: '2026-11-17T03:29:40+03:00', last_login: '2026-11-17T02:00:00+03:00',
        current_visit_started_at: '2026-11-17T02:30:00+03:00', current_online_seconds: 3600,
        period: {
          online_seconds: 3600, active_seconds: 2400, visits_count: 1,
          first_seen_at: '2026-11-17T02:30:00+03:00', last_seen_at: '2026-11-17T03:29:40+03:00',
          by_scope: [{ scope_key: 'app:rooms', title: 'Переговорки', online_seconds: 2400, active_seconds: 1800 }],
        },
      },
      {
        id: 'u2', name: 'Соколова М.', username: 'Sokolova_M.', active: true, invited: false, is_admin: false, is_primary: false,
        status: 'idle', idle_seconds: 320, live_sessions: 1,
        tabs: [{ tab_id: 'cccc3333', section: 'app', app_code: 'faq', app_title: 'Справочник', app_path: '/overview', visible: true, last_activity_at: '2026-11-17T03:24:40+03:00' }],
        last_seen_at: '2026-11-17T03:29:50+03:00', last_activity_at: '2026-11-17T03:24:40+03:00', last_login: '2026-11-17T03:00:00+03:00',
        current_visit_started_at: '2026-11-17T03:00:00+03:00', current_online_seconds: 1800,
        period: { online_seconds: 1800, active_seconds: 1200, visits_count: 1, first_seen_at: '2026-11-17T03:00:00+03:00', last_seen_at: '2026-11-17T03:29:50+03:00', by_scope: [] },
      },
      {
        id: 'u3', name: 'Смирнова Е.', username: 'Smirnova_E.S.', active: true, invited: false, is_admin: false, is_primary: false,
        status: 'session_only', idle_seconds: 0, live_sessions: 1, tabs: [],
        last_seen_at: '2026-11-17T03:10:00+03:00', last_activity_at: '2026-11-17T03:10:00+03:00', last_login: '2026-11-17T01:00:00+03:00',
        current_visit_started_at: null, current_online_seconds: 0,
        period: { online_seconds: 0, active_seconds: 0, visits_count: 0, first_seen_at: null, last_seen_at: null, by_scope: [] },
      },
      {
        id: 'u4', name: 'Волков А.', username: 'Volkov_A.', active: true, invited: true, is_admin: false, is_primary: false,
        status: 'invited', idle_seconds: 0, live_sessions: 0, tabs: [],
        last_seen_at: null, last_activity_at: null, last_login: null,
        current_visit_started_at: null, current_online_seconds: 0,
        period: { online_seconds: 0, active_seconds: 0, visits_count: 0, first_seen_at: null, last_seen_at: null, by_scope: [] },
      },
    ],
    visits: [
      {
        id: 'v1', user_id: 'u1', name: 'Администратор', username: 'admin',
        started_at: '2026-11-17T02:30:00+03:00', last_seen_at: '2026-11-17T03:29:40+03:00', ended_at: null, is_live: true,
        end_reason: '', online_seconds: 3600, active_seconds: 2400,
        last_section: 'app', last_app_code: 'rooms', last_app_title: 'Переговорки', last_app_path: '/overview',
        apps_used: ['app:rooms', 'sys:admin'],
      },
    ],
  };
  const context = vm.createContext({
    state: {
      applications: [
        { id: 'rooms', manifest: { title: 'Переговорки' } },
        { id: 'faq', manifest: { title: 'Справочник' } },
      ],
    },
    accessClosed: false,
    saving: false,
    el: id => nodes[id] || null,
    selectedUser: () => ({ id: nodes.person.value }),
    option(select, value, text) {
      const node = makeNode('option');
      node.value = value;
      node.textContent = text;
      select.append(node);
    },
    clear() {}, render() {}, renderAdminControls() {},
    request: async query => { requests.push(query); return sampleOverview; },
    document: {
      hidden: false,
      createElement: makeNode,
      createTextNode: text => ({ text }),
      querySelectorAll: selector => (selector === '[data-presence-preset]' ? [presetToday, preset7d] : []),
    },
    setInterval() { return 42; },
    clearInterval(id) { context.clearedTimer = id; },
  });
  const presenceCode = template.slice(template.indexOf('  let presenceData=null'), template.indexOf('  function copyText('));
  vm.runInContext(presenceCode, context);
  context.initPresence();
  await context.syncPresence(true);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /^presence\?date=\d{4}-\d{2}-\d{2}&days=1$/);
  assert.equal(nodes['presence-online-count'].textContent, '2');
  assert.equal(nodes['presence-online-count'].hidden, false);
  assert.equal(nodes['presence-summary'].children.length, 4);
  assert.equal(nodes['presence-users'].children.length, 4);
  assert.equal(nodes['presence-visits'].children.length, 1);
  assert.equal(nodes['selected-user-presence'].hidden, false);
  assert.match(nodes['selected-user-presence'].textContent, /Онлайн · активен.*Переговорки/);

  nodes['presence-filter'].value = 'online';
  nodes['presence-filter'].onchange();
  assert.equal(nodes['presence-users'].children.length, 1);

  nodes['presence-filter'].value = 'all';
  nodes['presence-search'].value = 'справочник';
  nodes['presence-search'].oninput();
  assert.equal(nodes['presence-users'].children.length, 1);

  await preset7d.onclick();
  assert.match(requests.at(-1), /&days=7$/);
  assert.equal(preset7d.classList.has('primary'), true);
  assert.equal(presetToday.classList.has('primary'), false);

  context.clearPresenceState();
  assert.equal(context.clearedTimer, 42);
  assert.equal(nodes['presence-online-count'].hidden, true);
  assert.equal(nodes['selected-user-presence'].hidden, true);
  assert.equal(nodes['presence-users'].children.length, 0);
});
