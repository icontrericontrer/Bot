/**
 * Cotizador RLA SAV → Google Drive
 *
 * Mantiene la hoja de cálculo "Cotizaciones RLA SAV" (carpeta "Cotizaciones" de tu Google Drive)
 * con todas las cotizaciones, proveedores invitados, respuestas y proveedores de la app.
 *
 * Instalación (una sola vez; detalle en el README, sección "Excel en Google Drive"):
 *  1. Pega este código en https://script.google.com (Proyecto nuevo).
 *  2. Completa APP_URL (la dirección de la app en Render) y TOKEN (una clave larga inventada,
 *     la misma que pondrás en DRIVE_WEBHOOK_TOKEN en Render). Guarda.
 *  3. Elige la función "instalar" y pulsa Ejecutar (acepta los permisos).
 * Listo: cada 5 minutos el script le pide los datos a la app y actualiza la hoja.
 * No hace falta "Implementar" nada.
 */
const APP_URL = 'https://TU-APP.onrender.com';
const TOKEN = 'CAMBIA-ESTA-CLAVE';
const MINUTOS = 5;

// Ejecutar UNA vez: crea el activador automático y hace la primera actualización.
function instalar() {
  checkConfig();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sincronizar') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('sincronizar').timeBased().everyMinutes(MINUTOS).create();
  PropertiesService.getScriptProperties().deleteProperty('HASH');
  sincronizar();
  Logger.log('Instalado. La hoja se actualizará cada ' + MINUTOS + ' minutos.');
}

// La ejecuta el activador. También puedes ejecutarla a mano para actualizar al tiro.
function sincronizar() {
  checkConfig();
  const props = PropertiesService.getScriptProperties();
  const base = APP_URL.replace(/\/+$/, '');
  const url = base + '/drive-export?token=' + encodeURIComponent(TOKEN) + '&since=' + encodeURIComponent(props.getProperty('HASH') || '');
  const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
  const code = r.getResponseCode();
  let data;
  try { data = JSON.parse(r.getContentText()); } catch (_) {
    throw new Error('La app respondió algo inesperado (HTTP ' + code + '). Revisa APP_URL: ' + base);
  }
  if (!data.ok) throw new Error('La app respondió: ' + (data.error || 'error') + ' (HTTP ' + code + ')');
  if (data.unchanged) { Logger.log('Sin cambios'); return; }

  let sheetUrl = '';
  try {
    const ss = writeAll(data);
    sheetUrl = ss.getUrl();
    props.setProperty('HASH', data.hash);
    ack({ hash: data.hash, url: sheetUrl });
    Logger.log('Actualizado: ' + sheetUrl);
  } catch (err) {
    ack({ error: String(err && err.message || err) });
    throw err;
  }
}

function ack(body) {
  body.token = TOKEN;
  UrlFetchApp.fetch(APP_URL.replace(/\/+$/, '') + '/drive-export/ack', {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(body), muteHttpExceptions: true,
  });
}

function checkConfig() {
  if (!TOKEN || TOKEN === 'CAMBIA-ESTA-CLAVE') throw new Error('Falta poner tu clave en TOKEN (línea 16).');
  if (!APP_URL || APP_URL.indexOf('TU-APP') >= 0) throw new Error('Falta poner la dirección de la app en APP_URL (línea 15).');
}

// (Opcional, modo antiguo) La app también puede enviar los datos si este script se implementa como aplicación web.
function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    if (!TOKEN || TOKEN === 'CAMBIA-ESTA-CLAVE' || data.token !== TOKEN) return reply({ ok: false, error: 'Clave (token) incorrecta' });
    return reply({ ok: true, url: writeAll(data).getUrl() });
  } catch (err) {
    return reply({ ok: false, error: String(err && err.message || err) });
  }
}

function writeAll(data) {
  const ss = getSpreadsheet(data.folder || 'Cotizaciones', data.file || 'Cotizaciones RLA SAV');
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    Object.keys(data.sheets).forEach(function (name) { writeSheet(ss, name, data.sheets[name]); });
    const first = ss.getSheets()[0];
    if ((first.getName() === 'Hoja 1' || first.getName() === 'Sheet1') && ss.getSheets().length > 1) ss.deleteSheet(first);
    ss.setSpreadsheetTimeZone('America/Santiago');
    writeInfo(ss, data.updated);
  } finally {
    lock.releaseLock();
  }
  return ss;
}

function getSpreadsheet(folderName, fileName) {
  const props = PropertiesService.getScriptProperties();
  const savedId = props.getProperty('SHEET_ID');
  if (savedId) {
    try { if (!DriveApp.getFileById(savedId).isTrashed()) return SpreadsheetApp.openById(savedId); } catch (_) {}
  }
  const folders = DriveApp.getFoldersByName(folderName);
  const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(folderName);
  const files = folder.getFilesByName(fileName);
  let ss;
  if (files.hasNext()) {
    ss = SpreadsheetApp.openById(files.next().getId());
  } else {
    ss = SpreadsheetApp.create(fileName);
    DriveApp.getFileById(ss.getId()).moveTo(folder);
  }
  props.setProperty('SHEET_ID', ss.getId());
  return ss;
}

function writeSheet(ss, name, rows) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getFilter()) sh.getFilter().remove();
  sh.clearContents();
  if (!rows || !rows.length) return;
  const width = rows[0].length;
  const values = rows.map(function (r) { const x = r.slice(0, width); while (x.length < width) x.push(''); return x; });
  if (sh.getMaxColumns() < width) sh.insertColumnsAfter(sh.getMaxColumns(), width - sh.getMaxColumns());
  if (sh.getMaxRows() < values.length) sh.insertRowsAfter(sh.getMaxRows(), values.length - sh.getMaxRows());
  sh.getRange(1, 1, values.length, width).setNumberFormat('@').setValues(values);
  sh.getRange(1, 1, 1, width).setFontWeight('bold').setBackground('#0b0b0c').setFontColor('#ffffff');
  sh.setFrozenRows(1);
  if (values.length > 1) sh.getRange(1, 1, values.length, width).createFilter();
}

function writeInfo(ss, updated) {
  let sh = ss.getSheetByName('Info');
  if (!sh) sh = ss.insertSheet('Info');
  sh.clearContents();
  sh.getRange(1, 1, 3, 2).setValues([
    ['Cotizador RLA SAV', ''],
    ['Última actualización', updated || new Date().toString()],
    ['Nota', 'Esta hoja la actualiza la app automáticamente. Los cambios hechos aquí se sobrescriben.'],
  ]);
  sh.getRange(1, 1).setFontWeight('bold').setFontColor('#e30613');
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
