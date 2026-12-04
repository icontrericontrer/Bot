/**
 * Cotizador RLA SAV → Google Drive
 *
 * Recibe los datos de la app y los escribe en la hoja de cálculo "Cotizaciones RLA SAV"
 * dentro de la carpeta "Cotizaciones" de tu Google Drive (las crea si no existen).
 *
 * Instalación (una sola vez): ver README, sección "Excel en Google Drive".
 *  1. Pega este código en https://script.google.com (Proyecto nuevo).
 *  2. Cambia TOKEN por una clave larga (la misma que pondrás en DRIVE_WEBHOOK_TOKEN en Render).
 *  3. Implementar → Nueva implementación → Aplicación web · Ejecutar como: Yo · Acceso: Cualquier usuario.
 *  4. Copia la URL de la aplicación web en DRIVE_WEBHOOK_URL en Render.
 */
const TOKEN = 'CAMBIA-ESTA-CLAVE';

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    if (!TOKEN || TOKEN === 'CAMBIA-ESTA-CLAVE' || data.token !== TOKEN) return reply({ ok: false, error: 'Clave (token) incorrecta' });
    const ss = getSpreadsheet(data.folder || 'Cotizaciones', data.file || 'Cotizaciones RLA SAV');
    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      Object.keys(data.sheets).forEach(function (name) { writeSheet(ss, name, data.sheets[name]); });
      const first = ss.getSheets()[0];
      if (first.getName() === 'Hoja 1' || first.getName() === 'Sheet1') { if (ss.getSheets().length > 1) ss.deleteSheet(first); }
      ss.setSpreadsheetTimeZone('America/Santiago');
      writeInfo(ss, data.updated);
    } finally {
      lock.releaseLock();
    }
    return reply({ ok: true, url: ss.getUrl() });
  } catch (err) {
    return reply({ ok: false, error: String(err && err.message || err) });
  }
}

// Para probar a mano desde el editor: Ejecutar → prueba
function prueba() {
  const ss = getSpreadsheet('Cotizaciones', 'Cotizaciones RLA SAV');
  Logger.log('OK: ' + ss.getUrl());
}

function getSpreadsheet(folderName, fileName) {
  const props = PropertiesService.getScriptProperties();
  const savedId = props.getProperty('SHEET_ID');
  if (savedId) {
    try { const f = DriveApp.getFileById(savedId); if (!f.isTrashed()) return SpreadsheetApp.openById(savedId); } catch (_) {}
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
  sh.clearContents();
  if (!rows || !rows.length) return;
  const width = rows[0].length;
  const values = rows.map(function (r) { const x = r.slice(0, width); while (x.length < width) x.push(''); return x; });
  if (sh.getMaxColumns() < width) sh.insertColumnsAfter(sh.getMaxColumns(), width - sh.getMaxColumns());
  sh.getRange(1, 1, values.length, width).setNumberFormat('@').setValues(values);
  sh.getRange(1, 1, 1, width).setFontWeight('bold').setBackground('#0b0b0c').setFontColor('#ffffff');
  sh.setFrozenRows(1);
  if (sh.getFilter()) sh.getFilter().remove();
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
