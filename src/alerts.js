/* Admin alerts: stored in the app and emailed to the administrator (throttled per kind). */
const { db, getSetting, setSetting } = require('./db');
const msg = require('./messaging');

db.exec(`
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'error',          -- error | warning | info
  title TEXT NOT NULL,
  details TEXT,
  emailed TEXT,                                  -- enviado | omitido | error: ...
  seen INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);

const adminEmail = () => process.env.ADMIN_EMAIL || process.env.SMTP_USER || '';
const appUrl = () => (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ICON = { error: '🔴', warning: '🟠', info: '🟢' };

let sending = false;

/**
 * Record an alert and email the admin. The same `key` is emailed at most once per `throttleMinutes`
 * (it is still stored in the app every time).
 */
async function alert(key, title, details = '', { level = 'error', throttleMinutes = 60 } = {}) {
  const recent = db
    .prepare("SELECT 1 FROM alerts WHERE key = ? AND emailed = 'enviado' AND created_at > datetime('now', ?)")
    .get(key, `-${throttleMinutes} minutes`);
  const id = Number(db.prepare('INSERT INTO alerts (key, level, title, details) VALUES (?,?,?,?)').run(key, level, title, details).lastInsertRowid);
  console.log(`[alerta] ${title}${details ? ' – ' + details.split('\n')[0] : ''}`);

  const to = adminEmail();
  let emailed = !to ? 'sin destinatario' : recent ? 'repetido' : 'omitido';
  if (!recent && to && !sending) {
    sending = true; // never alert about the alert email itself
    try {
      const url = appUrl();
      const subject = `${ICON[level] || '⚠️'} Cotizador RLA SAV: ${title}`;
      const html = `<div style="font-family:Arial,sans-serif;max-width:600px">
        <h2 style="color:${level === 'info' ? '#138a5e' : '#c2333b'};font-size:18px">${esc(title)}</h2>
        ${details ? `<pre style="white-space:pre-wrap;background:#f4f5f7;padding:12px;border-radius:8px;font-size:13px">${esc(details)}</pre>` : ''}
        <p style="color:#616e7c;font-size:13px">Fecha: ${new Date().toLocaleString('es-CL', { timeZone: process.env.TZ_DISPLAY || 'America/Santiago' })}${url ? `<br><a href="${url}">Abrir la app</a>` : ''}</p>
        <p style="color:#9aa5b1;font-size:12px">Aviso automático del Cotizador RLA SAV. Avisos del mismo tipo se envían como máximo una vez cada ${throttleMinutes} min.</p></div>`;
      const text = `${title}\n\n${details}\n\n${url}`;
      const r = await msg.sendEmail(to, { subject, html, text, isAlert: true });
      emailed = r.status === 'enviado' ? 'enviado' : `error: ${r.error || r.status}`;
    } catch (e) {
      emailed = 'error: ' + e.message;
    } finally {
      sending = false;
    }
  }
  db.prepare('UPDATE alerts SET emailed = ? WHERE id = ?').run(emailed, id);
  return { id, emailed };
}

// ---------- uptime: heartbeat + crash detection ----------
const HEARTBEAT_MS = 60000;
const DOWN_AFTER_MIN = 10;

function startHeartbeat({ handlers = true } = {}) {
  const prev = getSetting('heartbeat');
  const cleanStop = getSetting('clean_shutdown');
  const now = new Date();
  if (prev) {
    const gapMin = (now - new Date(prev)) / 60000;
    const wasClean = cleanStop && new Date(cleanStop) >= new Date(prev);
    if (gapMin > DOWN_AFTER_MIN) {
      alert('caida', 'La app estuvo detenida y volvió a funcionar',
        `Sin actividad desde ${fmt(prev)} hasta ${fmt(now.toISOString())} (${Math.round(gapMin)} min).\n` +
        (wasClean ? 'Se detuvo de forma ordenada (reinicio o actualización).' : 'Se detuvo de forma inesperada (caída del servidor o error).') +
        '\nYa está funcionando de nuevo. Revisa si hubo cotizaciones o respuestas en ese período.', { level: 'warning', throttleMinutes: 1 });
    } else if (!wasClean && getSetting('last_crash')) {
      // crashed and was restarted quickly
      alert('reinicio', 'La app se reinició después de un error', getSetting('last_crash'), { level: 'warning', throttleMinutes: 30 });
    }
  }
  setSetting('last_crash', '');
  const beat = () => setSetting('heartbeat', new Date().toISOString());
  beat();
  setInterval(beat, HEARTBEAT_MS).unref();

  if (!handlers) return;
  const stop = () => {
    try { setSetting('clean_shutdown', new Date().toISOString()); } catch (_) {}
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  const crash = async (kind, err) => {
    const details = `${kind}: ${err?.stack || err}`.slice(0, 3000);
    try { setSetting('last_crash', details); } catch (_) {}
    try {
      await Promise.race([alert('error-grave', 'La app tuvo un error grave y se está reiniciando', details), new Promise((r) => setTimeout(r, 8000))]);
    } finally {
      process.exit(1);
    }
  };
  process.on('uncaughtException', (e) => crash('Error no controlado', e));
  process.on('unhandledRejection', (e) => crash('Promesa rechazada', e));
}

function fmt(iso) {
  return new Date(iso).toLocaleString('es-CL', { timeZone: process.env.TZ_DISPLAY || 'America/Santiago' });
}

function listAlerts({ onlyUnseen = false, limit = 50 } = {}) {
  return db.prepare(`SELECT * FROM alerts ${onlyUnseen ? 'WHERE seen = 0' : ''} ORDER BY id DESC LIMIT ?`).all(limit);
}
function markSeen() {
  db.prepare('UPDATE alerts SET seen = 1 WHERE seen = 0').run();
}

module.exports = { alert, startHeartbeat, listAlerts, markSeen, adminEmail };
