/**
 * Google Apps Script Web App для раздела «Возвраты» приложения fbs-app («Поток»).
 * Сохраняет фото брака и уценки на обычный Google Диск по схеме A:
 *   <Корневая папка «Возвраты»> / ММ-ГГГГ / ГГГГ-ММ-ДД / <ШК товара> /
 *     id12_01_main_xxxxxxxx.jpg
 *     id12_02_detail_xxxxxxxx.jpg
 *     info_id12.txt
 *
 * Работает от имени личного Google-аккаунта (@gmail.com / Google One), без Service Account
 * и без истекающих OAuth refresh-токенов. Защищён секретным токеном, LockService (без дублей папок)
 * и проверкой дублей по requestId + имени/размеру файла.
 *
 * === НАСТРОЙКА (3 минуты) ===
 * 1. На Google Диске создай папку «Возвраты» и скопируй её ID из адресной строки:
 *      https://drive.google.com/drive/folders/<ВОТ_ЭТО_ID>
 * 2. Открой https://script.google.com → «Новый проект» → назови «Поток — Возвраты».
 * 3. Замени содержимое редактора этим файлом и сохрани (Ctrl+S).
 * 4. Слева «Настройки проекта» (шестерёнка) → «Свойства скрипта» → добавь два свойства:
 *      RETURNS_ROOT_FOLDER_ID  = <ID папки «Возвраты»>
 *      RETURNS_WEBHOOK_TOKEN   = <длинная случайная строка, 32+ символа>
 * 5. Справа вверху «Начать развертывание» → «Новое развертывание» → Тип: «Веб-приложение»:
 *      - Запуск от имени: «От моего имени»
 *      - У кого есть доступ: «Все» (проверка идёт по RETURNS_WEBHOOK_TOKEN)
 *    Подтверди права на Google Диск и скопируй URL вида https://script.google.com/macros/s/.../exec
 * 6. Добавь в .env (локально) или fbs-integrations.json (на сервере) и перезапусти приложение:
 *      RETURNS_DRIVE_WEBHOOK_URL=https://script.google.com/macros/s/.../exec
 *      RETURNS_DRIVE_WEBHOOK_TOKEN=<тот же секрет>
 *      RETURNS_KEEP_LOCAL_DAYS=14
 */

function jsonReply_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getFolderByIdSafe_(id) {
  if (!id) return null;
  try {
    var f = DriveApp.getFolderById(String(id));
    if (f && !f.isTrashed()) return f;
  } catch (ignore) {}
  return null;
}

function findOrCreateFolder_(parent, name, hintId) {
  var hinted = getFolderByIdSafe_(hintId);
  if (hinted) return hinted;
  var clean = String(name || '').replace(/[\/\\:*?"<>|\r\n\t]+/g, ' ').trim().slice(0, 100);
  if (!clean) clean = 'unnamed';
  var it = parent.getFoldersByName(clean);
  while (it.hasNext()) {
    var f = it.next();
    if (!f.isTrashed()) return f;
  }
  return parent.createFolder(clean);
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var req = JSON.parse(raw);

    var props = PropertiesService.getScriptProperties();
    var expectedToken = props.getProperty('RETURNS_WEBHOOK_TOKEN') || '';
    if (!expectedToken || String(req.token || '') !== expectedToken) {
      return jsonReply_({ ok: false, error: 'Неверный секретный токен вебхука' });
    }

    var rootId = props.getProperty('RETURNS_ROOT_FOLDER_ID') || '';
    var root = getFolderByIdSafe_(rootId);
    if (!root) {
      return jsonReply_({ ok: false, error: 'Не найдена корневая папка (проверь RETURNS_ROOT_FOLDER_ID)' });
    }

    var fileName = String(req.fileName || '').replace(/[\/\\:*?"<>|\r\n\t]+/g, '_').trim();
    var mimeType = String(req.mimeType || 'image/jpeg').trim();
    var dataB64 = String(req.data || '');
    if (!fileName || !dataB64) {
      return jsonReply_({ ok: false, error: 'Не переданы fileName или data' });
    }

    var cache = CacheService.getScriptCache();
    var reqId = String(req.requestId || '').trim();
    if (reqId) {
      var cached = cache.get('ret_' + reqId);
      if (cached) {
        var prev = JSON.parse(cached);
        prev.duplicate = true;
        return jsonReply_(prev);
      }
    }

    if (!lock.tryLock(25000)) {
      return jsonReply_({ ok: false, error: 'Скрипт занят другой загрузкой, повтор через пару секунд' });
    }

    // Создаём/находим цепочку папок строго под блокировкой, чтобы не плодить дубли.
    var monthFolder = findOrCreateFolder_(root, req.monthFolder, req.monthFolderId);
    var dayFolder = findOrCreateFolder_(monthFolder, req.dayFolder, req.dayFolderId);
    var cardFolder = findOrCreateFolder_(dayFolder, req.cardFolder, req.cardFolderId);

    // Антидубль после истечения CacheService (6 ч): проверяем имя и размер файла.
    var expectedSize = Number(req.size) || 0;
    var existing = cardFolder.getFilesByName(fileName);
    while (existing.hasNext()) {
      var ef = existing.next();
      if (!ef.isTrashed() && (!expectedSize || Math.abs(ef.getSize() - expectedSize) <= 16)) {
        var dupReply = {
          ok: true,
          duplicate: true,
          fileId: ef.getId(),
          fileUrl: ef.getUrl(),
          monthFolderId: monthFolder.getId(),
          dayFolderId: dayFolder.getId(),
          cardFolderId: cardFolder.getId(),
          cardFolderUrl: cardFolder.getUrl(),
        };
        if (reqId) cache.put('ret_' + reqId, JSON.stringify(dupReply), 21600);
        return jsonReply_(dupReply);
      }
    }

    var bytes = Utilities.base64Decode(dataB64);
    var blob = Utilities.newBlob(bytes, mimeType, fileName);
    var file = cardFolder.createFile(blob);

    // Первый раз для карточки создаём файл описания (info_id<N>.txt или info.txt).
    if (req.infoText) {
      var infoName = String(req.infoFileName || 'info.txt').replace(/[\/\\:*?"<>|\r\n\t]+/g, '_').trim() || 'info.txt';
      var infoIt = cardFolder.getFilesByName(infoName);
      if (!infoIt.hasNext()) {
        cardFolder.createFile(infoName, String(req.infoText), MimeType.PLAIN_TEXT);
      }
    }

    var reply = {
      ok: true,
      fileId: file.getId(),
      fileUrl: file.getUrl(),
      monthFolderId: monthFolder.getId(),
      dayFolderId: dayFolder.getId(),
      cardFolderId: cardFolder.getId(),
      cardFolderUrl: cardFolder.getUrl(),
    };
    if (reqId) cache.put('ret_' + reqId, JSON.stringify(reply), 21600);
    return jsonReply_(reply);
  } catch (err) {
    return jsonReply_({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    try { lock.releaseLock(); } catch (ignore) {}
  }
}
