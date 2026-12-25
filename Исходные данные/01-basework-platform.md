---
project_id: basework-platform
title: "BaseWork — ядро платформы (SSO, MFA, RBAC, Presence) и шлюз loads"
repo: "https://github.com/olegnikitov062/basework-platform.git"
git_owner: "olegnikitov062 (рабочая почта)"
prod_branch: main
dev_branch: main
host: "selectel (136.234.15.125)"
server_path: "/srv/projects/basework-platform/main/repo"
runtime_path: "/srv/basework/production-20261106launch"
url: "https://basework.136-234-15-125.sslip.io"
secondary_url: "https://loads.basework.136-234-15-125.sslip.io"
stack: ["Django/DRF", "React/TypeScript/Vite", "PostgreSQL 17 (RLS)", "Gunicorn", "Caddy", "Node.js/WSGI (loads)"]
database: "PostgreSQL 17 (basework_production) + SQLite WAL (loads/data/bridge.sqlite)"
criticality: high
last_known_rev: "23c0129 (2026-12-15)"
verified_at: "2026-12-22"
related_projects: ["basework-external-ads", "blogger-views", "basework-internal-ads", "basework-analytics", "basework-office", "basework-faq", "peregovorki", "wbToPostgre"]
---

# BaseWork — ядро платформы и встроенный шлюз `loads`

## Быстрый контекст для ИИ-агента (MUST / NEVER)

- **Роль проекта:** центральная оболочка и сервер авторизации/прав (`central`, `operator`, `loads`, `proxy`, `postgres`) для всей внутренней экосистемы BaseWork на `selectel`. Также в этом репозитории живёт нативный фронтенд модуля `office` (`frontend/src/office/`).
- **MUST — профиль сборки фронта:** всегда собирать прод-фронт строго с `BASEWORK_UI_PROFILE=basework-server` (`npm run build`), затем копировать `dist/*` в `frontend-release/` и обновлять SHA-256 в `deploy/frontend-release.json`. Без этой переменной соберётся устаревшая оболочка П1 и сломает прод.
- **MUST — доставка и журнал:** доставка кода на `selectel` только через `git pull --ff-only origin main`; перед правкой существующих файлов локально сохранять копии в `.change-backups/` и фиксировать изменения в `CHANGELOG.md`.
- **MUST — проверка до деплоя:**
  - Frontend: `cd frontend && npm test` и `BASEWORK_UI_PROFILE=basework-server npm run build`
  - Backend: `python manage.py makemigrations --check --dry-run --settings=config.basework_local_checks` и Django unit-тесты `central.tests`, `account_security.tests.*`, `config.test_server_guard`
  - Loads: `python -m unittest loads.test_app -v` и `node --check backend/loads/main.js`
- **NEVER — SQL/RLS:** не выдавать роли `mw_beta_web` прямые `INSERT/UPDATE/DELETE` на таблицы `central_*` и `EXECUTE` на служебные/админские функции (`basework_authorize_admin`, `basework_set_application`, `central_presence_viewer()`) — `/api/v1/health/ready` сразу упадёт в `503`.
- **NEVER — `Caddyfile`:** не перезаписывать `/srv/platform/gateway/Caddyfile` заменой файла (`os.replace` / `mv`), он смонтирован bind-mount в `closed-gateway` — редактировать только **in-place с сохранением inode**.
- **NEVER — сессии и `is_primary`:** при изменении `central_live_session(uuid)` нельзя терять условие `a.is_primary` (иначе обычные админы снова потребуют MFA); внутренний токен `central_redeem` обязан оставаться `<= 120` сек (на него завязаны все дочерние приложения), а браузерные `SESSION_COOKIE_AGE` и `SECURITY_IDLE_SECONDS` = `30` дней (`2592000` с).
- **NEVER — секреты и БД:** не включать `runtime/`, `.change-backups/`, секреты в Git; не откатывать PostgreSQL поверх новых данных аудита/присутствия.

---

## 1. Назначение и бизнес-логика

**BaseWork** — единое рабочее окно компании «Поколение трендов». Сотрудник один раз входит по логину и паролю (с 30-дневной сессией и 30-дневным доверием MFA-устройства), после чего получает доступ ко всем назначенным модулям в боковом меню без повторных входов.

### Основные подсистемы
- **Аутентификация и безопасность (`account_security`, `basework`):**
  - Вход `/auth/basework/login`, активация приглашения `/auth/basework/access` (одноразовый код действует 24 ч, логин регистронезависимый), TOTP MFA + recovery-коды, доверенное устройство на 30 дней.
  - Иерархия админов: главный администратор (`basework_administrator.is_primary = true`, обязательная MFA), обычный администратор (без обязательной MFA), делегированный администратор приложения (`AppAdministrator`).
  - Смена прав (миграция `central.0009`) **не сбрасывает** доверенное MFA-устройство; сброс идёт только при смене пароля, восстановлении, блокировке, отключении MFA и выходе из всех сессий.
- **Централизованный RBAC (`central`):**
  - Панель управления `/auth/central/`: пользователи, роли, группы, `DefaultRole` (новым сотрудникам автоматически назначаются `faq:reader` и `rooms:editor`), личные `allow`/`deny` правила с `scope_type`/`scope_id`, аудит и откат `central_undo`.
  - В реестре зарегистрированы: `faq`, `rooms`, `loads`, `external-ads`, `internal-ads`, `fbs-analytics`, `office`, `external-ads-crm`.
- **Система присутствия (Presence v1, миграция `0020`):**
  - Отслеживает активные вкладки, разделы/приложения, накопленное время по суткам в `Europe/Moscow` и историю визитов.
  - Раздел «Онлайн» и `/api/v1/central/presence` строго ограничены только для `is_primary = true` и `username = 'admin'`.
- **Контракты подключения дочерних приложений v1:**
  - `registry.v1` — операторская подготовка JSON-манифеста (`PreparedManifest` по SHA-256) и включение в админке.
  - `handoff.v1` — 2-шаговый PKCE-подобный обмен (`attempt` → `POST /api/v1/central/launch` → одноразовый `code` → `POST /api/v1/central/internal/redeem` → 120-сек `ApplicationSession`).
  - `permissions.v1` — серверные `authorize`, пакетный `authorize-batch` (до 64 проверок), `directory` (для `office`), `job-issue`/`job-authorize` и `scheduled-job-issue`/`scheduled-job-authorize` (для фоновых запусков `external-ads`).
  - `embed.v1` / `draft.v1` — строгий `postMessage`-протокол (`ready`, `loaded`, `navigate`, `height`, `error`, `flushed`, `dirty`, `activity`), динамический CSP `frame-src` только для включённых приложений, `Permissions-Policy: camera=(), microphone=(self), geolocation=()`.
- **Встроенный шлюз `loads` («Загрузки»):**
  - Отдельный контейнер из того же Docker-образа (`https://loads.basework.136-234-15-125.sslip.io`, роль `operator`: `open`, `read`, `repair`, выдана только `admin`).
  - Проверяет покрытие `ozon_postings` через `http://closed-wb-api:8000/ozon_postings` (прошлые даты до 62 дней), запускает адресный `ozon_postings_dag` в Airflow 3 (`http://airflow-web:8080/api/v2/dags/ozon_postings_dag/dagRuns`) с защитой от пересечения запусков и открывает штатный Airflow в новой вкладке.

---

## 2. Архитектура, карта кода и хранилище данных

### Контейнеры на `selectel` (`/srv/basework/production-20261106launch/compose.json`)
Внешний трафик приходит на `closed-gateway` (Caddy) → внутренний `proxy` (`172.31.121.3:8080`, принимает запросы только от `172.31.121.2`) → по внутреннему mTLS/TLS (`private-ca/ca.pem`) проксирует на `central:8443`, `faq:8443`, `rooms:8443`.
- `postgres` — PostgreSQL 17 во внутренней сети `database` (`internal: true`, наружу не публикуется).
- `central` — Gunicorn + Django (`config.wsgi:application`), TLS `:8443`.
- `operator` (`--profile operator`, `restart: no`) — одноразовый запуск миграций и CLI `prepare_application_manifest` под `mw_beta_migrator`.
- `loads` — Gunicorn (`loads.app:application`), `:8000`, подключён к сетям `edge`, `applications`, `platform-airflow`, `platform-business`.

### Карта кода
| Путь | Назначение |
|---|---|
| `backend/config/{settings,server_settings,server_guard,guard,urls}.py` | Настройки, строгие прод-ограничители `server_guard`, корневой роутинг, `/api/v1/health/{live,ready}` |
| `backend/central/{models,services,views,urls,embed,registry,health,sql_install}.py` | Ядро RBAC, `handoff.v1`, реестра манифестов, оболочки, presence и directory |
| `backend/central/*.sql` и `migrations/0001..0022` | Функции PostgreSQL `SECURITY DEFINER`, RLS-политики, триггеры (`sql_v1..v6`, `exchange_v1/v2`, `jobs_v1/v2`, `scheduled_jobs_v1`, `presence_v1`, `directory_v1`) |
| `backend/account_security/{policy,services,middleware,views,crypto,models}.py` | Сессии 30 дн., TOTP MFA, recovery-коды, `TrustedDevice`, `SessionGate` |
| `backend/basework/{models,views,password_views}.py` | `Administrator(is_primary)`, логин/выход, установка и смена пароля |
| `backend/data_isolation/{middleware,context,sql}.py` | Подписанный контекст актора `mw_isolation.claims()` (`StatementSigner`, HMAC 32 байта) |
| `backend/loads/{app.py,embed.html,main.js,main.css,test_app.py}` | WSGI-шлюз «Загрузки» (`bridge.sqlite`, Airflow API v2, `closed-wb-api`) + 12 автотестов |
| `frontend/src/shell/{Shell,Desktop,protocol,ServerPage}.tsx` | React-оболочка, iframe-хост `embed.v1`, heartbeat presence, редиректы |
| `frontend/src/basework/{workspaceCatalog,WorkspaceIcon,WorkspaceHeader}.ts(x)` | Порядок, описания, ключевые слова поиска и SVG-иконки всех модулей |
| `frontend/src/office/{OfficeView,OfficeCallDock,useOffice,callManager,tones}.ts(x)` | Нативный UI и WebRTC-клиент модуля «Офис» (звонок не рвётся при переходах) |
| `frontend-release/` и `deploy/frontend-release.json` | Закоммиченная прод-сборка SPA и её SHA-256 манифест |
| `deploy/{Dockerfile,backup_runtime.py,restore_runtime.py,renew_internal_tls.py,manifests/*.json}` | Сборка образа, бэкап/восстановление, ротация TLS и манифесты приложений |

### Хранилище данных
- **PostgreSQL 17 (`basework_production`):**
  - 3 раздельные роли: `mw_beta_bootstrap`, `mw_beta_migrator` (владелец таблиц и DDL), `mw_beta_web` (`LOGIN`, `rolsuper=false`, `rolbypassrls=false`, без прав прямой записи в `central_*`).
  - Ключевые таблицы: `ownership_user`, `basework_administrator`, `account_security_{accountsession,trusteddevice,authenticator,recoverycode,securityevent}`, 15 базовых `central_*` (`revision`, `profile`, `application`, `preparedmanifest`, `role`, `group`, `groupmember`, `assignment`, `personalrule`, `appadministrator`, `audit`, `invitation`, `servicecredential`, `handoff`, `applicationsession`) + `central_defaultrole`, `central_presence{tab,daily,visit}`, `central_jobgrant`, `central_scheduledjobgrant`.
  - Везде включён `ENABLE/FORCE ROW LEVEL SECURITY`; триггеры `basework_no_delete()` и `security_immutable()` запрещают удаление и изменение аудита/манифестов; мутации идут только через функции `SECURITY DEFINER`.
- **SQLite WAL для `loads`:** `/srv/basework/production-20261106launch/loads/data/bridge.sqlite` (в контейнере `/run/basework-loads/data/bridge.sqlite`), таблицы `attempts`, `sessions`, `runs`.

---

## 3. Инварианты и красные зоны (чего нельзя ломать)

1. **`BASEWORK_UI_PROFILE=basework-server`:** при сборке SPA без этой переменной собирается старая оболочка П1. Кроме того, `vite.config.mjs` запрещает импорты вне корня проекта.
2. **Контракт `/api/v1/health/ready`:** проверяет роль `mw_beta_web`, наличие критических миграций вплоть до `0022_office_directory`, `FORCE RLS` на всех таблицах, ACL функций и валидность Fernet-ключа MFA. Любое нарушение безопасности БД роняет readiness.
3. **Разделение 30-дн. сессии и фонового Presence:** маршруты `/api/v1/central/presence*` обязаны оставаться в списке `background` у `SessionGate`, чтобы фоновый heartbeat не продлевал `AccountSession.last_seen`.
4. **Таймауты и iframe-права в `Shell.tsx`:** загрузка iframe ограничена таймаутом `4500` мс; разрешения `sandbox` (`allow-downloads`, `allow-popups`, `allow-popups-to-escape-sandbox`, `allow="clipboard-write"`) настроены поприложенчески — не сбрасывать их для `external-ads-crm`, `fbs-analytics` и `loads`.
5. **Внутренний TLS:** leaf-сертификаты (`central`, `faq`, `rooms`) действуют 90 дней и автоматически продлеваются таймером `basework-internal-tls.timer` (04:00 МСК) за `<= 30` дней до истечения с `SIGHUP`. Корневой CA действует 365 дней; при `< 120` дней скрипт упадёт с требованием плановой ротации CA.
6. **Inode `/srv/platform/gateway/Caddyfile`:** редактировать строго in-place, затем `caddy validate` и `caddy reload`.

---

## 4. Конфигурация, переменные окружения и пути секретов

- **Env контейнеров (`compose.json`):** `BASEWORK_PROFILE` (`basework-server`), `ENVIRONMENT` (`basework_production`), `PROCESS_MODE` (`web` | `migrate`), `DJANGO_SETTINGS_MODULE` (`config.server_settings`), `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD_FILE`, `DJANGO_SECRET_KEY_FILE`, `MFA_ENCRYPTION_KEY_FILE`, `ISOLATION_KEY_FILE`, `BASEWORK_LOADS_RUNTIME` (`/run/basework-loads`).
- **Запрещённые guard-переменные (должны отсутствовать или быть `false` в проде):** `EXTERNAL_READS_ENABLED`, `EXTERNAL_WRITES_ENABLED`, `REAL_MESSAGES_ENABLED`, `SCHEDULES_ENABLED`, `DATABASE_URL`, `SOURCE_DATABASE_URL`, `WB_TOKEN`, `SMTP_HOST`, `EMAIL_HOST`, `SOURCE_URL`, `BASEWORK_ROOMS_WRITES` (`0`), legacy `BASEWORK_FAQ_URL` / `BASEWORK_ROOMS_URL` / `BASEWORK_OIDC_ENABLED`.
- **Пути секретов на `selectel` (`0600`, владелец `10001:10001`, вне Git):**
  - `/srv/basework/production-20261106launch/central/secrets/{db_bootstrap_password,db_migrator_password,db_web_password,django_secret_key,mfa_encryption_key,isolation_signing_key}`
  - `/srv/basework/production-20261106launch/central/manifest.json`
  - `/srv/basework/production-20261106launch/private-ca/{ca.pem,ca-key.pem}` и `/{central,faq,rooms}/tls/{leaf.pem,leaf-key.pem,server.pem}`
  - `/srv/basework/production-20261106launch/loads/config.json` (`0400`) и `ca.pem`

---

## 5. Локальный запуск и автотесты

```bash
# 1. Тесты и прод-сборка фронтенда (из frontend/)
npm test
BASEWORK_UI_PROFILE=basework-server npm run build
# После сборки обновить frontend-release/ и SHA-256 в deploy/frontend-release.json

# 2. Тесты и проверка миграций backend (из backend/)
python manage.py makemigrations --check --dry-run --settings=config.basework_local_checks
python manage.py test central.tests account_security.tests.test_http \
  account_security.tests.test_workspace account_security.tests.test_migrations \
  basework.tests.test_password_login basework.tests.test_personal_access \
  config.test_server_guard --settings=config.basework_local_checks

# 3. Проверки шлюза loads (из backend/)
python -m unittest loads.test_app -v
node --check loads/main.js

# 4. Локальный dev-стенд (синтетика, Docker Desktop)
python local.py up && python local.py run
# Frontend dev: BASEWORK_UI_PROFILE=basework-local npm run dev
```
> При повторном запуске локального стенда не повторять `prepare`/`seed` поверх существующего `runtime/`.

---

## 6. Деплой, бэкапы, health-проверки и откат

### Штатная выкладка на `selectel`
1. **Пре-бэкап:**
   ```bash
   python3 /srv/projects/basework-platform/main/repo/deploy/backup_runtime.py \
     --destination "/srv/backups/pre-<tag>-$(date -u +%Y%m%dT%H%M%SZ)"
   ```
2. **Доставка кода и сборка образа:**
   ```bash
   cd /srv/projects/basework-platform/main/repo
   git pull --ff-only origin main
   docker build -f deploy/Dockerfile --build-arg BASE_IMAGE=basework-users-web:9dd23b4 \
     -t "basework-central-production:<tag>" .
   ```
3. **Миграции (если были новые в `backend/central/migrations/`):** сначала отрепетировать на копии пре-бэкапа в одноразовом PG17, затем:
   ```bash
   docker compose -f /srv/basework/production-20261106launch/compose.json \
     --profile operator run --rm operator manage.py migrate --noinput
   ```
4. **Переключение контейнеров:** атомарно (с сохранением `chmod 600`) обновить тег образа для `central`, `operator`, `loads` в `/srv/basework/production-20261106launch/compose.json` и выполнить:
   ```bash
   docker compose -f /srv/basework/production-20261106launch/compose.json \
     up -d --no-deps --pull never central loads
   ```
5. **Приёмка и пост-бэкап:**
   - `GET https://basework.136-234-15-125.sslip.io/api/v1/health/ready` → `200 {"status":"ready"}`
   - `GET https://loads.basework.136-234-15-125.sslip.io/bridge/health` → `200 {"status":"ready"}`
   - Сверить SHA-256 выданного JS/CSS-бандла с `deploy/frontend-release.json` и сохранность `faq/document/data.json`.
   - Снять пост-бэкап через `backup_runtime.py`.

### Регулярные бэкапы и откат
- **Таймер `basework-backup.timer` (03:30 МСК):** сохраняет под flock `/run/lock/basework-maintenance.lock` `pg_dump -Fc`, `roles.sql`, `database-acl.json`, `compose.json`, `Caddyfile`, `/srv/platform/gateway/Caddyfile`, `central/`, `private-ca/` и online-бэкапы всех 7 SQLite (`faq`, `rooms`, `loads`) с `integrity_check` и `foreign_key_check` в `/srv/backups/basework-daily/` (`keep_days=14`, мин. `7`).
- **Восстановление:** `deploy/restore_runtime.py` (поднимает изолированную копию и принудительно отзывает старые сессии через `central_revoke()`).
- **Откат кода:** вернуть предыдущий тег локального образа в `compose.json` и выполнить `up -d --no-deps central loads`. Не откатывать БД поверх свежих записей аудита/сессий.

---

## 7. Актуальное состояние и известные нюансы (на 22.12.2026)

- **Последний коммит:** `23c0129` (15.12.2026, выложен 16.12.2026 — добавлены 4 роли и подписи действий `external-ads-crm`), локальное дерево чистое (`dirty=0`).
- **Активный переходный хвост:** в `/auth/central/` оставался перевод 6 сотрудников `external-ads-crm` со старой роли `operator` на новые 4 роли (`lead_admin`, `manager`, `scout`, `analyst`).
- **Роль `office:member`:** пока не входит в `DefaultRole` — новым сотрудникам доступ в «Офис» выдаётся вручную в `/auth/central/`.
- **Исторический `AGENTS.md` в корне репо:** содержит устаревшее описание «П1 BaseWork»; опираться на этот гайд, `CHANGELOG.md` и реальный код.
