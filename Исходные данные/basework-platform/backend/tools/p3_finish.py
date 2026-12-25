"""Фиксация доказательств П3 без закрытия непроверенных браузерных критериев."""
import json
from datetime import datetime, timezone, timedelta
from pathlib import Path
from p2_snapshot import backup
from p2_evidence import write
import p3_evidence

ROOT = p3_evidence.ROOT
DOC = p3_evidence.DOCUMENTS / 'BaseWork'
E = DOC / 'artifacts/П3-2026-11-03'
STAMP = datetime.now(timezone(timedelta(hours=3))).strftime('%d.%m.%Y %H:%M МСК')


def save(path, text):
    raw = text.strip() + '\n'
    if path.exists():
        if path.read_text(encoding='utf-8-sig') == raw:
            return
        backup([str(path)])
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(raw, encoding='utf-8')


def prepend(path, text):
    old = path.read_text(encoding='utf-8-sig')
    save(path, text + '\n\n--- Сохранённая предыдущая запись; её статусы исторические ---\n\n' + old)


def collect():
    p3_evidence.collect()
    for name in ('frontend-build.log', 'frontend-tests.log', 'frontend-npm-test-final.log',
                 'frontend-boundary-build.log', 'frontend-boundary-build-final.log'):
        write(E / 'checks/fresh' / name, (ROOT / 'runtime/p3/fresh' / name).read_bytes())
    write(E / 'checks/frontend-boundary.json', (ROOT / 'frontend/runtime/p3-boundary.json').read_bytes())
    write(E / 'checks/build-modules.json', (ROOT / 'frontend/runtime/build-modules.json').read_bytes())
    reports = json.loads((E / 'test-summary.json').read_text(encoding='utf-8'))['reports']
    revoke = json.loads((E / 'checks/fresh/draft-revocation-20261103-110549.json').read_text(encoding='utf-8'))
    journal = json.loads((E / 'chrome/journal.json').read_text(encoding='utf-8'))
    remaining = ['1280×720, 1440×900, 1920×1080 при 100/125%',
                 'Отдельный Back/Forward при неподтверждённой записи',
                 'Обновление манифеста при неподтверждённой правке',
                 'Длительный фон и возврат фокуса новой оболочки']
    canonical = {
        'source': 'chrome/journal.json', 'entry_count': len(journal),
        'browser': 'Chrome через расширение, browserId 3',
        'tabs': ['1733960724', '1733960727', '1733960730'],
        'intermediate_not_acceptance': {
            'rooms-switch': 'Первый переход ещё не ready; использовать rooms-ready.',
            'conflict-resolved': 'Чтение ещё не завершилось; использовать conflict-resolved-confirmed.',
            'incompatible': 'На снимке тайм-аут; использовать incompatible-confirmed.',
            'faq-admin-profile': 'Панель ещё загружалась; использовать faq-admin-confirmed.'},
        'viewport_matrix': 'NOT_VERIFIED', 'remaining': remaining,
        'cleanup': {'tabs_closed': True, 'viewport_reset': True, 'theme_system_restored': True},
        'observations': [{k: x[k] for k in ('name', 'tabId', 'url', 'screenshot')} for x in journal]}
    write(E / 'chrome/canonical.json', canonical)
    result = {
        'stage': 'П3', 'status': 'NOT_CLOSED', 'at_moscow': STAMP,
        'automated_report_pass': sum(r['pass'] for r in reports),
        'automated_report_fail': sum(r['fail'] for r in reports),
        'frontend_tests': 102, 'application_ui_races': {'faq': 5, 'rooms': 5},
        'rooms_regression': 28,
        'targeted_backend': {'pass': 69, 'sqlite_skip': 6, 'postgres_session_races_pass': 6},
        'broad_backend': {'pass': 119, 'fail': 3, 'sqlite_skip': 6,
                          'reason': 'Старые тесты ожидают исключённые в П1 предметные маршруты Marketplace'},
        'new_schema_migrations': 54, 'transition_prior_table_hashes_preserved': 55,
        'long_write_revocation_max_ms': max(x.get('elapsed_ms', 0) for x in revoke),
        'chrome_revocation_upper_bound_ms': 8208, 'slow_timeout_ms': 4509,
        'chrome_entries': len(journal), 'remaining': remaining,
        'tls_removed': True, 'own_processes_stopped': True, 'next_stage_p4_started': False}
    write(E / 'Итог.json', result)
    return result


def update_pointers():
    status = f'''П3 · {STAMP} · НЕ ЗАКРЫТ
Реализованы независимый React host, маршруты, профиль, обработка отказов и собственные
черновики FAQ/Rooms с UUID/browser scope, CAS/историей/квитанциями и правами до commit.
54 миграции fresh; синтетический переход 53→54 сохранил 55 таблиц. 411 PASS в JSON-
прогонах, 102 frontend, 5+5 UI races, 69 целевых backend + 6 PG races, 28 Rooms.
28 Chrome-наблюдений, отзыв ≤8208 мс, timeout 4509 мс. Геометрия/масштаб ИНТ-05
и отдельные browser edge-сценарии ещё не проверены — к П4 не переходить.
Три старых backend-теста предметных Marketplace routes остаются FAIL/404;
это зафиксировано отдельно от целевых PASS. История П1/П2 сохранена.
Свои процессы/Docker Desktop остановлены, сертификат П3 удалён, все 49 исходных Root
на месте. Хранилища/доказательства оставлены. Серверы/рабочие данные/установки/
commit/push/постоянная память не затронуты.
Подробно: artifacts/П3-2026-11-03/Проверка.txt, Критерии и матрица.txt,
Запуск и возврат.txt, chrome/canonical.json, preservation.json, repository-audit.json.'''
    for path in (DOC / 'README.md', DOC / 'Промпт продолжения.txt',
                 DOC / 'docs/Независимые-проекты-2026-11-02/Ход работ.txt'):
        prepend(path, status)
    prepend(DOC / 'docs/Независимые-проекты-2026-11-02/Матрица приёмки.txt', '''Результат П3 · локально · НЕ ЗАКРЫТ
Проверенный объём ИНТ/ЧЕР ограничен в artifacts/П3-2026-11-03/Критерии и матрица.txt.
ИНТ-02 требует отдельного dirty Back/Forward, ИНТ-05 геометрия/масштаб не подтверждены.
Фон/фокус и обновление с неподтверждённой правкой остаются в П3. Ни FAQ/ПЕР,
ни Т/Р этим результатом не закрываются. Прежние результаты П2 ДОСТ/ПРАВА сохраняются.
Доказательства и FAIL/SKIP: artifacts/П3-2026-11-03/Проверка.txt и test-summary.json.''')
    for name in ('basework-platform', 'basework-faq', 'basework-rooms'):
        root = ROOT.parent / name
        prepend(root / 'README.md', '''П3 — локальная реализация, этап не закрыт (03.11.2026)
Свой runtime/p3 и local_p3.py (платформа: p3_local.py), только синтетические данные.
Оболочка/черновики проверены API/PG/Chrome в описанном объёме; размеры/масштаб Chrome
и оставшиеся граничные сценарии требуют продолжения П3. П4 не начат.
Сейчас процессы остановлены и Windows-доверие удалено. Не запускать старые П1/П2.
Общий протокол: <WORKSPACE_ROOT>/docs/artifacts/П3-2026-11-03/Проверка.txt.
Команды/возврат: там же Запуск и возврат.txt. Данные и историю не обнулять.''')
        old = (root / 'CHANGELOG.md').read_text(encoding='utf-8-sig')
        save(root / 'CHANGELOG.md', old + f'''\n\n## {STAMP} — проверенный объём П3 и незакрытая приёмка

Причина: единая оболочка и сохранение незавершённой работы самостоятельных приложений.
Файлы П3 и миграция 0008/SQL: docs/artifacts/П3-2026-11-03/Карта зависимостей.txt.
Сохранены ownership.User/UUID, StatementSigner/RLS/ACL, формат FAQ и стек Rooms.
Новых зависимостей нет; frontend явно ограничен своим workspace, новые тесты в npm test.
Проверка: 411 JSON PASS; 102 host, 5+5 UI races; 69 backend + 6 PG races; 28 Rooms;
54 миграции/55 таблиц перехода; независимые сборка/запуски/остановки; 28 Chrome.
П3 не закрыт: ИНТ-05 и отдельные граничные браузерные сочетания не подтверждены.
FAIL/SKIP описаны в общем Проверка.txt. Возврат — адресный совместимый код после
сравнения backups/SHA; права, история, черновики и квитанции сохраняются.
Своё окружение остановлено, временный сертификат удалён, прежние Root сохранены.
''')


if __name__ == '__main__':
    collect()
    update_pointers()
