# BaseWork Platform — путеводитель для стажёра

Этот архив содержит **обезличенную учебную копию** центральной платформы `basework-platform`.
Из архива исключены история `.git`, секреты, базы данных, скриншоты, журналы выкладок и реальные данные инфраструктуры; все домены, IP-адреса, пути и учётные записи в примерах и тестах заменены на синтетические (`example.internal`, `Sokolova_M.` и т.п.).

## 1. Назначение проекта

`BaseWork Platform` — центральное ядро корпоративного рабочего пространства, которое решает четыре задачи:

1. **Единая идентичность и аутентификация** — учётные записи (`ownership.User`), одноразовые приглашения и восстановление доступа (`accounts`), парольный вход, TOTP MFA, доверенные устройства и шифрованные браузерные сессии (`account_security`).
2. **Центральное управление правами (RBAC) и аудит** — реестр подключаемых приложений по JSON-манифестам, роли, группы, персональные запреты, делегирование администраторов приложений, отмена операций и журнал изменений (`central`, `basework`, `access_control`).
3. **Изоляция данных на уровне PostgreSQL** — принудительный `FORCE ROW LEVEL SECURITY` (RLS), раздельные роли БД (`mw_beta_migrator` для миграций и ограниченный `mw_beta_web` для runtime), криптографическая подпись SQL-запросов `StatementSigner` (`data_isolation`) и `SECURITY DEFINER`-функции для критических операций.
4. **Единая веб-оболочка (Shell) для независимых приложений** — React/TypeScript/Vite интерфейс (`frontend/src/shell`, `frontend/src/basework`, `frontend/src/office`), который встраивает сторонние модули через контракты v1 (`registry.v1`, `handoff.v1`, `permissions.v1`, `identity.v1`, `embed.v1`, `draft.v1`) и поддерживает нативный модуль «Офис» (присутствие и WebRTC-звонки) и шлюз загрузок (`backend/loads`).

## 2. Структура проекта

| Путь | Назначение |
|---|---|
| `backend/config/` | Настройки Django, защитные профили (`guard.py`, `server_guard.py`, `p1/p2/p3/server_settings.py`), маршруты `urls.py`, `wsgi.py` |
| `backend/ownership/` | Модель `User` (UUID, мягкое архивирование), организации, членства и базовые SQL-триггеры |
| `backend/accounts/` | Контакты, приглашения, ограничение частоты попыток входа (`AttemptBucket`), формы |
| `backend/account_security/` | Сессии, MFA (TOTP), коды восстановления, доверенные устройства, криптография и аудит безопасности |
| `backend/data_isolation/` | `StatementSigner`, `ActorContext`, `IsolationBoundary`, SQL-контракты изоляции |
| `backend/access_control/` | Платформенные роли, гранты, защитные миграционные проверки |
| `backend/basework/` | Базовая модель администраторов, парольный/OIDC-вход, каталог и шаблоны входа |
| `backend/central/` | Ядро управления пользователями, приложениями, ролями, группами, присутствием (`presence_v1.sql`), каталогом офиса (`directory_v1.sql`), допусками фоновых задач (`jobs_v1.sql`/`jobs_v2.sql`), админ-панель (`templates/central/panel.html`) |
| `backend/loads/` | Закрытый шлюз и встраиваемый UI (`embed.html`, `main.js`) для контроля загрузок и перезапуска задач |
| `backend/tools/` | Скрипты интеграционных, нагрузочных, SQL/RLS и конкурентных проверок |
| `frontend/src/shell/` | Основная оболочка рабочего стола (`Shell.tsx`, `Desktop.tsx`, `protocol.ts`) и протокол обмена с iframe-приложениями |
| `frontend/src/basework/` | Каталог приложений, навигация, управление сессией, тема оформления, иконки |
| `frontend/src/office/` | Клиентский модуль онлайн-офиса (`OfficeView.tsx`, `callManager.ts`, `useOffice.ts`) |
| `frontend/tests/` | Модульные тесты на `node:test` (протокол встраивания, админ-панель, каталог, безопасность) |
| `frontend-release/` | Предсобранная статика фронтенда для `deploy/Dockerfile` |
| `deploy/` | `Dockerfile`, примеры манифестов приложений (`deploy/manifests/*.json`), скрипты развёртывания, бэкапа, восстановления и ротации внутреннего TLS (обезличены) |
| `local.py`, `p2_local.py`, `p3_local.py` | Локальные оркестраторы Docker Compose для профилей П1/П2/П3 |

## 3. Рекомендуемый порядок изучения

1. **Обзор границ и зависимостей:** прочитай [DEPENDENCIES.md](./DEPENDENCIES.md) и [README.md](./README.md).
2. **Безопасность конфигурации:** посмотри `backend/config/guard.py`, `backend/config/server_guard.py` и `backend/config/settings.py` — как жёстко разделяются профили, роли БД и запрещается запуск с неверным окружением.
3. **Идентичность и сессии:** изучи `backend/ownership/models.py`, `backend/account_security/models.py`, `backend/account_security/services.py` и `backend/account_security/session_backend.py`.
4. **Изоляция данных (SQL/RLS):** разбери `backend/data_isolation/sql.py` и `backend/central/sql_v1.sql` — обрати внимание, как контекст актора подписывается на стороне сервера и проверяется в PostgreSQL.
5. **Центральное API и реестр приложений:** посмотри `backend/central/registry.py`, `backend/central/services.py`, `backend/central/views.py`, `deploy/manifests/*.json` и [BLOGGERS_WORKER_CONTRACT.md](./BLOGGERS_WORKER_CONTRACT.md).
6. **Frontend-оболочка и протокол встраивания:** изучи `frontend/src/shell/protocol.ts`, `frontend/src/shell/Shell.tsx` и `frontend/src/basework/workspaceCatalog.ts`.
7. **Тесты как живая спецификация:** прочитай `backend/central/tests.py`, `backend/config/test_server_guard.py`, `backend/loads/test_app.py` и `frontend/tests/central-panel.test.mjs`.

## 4. Как запускать проверки локально

### Backend (Python 3.12+ / Django 5.2, без Docker — модульные тесты)

```bash
python -m venv .venv
# Активировать .venv и установить зависимости из backend/requirements.lock (или django, djangorestframework, cryptography и др.)
cd backend
python -m unittest config.test_server_guard loads.test_app
python manage.py test basework.tests.test_password_login --settings=config.basework_local_checks
```

Для запуска `central.tests` без PostgreSQL нужно подключить приложение `central` и указать путь к `frontend-release`:

```bash
cd backend
python -c "import os, sys, django; from pathlib import Path; sys.argv=['manage.py','test']; os.environ['DJANGO_SETTINGS_MODULE']='config.basework_local_checks'; from django.conf import settings; settings.INSTALLED_APPS=[*settings.INSTALLED_APPS,'central']; settings.CENTRAL_ENABLED=True; settings.CENTRAL_EMBED_ENABLED=True; settings.CENTRAL_ORIGIN='https://basework.test'; settings.CENTRAL_ISSUER='https://basework.test'; settings.FRONTEND_DIST=Path('..').resolve()/'frontend-release'; django.setup(); from django.test.runner import DiscoverRunner; sys.exit(DiscoverRunner(verbosity=1).run_tests(['central.tests']))"
```

> Примечание: полные интеграционные и RLS-тесты требуют PostgreSQL 17 (см. `local.py`, `p2_local.py`, `p3_local.py` и `README.md`).

### Frontend (Node.js 22+)

```bash
cd frontend
node --test tests/basework.test.mjs tests/central-panel.test.mjs tests/embed.test.mjs tests/security-actions.test.mjs
# Для сборки TypeScript/Vite предварительно установи зависимости:
npm ci
npm run build
```

## 5. Важные замечания по обезличиванию

- Все серверные домены заменены на `*.example.internal`, серверные пути — на `/opt/basework/...` и `/var/backups/basework/...`.
- Все персональные данные и логины в тестах — синтетические (`Sokolova_M.`, `Smirnova_E.S.`, `Volkov_A.`, `admin`).
- В `deploy/provision_stage.py`, `deploy/cutover_main.py` и `deploy/backup_runtime.py` оставлена реальная архитектура развёртывания, бэкапа и ротации TLS в ознакомительных целях, но инфраструктурные маркеры обезличены.
