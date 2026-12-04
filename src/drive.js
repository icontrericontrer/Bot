/*
 * Keeps a Google Sheet ("Cotizaciones RLA SAV", inside the Drive folder "Cotizaciones") updated with
 * every quote, invited supplier, reply and supplier.
 *
 * The app does not hold Google credentials: it POSTs a snapshot of the data to a small Google Apps Script
 * web app (deploy/google-drive/Codigo.gs) that runs in the user's own Google account and writes the sheet.
 *   DRIVE_WEBHOOK_URL   = the web app URL (https://script.google.com/macros/s/…/exec)
 *   DRIVE_WEBHOOK_TOKEN = shared secret, the same value set in the script
 */
const crypto = require('node:crypto');
const { db, getSetting, setSetting } = require('./db');

const STATUS = {
  en_espera: 'En espera', adjudicada: 'Adjudicada', cancelada: 'Cancelada', enviada: 'Enviada (sin respuesta)',
  respondida: 'Respondió', ganadora: 'Ganadora', no_seleccionada: 'No seleccionada',
  asignada: 'Asignada', pendiente: 'Por revisar', descartada: 'Descartada',
};
const TZ = process.env.TZ_DISPLAY || 'America/Santiago';

const driveConfigured = () => !!(process.env.DRIVE_WEBHOOK_URL && process.env.DRIVE_WEBHOOK_TOKEN);

// SQLite 'datetime(now)' values are UTC without zone; form values (2026-12-12T09:36) are already local.
function fmtUtc(v) {
  if (!v) return '';
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : v.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return String(v);
  return d.toLocaleString('sv-SE', { timeZone: TZ }).slice(0, 16);
}
const fmtLocal = (v) => (v ? String(v).replace('T', ' ').slice(0, 16) : '');
const items = (json) => {
  try { return JSON.parse(json || '[]').map((i) => `${i.quantity} x ${i.type}${i.model ? ' ' + i.model : ''}`).join('; '); } catch (_) { return ''; }
};

function snapshot() {
  const quotes = db.prepare(
    `SELECT q.*, s.company AS awarded_company, qs.price AS awarded_price,
       (SELECT COUNT(*) FROM quote_suppliers x WHERE x.quote_id = q.id) AS invited,
       (SELECT COUNT(*) FROM quote_suppliers x WHERE x.quote_id = q.id AND (x.responded_at IS NOT NULL OR x.status = 'ganadora')) AS responded
     FROM quotes q LEFT JOIN suppliers s ON s.id = q.awarded_supplier_id
     LEFT JOIN quote_suppliers qs ON qs.quote_id = q.id AND qs.supplier_id = q.awarded_supplier_id
     ORDER BY q.id DESC`
  ).all();
  const invited = db.prepare(
    `SELECT q.code, q.event_name, s.company, s.contact, s.email, s.whatsapp, s.phone, qs.status, qs.price, qs.responded_at, qs.response_notes
     FROM quote_suppliers qs JOIN quotes q ON q.id = qs.quote_id JOIN suppliers s ON s.id = qs.supplier_id
     ORDER BY q.id DESC, s.company`
  ).all();
  const replies = db.prepare(
    `SELECT r.*, q.code, s.company FROM replies r LEFT JOIN quotes q ON q.id = r.quote_id LEFT JOIN suppliers s ON s.id = r.supplier_id
     ORDER BY r.received_at DESC`
  ).all();
  const suppliers = db.prepare(
    `SELECT s.*, COUNT(qs.quote_id) AS invited, SUM(CASE WHEN qs.status = 'ganadora' THEN 1 ELSE 0 END) AS won
     FROM suppliers s LEFT JOIN quote_suppliers qs ON qs.supplier_id = s.id GROUP BY s.id ORDER BY s.company`
  ).all();

  return {
    Cotizaciones: [
      ['Código', 'Estado', 'Enviada', 'Evento', 'Dirección', 'Equipos', 'Fecha requerida', 'Entrada / montaje', 'Salida / desmontaje',
        'Logística', 'Proveedores invitados', 'Respondieron', 'Adjudicada a', 'Precio adjudicado', 'Cerrada', 'Observaciones'],
      ...quotes.map((q) => [
        q.code, STATUS[q.status] || q.status, fmtUtc(q.created_at), q.event_name || '', q.address || '', items(q.items),
        q.needed_date || '', fmtLocal(q.entry_at), fmtLocal(q.exit_at),
        [q.logistics_delivery && 'Ida', q.logistics_pickup && 'Vuelta'].filter(Boolean).join(' + ') || 'No',
        q.invited, q.responded, q.awarded_company || '', q.awarded_price || '', fmtUtc(q.closed_at), q.notes || '',
      ]),
    ],
    'Proveedores por cotización': [
      ['Código', 'Evento', 'Proveedor', 'Contacto', 'Email', 'WhatsApp / Teléfono', 'Estado', 'Precio', 'Respondió el', 'Notas'],
      ...invited.map((r) => [
        r.code, r.event_name || '', r.company, r.contact || '', r.email || '', r.whatsapp || r.phone || '',
        STATUS[r.status] || r.status, r.price || '', fmtUtc(r.responded_at), r.response_notes || '',
      ]),
    ],
    Respuestas: [
      ['Recibido', 'Estado', 'Cotización', 'Proveedor', 'De', 'Asunto', 'Precio detectado', 'Adjuntos', 'Texto'],
      ...replies.map((r) => [
        fmtUtc(r.received_at), STATUS[r.state] || r.state || '', r.code || '', r.company || '', r.from_addr || '', r.subject || '',
        r.price_detected || '', (() => { try { return JSON.parse(r.attachments || '[]').map((a) => a.filename || a.name).join('; '); } catch (_) { return ''; } })(),
        String(r.body || '').slice(0, 2000),
      ]),
    ],
    Proveedores: [
      ['Proveedor', 'Contacto', 'Email', 'Teléfono', 'WhatsApp', 'Tipos de equipo', 'Activo', 'Cotizaciones invitado', 'Ganadas'],
      ...suppliers.map((s) => [
        s.company, s.contact || '', s.email || '', s.phone || '', s.whatsapp || '',
        (() => { try { return JSON.parse(s.equipment_types || '[]').join(', '); } catch (_) { return ''; } })(),
        s.active ? 'Sí' : 'No', s.invited || 0, s.won || 0,
      ]),
    ],
  };
}

let running = null;
let timer = null;

/** Push the snapshot to Drive. Skips when nothing changed since the last successful sync (unless force). */
async function syncNow({ force = false } = {}) {
  if (!driveConfigured()) return { ok: false, skipped: 'no configurado' };
  if (running) return running;
  running = (async () => {
    const sheets = snapshot();
    const hash = crypto.createHash('sha1').update(JSON.stringify(sheets)).digest('hex');
    if (!force && hash === getSetting('drive_hash')) return { ok: true, unchanged: true };
    try {
      const r = await fetch(process.env.DRIVE_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // avoids a CORS preflight on Apps Script
        body: JSON.stringify({ token: process.env.DRIVE_WEBHOOK_TOKEN, folder: process.env.DRIVE_FOLDER || 'Cotizaciones', file: process.env.DRIVE_FILE || 'Cotizaciones RLA SAV', sheets, updated: fmtUtc(new Date().toISOString()) }),
        redirect: 'follow',
        signal: AbortSignal.timeout(60000),
      });
      const text = await r.text();
      let data;
      try { data = JSON.parse(text); } catch (_) {
        if (r.status === 401 || r.status === 403 || /accounts\.google\.com|ServiceLogin/.test(text)) {
          throw new Error(`Google pide iniciar sesión (HTTP ${r.status}): en el script, la implementación debe tener "Quién tiene acceso: Cualquier usuario" y la URL debe terminar en /exec (no /dev). Si cambiaste el acceso, crea una nueva versión de la implementación.`);
        }
        if (r.status === 404) throw new Error('Google no encuentra el script (HTTP 404): revisa que DRIVE_WEBHOOK_URL sea la URL completa de la aplicación web, terminada en /exec.');
        throw new Error(`Respuesta inesperada de Google (HTTP ${r.status}): ${text.slice(0, 200).replace(/\s+/g, ' ')}`);
      }
      if (!data.ok) throw new Error(data.error || 'error desconocido');
      setSetting('drive_hash', hash);
      setSetting('drive_last', JSON.stringify({ at: new Date().toISOString(), ok: true, url: data.url || '' }));
      return { ok: true, url: data.url };
    } catch (e) {
      setSetting('drive_last', JSON.stringify({ at: new Date().toISOString(), ok: false, error: e.message, url: lastSync().url || '' }));
      require('./alerts').alert('drive', 'No se pudo actualizar el Excel en Google Drive', e.message, { level: 'warning', throttleMinutes: 360 }).catch(() => {});
      return { ok: false, error: e.message };
    }
  })().finally(() => { running = null; });
  return running;
}

/** Debounced sync after a change made in the app. */
function scheduleSync(delayMs = 15000) {
  if (!driveConfigured()) return;
  clearTimeout(timer);
  timer = setTimeout(() => syncNow().catch(() => {}), delayMs);
  timer.unref?.();
}

function lastSync() {
  try { return JSON.parse(getSetting('drive_last') || '{}'); } catch (_) { return {}; }
}

/** Also sync periodically, to catch changes from the mailbox reader. */
function startSync() {
  if (!driveConfigured()) return;
  const minutes = Number(process.env.DRIVE_SYNC_MINUTES || 5);
  setTimeout(() => syncNow().catch(() => {}), 20000).unref?.();
  setInterval(() => syncNow().catch(() => {}), minutes * 60000).unref?.();
  console.log(`Google Drive: Excel "Cotizaciones" se actualiza con cada cambio (y cada ${minutes} min)`);
}

module.exports = { snapshot, syncNow, scheduleSync, startSync, lastSync, driveConfigured };
