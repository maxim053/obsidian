---
tags:
  - поток
status: "объяснение по исходникам"
reviewed: 2026-12-24
---

# Поток — API по задачам

Эта таблица помогает найти обработчик, а не предлагает выполнять запросы вручную. POST может создавать реальные документы.

| Задача | Маршрут | Где читать |
|---|---|---|
| Вход, текущий пользователь | `/login`, `/me` | `server.mjs` |
| Лента сборки | `/assembly` | `assembly` |
| Запуск WB | `/assembly/take` | `take`, `takePicked` |
| КИЗ и стикер | `/assembly/ki`, `/assembly/sticker` | `saveKi`, `saveSticker` |
| Ozon-этикетка | `/assembly/oz/label` | `ozLabel` |
| Партии Ozon | `/assembly/oz/batches…` | `ozBatchRoute` |
| Склад | `/slot…`, `/spread…`, `/task…` | `server.mjs`, `warehouse-runtime.mjs` |
| Приёмка | `/receiving…` | `receiving.mjs` |
| Возвраты | `/returns…` | `returns.mjs` |
| Итоги | `/assembly/stats`, `/assembly/stats.csv` | `stats.mjs` |
| Ошибки клиента | `/client-errors…` | `clientErrorsRoute` |

Сначала проверяются Origin, допуск, сессия и роль. Наличие маршрута в файле не означает, что он открыт при любых настройках.

## Где это видно

- [fbs/server.mjs](<../90 Источники/Код/fbs/server.mjs.txt>) — строка 8752, `async function authed(`. Копия файла внутри хранилища.
- [fbs/server.mjs](<../90 Источники/Код/fbs/server.mjs.txt>) — строка 5472, `async function clientErrorsRoute(`. Копия файла внутри хранилища.

## Связанные заметки

[[HTTP и API]] · [[Поток — карта кода]] · [[Поток — допуск и загрузчик]]
