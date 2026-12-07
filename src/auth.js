/*
 * Users and sessions.
 *  - Anyone can register; the account stays "pendiente" until the administrator approves it.
 *  - The administrator is the user whose email is ADMIN_EMAIL. On first start it is created with
 *    APP_PASSWORD as its password (the password that protected the app before users existed).
 *  - Sessions: random token in an httpOnly cookie, stored hashed in the database (30 days).
 */
const crypto = require('node:crypto');
const express = require('express');
const { db } = require('./db');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phone TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'usuario',      -- admin | cotizador | usuario | lector
  status TEXT NOT NULL DEFAULT 'pendiente',  -- pendiente | activo | bloqueado
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_login TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);`);
for (const [table, col, def] of [['quotes', 'created_by', 'INTEGER'], ['quotes', 'closed_by', 'INTEGER'], ['users', 'signature', 'TEXT']]) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}

const ROLES = ['admin', 'cotizador', 'usuario', 'lector'];
const COOKIE = 'cot_sid';
const SESSION_DAYS = 30;
const adminEmail = () => String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const authDisabled = () => process.env.AUTH_DISABLED === '1';
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(pw), salt, 32);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [kind, saltHex, keyHex] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !saltHex || !keyHex) return false;
  const key = crypto.scryptSync(String(pw), Buffer.from(saltHex, 'hex'), 32);
  return crypto.timingSafeEqual(key, Buffer.from(keyHex, 'hex'));
}

const publicUser = (u) => u && {
  id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role, status: u.status, created_at: u.created_at, last_login: u.last_login,
  signature: u.signature || '',
  ...(u.id ? require('./mailaccounts').publicMail(u) : {}),
};
const getUser = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
const userByEmail = (email) => db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').trim());

/** Make sure the administrator account exists and keeps admin rights. */
function bootstrapAdmin() {
  const email = adminEmail();
  if (!email) return;
  const u = userByEmail(email);
  if (u) {
    if (u.role !== 'admin' || u.status !== 'activo') db.prepare("UPDATE users SET role = 'admin', status = 'activo' WHERE id = ?").run(u.id);
  } else if (process.env.APP_PASSWORD) {
    db.prepare("INSERT INTO users (name, email, password_hash, role, status) VALUES (?,?,?, 'admin', 'activo')")
      .run(process.env.ADMIN_NAME || 'Administrador', email, hashPassword(process.env.APP_PASSWORD));
    console.log(`Usuario administrador creado: ${email} (contraseña = APP_PASSWORD)`);
  }
}

// ---------- sessions ----------
function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function startSession(req, res, user) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', ?))").run(sha(token), user.id, `+${SESSION_DAYS} days`);
  db.prepare("UPDATE users SET last_login = datetime('now') WHERE id = ?").run(user.id);
  db.prepare("DELETE FROM sessions WHERE expires_at < datetime('now')").run();
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`);
}
function endSession(req, res) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(token));
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}
function currentUser(req) {
  if (authDisabled()) return { id: null, name: 'Pruebas', email: '', phone: '', role: 'admin', status: 'activo' };
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const u = db.prepare(
    "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > datetime('now')"
  ).get(sha(token));
  return u && u.status === 'activo' ? u : null;
}

/** Middleware: every /api route below this needs a logged-in, approved user. */
function requireUser(req, res, next) {
  const u = currentUser(req);
  if (!u) return res.status(401).json({ error: 'Debes iniciar sesión', login: true });
  req.user = u;
  next();
}
function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Solo el administrador puede hacer esto' });
  next();
}

// ---------- brute-force protection for login ----------
const failures = new Map();
function tooManyFailures(key) {
  const f = failures.get(key);
  return f && f.count >= 8 && Date.now() - f.first < 15 * 60000;
}
function recordFailure(key) {
  const f = failures.get(key);
  if (!f || Date.now() - f.first > 15 * 60000) failures.set(key, { count: 1, first: Date.now() });
  else f.count++;
}

// ---------- routes ----------
const router = express.Router();
const fail = (res, status, error) => res.status(status).json({ error });
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

router.get('/auth/me', (req, res) => {
  const u = currentUser(req);
  res.json({ user: publicUser(u), authDisabled: authDisabled() });
});

router.post('/auth/login', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const key = `${req.ip}|${email}`;
  if (tooManyFailures(key)) return fail(res, 429, 'Demasiados intentos. Espera 15 minutos.');
  const u = userByEmail(email);
  if (!u || !checkPassword(password, u.password_hash)) {
    recordFailure(key);
    return fail(res, 401, 'Correo o contraseña incorrectos');
  }
  failures.delete(key);
  if (u.status === 'pendiente') return fail(res, 403, 'Tu cuenta está esperando la aprobación del administrador');
  if (u.status === 'bloqueado') return fail(res, 403, 'Tu cuenta está desactivada. Habla con el administrador.');
  startSession(req, res, u);
  res.json({ user: publicUser(u) });
});

router.post('/auth/logout', (req, res) => {
  endSession(req, res);
  res.json({ ok: true });
});

router.post('/auth/register', async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const phone = String(req.body?.phone || '').trim();
  const password = String(req.body?.password || '');
  if (!name) return fail(res, 400, 'Escribe tu nombre');
  if (!validEmail(email)) return fail(res, 400, 'Escribe un correo válido');
  if (password.length < 8) return fail(res, 400, 'La contraseña debe tener al menos 8 caracteres');
  if (userByEmail(email)) return fail(res, 400, 'Ya existe una cuenta con ese correo');
  const isAdmin = email === adminEmail();
  const id = Number(db.prepare('INSERT INTO users (name, email, phone, password_hash, role, status) VALUES (?,?,?,?,?,?)')
    .run(name, email, phone, hashPassword(password), isAdmin ? 'admin' : 'usuario', isAdmin ? 'activo' : 'pendiente').lastInsertRowid);
  if (isAdmin) {
    startSession(req, res, getUser(id));
    return res.status(201).json({ user: publicUser(getUser(id)) });
  }
  require('./alerts').alert(`registro:${id}`, `${name} pide acceso a la app`,
    `${name} (${email}${phone ? ', ' + phone : ''}) creó una cuenta.\nPara aprobarla: entra a la app → Inicio → 👥 Usuarios → Aprobar.`,
    { level: 'info', throttleMinutes: 0 }).catch(() => {});
  res.status(201).json({ pending: true });
});

// my own account
router.put('/auth/me', requireUser, (req, res) => {
  if (!req.user.id) return fail(res, 400, 'Sin usuario');
  const name = String(req.body?.name ?? req.user.name).trim();
  const phone = String(req.body?.phone ?? req.user.phone).trim();
  const signature = String(req.body?.signature ?? req.user.signature ?? '').replace(/\r/g, '').trim().slice(0, 600);
  if (!name) return fail(res, 400, 'Escribe tu nombre');
  db.prepare('UPDATE users SET name = ?, phone = ?, signature = ? WHERE id = ?').run(name, phone, signature, req.user.id);
  if (req.body?.new_password) {
    if (!checkPassword(String(req.body.current_password || ''), req.user.password_hash)) return fail(res, 400, 'La contraseña actual no es correcta');
    if (String(req.body.new_password).length < 8) return fail(res, 400, 'La nueva contraseña debe tener al menos 8 caracteres');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(req.body.new_password), req.user.id);
  }
  res.json({ user: publicUser(getUser(req.user.id)) });
});

// ---- my own mailbox (cotizador / admin) ----
router.put('/auth/mail', requireUser, async (req, res) => {
  const mail = require('./mailaccounts');
  try {
    await mail.connect(req.user, req.body || {});
    res.json({ user: publicUser(getUser(req.user.id)) });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});
router.patch('/auth/mail', requireUser, (req, res) => {
  if (!req.user.mail_pass_enc) return fail(res, 400, 'No tienes un correo conectado');
  db.prepare('UPDATE users SET mail_read_inbox = ? WHERE id = ?').run(req.body?.read_inbox === false ? 0 : 1, req.user.id);
  res.json({ user: publicUser(getUser(req.user.id)) });
});
router.delete('/auth/mail', requireUser, (req, res) => {
  require('./mailaccounts').disconnect(req.user.id);
  res.json({ user: publicUser(getUser(req.user.id)) });
});
router.post('/auth/mail/test', requireUser, async (req, res) => {
  const mail = require('./mailaccounts');
  const acc = mail.accountFor(req.user.id);
  if (!acc) return fail(res, 400, 'No tienes un correo conectado');
  const appName = process.env.APP_NAME || 'Cotizador RLA SAV';
  const r = await require('./messaging').sendEmail(acc.email, {
    account: acc,
    subject: `${appName}: prueba de envío`,
    html: `<p>Hola ${String(req.user.name).replace(/[<>&]/g, '')},</p><p>Este correo salió desde tu cuenta <b>${acc.email}</b> a través de ${appName}. Las cotizaciones que crees saldrán desde aquí. ✅</p>`,
    text: `Este correo salió desde tu cuenta ${acc.email} a través de ${appName}. Las cotizaciones que crees saldrán desde aquí.`,
  });
  if (r.status !== 'enviado') {
    require('./mailaccounts').markError(req.user.id, r.error || r.status);
    return fail(res, 400, 'No se pudo enviar: ' + (r.error || r.status));
  }
  res.json({ ok: true, to: acc.email });
});

// ---- administration (admin only) ----
router.get('/users', requireUser, requireAdmin, (req, res) => {
  const rows = db.prepare(
    `SELECT u.*, (SELECT COUNT(*) FROM quotes q WHERE q.created_by = u.id) AS quotes
     FROM users u ORDER BY (u.status = 'pendiente') DESC, u.name`
  ).all();
  res.json(rows.map((u) => ({ ...publicUser(u), quotes: u.quotes, is_main_admin: u.email.toLowerCase() === adminEmail() })));
});

router.post('/users', requireUser, requireAdmin, (req, res) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!name) return fail(res, 400, 'Escribe el nombre');
  if (!validEmail(email)) return fail(res, 400, 'Escribe un correo válido');
  if (password.length < 8) return fail(res, 400, 'La contraseña debe tener al menos 8 caracteres');
  if (userByEmail(email)) return fail(res, 400, 'Ya existe una cuenta con ese correo');
  const role = ROLES.includes(req.body?.role) ? req.body.role : 'usuario';
  const id = db.prepare("INSERT INTO users (name, email, phone, password_hash, role, status) VALUES (?,?,?,?,?, 'activo')")
    .run(name, email, String(req.body?.phone || ''), hashPassword(password), role).lastInsertRowid;
  res.status(201).json(publicUser(getUser(id)));
});

router.put('/users/:id', requireUser, requireAdmin, async (req, res) => {
  const u = getUser(req.params.id);
  if (!u) return fail(res, 404, 'Usuario no encontrado');
  const isMain = u.email.toLowerCase() === adminEmail();
  const self = u.id === req.user.id;
  const b = req.body || {};
  const status = ['pendiente', 'activo', 'bloqueado'].includes(b.status) ? b.status : u.status;
  const role = ROLES.includes(b.role) ? b.role : u.role;
  if ((isMain || self) && (status !== 'activo' || role !== 'admin') && u.role === 'admin') {
    return fail(res, 400, isMain ? 'El administrador principal no se puede desactivar ni quitarle permisos' : 'No puedes quitarte tus propios permisos');
  }
  if (b.password !== undefined && String(b.password).length < 8) return fail(res, 400, 'La contraseña debe tener al menos 8 caracteres');
  db.prepare('UPDATE users SET name = ?, phone = ?, status = ?, role = ? WHERE id = ?')
    .run(String(b.name ?? u.name).trim() || u.name, String(b.phone ?? u.phone), status, role, u.id);
  if (b.password) db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(b.password), u.id);
  if (status !== 'activo' || b.password) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  // a type that can't send from its own mailbox loses the connection (the saved password is deleted)
  if (!require('./mailaccounts').canConnect(role)) require('./mailaccounts').disconnect(u.id);

  if (u.status === 'pendiente' && status === 'activo') {
    const msg = require('./messaging');
    const url = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
    const appName = process.env.APP_NAME || 'Cotizador RLA SAV';
    msg.sendEmail(u.email, {
      isAlert: true,
      subject: `${appName}: tu acceso fue aprobado`,
      html: `<p>Hola ${u.name.replace(/[<>&]/g, '')},</p><p>Tu cuenta en <b>${appName}</b> ya está activa. Entra con tu correo y la contraseña que elegiste${url ? `: <a href="${url}">${url}</a>` : '.'}</p>`,
      text: `Hola ${u.name}, tu cuenta en ${appName} ya está activa. Entra con tu correo y tu contraseña${url ? ': ' + url : '.'}`,
    }).catch(() => {});
  }
  res.json(publicUser(getUser(u.id)));
});

router.delete('/users/:id', requireUser, requireAdmin, (req, res) => {
  const u = getUser(req.params.id);
  if (!u) return fail(res, 404, 'Usuario no encontrado');
  if (u.email.toLowerCase() === adminEmail() || u.id === req.user.id) return fail(res, 400, 'No puedes eliminar esta cuenta');
  const used = db.prepare('SELECT COUNT(*) AS n FROM quotes WHERE created_by = ? OR closed_by = ?').get(u.id, u.id).n;
  if (used) {
    db.prepare("UPDATE users SET status = 'bloqueado' WHERE id = ?").run(u.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
    return res.json({ ok: true, blocked: true });
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  res.json({ ok: true, deleted: true });
});

module.exports = { ROLES, router, requireUser, requireAdmin, bootstrapAdmin, currentUser, hashPassword, checkPassword, publicUser };
