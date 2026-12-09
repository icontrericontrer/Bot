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

// Two ways to connect:
//  - 'pull' (recommended): only DRIVE_WEBHOOK_TOKEN is set. The Apps Script runs on a timer in the user's
//    account and fetches GET /drive-export?token=… — works even when Google Workspace blocks public web apps.
//  - 'push': DRIVE_WEBHOOK_URL is also set. The app POSTs to the Apps Script web app after each change.
const driveToken = () => process.env.DRIVE_WEBHOOK_TOKEN || '';
const driveMode = () => (!driveToken() ? null : process.env.DRIVE_WEBHOOK_URL ? 'push' : 'pull');
const driveConfigured = () => driveMode() === 'push';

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
     , cu.name AS created_by_name, xu.name AS closed_by_name
     FROM quotes q LEFT JOIN suppliers s ON s.id = q.awarded_supplier_id
     LEFT JOIN users cu ON cu.id = q.created_by LEFT JOIN users xu ON xu.id = q.closed_by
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
      ['Código', 'N° OT', 'Estado', 'Enviada', 'Evento', 'Dirección', 'Equipos', 'Montaje', 'Inicio del evento', 'Término del evento',
        'Logística', 'Proveedores invitados', 'Respondieron', 'Adjudicada a', 'Precio adjudicado', 'Cerrada', 'Observaciones',
        'Creada por', 'Cerrada por'],
      ...quotes.map((q) => [
        q.code, q.ot_number || '', STATUS[q.status] || q.status, fmtUtc(q.created_at), q.event_name || '', q.address || '', items(q.items),
        fmtLocal(q.entry_at), fmtLocal(q.start_at) || q.needed_date || '', fmtLocal(q.end_at) || fmtLocal(q.exit_at),
        [q.logistics_delivery && 'Ida', q.logistics_pickup && 'Vuelta'].filter(Boolean).join(' + ') || 'No',
        q.invited, q.responded, q.awarded_company || '', q.awarded_price || '', fmtUtc(q.closed_at), q.notes || '',
        q.created_by_name || '', q.closed_by_name || '',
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
        fmtUtc(r.received_at), r.direction === 'saliente' ? 'Nuestra respuesta' : STATUS[r.state] || r.state || '', r.code || '', r.company || '', r.from_addr || '', r.subject || '',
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
    const hash = hashOf(sheets);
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

const hashOf = (sheets) => crypto.createHash('sha1').update(JSON.stringify(sheets)).digest('hex');

function tokenOk(given) {
  const t = driveToken();
  if (!t || !given) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(t).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Pull mode: data requested by the Apps Script. `since` = hash it already wrote. */
function exportFor(since) {
  const sheets = snapshot();
  const hash = hashOf(sheets);
  const base = { ok: true, hash, folder: process.env.DRIVE_FOLDER || 'Cotizaciones', file: process.env.DRIVE_FILE || 'Cotizaciones RLA SAV' };
  const force = getSetting('drive_force') === '1';
  setSetting('drive_pull', new Date().toISOString());
  if (since && since === hash && !force) return { ...base, unchanged: true };
  if (force) setSetting('drive_force', '');
  return { ...base, sheets, updated: fmtUtc(new Date().toISOString()) };
}

/** Pull mode: the script confirms it wrote the sheet (or reports an error). */
function ack({ hash, url, error }) {
  const prev = lastSync();
  if (error) {
    setSetting('drive_last', JSON.stringify({ at: new Date().toISOString(), ok: false, error: String(error).slice(0, 300), url: url || prev.url || '', mode: 'pull' }));
    require('./alerts').alert('drive', 'No se pudo actualizar el Excel en Google Drive', String(error), { level: 'warning', throttleMinutes: 360 }).catch(() => {});
    return;
  }
  if (hash) setSetting('drive_hash', hash);
  setSetting('drive_last', JSON.stringify({ at: new Date().toISOString(), ok: true, url: url || prev.url || '', mode: 'pull' }));
}

/** Pull mode: someone called /drive-export with a wrong token (usually TOKEN in the script ≠ DRIVE_WEBHOOK_TOKEN). */
function badToken() {
  setSetting('drive_bad_token', new Date().toISOString());
}
/** Next pull rewrites the whole sheet even if nothing changed (e.g. the sheet was deleted or edited by hand). */
function forceRewrite() {
  setSetting('drive_force', '1');
}
/** What the app knows about the Google script, for the diagnosis shown in the app. */
function status() {
  return {
    configured: !!driveMode(),
    mode: driveMode(),
    last: lastSync(),
    lastPull: getSetting('drive_pull') || null,
    badTokenAt: getSetting('drive_bad_token') || null,
    forcePending: getSetting('drive_force') === '1',
  };
}

function lastSync() {
  try { return JSON.parse(getSetting('drive_last') || '{}'); } catch (_) { return {}; }
}

/** Also sync periodically, to catch changes from the mailbox reader. */
function startSync() {
  if (driveMode() === 'pull') {
    // warn the admin if the script stopped asking for data
    setInterval(() => {
      // the script asks every few minutes even when nothing changed (it only confirms when it writes)
      const pulled = getSetting('drive_pull') || lastSync().at;
      const at = pulled ? new Date(pulled).getTime() : 0;
      if (at && Date.now() - at > 60 * 60000) {
        require('./alerts').alert('drive-stale', 'El Excel de Google Drive no se actualiza hace más de 1 hora',
          'El script de Google no ha pedido datos. Revisa en script.google.com → Activadores que exista el activador de "sincronizar".',
          { level: 'warning', throttleMinutes: 720 }).catch(() => {});
      }
    }, 15 * 60000).unref?.();
    console.log('Google Drive: el script de Google pide los datos periódicamente (modo pull)');
    return;
  }
  if (!driveConfigured()) return;
  const minutes = Number(process.env.DRIVE_SYNC_MINUTES || 5);
  setTimeout(() => syncNow().catch(() => {}), 20000).unref?.();
  setInterval(() => syncNow().catch(() => {}), minutes * 60000).unref?.();
  console.log(`Google Drive: Excel "Cotizaciones" se actualiza con cada cambio (y cada ${minutes} min)`);
}

module.exports = { snapshot, syncNow, scheduleSync, startSync, lastSync, driveConfigured, driveMode, tokenOk, exportFor, ack, badToken, forceRewrite, status };
