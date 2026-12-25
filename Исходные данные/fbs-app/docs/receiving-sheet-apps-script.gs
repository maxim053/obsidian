/**
 * Google Apps Script Web App для приложения fbs-app («Поток» — раздел «Приёмка»).
 * Обновляет в листе «ДЛЯ СКЛАДА приоритет разбора» ровно три столбца нужной строки:
 *   V (22) — Статус разбора («Приступили к разбору» / «Часть разобрана» / «Полностью разобрано»)
 *   W (23) — КОЛИЧЕСТВО РАЗОБРАННЫХ МЕСТ (+1 за разобранный тюк)
 *   X (24) — ФИ сотрудника разбора (например «Мария Н(1)» → «Мария Н(2)», сохраняя коллег)
 *
 * Формулы, цвета, ширины и выпадающие списки (Data Validation) не затрагиваются.
 *
 * === НАСТРОЙКА (2 минуты) ===
 * 1. Открой таблицу «Приоритет разбора» → верхнее меню «Расширения» → «Apps Script».
 * 2. Замени содержимое редактора этим файлом и сохрани (Ctrl+S).
 * 3. В левом меню выбери «Настройки проекта» (шестерёнка) → «Свойства скрипта» → «Добавить свойство скрипта»:
 *      Свойство: RECEIVING_WEBHOOK_TOKEN
 *      Значение: <придумай длинную случайную строку, например 32 символа>
 * 4. Справа вверху «Начать развертывание» → «Новое развертывание» → Тип: «Веб-приложение»:
 *      - Запуск от имени: «От моего имени» (владелец/редактор таблицы)
 *      - У кого есть доступ: «Все» (защита идёт по секретному RECEIVING_WEBHOOK_TOKEN)
 *    Подтверди разрешения Google и скопируй URL вида https://script.google.com/macros/s/.../exec
 * 5. Пропиши в .env сервера fbs-app (и перезапусти приложение):
 *      RECEIVING_SHEET_WEBHOOK_URL=https://script.google.com/macros/s/.../exec
 *      RECEIVING_SHEET_WEBHOOK_TOKEN=<тот же секрет>
 */

var SHEET_GID = 0;
var SHEET_NAME_FALLBACK = 'ДЛЯ СКЛАДА приоритет разбора';
var HEADER_ROW = 2;

var STATUS_STARTED = 'Приступили к разбору';
var STATUS_PARTIAL = 'Часть разобрана';
var STATUS_DONE = 'Полностью разобрано';

function jsonReply_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getTargetSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheets = ss.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    if (sheets[i].getSheetId() === SHEET_GID) return sheets[i];
  }
  return ss.getSheetByName(SHEET_NAME_FALLBACK) || sheets[0];
}

function findColumnIndexes_(sheet) {
  var lastCol = Math.max(sheet.getLastColumn(), 26);
  var headers = sheet.getRange(HEADER_ROW, 1, 1, lastCol).getValues()[0];
  var norm = function (v) { return String(v || '').trim().toLowerCase().replace(/\s+/g, ' '); };
  var find = function (re, fallback1Based) {
    for (var i = 0; i < headers.length; i++) {
      if (re.test(norm(headers[i]))) return i + 1;
    }
    return fallback1Based;
  };
  return {
    waybill: find(/номер накладной/, 6),             // F
    total: find(/сколько мест/, 7),                  // G
    status: find(/статус разбора/, 22),              // V
    done: find(/количество разобранных мест/, 23),   // W
    workers: find(/фи сотрудника/, 24),              // X
  };
}

function escapeRegExp_(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function shortWorkerName_(fullName) {
  var clean = String(fullName || '').trim().replace(/\s+/g, ' ');
  if (!clean || /^без\s+имени$/i.test(clean)) return '';
  var parts = clean.split(' ');
  if (parts.length === 1) return parts[0].replace(/\.+$/, '');
  var initial = parts[1].replace(/[^A-Za-zА-Яа-яЁё]/g, '').slice(0, 1).toUpperCase();
  return initial ? (parts[0] + ' ' + initial) : parts[0];
}

function mergeWorkerCount_(existing, workerName, delta) {
  var base = String(existing || '').trim();
  var label = shortWorkerName_(workerName);
  var inc = Math.max(1, Math.round(Number(delta) || 1));
  if (!label) return base;
  var pattern = '(^|[\\s,;/\\)])(' + escapeRegExp_(label).replace(/\s+/g, '\\s+') + '\\.?)\\s*\\((\\d+)\\)';
  var re = new RegExp(pattern, 'i');
  if (re.test(base)) {
    return base.replace(re, function (_, sep, matchedLabel, cnt) {
      return sep + matchedLabel.replace(/\.$/, '') + '(' + (Number(cnt) + inc) + ')';
    });
  }
  return base ? (base + ' ' + label + '(' + inc + ')') : (label + '(' + inc + ')');
}

function findWaybillRow_(sheet, colWaybill, waybill, hintRowNum) {
  var lastRow = sheet.getLastRow();
  if (lastRow <= HEADER_ROW) return 0;
  var target = String(waybill || '').trim();
  if (!target) return 0;

  // Сначала проверяем подсказанную строку (защита для редких повторяющихся номеров накладных).
  var hint = Number(hintRowNum) || 0;
  if (hint > HEADER_ROW && hint <= lastRow) {
    var hintVal = String(sheet.getRange(hint, colWaybill).getValue() || '').trim();
    if (hintVal === target) return hint;
  }

  // Иначе ищем снизу вверх (самые свежие поставки всегда внизу таблицы).
  var values = sheet.getRange(HEADER_ROW + 1, colWaybill, lastRow - HEADER_ROW, 1).getValues();
  for (var i = values.length - 1; i >= 0; i--) {
    if (String(values[i][0] || '').trim() === target) {
      return HEADER_ROW + 1 + i;
    }
  }
  return 0;
}

function doPost(e) {
  var lock = LockService.getDocumentLock();
  try {
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var req = JSON.parse(raw);

    var expectedToken = PropertiesService.getScriptProperties().getProperty('RECEIVING_WEBHOOK_TOKEN') || '';
    if (!expectedToken || String(req.token || '') !== expectedToken) {
      return jsonReply_({ ok: false, error: 'Неверный секретный токен вебхука' });
    }

    var action = String(req.action || 'place');
    var waybill = String(req.waybill || '').trim();
    if (!waybill) return jsonReply_({ ok: false, error: 'Не передан номер накладной' });

    if (!lock.tryLock(15000)) {
      return jsonReply_({ ok: false, error: 'Таблица занята другим обновлением, повтори через пару секунд' });
    }

    var cache = CacheService.getDocumentCache();
    var reqId = String(req.requestId || '').trim();
    if (reqId) {
      var cached = cache.get('rc_' + reqId);
      if (cached) {
        var prev = JSON.parse(cached);
        prev.duplicate = true;
        return jsonReply_(prev);
      }
    }

    var sheet = getTargetSheet_();
    var cols = findColumnIndexes_(sheet);
    var rowNum = findWaybillRow_(sheet, cols.waybill, waybill, req.rowNum);
    if (!rowNum) {
      return jsonReply_({ ok: false, error: 'Накладная ' + waybill + ' не найдена в листе «' + sheet.getName() + '»' });
    }

    var placesTotal = parseInt(sheet.getRange(rowNum, cols.total).getValue(), 10) || 0;
    var curDone = parseInt(sheet.getRange(rowNum, cols.done).getValue(), 10) || 0;
    var curStatus = String(sheet.getRange(rowNum, cols.status).getValue() || '').trim();
    var curWorkers = String(sheet.getRange(rowNum, cols.workers).getValue() || '').trim();

    var nextDone = curDone;
    var nextStatus = curStatus;
    var nextWorkers = curWorkers;

    if (action === 'start') {
      // Если 0 разобрано и статус ещё пустой — фиксируем «Приступили к разбору».
      if (curDone === 0 && !curStatus) {
        nextStatus = STATUS_STARTED;
        sheet.getRange(rowNum, cols.status).setValue(nextStatus);
        SpreadsheetApp.flush();
      }
    } else if (action === 'place') {
      var delta = Math.max(1, Math.min(20, parseInt(req.delta, 10) || 1));
      nextDone = curDone + delta;
      nextStatus = (placesTotal > 0 && nextDone >= placesTotal) ? STATUS_DONE : STATUS_PARTIAL;
      nextWorkers = mergeWorkerCount_(curWorkers, req.worker, delta);

      sheet.getRange(rowNum, cols.status).setValue(nextStatus);
      sheet.getRange(rowNum, cols.done).setValue(nextDone);
      if (nextWorkers !== curWorkers) {
        sheet.getRange(rowNum, cols.workers).setValue(nextWorkers);
      }
      SpreadsheetApp.flush();
    } else {
      return jsonReply_({ ok: false, error: 'Неизвестное действие: ' + action });
    }

    var reply = {
      ok: true,
      rowNum: rowNum,
      waybill: waybill,
      placesTotal: placesTotal,
      placesDone: nextDone,
      status: nextStatus,
      workers: nextWorkers,
    };
    if (reqId) cache.put('rc_' + reqId, JSON.stringify(reply), 600);
    return jsonReply_(reply);
  } catch (err) {
    return jsonReply_({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    try { lock.releaseLock(); } catch (ignore) {}
  }
}
