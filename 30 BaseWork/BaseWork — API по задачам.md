---
tags:
  - basework
status: "объяснение по исходникам"
reviewed: 2026-12-24
---

# BaseWork — API по задачам

Пути ниже описывают центральный контракт. Внутренние маршруты требуют служебной аутентификации; открывать их вручную в браузере как обычные страницы бессмысленно.

| Путь | Зачем |
|---|---|
| `/auth/basework/login` | Парольный вход |
| `/auth/central/` | Управление пользователями и доступами |
| `/api/v1/central/state` | Центральное состояние |
| `/api/v1/central/explain` | Объяснение решения доступа |
| `/api/v1/central/history`, `/undo` | История и отмена (оба с центральным префиксом) |
| `/api/v1/central/launch` | Начало запуска приложения |
| `/api/v1/central/internal/redeem` | Обмен одноразового кода |
| `…/internal/authorize`, `…/authorize-batch` | Проверка действия или набора действий |
| `…/internal/directory` | Разрешённый справочник |
| `/api/v1/central/presence…` | Присутствие |
| `/api/v1/health/live`, `/api/v1/health/ready` | Жизнь процесса и готовность |

Проверять путь нужно вместе с методом и настройками включения. Начало поиска: `config/urls.py`, затем `central/urls.py` и соответствующий обработчик.

## Где это видно

- [basework/backend/central/urls.py](<../90 Источники/Код/basework/backend/central/urls.py.txt>) — строка 4, `urlpatterns`. Копия файла внутри хранилища.
- [basework/backend/config/urls.py](<../90 Источники/Код/basework/backend/config/urls.py.txt>) — строка 12, `def ready(`. Копия файла внутри хранилища.

## Связанные заметки

[[HTTP и API]] · [[BaseWork — карта кода]] · [[BaseWork — запуск дочернего приложения]]
