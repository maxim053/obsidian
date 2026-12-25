# Замкнутые зависимости извлечения П1

AUTH_USER_MODEL = ownership.User; app_label/UUID, форматы хешей/MFA/сессий и
все перенесённые миграции сохранены. migration-graph.json — точные рёбра полного
графа; 46 миграций применены на новом PostgreSQL 17, makemigrations --check без
изменений. Число сверять по postgresql-checks.json, не по перечню приложений.

## Ядро

- ownership.User: прежняя архивируемая UUID-модель и AbstractBaseUser.
- accounts: AccountContact, Invitation, AttemptBucket, AuthDenial; формы,
  ограничитель попыток и совместимость приглашений/парольного восстановления.
- account_security: AccountSecurity, LoginChallenge, Authenticator, TrustedDevice,
  AccountSession, RecoveryCode, RecoveryPermit, ExportPermit, SecurityEvent;
  шифрованный session_backend, TOTP, отзыв и проверка версии/парольного отпечатка.
- basework: Administrator, ApplicationAccess; прежние ограничения администрирования,
  создание пользователей, личные коды и парольный вход. Политика П2 не внедрялась.
- data_isolation: StatementSigner, ActorContext/IsolationBoundary, sql.py,
  financial_sql.py и обе миграции; SQL-подпись связана с конкретным statement,
  транзакцией, backend/database/session. Контекст от браузера не принимается.
- Django contenttypes/auth/sessions, OTP/TOTP/static, two_factor: стандартные
  миграционные зависимости установленного закреплённого набора.

## Переходные компоненты — сохраняются ради прежнего графа и ограничений

- ownership.Organization, Membership, Cabinet, LegalEntity, Brand,
  SourceConnection, CabinetLegalEntity: связи с User и охранные SQL-триггеры.
- access_control.PlatformRoleAssignment, Grant, SupportWindow, ExportBinding,
  SyntheticRecord, SyntheticFinance; models/migrations, guards/services/operator
  и финансовые SQL-функции, требуемые существующими экспортами/ограничениями.
  Платформе не добавлялись Marketplace UI, внешние источники или предметные
  HTTP-маршруты; финансовые функции не развивались. Неприменяемый код не означает
  готовую бизнес-аналитику. Разрыв этой совместимости — будущая отдельная задача.
- basework.IdentityBinding, FederatedSession, OIDCAttempt и прежний OIDC-код:
  совместимость миграций и отзыва. OIDC/Authelia в профиле П1 запрещены.
- Исторические внутренние имена БД/ролей mw_beta, mw_beta_migrator, mw_beta_web:
  неизменные SQL-контракты. Физически это новый кластер basework-p1-20261102,
  свой том и новые пароли. Старые базы/роли не подключались.

## Отделённые границы

FAQ/Rooms React-компоненты и их API-модули не включены. В basework.views/urls
нет предметных маршрутов FAQ/Rooms; внешние hooks удалены из IsolationBoundary,
сама граница транзакций, signer и ActorContext сохранены. Catalog возвращает
назначенный модуль как unavailable, не имитируя подключение. Реестр/новая модель
прав — П2; iframe-host — П3. Рабочие файлы FAQ и броней не перенесены.

Служебный журнал извлечения (`provenance.json`) исключён из обезличенного учебного архива. Все миграционные файлы и config.guard
совпадают с источником. Специальные сценарии П0 и временная Node-авторизация
не входят в новый код. Некоторые исторические тесты вне выбранного набора
не запускались; они не служат доказательством новой платформы.

## Локальный TLS и инструментальная проверка П1

basework-local и basework-local-tls — два точных локальных профиля поверх прежнего
guard. TLS использует только уже установленный cryptography, gunicorn и Node https;
нового сервиса/зависимости нет. Сертификат/key принадлежат только runtime/tls.
Vite native config loader и preserveSymlinks сохраняют путь временного диска
AppContainer; проверка realpath модулей внутри собственного frontend сохранена.
Build/test исходники и выходные SHA совпали с обычным запуском.
