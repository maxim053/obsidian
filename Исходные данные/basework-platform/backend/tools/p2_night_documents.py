"""Адресное дополнение документов П2 с сохранением прежних записей и резервов."""
import json
from datetime import datetime,timezone,timedelta
from pathlib import Path
from p2_snapshot import DOCUMENTS,EVIDENCE,PROJECTS
from p2_evidence import write


DEST=EVIDENCE/'night-2026-11-03'
STAMP=datetime.now(timezone(timedelta(hours=3))).strftime('%d.%m.%Y %H:%M МСК')


def read(path):return json.loads(path.read_text(encoding='utf-8-sig'))


def prepend(path,text):
    marker='Дополнение П2 · 03.11.2026'
    old=path.read_text(encoding='utf-8')
    if old.startswith(marker):raise RuntimeError('Дополнение уже записано: '+str(path))
    write(path,(marker+' · '+STAMP+'\n'+text+'\n\n--- Сохранённая предыдущая запись; её статусы исторические ---\n\n'+old).encode('utf-8'))


def main():
    expected={'fresh/night-protocol-20261103-055307.json':63,'fresh/night-center-protocol-20261103-060039.json':38,
        'fresh/night-app-protocol-20261103-060058.json':36,'fresh/network-acceptance-20261103-055806.json':200,
        'fresh/key-rotation-20261103-060104.json':25,'fresh/reader-network-20261103-060126.json':12,
        'fresh/admin-network-20261103-060232.json':16,'fresh/role-revoke-20261103-060237.json':18,
        'fresh/resilience-outage-20261103-060323.json':6,'fresh/resilience-after-app-restart-20261103-060416.json':6,
        'fresh/sql-checks-f495a892.json':34,'night/sql-checks-82d1fa15.json':34,
        'upgrade/concurrency-d7a9a6da.json':22,'upgrade/last-recovery-842661a7.json':3,
        'fresh/session-races.json':6,'fresh/profile-checks.json':22}
    timings=[]
    for name,count in expected.items():
        value=read(DEST/name);rows=value if isinstance(value,list) else value['checks']
        assert len(rows)==count and all(r.get('status',r.get('result'))=='PASS' for r in rows),name
        timings += [{'check':r['check'],'elapsed_ms':r['elapsed_ms']} for r in rows if 'elapsed_ms' in r]
    for instance in ('fresh','upgrade','night'):
        assert len(read(DEST/instance/'migrations-p2.json')['migrations'])==53
    for instance in ('fresh','upgrade'):
        result=read(DEST/instance/'night-migration-after.json')
        assert result['unchanged'] and len(result['tables'])==55
    processes=read(DEST/'host-processes-final.json')
    trust=read(DEST/'trust-readonly.json')
    assert processes['own_processes_stopped'] and processes['original_docker_stopped_state_restored']
    assert not trust['temporary_certificate_present'] and trust['original_entries_preserved']
    summary={'at_moscow':STAMP,'status':'verified_local','migrations':53,'new_migration':'central.0007_strict_protocol_types',
        'checks':expected,'direct_revocation':timings,'direct_max_ms':max(r['elapsed_ms'] for r in timings),
        'data_preserved_tables_per_existing_instance':55,'existing_instances':['fresh','upgrade'],'new_instance':'night',
        'regressions':{'basework_pass':66,'security_pass':46,'security_sqlite_skip':6,'same_races_postgresql_pass':6,'rooms_pass':28,'faq_check':'PASS'},
        'browser_repeated':False,'browser_evidence':'browser/canonical.json (02.11.2026, интерфейсы не изменены)',
        'temporary_processes_stopped':True,'docker_desktop_original_state_restored':True,'trust_changed':False,
        'historical_failures_retained':True,'mandatory_p2_pending':[],'p3_started':False}
    write(DEST/'summary.json',summary)
    report=f'''П2 — дополнительная проверка и исправления · {STAMP}

Дополнение завершено локально. П3–П8 не начаты. Основание — решение владельца проекта
продолжить без его участия. Прежняя приёмка П2 и Chrome от 02.11 сохранены отдельно.
Папки прежние: basework-platform/main и basework-faq/main без HEAD/remote;
basework-rooms/basework-p1@cb43ae7e0a9f0389e4453ebcc4fe6c21ed715eef.
Снимки: before-night-2026-11-03.json и after-night-2026-11-03.json.

Что сделано
1. Воспроизведено: центральные launch/redeem/authorize принимали contract=null
   и строку "1". Сравнение SQL через <> не отклоняло NULL. Теперь HTTP требует
   целое JSON-число 1; SQL независимо проверяет тип и значение, включая отсутствие.
2. FAQ и Rooms принимали true/1.0 как версию 1 и погашали попытку. Теперь неверный
   тип отвергается до погашения; правильный повтор с тем же кодом проходит.
   Тип версии в ответе центра также проверяется; неизвестная форма даёт 503.
3. Ротация принимала null/строковый срок. null мог оставить старый ключ без
   конечного expires_at. HTTP и SQL теперь требуют целое значение от 0 до 300.
   Неверный запрос не меняет ключи, ревизию, историю, handoff или application session.
   Воспроизведение дефектной ротации было внутри принудительно отменённой транзакции.
4. Новая миграция 0007 и sql_v4.sql заменяют только четыре SQL-функции. Прежние
   миграции/SQL не переписаны, ACL/владельцы/StatementSigner/FORCE RLS сохранены.
   Readiness требует 0007. Ни одной строки данных эта миграция не меняет.

Как проверено
- Полный граф 53 миграции (46 П1 + 7 central) на новом физическом night; отдельные
  том/сеть/секреты/marker. На fresh и upgrade переход 52→53: побайтовые сверки
  представления строк всех 55 таблиц до/после совпали. Upgrade ранее воспроизвёл П1
  и синтетический перенос; прежние 55 проверок переноса остаются действующими.
- 63 новых проверки настоящего middleware/API и прямого SQL ограниченной ролью:
  неверные типы, отсутствие полей, неизменность данных, корректный v1, пределы
  ротации 0/1/300, отказ -1/301. Проверки SQL обходят HTTP-валидацию, но используют
  штатный StatementSigner. Это не измерение TLS — TLS проверен отдельно ниже.
- Настоящий HTTPS с проверкой сертификата/имени: 38 проверок центра и 36 обоих
  приложений. Отдельно повторены 200 сквозных сетевых проверок, 25 ротации,
  16 границ администратора, 12 читателя и старых маршрутов, 18 отзыва определения роли.
- 6 проверок физической остановки центра и 6 после реального рестарта обоих app:
  503 без данных; старый допуск не оживает до его естественного истечения; новая
  сессия и внутренний ID сохраняются. Во всех протоколах настоящий центр.
- 34 SQL/RLS/ACL проверки выполнены отдельно на fresh и новом night ролью
  mw_beta_web, без владения/BYPASSRLS/superuser. 22 профиля отклонены до сети.
- 22 конкурентных сценария прав и 3 защиты последнего главного прошли на upgrade.
  Регрессии: BaseWork 66 PASS, account_security 46 PASS + 6 SQLite SKIP; те же
  шесть сценариев отдельно PASS на PostgreSQL (механика migrator, не доказательство
  RLS). Rooms 28 PASS, FAQ формат/изоляция/compile PASS. Собственный запуск app
  выполнялся через independent.py с запретом чтения соседних проектов.
- 22 новых замера отзыва: максимум {summary['direct_max_ms']} мс от начала запрещающего
  запроса. Длительные read/write проверены отдельно, запрещённые записи отсутствуют.
  Прежние 11 Chrome-измерений (максимум 5200 мс) относятся к 02.11; ночью браузер
  не повторялся. UI/сборка frontend не менялись, их прежние доказательства сохранены.
- Отдельная остановка FAQ сохраняла работу Rooms/центра; остановка Rooms — центра.
  Затем все свои контейнеры остановлены, порты 18812/13/14/15/16/20/30 закрыты.
  Docker Desktop до продолжения был выключен; запущен штатно и снова выключен
  после проверки отсутствия активных контейнеров. Тома/SQLite/журналы сохранены.
  Сертификат отсутствует в Windows Root, все исходные записи сохранены; нового
  доверия, изменения политики Windows и отключения проверки TLS не было.

Неудачные и неполные прогоны
- До исправления: 8 FAIL из 25 центральных случаев; 8 FAIL из 32 случаев app.
  Исходные JSON сохранены, не переписаны успешными. Финальные наборы 63/38/36 PASS.
- Первый расширенный SQL-сценарий остановился на защите StatementSigner: harness
  вызывал его вне transaction.atomic. Исправлен только harness. Следующий остановился
  после 57 PASS из-за неверного имени поля id вместо credential_id в проверке;
  это неполный прогон. После исправления полный набор 63 PASS.
- Первый новый HTTPS-прогон не вошёл: пять разрешённых входов исчерпали штатное
  окно синтетического p2-employee. Проверен счётчик (6, осталось 179 секунд);
  защита не выключалась, окно не сбрасывалось. После естественного ожидания PASS.
- Шесть SQLite SKIP не скрываются; PostgreSQL-покрытие перечислено выше.

Что не сделано и почему
Новый Chrome-прогон не выполнялся: UI не менялся, доверие уже удалено, разрешения
на повторное добавление нет. Сохранены канонические tabId/URL/22 снимка прежней
приёмки. Сборка frontend не повторялась при отсутствии изменений frontend.
П3–П8, рабочие данные/аккаунты/права, серверы/production, зависимости/образы,
commit/push/remote и постоянная память не затрагивались. Обязательных незакрытых
локальных критериев П2 после итоговых проверок нет.

Найденное вне scope
Gunicorn 26 сообщает об отказе вспомогательного control socket в /home/app.
Это наблюдалось до новой миграции и после старта; HTTPS, readiness, graceful stop
и все сетевые проверки работают. Настройки стороннего control server не менялись.

Риски и следующий шаг
Результат локальный и синтетический, не серверная/рабочая приёмка. TLS leaf
истекает 03.11.2026 21:56 МСК, Windows ему не доверяет. Новый Chrome требует
отдельного разрешения на точный действующий сертификат. Новый запуск сохраняет
все назначения/аудит; запрещены reset/clean, downgrade и старый dump поверх данных.
П3 возможен только по новому поручению: host/маршруты/черновики, без переноса
предметного FAQ/Rooms в сборку платформы. П4/П5 остаются отдельными этапами.

Доказательства
night-2026-11-03/summary.json, test-summary.json, fresh/, upgrade/, night/;
night-2026-11-03/preservation.json, repository-audit.json, new-migration.json;
night-2026-11-03/processes-*.json, host-processes-final.json, trust-readonly.json.
Существующие Проверка.txt, browser/canonical.json и П1 сохранены как история.
'''
    write(EVIDENCE/'Дополнительная проверка 03.11.2026.txt',report.encode('utf-8'))
    headline='П2 остаётся проверенным локально. Найдены и исправлены неверные типы версии\nпротокола и срока ротации ключей; добавлена миграция 0007 (всего 53).\n63 API/SQL + 74 HTTPS новых проверок PASS; повторные 200 HTTPS, 25 rotation,\n34 runtime SQL на двух средах, гонки и регрессии PASS. Прежний Chrome сохранён.\nНочной максимум отзыва 2516,73 мс; свои процессы/Docker Desktop остановлены,\nWindows-доверие не менялось. П3–П8 не начаты. Подробности: '
    link='[Дополнительная проверка](<artifacts/П2-2026-11-02/Дополнительная проверка 03.11.2026.txt>).'
    prepend(DOCUMENTS/'BaseWork/README.md',headline+link)
    for name in PROJECTS:
        prepend(DOCUMENTS/name/'README.md',headline+'[Протокол](<docs/artifacts/П2-2026-11-02/Дополнительная проверка 03.11.2026.txt>).\nRuntime П2 уже подготовлен; не повторять prepare/seed поверх данных.')
        details=('backend/central/views.py, services.py, health.py, новая 0007/sql_v4.sql; p2_local.py, config/p2_settings.py и tools/p2_*.'
                 if name=='basework-platform' else 'trust_v1.py: точные JSON-типы версии запроса/ответа; предметный код не менялся.')
        prepend(DOCUMENTS/name/'CHANGELOG.md','Причина: дополнительные воспроизводимые проверки П2 по поручению продолжать автономно.\nФайлы: '+details+' README/CHANGELOG.\nПроверка: '+headline.split('Подробности: ')[0]+'\nПротокол: docs/artifacts/П2-2026-11-02/Дополнительная проверка 03.11.2026.txt.\nОткат: .change-backups/2026-11-03-p2-*; только совместимая адресная правка\nпосле сравнения с after-night-2026-11-03.json. Сохранять текущие права/Audit/БД;\nне возвращать дефектные проверки или удалять миграцию/данные.')
    prepend(DOCUMENTS/'BaseWork/Промпт продолжения.txt',headline.split('Подробности: ')[0]+'''\nСначала прочитать Дополнительная проверка 03.11.2026.txt и night-2026-11-03/summary.json.
Новый актуальный снимок after-night-2026-11-03.json; предыдущие доказательства сохранены.
fresh/upgrade/night: 53 миграции; clean сохранён как прежний граф 52. П1 не трогать.
night — новый отдельный PostgreSQL, web-порт 18816 только зарезервирован, не запускался.
Точные команды дополнены в Запуск и возврат.txt. Сертификат больше не доверенный.
Все прежние ограничения серверов/данных/установок/commit/push/памяти действуют.''')
    docs=DOCUMENTS/'BaseWork/docs/Независимые-проекты-2026-11-02'
    prepend(docs/'Ход работ.txt',headline.split('Подробности: ')[0]+'\nПротокол: artifacts/П2-2026-11-02/Дополнительная проверка 03.11.2026.txt.\nИсходные дефекты, неполные тесты и throttle названы прямо; новой UI/Chrome-приёмки нет.')
    prepend(docs/'Матрица приёмки.txt','Только дополнение П2/Л/ПГ/API: ДОСТ-01/02/06/07/08/09 и ПРАВА-03/05/06/09\nподтверждены дополнительными отрицательными типами, реальным HTTPS, отзывом,\nконкуренцией и SQL runtime. Проверки Chrome остаются от 02.11, не выдаются за новые.\nПРАВА-07/08 — повтор прямых запретов API в границе П2. П4/П5/П6/П7/П8 не закрыты.\nГраф 53; новый night и переход fresh/upgrade с сохранностью 55 таблиц.\nПодробности и FAIL/SKIP: artifacts/П2-2026-11-02/Дополнительная проверка 03.11.2026.txt.')
    prepend(EVIDENCE/'Проверка.txt','Актуальный дополнительный результат: Дополнительная проверка 03.11.2026.txt.\nНовая миграция 0007, граф 53. Все итоговые дополнительные проверки прошли;\nпроцессы остановлены, старые миграции/данные сохранены. Ниже исходная приёмка 02.11.')
    prepend(EVIDENCE/'Контракты и совместимость.txt','Уточнение strict v1: contract/v — целое JSON-число 1. null, строка, bool,\nдробная форма и отсутствие поля отклоняются. На HTTP invalid_request/400;\nSQL независимо отклоняет неверные значения. Ответ центра проверяется app.\noverlap_seconds — целое 0..300; null/строка/дробь/выход за диапазон не меняют\nключи или аудит. Неверный тип не погашает handoff/попытку. Корректный v1 совместим.\n0007/sql_v4.sql добавлены без переписывания 0001–0006; readiness требует 0007.\nНовые SHA: night-2026-11-03/new-migration.json.')
    prepend(EVIDENCE/'Карта зависимостей.txt','Дополнительных зависимостей нет. Изменены только проверки протокола/ротации\nв central и собственном trust_v1.py каждого app, тестовые инструменты и документы.\nДля нового полного графа добавлен точный локальный instance night/порт 18816\n(зарезервирован, web не запускался). Предметные UI/frontend и соседние проекты\nне менялись; SQL-история сохраняется. Карта правок: night-2026-11-03/preservation.json.')
    prepend(EVIDENCE/'Запуск и возврат.txt','Теперь fresh/upgrade/night имеют 53 миграции; clean сохраняет исторические 52.\nnight: basework-platform/runtime/p2/night, Docker project/cluster\nbasework-p2-20261102-night, volume basework-p2-20261102-night_pgdata;\nPostgreSQL postgres:5432/mw_beta, отдельные migrator/web; web 127.0.0.1:18816\nне запускался. Новая среда уже подготовлена, prepare/bootstrap не повторять.\nDocker Desktop сейчас выключен, как перед продолжением. Для повторного запуска\nсначала штатно запустить существующий Docker Desktop, без загрузки образов.\nДополнительные команды из platform (после запуска своих backend):\n  python p2_local.py worker -m tools.p2_protocol_edges\n  python backend/tools/p2_protocol_center_network.py\n  python backend/tools/p2_protocol_network.py\n  python p2_local.py up --instance night\n  python p2_local.py worker --instance night -m tools.p2_sql_checks\n  python p2_local.py stop --instance night\nНе запускать параллельно наборы, меняющие общий реестр/ключи/права; учитывать\nштатные лимиты входа. Не обнулять throttle/TOTP ради повторов. Новые секреты\nслужебной ротации сохранены только в своих runtime; прежние ключи — key-history.\nОбычный возврат не снимает 0007 и не возвращает прежние проверки типов.\nПодтверждение остановки: night-2026-11-03/host-processes-final.json;\ntrust-readonly.json подтверждает отсутствие сертификата без нового изменения Root.')
    previous=read(EVIDENCE/'Итог.json')
    write(DEST/'previous-summary.json',previous)
    current={**previous,'at_moscow':STAMP,'migrations':53,'new_migrations':7,
             'direct_revocation_max_ms':summary['direct_max_ms'],'additional_verification':'night-2026-11-03/summary.json',
             'previous_verification':'night-2026-11-03/previous-summary.json','browser_last_verified':'02.11.2026',
             'docker_desktop_original_state_restored':True}
    write(EVIDENCE/'Итог.json',current)
    print('Документы П2 дополнены; предыдущие записи сохранены')


if __name__=='__main__':main()
