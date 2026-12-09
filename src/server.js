const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');

// Minimal .env loader (no dependency)
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const express = require('express');
const { db, tx, getSetting, setSetting } = require('./db');
const msg = require('./messaging');
const excel = require('./excel');
const inbox = require('./inbox');
const alerts = require('./alerts');
const drive = require('./drive');
const auth = require('./auth');
const mail = require('./mailaccounts');

auth.bootstrapAdmin();

const APP_NAME = process.env.APP_NAME || 'Cotizador RLA SAV';
const app = express();
app.set('trust proxy', 1); // behind Render's proxy: req.secure / req.ip are correct
app.use(express.json({ limit: '1mb' }));

// Health check for the hosting platform (no auth, no data)
app.get('/healthz', (req, res) => {
  try {
    db.prepare('SELECT 1').get();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: 'base de datos' });
  }
});

// Google Drive (pull mode): the Apps Script fetches the data with its own token, not the app password
app.get('/drive-export', (req, res) => {
  if (drive.driveMode() !== 'pull' && drive.driveMode() !== 'push') return res.status(404).json({ ok: false, error: 'Drive no configurado' });
  if (!drive.tokenOk(req.query.token)) {
    drive.badToken();
    return res.status(403).json({ ok: false, error: 'Clave (token) incorrecta: TOKEN del script debe ser igual a DRIVE_WEBHOOK_TOKEN de Render' });
  }
  res.json(drive.exportFor(String(req.query.since || '')));
});
app.post('/drive-export/ack', (req, res) => {
  if (!drive.tokenOk(req.body?.token)) return res.status(403).json({ ok: false, error: 'Clave (token) incorrecta' });
  drive.ack(req.body || {});
  res.json({ ok: true });
});

// The app shell (HTML/JS/CSS) is public; every /api route needs a logged-in user.
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use('/api', auth.router);
app.use('/api', auth.requireUser);
// "Solo ver" users: everything is read-only
app.use('/api', (req, res, next) => {
  if (req.user.role === 'lector' && req.method !== 'GET') return res.status(403).json({ error: 'Tu usuario es de solo lectura' });
  next();
});

// Unclassified emails ("posibles respuestas"): those of the company mailbox only for the administrator,
// those of a personal mailbox only for its owner.
const CAND_SCOPE = "(r.mailbox_user_id = ? OR (r.mailbox_user_id IS NULL AND ? = 'admin'))";
const canSeeEmail = (user, r) => r.state === 'asignada' || (r.mailbox_user_id ? r.mailbox_user_id === user.id : user.role === 'admin');
function ownCandidate(req, res, next) {
  const r = db.prepare('SELECT * FROM replies WHERE id = ?').get(req.params.id);
  if (!r) return res.status(404).json({ error: 'Correo no encontrado' });
  if (!canSeeEmail(req.user, r) || r.state === 'asignada') return res.status(403).json({ error: 'No puedes ver este correo' });
  next();
}

// Any successful change made in the app → update the Excel in Google Drive (debounced)
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET') res.on('finish', () => { if (res.statusCode < 400 && !req.path.startsWith('/drive')) drive.scheduleSync(); });
  next();
});

// ---------- helpers ----------
const parseSupplier = (s) => s && { ...s, equipment_types: JSON.parse(s.equipment_types || '[]'), active: !!s.active };
const parseQuote = (q) =>
  q && {
    ...q,
    items: JSON.parse(q.items || '[]'),
    logistics_delivery: !!q.logistics_delivery,
    logistics_pickup: !!q.logistics_pickup,
  };

const getSupplier = (id) => parseSupplier(db.prepare('SELECT * FROM suppliers WHERE id = ?').get(id));

const QUOTE_USERS = `cu.name AS created_by_name, cu.email AS created_by_email, cu.phone AS created_by_phone, cu.signature AS created_by_signature, xu.name AS closed_by_name`;
const QUOTE_USERS_JOIN = 'LEFT JOIN users cu ON cu.id = q.created_by LEFT JOIN users xu ON xu.id = q.closed_by';

function getQuote(id) {
  const q = parseQuote(db.prepare(`SELECT q.*, ${QUOTE_USERS} FROM quotes q ${QUOTE_USERS_JOIN} WHERE q.id = ?`).get(id));
  if (!q) return null;
  q.suppliers = db
    .prepare(
      `SELECT qs.*, s.company, s.contact, s.email, s.phone, s.whatsapp, s.equipment_types
       FROM quote_suppliers qs JOIN suppliers s ON s.id = qs.supplier_id
       WHERE qs.quote_id = ? ORDER BY s.company`
    )
    .all(id)
    .map((r) => ({ ...r, equipment_types: JSON.parse(r.equipment_types || '[]') }));
  q.messages = db
    .prepare('SELECT * FROM messages WHERE quote_id = ? ORDER BY id DESC')
    .all(id);
  q.replies = db
    .prepare("SELECT r.*, s.company FROM replies r LEFT JOIN suppliers s ON s.id = r.supplier_id WHERE r.quote_id = ? AND r.state = 'asignada' ORDER BY r.received_at ASC")
    .all(id)
    .map((r) => ({ ...r, attachments: JSON.parse(r.attachments || '[]') }));
  return q;
}

function asyncH(fn) {
  return (req, res) =>
    Promise.resolve()
      .then(() => fn(req, res))
      .catch((e) => {
      if (!e.status) console.error(e);
      res.status(e.status || 500).json({ error: e.message });
    });
}
function bad(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/** Send a message of `kind` to one supplier through the chosen channels, logging each attempt. */
async function notify(quote, supplier, kind, channels = { email: true, whatsapp: true }, extra = {}) {
  const qs = { ...quote.suppliers?.find((s) => s.supplier_id === supplier.id), ...extra };
  const tpl = msg.TEMPLATES[kind](quote, supplier, qs);
  // quotes created by a "cotizador" with a connected mailbox are sent from that mailbox
  const account = mail.accountFor(quote.created_by);
  // Hidden copy to the person who made the quote: only for the request, and only when it doesn't go out from their own
  // mailbox. Approval / thank-you / cancellation go ONLY to their supplier.
  const creatorCopy = kind === 'solicitud' && !account ? quote.created_by_email || '' : '';
  tpl.bcc = creatorCopy;
  // a supplier of this quote must never get (as a hidden copy) the email meant for another supplier
  tpl.exclude = (quote.suppliers || []).map((s) => String(s.email || '').toLowerCase()).filter(Boolean);
  const log = db.prepare(
    'INSERT INTO messages (quote_id, supplier_id, channel, kind, recipient, subject, status, error) VALUES (?,?,?,?,?,?,?,?)'
  );
  const results = {};
  if (channels.email) {
    let r = await msg.sendEmail(supplier.email, { ...tpl, account });
    if (account && r.status === 'error') {
      // the personal mailbox failed: send it from the company mailbox so the supplier still gets it
      const auth = /535|534|auth|credentials|password|login/i.test(r.error || '');
      if (auth) mail.markError(account.userId, 'El correo rechazó la contraseña al enviar');
      alerts.alert(`email-personal:${account.userId}`, `No se pudo enviar desde el correo de ${account.name} (${account.email})`,
        `${quote.code} – ${tpl.subject}\nPara: ${supplier.email}\nError: ${r.error}\n\nSe envió desde la casilla de la empresa. ` +
        'El usuario puede volver a conectar su correo en Inicio → Mi cuenta → Mi correo.', { level: 'warning', throttleMinutes: 120 }).catch(() => {});
      const personalError = r.error;
      r = await msg.sendEmail(supplier.email, { ...tpl, bcc: kind === 'solicitud' ? quote.created_by_email || '' : '' });
      if (r.status !== 'error') r.error = `No salió desde ${account.email} (${personalError.slice(0, 120)}); se envió desde la casilla de la empresa`;
    }
    log.run(quote.id, supplier.id, 'email', kind, supplier.email || '', tpl.subject, r.status, r.error || null);
    results.email = r;
    if (r.status === 'error') {
      const auth = /535|auth|credentials|password|login/i.test(r.error || '');
      alerts.alert(auth ? 'smtp-auth' : `email-error:${supplier.id}`,
        auth ? 'El correo no puede enviar: la contraseña de Google fue rechazada' : `No se pudo enviar un email a ${supplier.company}`,
        `${quote.code} – ${tpl.subject}\nPara: ${supplier.email}\nError: ${r.error}` +
        (auth ? '\n\nCrea una nueva contraseña de aplicación y ponla en SMTP_PASS (Render → Environment).' : ''),
        { throttleMinutes: auth ? 120 : 30 }).catch(() => {});
    }
  }
  if (channels.whatsapp) {
    const phone = supplier.whatsapp || supplier.phone;
    const r = await msg.sendWhatsapp(phone, tpl.text);
    log.run(quote.id, supplier.id, 'whatsapp', kind, phone || '', tpl.subject, r.status, r.error || null);
    results.whatsapp = r;
    if (r.status === 'error') {
      alerts.alert('whatsapp-error', 'No se pudo enviar un WhatsApp', `${quote.code} → ${supplier.company} (${phone})\nError: ${r.error}`, { level: 'warning' }).catch(() => {});
    }
  }
  return results;
}

// ---------- config ----------
app.get('/api/config', (req, res) => {
  res.json({
    appName: APP_NAME,
    company: process.env.COMPANY_NAME || APP_NAME,
    driveConfigured: !!drive.driveMode(),
    mailPresets: Object.fromEntries(Object.entries(mail.PRESETS).map(([k, v]) => [k, v.label])),
    companyMailbox: process.env.SMTP_USER || '',
    purchaseEmail: purchaseEmail(),
    emailConfigured: msg.emailConfigured(),
    whatsappConfigured: msg.whatsappConfigured(),
    inboxConfigured: inbox.inboxConfigured(),
    adminEmail: alerts.adminEmail(),
  });
});

// ---------- equipment types ----------
app.get('/api/equipment-types', (req, res) => {
  const base = db.prepare('SELECT name FROM equipment_types').all().map((r) => r.name);
  const fromSuppliers = db.prepare('SELECT equipment_types FROM suppliers WHERE active = 1').all().flatMap((r) => JSON.parse(r.equipment_types));
  const map = new Map();
  for (const t of [...base, ...fromSuppliers]) if (t && !map.has(t.toLowerCase())) map.set(t.toLowerCase(), t);
  res.json([...map.values()].sort((a, b) => a.localeCompare(b, 'es')));
});
app.post('/api/equipment-types', (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Nombre requerido' });
  db.prepare('INSERT OR IGNORE INTO equipment_types (name) VALUES (?)').run(name);
  res.json({ ok: true });
});
app.delete('/api/equipment-types/:name', (req, res) => {
  db.prepare('DELETE FROM equipment_types WHERE name = ?').run(req.params.name);
  res.json({ ok: true });
});

// ---------- suppliers ----------
function supplierPayload(b) {
  const company = String(b.company || '').trim();
  if (!company) throw bad('El nombre del proveedor es obligatorio');
  const types = Array.isArray(b.equipment_types) ? b.equipment_types.map((t) => String(t).trim()).filter(Boolean) : [];
  return {
    company,
    contact: String(b.contact || '').trim(),
    email: String(b.email || '').trim(),
    phone: String(b.phone || '').trim(),
    whatsapp: String(b.whatsapp || '').trim(),
    equipment_types: JSON.stringify([...new Set(types)]),
    active: b.active === false ? 0 : 1,
  };
}

app.get('/api/suppliers', (req, res) => {
  const all = req.query.all === '1';
  const rows = db.prepare(`SELECT * FROM suppliers ${all ? '' : 'WHERE active = 1'} ORDER BY company`).all().map(parseSupplier);
  const type = req.query.type ? String(req.query.type).toLowerCase() : null;
  res.json(type ? rows.filter((s) => s.equipment_types.some((t) => t.toLowerCase() === type)) : rows);
});

// Supplier card (from Status / Panel): contact data + track record
app.get('/api/suppliers/:id/info', asyncH((req, res) => {
  const s = getSupplier(req.params.id);
  if (!s) throw bad('Proveedor no encontrado', 404);
  const quotes = db.prepare(
    `SELECT q.id, q.code, q.event_name, q.status AS quote_status, q.created_at, qs.status, qs.price, qs.responded_at
     FROM quote_suppliers qs JOIN quotes q ON q.id = qs.quote_id WHERE qs.supplier_id = ? ORDER BY q.id DESC LIMIT 20`
  ).all(s.id);
  const t = db.prepare(
    `SELECT COUNT(*) AS invited, SUM(CASE WHEN responded_at IS NOT NULL OR status = 'ganadora' THEN 1 ELSE 0 END) AS responded,
       SUM(CASE WHEN status = 'ganadora' THEN 1 ELSE 0 END) AS won FROM quote_suppliers WHERE supplier_id = ?`
  ).get(s.id);
  res.json({ ...s, stats: { invited: t.invited || 0, responded: t.responded || 0, won: t.won || 0 }, quotes });
}));

app.post('/api/suppliers', asyncH((req, res) => {
  const p = supplierPayload(req.body || {});
  const r = db
    .prepare('INSERT INTO suppliers (company, contact, email, phone, whatsapp, equipment_types, active) VALUES (?,?,?,?,?,?,?)')
    .run(p.company, p.contact, p.email, p.phone, p.whatsapp, p.equipment_types, p.active);
  res.status(201).json(getSupplier(r.lastInsertRowid));
}));

app.put('/api/suppliers/:id', asyncH((req, res) => {
  if (!getSupplier(req.params.id)) throw bad('Proveedor no encontrado', 404);
  const p = supplierPayload(req.body || {});
  db.prepare('UPDATE suppliers SET company=?, contact=?, email=?, phone=?, whatsapp=?, equipment_types=?, active=? WHERE id=?')
    .run(p.company, p.contact, p.email, p.phone, p.whatsapp, p.equipment_types, p.active, req.params.id);
  res.json(getSupplier(req.params.id));
}));

app.delete('/api/suppliers/:id', asyncH((req, res) => {
  const used = db.prepare('SELECT COUNT(*) AS n FROM quote_suppliers WHERE supplier_id = ?').get(req.params.id).n;
  if (used) {
    // Keep history intact: deactivate instead of deleting.
    db.prepare('UPDATE suppliers SET active = 0 WHERE id = ?').run(req.params.id);
    return res.json({ ok: true, deactivated: true });
  }
  db.prepare('DELETE FROM suppliers WHERE id = ?').run(req.params.id);
  res.json({ ok: true, deleted: true });
}));

// ---------- quotes ----------
app.get('/api/quotes', (req, res) => {
  const where = [];
  const params = [];
  if (req.query.status) {
    where.push('q.status = ?');
    params.push(String(req.query.status));
  }
  const rows = db
    .prepare(
      `SELECT q.*, s.company AS awarded_company, ${QUOTE_USERS},
        (SELECT COUNT(*) FROM quote_suppliers WHERE quote_id = q.id) AS sent_count,
        (SELECT COUNT(*) FROM quote_suppliers WHERE quote_id = q.id AND status IN ('respondida','ganadora','no_seleccionada') AND responded_at IS NOT NULL) AS responded_count
       FROM quotes q LEFT JOIN suppliers s ON s.id = q.awarded_supplier_id ${QUOTE_USERS_JOIN}
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY q.id DESC`
    )
    .all(...params)
    .map(parseQuote);
  res.json(rows);
});

app.get('/api/quotes/:id', (req, res) => {
  const q = getQuote(req.params.id);
  if (!q) return res.status(404).json({ error: 'Cotización no encontrada' });
  res.json(q);
});

/** Validate, store and send a quote request. Used by the form and by the Excel import. */
async function createAndSendQuote(b, user) {
  const items = (Array.isArray(b.items) ? b.items : [])
    .map((i) => ({ type: String(i.type || '').trim(), model: String(i.model || '').trim(), quantity: Number(i.quantity) || 1 }))
    .filter((i) => i.type);
  if (!items.length) throw bad('Agrega al menos un equipo con su tipo');
  const known = new Map(db.prepare('SELECT name FROM equipment_types').all().map((r) => [r.name.toLowerCase(), r.name]));
  for (const i of items) {
    const k = known.get(i.type.toLowerCase());
    if (k) i.type = k;
    else { i.model = [i.type, i.model].filter(Boolean).join(' – '); i.type = 'Otros'; }
  }
  const supplierIds = [...new Set((b.supplier_ids || []).map(Number).filter(Boolean))];
  if (!supplierIds.length) throw bad('Selecciona al menos un proveedor');
  const suppliers = supplierIds.map(getSupplier).filter(Boolean);
  if (suppliers.length !== supplierIds.length) throw bad('Algún proveedor no existe');

  const id = tx(() => {
    const r = db
      .prepare(
        `INSERT INTO quotes (event_name, address, needed_date, entry_at, exit_at, start_at, end_at, ot_number, logistics_delivery, delivery_at,
          logistics_pickup, pickup_at, notes, items, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        // three times: montaje (entry_at), inicio del evento (start_at), término del evento (end_at).
        // needed_date is kept (= day the event starts) for the panel and older screens.
        String(b.event_name || ''), String(b.address || ''), b.needed_date || String(b.start_at || '').slice(0, 10) || null,
        b.entry_at || null, b.exit_at || null, b.start_at || null, b.end_at || null, String(b.ot_number || '').trim() || null,
        // logistics: only yes/no; ida = for the montaje, vuelta = when the event ends
        b.logistics_delivery ? 1 : 0, b.logistics_delivery ? b.entry_at || null : null,
        b.logistics_pickup ? 1 : 0, b.logistics_pickup ? b.end_at || b.exit_at || null : null,
        String(b.notes || ''), JSON.stringify(items), user?.id || null
      );
    const qid = Number(r.lastInsertRowid);
    db.prepare('UPDATE quotes SET code = ?, sent_from = ? WHERE id = ?')
      .run('COT-' + String(qid).padStart(4, '0'), mail.accountFor(user?.id)?.email || process.env.SMTP_USER || null, qid);
    const ins = db.prepare('INSERT INTO quote_suppliers (quote_id, supplier_id) VALUES (?, ?)');
    for (const s of suppliers) ins.run(qid, s.id);
    return qid;
  });

  const quote = getQuote(id);
  const channels = { email: b.send_email !== false, whatsapp: b.send_whatsapp !== false };
  const results = [];
  for (const s of suppliers) results.push({ supplier_id: s.id, company: s.company, ...(await notify(quote, s, 'solicitud', channels)) });
  return { quote: getQuote(id), results };
}

app.post('/api/quotes', asyncH(async (req, res) => {
  res.status(201).json(await createAndSendQuote(req.body || {}, req.user));
}));

/** Register a supplier's response (price/notes) */
app.put('/api/quotes/:id/suppliers/:sid', asyncH((req, res) => {
  const q = getQuote(req.params.id);
  if (!q) throw bad('Cotización no encontrada', 404);
  const row = q.suppliers.find((s) => s.supplier_id === Number(req.params.sid));
  if (!row) throw bad('Proveedor no asociado a esta cotización', 404);
  const { price = '', response_notes = '', responded = true } = req.body || {};
  db.prepare(
    `UPDATE quote_suppliers SET price = ?, response_notes = ?, responded_at = ?,
      status = CASE WHEN status IN ('enviada','respondida') THEN ? ELSE status END
     WHERE quote_id = ? AND supplier_id = ?`
  ).run(String(price), String(response_notes), responded ? new Date().toISOString() : null,
    responded ? 'respondida' : 'enviada', q.id, row.supplier_id);
  res.json(getQuote(q.id));
}));

// ---------- encargado de orden de compra ----------
const purchaseEmail = () => (getSetting('po_email') ?? process.env.PO_EMAIL ?? 'ignacio@legadocondor.cl').trim();
const appLink = (q) => {
  const url = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
  return url ? `${url}/#/cotizacion/${q.id}` : '';
};
/** Once a quote is assigned, the purchase-order manager gets the data to make the purchase order. */
async function notifyPurchaseOrder(quote, winnerId, user, finalMessage) {
  const to = purchaseEmail();
  if (!to) return null;
  const s = getSupplier(winnerId);
  const qs = { ...quote.suppliers.find((r) => r.supplier_id === winnerId), final_message: finalMessage };
  const tpl = msg.purchaseOrderTemplate(quote, s, qs, { assignedBy: user?.name || '', appUrl: appLink(quote) });
  const r = await msg.sendEmail(to, { ...tpl, isAlert: true });
  db.prepare('INSERT INTO messages (quote_id, supplier_id, channel, kind, recipient, subject, status, error) VALUES (?,?,?,?,?,?,?,?)')
    .run(quote.id, null, 'email', 'orden_compra', to, tpl.subject, r.status, r.error || null);
  return { company: `Encargado de orden de compra (${to})`, kind: 'orden_compra', email: r };
}
app.get('/api/settings/purchase', (req, res) => res.json({ email: purchaseEmail() }));
app.put('/api/settings/purchase', auth.requireAdmin, (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Escribe un correo válido' });
  setSetting('po_email', email);
  res.json({ email: purchaseEmail() });
});

/** Award the quote to a supplier: approval email to the winner, thank-you email to the others. */
app.post('/api/quotes/:id/award', asyncH(async (req, res) => {
  const q = getQuote(req.params.id);
  if (!q) throw bad('Cotización no encontrada', 404);
  if (q.status !== 'en_espera') throw bad('Esta cotización ya está cerrada');
  const winnerId = Number(req.body?.supplier_id);
  if (!q.suppliers.some((s) => s.supplier_id === winnerId)) throw bad('El proveedor elegido no está en esta cotización');
  const notifyOthers = req.body?.notify_others !== false;
  const channels = { email: req.body?.send_email !== false, whatsapp: req.body?.send_whatsapp !== false };
  const finalPrice = req.body?.final_price != null ? String(req.body.final_price).trim() : null;
  const finalMessage = String(req.body?.message || '').trim().slice(0, 2000);

  tx(() => {
    if (finalPrice !== null) db.prepare('UPDATE quote_suppliers SET price = ? WHERE quote_id = ? AND supplier_id = ?').run(finalPrice, q.id, winnerId);
    db.prepare("UPDATE quotes SET status='adjudicada', awarded_supplier_id=?, closed_at=datetime('now'), closed_by=? WHERE id=?").run(winnerId, req.user?.id || null, q.id);
    db.prepare("UPDATE quote_suppliers SET status = CASE WHEN supplier_id = ? THEN 'ganadora' ELSE 'no_seleccionada' END WHERE quote_id = ?").run(winnerId, q.id);
  });

  const updated = getQuote(q.id);
  const results = [];
  for (const row of updated.suppliers) {
    const s = getSupplier(row.supplier_id);
    if (row.supplier_id === winnerId) results.push({ company: s.company, kind: 'aprobacion', ...(await notify(updated, s, 'aprobacion', channels, { final_message: finalMessage })) });
    else if (notifyOthers) results.push({ company: s.company, kind: 'rechazo', ...(await notify(updated, s, 'rechazo', channels)) });
  }
  const po = await notifyPurchaseOrder(updated, winnerId, req.user, finalMessage);
  if (po) results.push(po);
  res.json({ quote: getQuote(q.id), results });
}));

app.post('/api/quotes/:id/cancel', asyncH(async (req, res) => {
  const q = getQuote(req.params.id);
  if (!q) throw bad('Cotización no encontrada', 404);
  if (q.status !== 'en_espera') throw bad('Esta cotización ya está cerrada');
  tx(() => {
    db.prepare("UPDATE quotes SET status='cancelada', closed_at=datetime('now'), closed_by=? WHERE id=?").run(req.user?.id || null, q.id);
    db.prepare("UPDATE quote_suppliers SET status='no_seleccionada' WHERE quote_id=?").run(q.id);
  });
  const results = [];
  if (req.body?.notify !== false) {
    const updated = getQuote(q.id);
    for (const row of updated.suppliers) {
      const s = getSupplier(row.supplier_id);
      results.push({ company: s.company, ...(await notify(updated, s, 'cancelacion', { email: true, whatsapp: false })) });
    }
  }
  res.json({ quote: getQuote(q.id), results });
}));

/** Resend the request (reminder) to one or all suppliers. */
app.post('/api/quotes/:id/resend', asyncH(async (req, res) => {
  const q = getQuote(req.params.id);
  if (!q) throw bad('Cotización no encontrada', 404);
  const ids = req.body?.supplier_id ? [Number(req.body.supplier_id)] : q.suppliers.map((s) => s.supplier_id);
  const results = [];
  for (const sid of ids) {
    const s = getSupplier(sid);
    if (s) results.push({ company: s.company, ...(await notify(q, s, 'solicitud', { email: true, whatsapp: req.body?.send_whatsapp !== false })) });
  }
  res.json({ quote: getQuote(q.id), results });
}));

/** Text to send by hand via wa.me while WhatsApp Business isn't connected. */
/** Preview of an email before sending it (e.g. the approval with the final value). */
app.get('/api/quotes/:id/preview/:sid', (req, res) => {
  const q = getQuote(req.params.id);
  const s = getSupplier(req.params.sid);
  if (!q || !s) return res.status(404).json({ error: 'No encontrado' });
  const kind = msg.TEMPLATES[req.query.kind] ? req.query.kind : 'aprobacion';
  const qs = { ...q.suppliers.find((r) => r.supplier_id === s.id) };
  if (req.query.price != null) qs.price = String(req.query.price);
  if (req.query.message) qs.final_message = String(req.query.message).slice(0, 2000);
  const { subject, html, text } = msg.TEMPLATES[kind](q, s, qs);
  const account = mail.accountFor(q.created_by);
  res.json({ subject, html, text, to: s.email || '', from: account ? account.email : process.env.MAIL_FROM || process.env.SMTP_USER || '' });
});

app.get('/api/quotes/:id/whatsapp/:sid', (req, res) => {
  const q = getQuote(req.params.id);
  const s = getSupplier(req.params.sid);
  if (!q || !s) return res.status(404).json({ error: 'No encontrado' });
  const kind = msg.TEMPLATES[req.query.kind] ? req.query.kind : 'solicitud';
  const qs = q.suppliers.find((r) => r.supplier_id === s.id);
  const { text } = msg.TEMPLATES[kind](q, s, qs);
  const phone = msg.normalizePhone(s.whatsapp || s.phone);
  res.json({ text, phone, url: phone ? `https://wa.me/${phone}?text=${encodeURIComponent(text)}` : null });
});

app.delete('/api/quotes/:id', auth.requireAdmin, (req, res) => {
  for (const r of db.prepare('SELECT id FROM replies WHERE quote_id = ?').all(req.params.id)) {
    fs.rmSync(path.join(inbox.ATTACH_DIR, String(r.id)), { recursive: true, force: true });
  }
  db.prepare('DELETE FROM quotes WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// ---------- Excel: templates, import, export ----------
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const rawXlsx = express.raw({ type: () => true, limit: '10mb' });
function sendXlsx(res, buffer, name) {
  res.set('Content-Type', XLSX_TYPE);
  res.set('Content-Disposition', `attachment; filename="${name}"`);
  res.send(Buffer.from(buffer));
}
function allTypes() {
  const base = db.prepare('SELECT name FROM equipment_types').all().map((r) => r.name);
  const fromSuppliers = db.prepare('SELECT equipment_types FROM suppliers WHERE active = 1').all().flatMap((r) => JSON.parse(r.equipment_types));
  const map = new Map();
  for (const t of [...base, ...fromSuppliers]) if (t && !map.has(t.toLowerCase())) map.set(t.toLowerCase(), t);
  return [...map.values()].sort((a, b) => a.localeCompare(b, 'es'));
}
const activeSuppliers = () => db.prepare('SELECT * FROM suppliers WHERE active = 1 ORDER BY company').all().map(parseSupplier);
const today = () => new Date().toISOString().slice(0, 10);

app.get('/api/excel/proveedores/plantilla', asyncH(async (req, res) => {
  const withData = req.query.datos === '1';
  const list = withData ? db.prepare('SELECT * FROM suppliers ORDER BY company').all().map(parseSupplier) : [];
  sendXlsx(res, await excel.supplierWorkbook(allTypes(), list), withData ? `proveedores-${today()}.xlsx` : 'plantilla-proveedores.xlsx');
}));

app.post('/api/excel/proveedores', rawXlsx, asyncH(async (req, res) => {
  if (!req.body?.length) throw bad('No llegó ningún archivo');
  const { rows, errors } = await excel.parseSuppliers(req.body, allTypes());
  const all = db.prepare('SELECT * FROM suppliers').all().map(parseSupplier);
  const findExisting = (r) =>
    (r.email && all.find((s) => s.email && s.email.toLowerCase() === r.email.toLowerCase())) ||
    all.find((s) => excel.norm(s.company) === excel.norm(r.company));
  const plan = rows.map((r) => ({ ...r, existing: findExisting(r) || null }));
  const dry = req.query.dry === '1';
  if (!dry) {
    tx(() => {
      const ins = db.prepare('INSERT INTO suppliers (company, contact, email, phone, whatsapp, equipment_types, active) VALUES (?,?,?,?,?,?,?)');
      const upd = db.prepare('UPDATE suppliers SET company=?, contact=?, email=?, phone=?, whatsapp=?, equipment_types=?, active=? WHERE id=?');
      const addType = db.prepare('INSERT OR IGNORE INTO equipment_types (name) VALUES (?)');
      for (const r of plan) {
        for (const t of r.equipment_types) addType.run(t);
        const e = r.existing;
        if (e) {
          const keep = (v, old) => (v ? v : old || '');
          upd.run(r.company, keep(r.contact, e.contact), keep(r.email, e.email), keep(r.phone, e.phone), keep(r.whatsapp, e.whatsapp),
            JSON.stringify(r.equipment_types.length ? r.equipment_types : e.equipment_types), r.active === null ? (e.active ? 1 : 0) : r.active ? 1 : 0, e.id);
        } else {
          ins.run(r.company, r.contact, r.email, r.phone, r.whatsapp, JSON.stringify(r.equipment_types), r.active === false ? 0 : 1);
        }
      }
    });
  }
  res.json({
    dry,
    created: plan.filter((r) => !r.existing).length,
    updated: plan.filter((r) => r.existing).length,
    rows: plan.map((r) => ({ row: r._row, company: r.company, email: r.email, contact: r.contact, equipment_types: r.equipment_types, action: r.existing ? 'actualizar' : 'nuevo' })),
    errors,
  });
}));

app.get('/api/excel/cotizaciones/plantilla', asyncH(async (req, res) => {
  sendXlsx(res, await excel.quoteWorkbook(allTypes(), activeSuppliers()), 'plantilla-cotizaciones.xlsx');
}));

app.post('/api/excel/cotizaciones', rawXlsx, asyncH(async (req, res) => {
  if (!req.body?.length) throw bad('No llegó ningún archivo');
  const { quotes, errors } = await excel.parseQuotes(req.body, { suppliers: activeSuppliers(), knownTypes: allTypes() });
  const dry = req.query.dry === '1';
  if (dry) return res.json({ dry, quotes, errors });
  if (errors.length || quotes.some((q) => q.errors.length)) throw bad('El archivo tiene errores; corrígelos antes de enviar');
  if (!quotes.length) throw bad('El archivo no tiene cotizaciones');
  const channels = { send_email: req.query.email !== '0', send_whatsapp: req.query.whatsapp !== '0' };
  const addType = db.prepare('INSERT OR IGNORE INTO equipment_types (name) VALUES (?)');
  const sent = [];
  for (const q of quotes) {
    for (const i of q.items) addType.run(i.type);
    sent.push(await createAndSendQuote({ ...q, ...channels }, req.user));
  }
  res.status(201).json({ dry, sent });
}));

app.get('/api/excel/historial', asyncH(async (req, res) => {
  const ids = db.prepare('SELECT id FROM quotes ORDER BY id DESC').all().map((r) => r.id);
  sendXlsx(res, await excel.historyWorkbook(ids.map(getQuote)), `historial-cotizaciones-${today()}.xlsx`);
}));

// ---------- supplier replies (mailbox) ----------
app.get('/api/inbox', (req, res) => {
  const unmatched = db.prepare("SELECT COUNT(*) AS n FROM replies WHERE supplier_id IS NULL AND state = 'asignada'").get().n;
  // unclassified emails from the company mailbox are only for the administrator
  const pending = db.prepare(`SELECT COUNT(*) AS n FROM replies r WHERE r.state = 'pendiente' AND ${CAND_SCOPE}`).get(req.user.id ?? -1, req.user.role).n;
  res.json({ configured: inbox.inboxConfigured(), last: inbox.lastCheck(), unmatched, pending });
});
app.post('/api/inbox/check', asyncH(async (req, res) => {
  const r = await inbox.checkInbox();
  // only report the new unclassified emails this user is allowed to see
  const visible = db.prepare(`SELECT COUNT(*) AS n FROM replies r WHERE r.state = 'pendiente' AND ${CAND_SCOPE}`).get(req.user.id ?? -1, req.user.role).n;
  res.json({ ...r, candidates: r.candidates ? Math.min(r.candidates, visible) : 0 });
}));
app.put('/api/replies/:id', asyncH((req, res) => {
  // assign an unmatched reply (already linked to a quote) to one of its suppliers
  const r = db.prepare('SELECT * FROM replies WHERE id = ?').get(req.params.id);
  if (!r) throw bad('Respuesta no encontrada', 404);
  if (!canSeeEmail(req.user, r)) throw bad('No puedes asignar este correo', 403);
  inbox.assignReply(r.id, r.quote_id, Number(req.body?.supplier_id));
  res.json(getQuote(r.quote_id));
}));

// "Posibles respuestas": emails without the quote code that look like supplier replies
app.get('/api/inbox/candidates', (req, res) => {
  const state = req.query.state === 'descartada' ? 'descartada' : 'pendiente';
  const rows = db.prepare(
    `SELECT r.*, q.code AS suggested_code, q.event_name AS suggested_event, s.company AS suggested_company
     FROM replies r LEFT JOIN quotes q ON q.id = r.suggested_quote_id LEFT JOIN suppliers s ON s.id = r.suggested_supplier_id
     WHERE r.state = ? AND ${CAND_SCOPE} ORDER BY r.received_at DESC LIMIT 200`
  ).all(state, req.user.id ?? -1, req.user.role).map((r) => ({ ...r, attachments: JSON.parse(r.attachments || '[]') }));
  const quotes = db.prepare(
    "SELECT id, code, event_name, status FROM quotes ORDER BY (status = 'en_espera') DESC, id DESC LIMIT 300"
  ).all().map((q) => ({
    ...q,
    suppliers: db.prepare('SELECT s.id, s.company FROM quote_suppliers qs JOIN suppliers s ON s.id = qs.supplier_id WHERE qs.quote_id = ? ORDER BY s.company').all(q.id),
  }));
  res.json({ rows, quotes });
});
app.post('/api/replies/:id/assign', ownCandidate, asyncH((req, res) => {
  const quoteId = Number(req.body?.quote_id);
  const supplierId = Number(req.body?.supplier_id) || null;
  inbox.assignReply(Number(req.params.id), quoteId, supplierId);
  res.json({ ok: true, quote: getQuote(quoteId) });
}));
const setReplyState = (from, to) => (req, res) => {
  const r = db.prepare(`UPDATE replies SET state = ? WHERE id = ? AND state IN (${from.map(() => '?').join(',')})`).run(to, req.params.id, ...from);
  if (!r.changes) return res.status(404).json({ error: 'Correo no encontrado' });
  res.json({ ok: true });
};
app.post('/api/replies/:id/discard', ownCandidate, setReplyState(['pendiente'], 'descartada'));
app.post('/api/replies/:id/restore', ownCandidate, setReplyState(['descartada'], 'pendiente'));
app.delete('/api/replies/:id', ownCandidate, (req, res) => {
  const id = Number(req.params.id);
  const r = db.prepare("DELETE FROM replies WHERE id = ? AND state = 'descartada'").run(id);
  if (!r.changes) return res.status(400).json({ error: 'Solo se pueden eliminar correos descartados' });
  fs.rmSync(path.join(inbox.ATTACH_DIR, String(id)), { recursive: true, force: true });
  res.json({ ok: true });
});
app.get('/api/replies/:id/files/:i', (req, res) => {
  const r = db.prepare('SELECT attachments, state, mailbox_user_id FROM replies WHERE id = ?').get(req.params.id);
  if (r && !canSeeEmail(req.user, r)) return res.status(403).json({ error: 'No puedes ver este correo' });
  const a = r && JSON.parse(r.attachments || '[]')[Number(req.params.i)];
  if (!a) return res.status(404).json({ error: 'Adjunto no encontrado' });
  const file = path.join(inbox.ATTACH_DIR, String(Number(req.params.id)), path.basename(a.file));
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'Archivo no disponible' });
  res.set('Content-Type', a.type || 'application/octet-stream');
  res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(a.name)}`);
  res.sendFile(file);
});

// ---------- admin alerts ----------
app.use('/api/alerts', auth.requireAdmin);
app.get('/api/alerts', (req, res) => {
  res.json({ admin: alerts.adminEmail(), unseen: alerts.listAlerts({ onlyUnseen: true }).length, alerts: alerts.listAlerts({ limit: 30 }) });
});
app.post('/api/alerts/seen', (req, res) => {
  alerts.markSeen();
  res.json({ ok: true });
});
app.post('/api/alerts/test', asyncH(async (req, res) => {
  const r = await alerts.alert(`prueba-${Date.now()}`, 'Prueba de aviso al administrador', 'Si recibes este correo, los avisos automáticos funcionan.', { level: 'info', throttleMinutes: 0 });
  res.json(r);
}));

// ---------- stats (panel / funnel) ----------
app.get('/api/stats', (req, res) => {
  const one = (sql, ...p) => db.prepare(sql).get(...p).n;
  const total = one('SELECT COUNT(*) AS n FROM quotes');
  const waiting = one("SELECT COUNT(*) AS n FROM quotes WHERE status='en_espera'");
  const waitingWithResponse = one(
    "SELECT COUNT(*) AS n FROM quotes q WHERE status='en_espera' AND EXISTS (SELECT 1 FROM quote_suppliers WHERE quote_id=q.id AND responded_at IS NOT NULL)"
  );
  const withResponse = one('SELECT COUNT(DISTINCT quote_id) AS n FROM quote_suppliers WHERE responded_at IS NOT NULL OR status = \'ganadora\'');
  const awarded = one("SELECT COUNT(*) AS n FROM quotes WHERE status='adjudicada'");
  const cancelled = one("SELECT COUNT(*) AS n FROM quotes WHERE status='cancelada'");
  const requestsSent = one('SELECT COUNT(*) AS n FROM quote_suppliers');

  const bySupplier = db
    .prepare(
      `SELECT s.id, s.company, s.active,
         COUNT(qs.quote_id) AS invited,
         SUM(CASE WHEN qs.responded_at IS NOT NULL OR qs.status='ganadora' THEN 1 ELSE 0 END) AS responded,
         SUM(CASE WHEN qs.status='ganadora' THEN 1 ELSE 0 END) AS won,
         SUM(CASE WHEN qs.status='no_seleccionada' THEN 1 ELSE 0 END) AS lost
       FROM suppliers s LEFT JOIN quote_suppliers qs ON qs.supplier_id = s.id
       GROUP BY s.id HAVING invited > 0 ORDER BY won DESC, invited DESC`
    )
    .all();

  const byMonth = db
    .prepare(
      `SELECT substr(created_at,1,7) AS month, COUNT(*) AS total,
         SUM(status='adjudicada') AS awarded, SUM(status='cancelada') AS cancelled, SUM(status='en_espera') AS waiting
       FROM quotes GROUP BY month ORDER BY month DESC LIMIT 12`
    )
    .all();

  res.json({
    funnel: { total, withResponse, awarded, cancelled, waiting, waitingWithResponse, waitingNoResponse: waiting - waitingWithResponse },
    requestsSent,
    bySupplier,
    byMonth,
  });
});

// ---------- Excel in Google Drive ----------
app.get('/api/drive', (req, res) => res.json(drive.status()));
// Pull mode: the next time the Google script asks, it rewrites the whole sheet (even without changes)
app.post('/api/drive/rewrite', auth.requireAdmin, (req, res) => {
  drive.forceRewrite();
  res.json(drive.status());
});
app.post('/api/drive/sync', asyncH(async (req, res) => {
  if (drive.driveMode() === 'pull') throw bad('En este modo el script de Google pide los datos solo, cada 5 minutos. Para forzarlo ahora: script.google.com → tu proyecto → función "sincronizar" → Ejecutar.');
  if (!drive.driveConfigured()) throw bad('Google Drive no está configurado (falta DRIVE_WEBHOOK_TOKEN)');
  const r = await drive.syncNow({ force: true });
  if (!r.ok) throw bad('No se pudo actualizar Drive: ' + r.error, 502);
  res.json({ ...r, last: drive.lastSync() });
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'Ruta no encontrada' }));

const PORT = Number(process.env.PORT || 3000);
if (require.main === module) {
  // HOST=127.0.0.1 => only reachable through the tunnel/proxy on the same machine
  const HOST = process.env.HOST || '0.0.0.0';
  app.listen(PORT, HOST, () => {
    console.log(`${APP_NAME} escuchando en http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
    if (!msg.emailConfigured()) console.log('⚠  SMTP no configurado: los correos se registrarán como "simulado".');
    if (!process.env.APP_PASSWORD) console.log('⚠  APP_PASSWORD vacío: la app no pide contraseña.');
    alerts.startHeartbeat();
    inbox.startPolling();
    drive.startSync();
  });
}

module.exports = app;
