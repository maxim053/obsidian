# «Поток» (fbs-app) — учебная обезличенная копия

Мобильное и десктопное веб-приложение (PWA) для складских и FBS-операций Wildberries и Ozon с интеграцией МойСклада.

> **Важно:** это обезличенная копия проекта для изучения архитектуры и кода.
> Все реальные токены, базы данных, UUID справочников МойСклада, домены, IP-адреса, ссылки на внешние таблицы и имена сотрудников/юрлиц удалены или заменены синтетическими значениями («Альфа», «Бета», `ACCOUNT_A`, `ACCOUNT_B`, `DEMO1`/`DEMO2`, `10000000-...`, `20000000-...`).

## Стек и особенности

- **Backend:** чистый Node.js 24 (ESM `*.mjs`, встроенные `node:http`, `node:sqlite`, `node:test`), **ноль сторонних npm-зависимостей**.
- **Frontend:** `static/index.html` (разметка, стили и клиентский JS-модуль) + `static/datamatrix.mjs`, `static/scan-code.mjs` и локальный `static/vendor/pdf.min.mjs`.
- **Хранение:** локальные SQLite-базы (режим WAL): основная `fbs.db`, журнал допусков `new-orders.sqlite`, складской журнал `warehouse.sqlite`.
- **Устройства:** камера телефона (`BarcodeDetector` / `getUserMedia`), Bluetooth HID-сканер штрихкодов/DataMatrix, BLE-термопринтер (Web Bluetooth, CPCL).

## Структура проекта

### Основные серверные модули
- `server.mjs` — HTTP/HTTPS-сервер, авторизация/роли (`admin` / `lead` / `picker`), прокси WB/Ozon/МойСклад, сборка WB/Ozon, маркировка ЧЗ, печать, раскладка и складские операции.
- `admission.mjs` и `new-order-runtime.mjs` — допуск новых заказов, идемпотентный журнал внешних операций и сверка/снятие резервов.
- `warehouse-runtime.mjs` — защищённое выполнение и восстановление складских документов (перемещения, списания, оприходования).
- `ozon-batches.mjs`, `ozon-labels.mjs`, `ozon-label-worker.mjs` — партии Ozon и разбор/извлечение номеров из PDF-этикеток.
- `inventory.mjs` — инвентаризация по ячейке и по товару.
- `receiving.mjs` — модуль складской приёмки (очередь накладных, сканирование тюков, расхождения, заказы кодов ЧЗ).
- `returns.mjs` — модуль возвратов (приёмка, осмотр, хранение фото и фоновая выгрузка на Google Диск, документы МС).
- `stats.mjs` — KPI-статистика и отчёты по сменам, сотрудникам и операциям.
- `ms-request-queue.mjs`, `paged-rows.mjs` — очередь запросов к МойСкладу с учётом лимитов и безопасная пагинация.

### Клиент, деплой, документация и стенды
- `static/` — интерфейс приложения (`index.html`, `manifest.json`, `icon.svg`, `scan-code.mjs`, `datamatrix.mjs`, `vendor/`).
- `deploy/` — `production.Dockerfile`, `production.compose.json`, `runtime.mjs` (загрузчик с проверкой activation manifest), `backup.py` (согласованный бэкап трёх SQLite-БД) и шаблоны `compose.yml` / `Caddyfile`.
- `docs/` — архитектура и API (`architecture-and-api.md`), контракты операций (`full-operations.md`, `new-order-admission.md`, `new-order-runtime-v2.md`, `ozon-batches.md`, `inventory-product.md`), шаблоны Google Apps Script (`*.gs`).
- `*.test.mjs` и `test-support/` — полный набор изолированных автотестов (сеть не трогают) и учебные стенды UI.

## Быстрый старт для изучения

Требуется **Node.js 24+** (для встроенного `node:sqlite` и `node:test`).

### 1. Прогнать все автотесты (без сети и без `.env`)

**PowerShell (Windows):**
```powershell
$env:FBS_NO_DOTENV = "1"
node --test
```

**Linux / macOS:**
```sh
FBS_NO_DOTENV=1 node --test
```

Проверка синтаксиса сервера и Python-бэкапа:
```sh
node --check server.mjs
python3 -I -B deploy/backup_test.py -v
```

### 2. Запустить интерактивный учебный стенд интерфейса

В проекте есть локальные стенды на синтетических данных (без реальных API и токенов):

```powershell
$env:FBS_NO_DOTENV = "1"
node test-support/warehouse-cycle-ui.mjs
```

Либо стенд Ozon-партий:
```powershell
node test-support/ozon-batch-ui.mjs
```

### 3. Локальный запуск самого сервера

```sh
cp .env.example .env
# Задайте как минимум APP_PIN_LEAD и SESSION_SECRET (см. комментарии в .env.example)
node --env-file=.env server.mjs
```

Без папки `cert/` сервер поднимается по HTTP на `http://127.0.0.1:8443`. Для проверки камеры и Web Bluetooth с телефона нужен HTTPS (самоподписанный сертификат в `cert/` или обратный прокси вроде Caddy).

## С чего начать чтение кода

1. `docs/architecture-and-api.md` — карта HTTP-ручек, потоки данных WB/Ozon/МойСклад и архитектурные ограничения.
2. `docs/full-operations.md` и `docs/new-order-admission.md` — как устроены идемпотентность, восстановление после сбоев сети и защита от двойных документов.
3. `server.mjs` — роутинг, таблица ролей, константы `ACCOUNT_NAMES`, `MS_REF`, `ACCOUNT_A_COMMON`, `ACCOUNT_B_REF`.
4. `receiving.mjs`, `returns.mjs`, `ozon-batches.mjs`, `stats.mjs` — отдельные доменные модули.
5. `static/index.html` — клиентское приложение (обрати внимание, что часть VM-тестов читает функции из встроенного `<script type="module">` по строковым якорям).
