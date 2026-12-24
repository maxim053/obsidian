---
project_id: fbs-app
title: "«Поток» (fbs-app) — складские операции, сборка FBS WB/Ozon, приёмка и Честный ЗНАК"
repo: "https://github.com/olegnikitov062/fbs-app.git"
git_owner: "olegnikitov062 (рабочая почта)"
prod_branch: main
dev_branch: main
host: "selectel (136.234.15.125)"
server_path: "/srv/projects/fbs-app/repo"
url: "https://potok.136-234-15-125.sslip.io"
stack: ["Node.js 24 ESM (zero-dependency stdlib)", "node:sqlite (WAL)", "Single-file PWA (static/index.html)", "Docker"]
database: "3 SQLite БД WAL: fbs.db (КРИТИЧНАЯ!), new-orders.sqlite, warehouse.sqlite"
criticality: critical
last_known_rev: "c3907b9 (2026-12-16)"
verified_at: "2026-12-22"
related_projects: ["wbToPostgre", "basework-analytics"]
---

# Складская система «Поток» (`fbs-app`)

## Быстрый контекст для ИИ-агента (MUST / NEVER)

- **Роль проекта:** критичный операционный сервис склада (работает в живую смену каждый день). Zero-dependency Node.js 24 ESM + встроенный `node:sqlite` + однофайловый PWA `static/index.html` (~827 КБ).
- **CRITICAL — данные `fbs.db` невосстановимы из внешних систем:** таблица `mark` хранит единственную связку «задание ↔ полный код маркировки DataMatrix (КИЗ) ↔ стикер». Потеря `fbs.db` без консистентного бэкапа не восстанавливается из МойСклада, WB и Ozon!
- **MUST — проверка до каждого коммита и деплоя:**
  - `node --check server.mjs receiving.mjs stats.mjs admission.mjs warehouse-runtime.mjs new-order-runtime.mjs deploy/runtime.mjs` (и `returns.mjs` при его коммите)
  - Извлечь встроенный `<script type="module">` из `static/index.html` и прогнать `node --check`
  - Полный прогон автотестов **строго с `FBS_NO_DOTENV=1` и изолированным TEMP**: `FBS_NO_DOTENV=1 node --test *.test.mjs deploy/runtime.test.mjs` (691+ тестов)
  - Обновить `CHANGELOG.md` (дата, изменения, проверки, откат и прежний Docker-образ).
- **MUST — порядок деплоя на `selectel`:** только `git pull --ff-only origin main` → предсборка Docker-образа (`--pull=false`) → `docker compose stop -t 150 fbs` → **обязательно `deploy/backup.py backup → verify → restore-test`** → смена `FBS_IMAGE` в `deploy/.env` → `docker compose up -d fbs`. При любой ошибке бэкапа или `ExitCode=137`/OOM — **не переключать образ**!
- **NEVER — ломать VM-якоря в `static/index.html`:** часть автотестов (`warehouse-field-resilience.test.mjs`, `slot-scanning.test.mjs`, `incident-unblock-regressions.test.mjs` и др.) вырезают фрагменты `<script type="module">` по точным строкам (`let wakeSentinel = null;` → `\n\nfunction show(`, `let reportingClientError = false;` → `\n\nfunction toast(`, `function fmtErrorAt(ms)` → `\n\nif (navigator.bluetooth?.getDevices)`). Не вставлять посторонний код в эти интервалы, проверять UI-хелперы через `typeof fn === 'function'`, и сохранять `className = 'err'` + `data-kind="warn"` для `toast(..., 'warn')`.
- **NEVER — забывать `Dockerfile`, `.dockerignore` и `deploy/runtime.mjs`:** любой новый `.mjs`-файл обязан быть добавлен в `.dockerignore` (белый список) и в `COPY` в `deploy/production.Dockerfile`, а любая новая env-переменная — в `buildEnvironment` и очистку `process.env` в `deploy/runtime.mjs`.
- **NEVER — на проде:** не выполнять `docker compose down`, не копировать `fbs.db` при работающем контейнере или без `-wal`/`-shm`, **не входить под рабочим логином `admin` ради smoke-проверки** (вход вытеснит активную сессию смены на ТСД/ПК!), не применять старые пути `wb-prod` из устаревшего `docs/deploy.md`.

---

## 1. Назначение и бизнес-логика

Единое приложение склада для работы с Wildberries (2 ИП), Ozon (1 ИП), МойСклад (2 аккаунта), Честный ЗНАК и Google Таблицами.

### Кабинеты (`ACCOUNT_NAMES`) — ВНИМАНИЕ на нумерацию!
| Код | Площадка | ИП / юрлицо | Аккаунт МойСклад | Токен в `fbs-app` |
|---|---|---|---|---|
| `'1'` | Wildberries | ИП Мастюгина | `fanbox` | `WB_TOKEN_1` / `MS_TOKEN_1` |
| `'2'` | Wildberries | ИП Крысин | `reizi` | `WB_TOKEN_2` / `MS_TOKEN_2` |
| `'oz'` | Ozon | ИП Крысин | `reizi` | `OZON_*` / `MS_TOKEN_2` |

> **Осторожно:** в `wbToPostgre` нумерация обратная (`TOKEN_2` = Крысин, `TOKEN_3` = Мастюгина)!

### Роли (проверяются на сервере)
- `picker` — сборщик; `lead` — старший смены; `admin` — администратор.
- Защита от потери доступа: последнего активного `admin` нельзя выключить или разжаловать; `APP_PIN_LEAD` работает только при `0` активных админов (всегда держать минимум двоих админов).
- **1 логин = 1 активная сессия:** новый вход под тем же логином немедленно вытесняет предыдущее устройство.

### Разделы UI (`#menuDlg`)
- **Сборка (`pick`):** лента заданий WB/Ozon, привязка ячеек из отгрузок МС, замки полок (`shelf_lock`), скан DataMatrix ЧЗ (с GS `\u001d`), стикеры WB (PNG/ZPL) и этикетки Ozon (PDF через `pdf.js`), печать на BLE-принтер Mertech Delta (CPCL) или ПК.
- **Отправка в сборку (`send`, WB + `lead`/`admin`):** запуск поставки WB, автосоздание проведённой отгрузки (`demand`) в МС, асинхронное снятие резерва с `customerorder`, передача в доставку, короба ПВЗ (`trbx`), списание КИЗ (`retireorder`), списание ненайденного (`loss` + поставка «(отмена)»).
- **Этикетка на коробку (`label`):** поиск по ассортименту МС и печать.
- **Приёмка (`recv`, `receiving.mjs`):** приёмка тюков под ПК и сканер по накладным из Google Таблицы (CSV + вебхук Google Apps Script для отметки мест `V/W/X`), черновик перемещения `move` в МС, заказы эмиссии ЧЗ (`emissionorder`, нарезка по `<= 10` позиций), печать по родным PDF-шаблонам МС (`mxtemplate`), PDF-акт по браку.
- **Инвентаризация / Склад (`slot`):** Ячейка, Товар (`inventory.mjs`), Раскладка, Перенос.
- **Профиль (`me`):** смена кабинета, управление пользователями, калибровка принтера, реестр маркировки (`/assembly/marks[.csv]`) и **Итоги** (`stats.mjs`, `/assembly/stats[.csv]`, только `lead`/`admin`).
- **Возвраты (`ret`, `returns.mjs` — готов локально, ещё НЕ выложен):** см. раздел 7.

---

## 2. Архитектура, карта кода и хранилище данных

На `selectel` запущен контейнер `closed-fbs` (compose-сервис `fbs` в `deploy/production.compose.json`), базовый образ `fbs-node-base:24.21.0-d6aa754f16b3`, внутри слушает `0.0.0.0:8443` (HTTP за Caddy `closed-gateway`), `read_only: true`. Стартует через `deploy/runtime.mjs` (`/closed/fbs-runtime.mjs`), который читает root-секреты из `/run/secrets/*`, проверяет `fbs-activation.json`, очищает `process.env`, сбрасывает uid/gid `0 → 1000` и запускает `server.mjs`.

### Карта кода
| Путь | Назначение |
|---|---|
| `server.mjs` (~9000+ строк) | HTTP/HTTPS-сервер, прокси `/wb/*` и `/ms/*`, RBAC, все ручки сборки/склада, схема `fbs.db` |
| `static/index.html` (~827 КБ) | Весь фронтенд PWA (HTML + CSS + `<script type="module">`); рядом `datamatrix.mjs`, `scan-code.mjs`, `vendor/pdf*.min.mjs` |
| `deploy/runtime.mjs` | Прод-загрузчик секретов, валидатор `fbs-activation.json`, сброс привилегий `0 → 1000` |
| `new-order-runtime.mjs`, `admission.mjs` | Допуск новых заказов по эпохе, журнал `new-orders.sqlite`, идемпотентность, `wb_take_plan`, снятие резервов |
| `warehouse-runtime.mjs` | Белый список маршрутов склада/приёмки/возвратов, журнал `warehouse.sqlite`, сверка документов МС |
| `ozon-{batches,labels,label-worker}.mjs` | Партии Ozon, хранение и фоновое получение PDF-этикеток |
| `receiving.mjs` | Логика и маршруты раздела «Приёмка» (МС, Google Таблица, эмиссия ЧЗ, родные PDF-этикетки МС) |
| `inventory.mjs`, `stats.mjs` | Инвентаризация по товару и агрегация KPI раздела «Итоги» |
| `ms-request-queue.mjs`, `paged-rows.mjs` | Ограничитель конкурентности МС (`msQueues`, 3 слота на профиль) и постраничное чтение |
| `deploy/{production.compose.json,production.Dockerfile,backup.py,backup.md,backup_test.py}` | Прод-контур `selectel` и консистентный бэкап + тест восстановления |
| `*.test.mjs` (110+ файлов) и `test-support/` | Автотесты и локальный учебный UI-стенд `warehouse-cycle-ui.mjs` |

### Хранилище данных (3 SQLite WAL БД вне контейнера)
1. **`fbs.db`** (`/var/lib/docker/volumes/fbs-data/_data/fbs.db` → `/data/fbs.db`): `mark`, `mark_history`, `user`, `done`, `shelf_lock`, `taking`, `closed_supply`, `supply_meta`, `wb_loss_pending`, `oz_ship`, `oz_demand_pending`, `oz_batch*`, `oz_label_*`, `reserve_pending[_v2]`, `spread`, `mv_task`, `warehouse_pending`, `slot_work`, `inv_check`, `inv_scan`, `receiving*`, `return_*`, `client_error`. Фото возвратов — файлами в `DATA_DIR/returns/`.
2. **`new-orders.sqlite`** (`/srv/projects/fbs-app/data/admission-state` → `/admission-state`): `epoch`, `admitted_order`, `operation`, `operation_order`, `resource`, `posting_lineage`, `posting_split`, `reserve_reconciliation`, `operation_intent`, `wb_take_plan`.
3. **`warehouse.sqlite`** (там же): неизменяемый ledger всех POST/PUT операций склада, приёмки и возвратов.

---

## 3. Инварианты и красные зоны (чего нельзя ломать)

1. **Специфика внешних API:**
   - **МойСклад:** требует буквально `Accept: application/json;charset=utf-8` (иначе `400/1062`), лимит 5 параллельных запросов (держим 3 слота в `msQueues`); `unpostOrders` обязан передавать `created>=` (иначе 16 с вместо 0.7 с).
   - **Wildberries:** `Authorization: <токен>` без `Bearer`; задание нельзя удалить из поставки (`DELETE` → `404/409`).
   - **Ozon:** обратный порядок по сравнению с WB (`коды → ship → этикетка через 45–60 с`); запись включена только при `OZON_WRITE=1`.
2. **Неизвестный исход внешней записи:** при сетевом таймауте запрещено слепо повторять POST в МС/WB/Ozon — сначала сверять фактическое состояние и ledger (`warehouse.sqlite` / `new-orders.sqlite`).
3. **Камера и сканер:** `BarcodeDetector` и камера требуют защищённого контекста HTTPS; заглушки в автотестах не доказывают работу физического сканера или BLE-принтера.
4. **Мониторинг ошибок:** ранее почасовой контроль `client_error` и статуса `closed-fbs` работал с рабочего ПК (`fbs-errors-hourly`, `09:00–20:00 МСК`) — при передаче дел перенести на серверный cron/Telegram-алерт.

---

## 4. Конфигурация, переменные окружения и пути секретов

- **Секреты на `selectel` (`/etc/company-secrets/fbs-app/prepared-20261014/`, монтируются в `/run/secrets/*`):**
  - `fbs-base.json` (`SESSION_SECRET`, `TRUST_PROXY`, `APP_PIN_LEAD`)
  - `fbs-integrations.json` (`WB_TOKEN_1/2`, `OZON_CLIENT_ID`, `OZON_API_KEY`, `MS_TOKEN[_1/_2]`, `RECEIVING_SHEET_WEBHOOK_*`, `RETURNS_DRIVE_WEBHOOK_*`)
  - `fbs-activation.json` (эпоха, `warehouseEnabled`, `workersEnabled`, `actions`)
  - `fbs-known-old-ozon.json`
  - `/srv/projects/fbs-app/repo/deploy/.env` (`chmod 600`, хранит постоянный `FBS_IMAGE`).
- **Переменные `.env.example`:** `WB_TOKEN`, `WB_TOKEN_1`, `WB_TOKEN_2`, `WB_SANDBOX_TOKEN`, `WB_SANDBOX`, `WB_WRITE`, `OZON_CLIENT_ID`, `OZON_API_KEY`, `OZON_WRITE`, `MS_TOKEN`, `MS_TOKEN_1`, `MS_TOKEN_2`, `MS_WRITE`, `APP_PIN_LEAD`, `SESSION_SECRET`, `DATA_DIR`, `TRUST_PROXY`, `HOST`, `PORT`, `RECEIVING_SHEET_CSV_URL`, `RECEIVING_SHEET_WEBHOOK_URL`, `RECEIVING_SHEET_WEBHOOK_TOKEN`, `RETURNS_DRIVE_WEBHOOK_URL`, `RETURNS_DRIVE_WEBHOOK_TOKEN`, `RETURNS_KEEP_LOCAL_DAYS`, `FBS_NO_DOTENV` (в тестах).

---

## 5. Локальный запуск и автотесты

```powershell
# Локальный запуск (HTTP 127.0.0.1:8443 или HTTPS 0.0.0.0:8443 при наличии cert/)
node --env-file=.env server.mjs

# Синтаксис JS и встроенного модуля index.html
node --check server.mjs receiving.mjs stats.mjs admission.mjs warehouse-runtime.mjs new-order-runtime.mjs deploy/runtime.mjs

# Полный прогон автотестов (строго без .env и без касания data/fbs.db)
$env:FBS_NO_DOTENV = "1"
node --test *.test.mjs deploy/runtime.test.mjs

# Тест скрипта консистентных бэкапов
python3 -I -B deploy/backup_test.py -v
```

---

## 6. Деплой, бэкапы, health-проверки и откат (`selectel`)

1. **Локально:** проверки синтаксиса + `FBS_NO_DOTENV=1 node --test *.test.mjs deploy/runtime.test.mjs`, запись в `CHANGELOG.md`, `git push origin main` → зафиксировать `TARGET_REV`.
2. **На `selectel` — предсборка без простоя (старый `closed-fbs` продолжает работать):**
   ```bash
   cd /srv/projects/fbs-app/repo
   git pull --ff-only origin main
   sudo docker build --pull=false -f deploy/production.Dockerfile \
     --build-arg FBS_GIT_SHA="$TARGET_REV" -t "fbs-app:git-${TARGET_REV}" .
   ```
   *(При передаче bash-скриптов из Windows PowerShell по SSH всегда снимать UTF-8 BOM и `\r`.)*
3. **Окно переключения (бэкап + перезапуск только `fbs`):**
   ```bash
   cd /srv/projects/fbs-app/repo/deploy
   sudo docker compose -f production.compose.json stop -t 150 fbs
   # Проверить ExitCode (0 или 143) и OOMKilled=false!

   cd /srv/projects/fbs-app/repo
   # Консистентный бэкап + verify + restore-test (см. deploy/backup.md):
   sudo python3 -I -B deploy/backup.py backup ...
   sudo python3 -I -B deploy/backup.py verify ...
   sudo python3 -I -B deploy/backup.py restore-test --scratch-parent /srv/backups \
     --activation /etc/company-secrets/fbs-app/prepared-20261014/fbs-activation.json

   # Записать FBS_IMAGE=fbs-app:git-${TARGET_REV} в deploy/.env (chmod 600)
   cd /srv/projects/fbs-app/repo/deploy
   sudo docker compose -f production.compose.json up -d fbs
   ```
4. **Приёмка (read-only, БЕЗ входа под `admin`):**
   - `Health=healthy`, `RESTARTS=0`, `OOM=false`, `/health/ready` → `200 {"ready":true}`, `/` → `401`, `/manifest.json` → `200`, сверка `md5sum`.
5. **Откат:** вернуть `OLD_IMAGE` в `deploy/.env` и выполнить `sudo docker compose -f production.compose.json up -d fbs` на текущих БД/WAL. Старый образ не удалять; рабочие БД после реальных отгрузок назад не откатывать.

---

## 7. Актуальное состояние и известные нюансы (на 22.12.2026)

- **В проде (`origin/main`):** `c3907b9` (выложен 16.12.2026: приёмка, печать по родным шаблонам МС, синхронизация с Google Таблицей, дозаказ ЧЗ).
- **Незакоммиченные локальные доработки (20 dirty-файлов на машине разработчика, не на сервере):**
  1. **Раздел «Возвраты v1»** (`returns.mjs`, `returns.test.mjs`, `docs/returns-drive-apps-script.gs`, правки `server.mjs`, `static/index.html`, `stats.mjs`, `deploy/*`): 701/701 тестов PASS. **Перед боевым включением** нужно создать ячейку `Для возвратов` на складе `Крысин (DZEN)` в `reizi` и (для фото) развернуть Apps Script вебхук + прописать `RETURNS_DRIVE_WEBHOOK_*` в `fbs-integrations.json`.
  2. **Доработки «Итогов»** (`stats.mjs`): учёт инвентаризации по складу ячейки (`place`), расчёт простоя (`>= 15 мин`) и строка «Среднее».
  3. **Разделение документации:** `CLAUDE.md` вынесен в `docs/{architecture-and-api,decisions-log,runbook-local}.md` + добавлена `docs/Инструкция приёмщика.pdf`.
