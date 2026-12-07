/*
 * Personal mailboxes: a "cotizador" (or the administrator) can connect their own email so the quotes
 * they create are sent from it, and their inbox is read for supplier replies.
 * The password (an app password) is stored encrypted (AES-256-GCM). Key: CRED_KEY env, or a random key
 * generated once in DATA_DIR/.cred_key.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { db, DATA_DIR } = require('./db');
require('./auth'); // creates the users table

// ---------- schema ----------
{
  const add = (table, name, def) => {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
  };
  add('users', 'mail_email', 'TEXT');
  add('users', 'mail_provider', 'TEXT');
  add('users', 'mail_smtp_host', 'TEXT');
  add('users', 'mail_smtp_port', 'INTEGER');
  add('users', 'mail_imap_host', 'TEXT');
  add('users', 'mail_imap_port', 'INTEGER');
  add('users', 'mail_pass_enc', 'TEXT');
  add('users', 'mail_read_inbox', 'INTEGER NOT NULL DEFAULT 1');
  add('users', 'mail_status', 'TEXT');          // conectado | error
  add('users', 'mail_error', 'TEXT');
  add('users', 'mail_connected_at', 'TEXT');
  add('replies', 'mailbox_user_id', 'INTEGER'); // NULL = company mailbox
  add('quotes', 'sent_from', 'TEXT');
}

const SENDER_ROLES = ['admin', 'cotizador'];
const canConnect = (role) => SENDER_ROLES.includes(role);

const PRESETS = {
  google: { label: 'Google (Gmail / Google Workspace)', smtp_host: 'smtp.gmail.com', smtp_port: 465, imap_host: 'imap.gmail.com', imap_port: 993 },
  microsoft: { label: 'Microsoft 365 / Outlook', smtp_host: 'smtp.office365.com', smtp_port: 587, imap_host: 'outlook.office365.com', imap_port: 993 },
  otro: { label: 'Otro', smtp_host: '', smtp_port: 465, imap_host: '', imap_port: 993 },
};

// ---------- encryption ----------
let KEY = null;
function key() {
  if (KEY) return KEY;
  if (process.env.CRED_KEY) return (KEY = crypto.createHash('sha256').update(process.env.CRED_KEY).digest());
  const file = path.join(DATA_DIR, '.cred_key');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return (KEY = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex'));
}
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join('.');
}
function decrypt(blob) {
  const [iv, tag, enc] = String(blob || '').split('.').map((p) => Buffer.from(p, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

// ---------- accounts ----------
function buildAccount(u, pass) {
  const secure = Number(u.mail_smtp_port) === 465;
  return {
    userId: u.id,
    name: u.name,
    email: u.mail_email,
    smtp: { host: u.mail_smtp_host, port: Number(u.mail_smtp_port), secure, requireTLS: !secure, auth: { user: u.mail_email, pass } },
    imap: { host: u.mail_imap_host, port: Number(u.mail_imap_port || 993), user: u.mail_email, pass },
    readInbox: !!u.mail_read_inbox,
    version: u.mail_connected_at || '',
  };
}

/** The mailbox quotes created by this user are sent from, or null (→ company mailbox). */
function accountFor(userId) {
  if (!userId) return null;
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!u || u.status !== 'activo' || !canConnect(u.role) || !u.mail_pass_enc || !u.mail_email) return null;
  try { return buildAccount(u, decrypt(u.mail_pass_enc)); } catch (_) { return null; }
}

/** Personal mailboxes to scan for replies. */
function mailboxesToRead() {
  return db.prepare("SELECT * FROM users WHERE status = 'activo' AND mail_pass_enc IS NOT NULL AND mail_read_inbox = 1")
    .all()
    .filter((u) => canConnect(u.role))
    .map((u) => { try { return buildAccount(u, decrypt(u.mail_pass_enc)); } catch (_) { return null; } })
    .filter(Boolean);
}

/** Every address the app sends from (company + personal): their own messages are not supplier replies. */
function ownAddresses() {
  const set = new Set(db.prepare('SELECT lower(mail_email) AS e FROM users WHERE mail_pass_enc IS NOT NULL').all().map((r) => r.e).filter(Boolean));
  const company = process.env.IMAP_USER || process.env.SMTP_USER;
  if (company) set.add(company.toLowerCase());
  return set;
}

function publicMail(u) {
  return {
    mail_email: u.mail_pass_enc ? u.mail_email : null,
    mail_provider: u.mail_provider || null,
    mail_status: u.mail_pass_enc ? u.mail_status || 'conectado' : null,
    mail_error: u.mail_pass_enc ? u.mail_error || null : null,
    mail_read_inbox: !!u.mail_read_inbox,
    mail_connected_at: u.mail_pass_enc ? u.mail_connected_at : null,
  };
}

/** Check SMTP (and IMAP when replies are read) with the given data; save only if it works. */
async function connect(user, body) {
  if (!canConnect(user.role)) throw Object.assign(new Error('Tu tipo de usuario no puede conectar un correo. Pídele al administrador que te cambie a "Cotizador".'), { status: 403 });
  const provider = PRESETS[body.provider] ? body.provider : 'google';
  const p = PRESETS[provider];
  const email = String(body.email || user.email).trim().toLowerCase();
  const pass = String(body.password || '').replace(/\s+/g, ''); // app passwords are shown with spaces
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw Object.assign(new Error('Escribe un correo válido'), { status: 400 });
  if (!pass) throw Object.assign(new Error('Escribe la contraseña de aplicación'), { status: 400 });
  const u = {
    id: user.id, name: user.name, mail_email: email,
    mail_smtp_host: String(body.smtp_host || p.smtp_host).trim(), mail_smtp_port: Number(body.smtp_port || p.smtp_port),
    mail_imap_host: String(body.imap_host || p.imap_host).trim(), mail_imap_port: Number(body.imap_port || p.imap_port),
    mail_read_inbox: body.read_inbox === false ? 0 : 1,
  };
  if (!u.mail_smtp_host) throw Object.assign(new Error('Falta el servidor de salida (SMTP)'), { status: 400 });
  if (u.mail_read_inbox && !u.mail_imap_host) throw Object.assign(new Error('Falta el servidor de entrada (IMAP)'), { status: 400 });
  const acc = buildAccount(u, pass);

  // 1) sending
  const nodemailer = require('nodemailer');
  try {
    await nodemailer.createTransport({ ...acc.smtp, connectionTimeout: 15000 }).verify();
  } catch (e) {
    throw Object.assign(new Error(friendly(e, 'enviar')), { status: 400 });
  }
  // 2) reading
  if (u.mail_read_inbox) {
    const { ImapFlow } = require('imapflow');
    const client = new ImapFlow({ host: acc.imap.host, port: acc.imap.port, secure: true, auth: { user: email, pass }, logger: false });
    try {
      await client.connect();
      await client.logout();
    } catch (e) {
      try { client.close(); } catch (_) {}
      throw Object.assign(new Error(friendly(e, 'leer')), { status: 400 });
    }
  }
  db.prepare(
    `UPDATE users SET mail_email = ?, mail_provider = ?, mail_smtp_host = ?, mail_smtp_port = ?, mail_imap_host = ?, mail_imap_port = ?,
       mail_pass_enc = ?, mail_read_inbox = ?, mail_status = 'conectado', mail_error = NULL, mail_connected_at = datetime('now') WHERE id = ?`
  ).run(email, provider, u.mail_smtp_host, u.mail_smtp_port, u.mail_imap_host, u.mail_imap_port, encrypt(pass), u.mail_read_inbox, user.id);
  // start reading this mailbox from now on (don't import its whole history)
  const { setSetting } = require('./db');
  setSetting(`imap_since:u${user.id}`, new Date().toISOString());
  setSetting(`imap_last_uid:u${user.id}`, '');
  setSetting(`imap_uidvalidity:u${user.id}`, '');
}

function friendly(e, what) {
  const t = `${e.message || ''} ${e.response || ''} ${e.responseText || ''} ${e.serverResponseCode || ''}`;
  const see = ' Abre "¿Problemas? Casos comunes" más abajo.';
  if (/5\.7\.9|Application-specific password required|InvalidSecondFactor/i.test(t)) {
    return `Google pide una contraseña de aplicación: pegaste tu contraseña normal. Crea una en myaccount.google.com/apppasswords (requiere verificación en 2 pasos).${see}`;
  }
  if (/SmtpClientAuthentication is disabled|5\.7\.139|basic auth/i.test(t)) {
    return `Microsoft tiene desactivado el envío con contraseña (SMTP autenticado) para este buzón. Lo debe habilitar el administrador de Microsoft 365.${see}`;
  }
  if (what === 'leer' && /IMAP.*(disabled|not enabled)|ALERT.*IMAP|Web login required/i.test(t)) {
    return `Enviar funciona, pero el acceso IMAP (leer) está desactivado en esta cuenta. Pídele al administrador del correo que lo active, o desmarca "Leer respuestas de este correo".${see}`;
  }
  if (/auth|credentials|password|535|534|login|AUTHENTICATIONFAILED|Invalid/i.test(t)) {
    return `El correo rechazó la contraseña al intentar ${what}. Usa una "contraseña de aplicación" (no tu contraseña normal), creada con este mismo correo, y revisa que esté bien copiada.${see}`;
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|timeout/i.test(t)) return `No se pudo conectar al servidor para ${what} (${e.code || 'sin respuesta'}). Revisa los datos del servidor.`;
  return `No se pudo ${what} correos: ${e.message}`;
}

function disconnect(userId) {
  db.prepare(
    `UPDATE users SET mail_email = NULL, mail_provider = NULL, mail_smtp_host = NULL, mail_smtp_port = NULL, mail_imap_host = NULL,
       mail_imap_port = NULL, mail_pass_enc = NULL, mail_status = NULL, mail_error = NULL, mail_connected_at = NULL WHERE id = ?`
  ).run(userId);
}

function markError(userId, error) {
  db.prepare("UPDATE users SET mail_status = 'error', mail_error = ? WHERE id = ?").run(String(error).slice(0, 300), userId);
}
function markOk(userId) {
  db.prepare("UPDATE users SET mail_status = 'conectado', mail_error = NULL WHERE id = ? AND mail_status = 'error'").run(userId);
}

module.exports = { PRESETS, canConnect, accountFor, mailboxesToRead, ownAddresses, publicMail, connect, disconnect, markError, markOk, encrypt, decrypt };
