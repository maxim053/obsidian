@echo off
chcp 65001 >nul
rem Запуск на складском ноутбуке. Это план Б: обычно смена работает с сервера,
rem https://potok.example.com (deploy/Caddyfile), а ноутбук поднимают, когда его нет.
rem С cert/ сервер слушает всю локальную сеть, телефон открывает https://<IP-ноутбука>:8443
rem и принимает предупреждение о сертификате. Без cert/ — только localhost, телефон не увидит
rem ни приложения, ни камеры. IP смотреть ipconfig; сменился — перевыпустить сертификат
rem (команда openssl в README.md). Порт открывается правилом файрвола
rem «fbs-app 8443».
rem Туннель Cloudflare отсюда убран: argotunnel.com на российских сетях не резолвится,
rem туннель не поднимается вовсе (проверено 09.08.2026), а строка вела на http, хотя
rem сервер с сертификатом говорит https.
rem Для боевой смены: set WB_WRITE=1 && start.bat
set TZ=Europe/Moscow
node --env-file=.env server.mjs
