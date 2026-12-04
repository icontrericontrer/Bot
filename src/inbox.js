/* Reads supplier replies from the mailbox (IMAP), links them to quotes and updates the funnel. */
const fs = require('node:fs');
const path = require('node:path');
const { simpleParser } = require('mailparser');
const { db, DATA_DIR, getSetting, setSetting } = require('./db');
const alerts = require('./alerts');

const ATTACH_DIR = path.join(DATA_DIR, 'adjuntos');
const MAX_ATTACHMENT = 15 * 1024 * 1024;
const CODE_RE = /\bCOT-(\d{4,})\b/i;

const cfg = () => ({
  host: process.env.IMAP_HOST || (/gmail|google/i.test(process.env.SMTP_HOST || '') ? 'imap.gmail.com' : ''),
  port: Number(process.env.IMAP_PORT || 993),
  user: process.env.IMAP_USER || process.env.SMTP_USER || '',
  pass: process.env.IMAP_PASS || process.env.SMTP_PASS || '',
  mailbox: process.env.IMAP_MAILBOX || 'INBOX',
  minutes: Math.max(1, Number(process.env.MAIL_POLL_MINUTES || 3)),
});
const inboxConfigured = () => {
  const c = cfg();
  return Boolean(c.host && c.user && c.pass) && process.env.IMAP_DISABLED !== 'true';
};

// ---------- text helpers ----------
/** Keep only the new part of a reply: cut quoted history and signatures separators. */
function stripQuoted(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const out = [];
  for (const line of lines) {
    const l = line.trim();
    if (
      /^(El|On)\s.+(escribi[oó]|wrote)\s*:?\s*$/i.test(l) ||
      /^-{2,}\s*(Original Message|Mensaje original|Forwarded message|Mensaje reenviado)/i.test(l) ||
      /^_{5,}$/.test(l) ||
      /^(De|From)\s*:\s.+@/i.test(l) ||
      /^>/.test(l)
    ) break;
    out.push(line);
  }
  // "El lun, 14 dic 2026 ... <x@y>\nescribió:" split over two lines
  const joined = out.join('\n').replace(/\n(El|On)\s[^\n]+\n[^\n]*(escribi[oó]|wrote):?\s*$/i, '');
  return joined.replace(/\n{3,}/g, '\n\n').trim();
}

const AMOUNT = String.raw`(?:(?:US\$|USD|CLP|UF|\$|€|EUR)\s*)?\d{1,3}(?:[.,\s]\d{3})+(?:[.,]\d{1,2})?(?:\s*(?:UF|USD|CLP|pesos|d[oó]lares)\b)?|(?:US\$|USD|CLP|UF|\$|€|EUR)\s*\d+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?\s*(?:UF|USD|CLP|pesos|d[oó]lares)`;

function amountValue(s) {
  const digits = s.replace(/[^\d.,]/g, '');
  // treat the last separator as decimal only if followed by 1–2 digits
  const m = digits.match(/^(.*?)([.,](\d{1,2}))?$/);
  const int = (m[1] || '').replace(/[.,\s]/g, '');
  return Number(int + (m[3] ? '.' + m[3] : '')) || 0;
}

/** Best-effort price detection from the reply text. Returns e.g. "$450.000 + IVA" or null. */
function extractPrice(text) {
  const t = String(text || '');
  const re = new RegExp(`(${AMOUNT})(\\s*(?:\\+|más|mas)\\s*IVA|\\s*IVA\\s*incluido|\\s*(?:neto|bruto|\\+\\s*impuestos))?`, 'gi');
  const found = [];
  let m;
  while ((m = re.exec(t))) {
    const raw = m[1].trim();
    const hasCurrency = /US\$|USD|CLP|UF|\$|€|EUR|pesos|d[oó]lares/i.test(raw);
    const val = amountValue(raw);
    if (!val) continue;
    // skip things that look like dates, phones, quantities or years
    const around = t.slice(Math.max(0, m.index - 40), m.index + m[0].length + 15).toLowerCase();
    if (!hasCurrency && (val < 1000 || /tel|fono|cel|whatsapp|\+56|rut|fecha|hora|unidad|cantidad/.test(around))) continue;
    const before = t.slice(Math.max(0, m.index - 60), m.index).toLowerCase();
    const keyword = /(total|valor|precio|monto|costo|cotiza|neto|suma|presupuesto)/.test(before);
    found.push({ text: (raw + (m[2] || '')).replace(/\s+/g, ' ').trim(), val, score: (keyword ? 2 : 0) + (hasCurrency ? 1 : 0) + (/total/.test(before) ? 1 : 0) });
  }
  if (!found.length) return null;
  found.sort((a, b) => b.score - a.score || b.val - a.val);
  return found[0].score > 0 ? found[0].text : null;
}

// ---------- bounces (email not delivered) ----------
function isBounce(parsed, fromAddr) {
  const ct = String(parsed.headers.get('content-type')?.value || '');
  return /mailer-daemon|postmaster/i.test(fromAddr) || /multipart\/report/i.test(ct) ||
    /(undeliverable|delivery status notification \(failure\)|no se pudo entregar|mail delivery failed|returned mail|failure notice|mensaje no entregado|delivery has failed)/i.test(parsed.subject || '');
}

async function handleBounce(parsed, raw) {
  const all = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  const failed = new Set();
  const xf = parsed.headers.get('x-failed-recipients');
  String(Array.isArray(xf) ? xf.join(',') : xf || '').split(/[,\s]+/).filter((x) => x.includes('@')).forEach((x) => failed.add(x.toLowerCase()));
  for (const m of all.matchAll(/(?:Final|Original)-Recipient:\s*rfc822;\s*<?([^\s<>;]+@[^\s<>;]+)>?/gi)) failed.add(m[1].toLowerCase());
  if (!failed.size) {
    // fall back: any supplier email mentioned in the bounce
    for (const s of db.prepare("SELECT lower(email) AS e FROM suppliers WHERE email <> ''").all()) if (all.toLowerCase().includes(s.e)) failed.add(s.e);
  }
  const admin = alerts.adminEmail().toLowerCase();
  failed.delete(admin);
  if (!failed.size) return { status: 'ignored', reason: 'rebote sin destinatario reconocible' };

  const code = (all.match(CODE_RE) || [])[0];
  const quote = code ? db.prepare('SELECT id, code FROM quotes WHERE upper(code) = ?').get(code.toUpperCase()) : null;
  const diag = ((all.match(/Diagnostic-Code:\s*(?:smtp;\s*)?([^\r\n]+)/i) || [])[1] ||
    (parsed.text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 3).join(' ')).slice(0, 400);

  const hits = [];
  for (const addr of failed) {
    const m = db.prepare(
      `SELECT m.id, m.quote_id, m.subject, s.company, q.code FROM messages m
       LEFT JOIN suppliers s ON s.id = m.supplier_id LEFT JOIN quotes q ON q.id = m.quote_id
       WHERE m.channel = 'email' AND lower(m.recipient) = ? ${quote ? 'AND m.quote_id = ?' : ''}
       ORDER BY m.id DESC LIMIT 1`
    ).get(...(quote ? [addr, quote.id] : [addr]));
    if (m) db.prepare("UPDATE messages SET status = 'rebotado', error = ? WHERE id = ?").run(diag, m.id);
    hits.push({ addr, m });
  }
  const key = 'rebote:' + (parsed.messageId || [...failed].join(','));
  if (db.prepare('SELECT 1 FROM alerts WHERE key = ?').get(key)) return { status: 'duplicate' };
  await alerts.alert(key, `Un email no le llegó a ${hits.map((h) => h.m?.company || h.addr).join(', ')}`,
    hits.map((h) => `Para: ${h.addr}${h.m ? `\nCotización: ${h.m.code}\nAsunto: ${h.m.subject}` : ''}`).join('\n\n') +
    `\n\nMotivo: ${diag || 'no indicado'}\n\nRevisa el email del proveedor en la app y reenvía la solicitud (Status → Recordatorio).`,
    { throttleMinutes: 0 });
  return { status: 'bounce', failed: [...failed], quoteId: quote?.id || null };
}

function isAutoReply(parsed) {
  const h = parsed.headers;
  const auto = String(h.get('auto-submitted') || 'no').toLowerCase();
  if (auto !== 'no') return true;
  if (h.get('x-autoreply') || h.get('x-autorespond')) return true;
  if (/^(bulk|junk|list|auto_reply)$/i.test(String(h.get('precedence') || ''))) return true;
  const subj = String(parsed.subject || '');
  return /(respuesta autom[aá]tica|fuera de (la )?oficina|out of (the )?office|autoreply|auto-reply|automatic reply|undeliverable|delivery status notification|no se pudo entregar)/i.test(subj);
}

const safeName = (n) => String(n || 'adjunto').replace(/[^\w.\- áéíóúñÁÉÍÓÚÑ()]/g, '_').slice(0, 120) || 'adjunto';

function findSupplier(addr, quoteId) {
  const a = String(addr || '').toLowerCase();
  if (!a) return null;
  const invited = db
    .prepare('SELECT s.id, s.email FROM quote_suppliers qs JOIN suppliers s ON s.id = qs.supplier_id WHERE qs.quote_id = ?')
    .all(quoteId);
  const exact = invited.find((s) => s.email && s.email.toLowerCase() === a);
  if (exact) return exact.id;
  // same company domain (a colleague answered), ignoring public mail providers
  const domain = a.split('@')[1];
  const PUBLIC = /^(gmail|googlemail|hotmail|outlook|live|yahoo|icloud|me|msn|aol|proton(mail)?)\./i;
  if (domain && !PUBLIC.test(domain)) {
    const same = invited.filter((s) => s.email && s.email.toLowerCase().endsWith('@' + domain));
    if (same.length === 1) return same[0].id;
  }
  return null;
}

/**
 * Process one raw RFC822 message. Returns { status: 'saved' | 'ignored' | 'duplicate', reason?, replyId? }
 */
async function processRaw(raw, { ownAddress = cfg().user } = {}) {
  const parsed = await simpleParser(raw);
  const from = parsed.from?.value?.[0] || {};
  const fromAddr = String(from.address || '').toLowerCase();
  if (!fromAddr) return { status: 'ignored', reason: 'sin remitente' };
  if (ownAddress && fromAddr === ownAddress.toLowerCase()) return { status: 'ignored', reason: 'enviado por nosotros' };
  if (isBounce(parsed, fromAddr)) return handleBounce(parsed, raw);
  if (/mailer-daemon|postmaster|no-?reply/i.test(fromAddr)) return { status: 'ignored', reason: 'automático' };
  if (isAutoReply(parsed)) return { status: 'ignored', reason: 'respuesta automática' };

  const text = parsed.text || (parsed.html ? parsed.html.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ') : '');
  const code = (String(parsed.subject || '').match(CODE_RE) || text.match(CODE_RE) || [])[0];
  if (!code) return { status: 'ignored', reason: 'sin código de cotización' };
  const quote = db.prepare('SELECT id, status FROM quotes WHERE upper(code) = ?').get(code.toUpperCase());
  if (!quote) return { status: 'ignored', reason: `cotización ${code} no existe` };

  const messageId = parsed.messageId || `${fromAddr}|${parsed.date?.toISOString()}|${parsed.subject}`;
  if (db.prepare('SELECT 1 FROM replies WHERE message_id = ?').get(messageId)) return { status: 'duplicate' };

  const supplierId = findSupplier(fromAddr, quote.id);
  const body = stripQuoted(text).slice(0, 20000);
  const price = extractPrice(body) || extractPrice(String(parsed.subject || ''));
  const receivedAt = (parsed.date || new Date()).toISOString();

  const r = db
    .prepare('INSERT INTO replies (quote_id, supplier_id, message_id, from_addr, from_name, subject, body, price_detected, received_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(quote.id, supplierId, messageId, fromAddr, from.name || '', parsed.subject || '', body, price, receivedAt);
  const replyId = Number(r.lastInsertRowid);

  // attachments (PDF quotes, etc.) – skip inline images such as signature logos
  const saved = [];
  const files = (parsed.attachments || []).filter(
    (a) => a.content && a.size <= MAX_ATTACHMENT && !(a.contentDisposition === 'inline' && /^image\//.test(a.contentType)) && !a.related
  );
  if (files.length) {
    const dir = path.join(ATTACH_DIR, String(replyId));
    fs.mkdirSync(dir, { recursive: true });
    files.forEach((a, i) => {
      const name = safeName(a.filename || `adjunto-${i + 1}`);
      const file = `${i}-${name}`;
      fs.writeFileSync(path.join(dir, file), a.content);
      saved.push({ name, file, size: a.size, type: a.contentType });
    });
    db.prepare('UPDATE replies SET attachments = ? WHERE id = ?').run(JSON.stringify(saved), replyId);
  }

  // funnel update
  if (supplierId) {
    const snippet = body.replace(/\s+/g, ' ').slice(0, 300);
    db.prepare(
      `UPDATE quote_suppliers SET
         responded_at = COALESCE(responded_at, ?),
         price = CASE WHEN (price IS NULL OR price = '') AND ? IS NOT NULL THEN ? ELSE price END,
         response_notes = CASE WHEN response_notes IS NULL OR response_notes = '' THEN ? ELSE response_notes END,
         status = CASE WHEN status = 'enviada' THEN 'respondida' ELSE status END
       WHERE quote_id = ? AND supplier_id = ?`
    ).run(receivedAt, price, price, snippet, quote.id, supplierId);
  }
  return { status: 'saved', replyId, quoteId: quote.id, supplierId, price };
}

// ---------- IMAP polling ----------
let running = null;
let lastResult = null;

async function checkInbox() {
  if (running) return running;
  running = (async () => {
    const c = cfg();
    if (!inboxConfigured()) return (lastResult = { ok: false, error: 'Bandeja no configurada (falta IMAP/SMTP usuario o contraseña)', at: new Date().toISOString() });
    const { ImapFlow } = require('imapflow');
    const client = new ImapFlow({ host: c.host, port: c.port, secure: true, auth: { user: c.user, pass: c.pass }, logger: false });
    const summary = { ok: true, scanned: 0, saved: 0, ignored: 0, at: new Date().toISOString() };
    try {
      await client.connect();
      const lock = await client.getMailboxLock(c.mailbox);
      try {
        const validity = String(client.mailbox.uidValidity);
        let lastUid = getSetting('imap_uidvalidity') === validity ? Number(getSetting('imap_last_uid') || 0) : 0;
        // first run: only look at the last 30 days
        const since = new Date(Date.now() - 30 * 864e5);
        const uids = (await client.search(lastUid ? { uid: `${lastUid + 1}:*` } : { since }, { uid: true })) || [];
        const fresh = uids.filter((u) => u > lastUid);
        const wanted = [];
        const supplierEmails = new Set(db.prepare("SELECT lower(email) AS e FROM suppliers WHERE email <> ''").all().map((r) => r.e));
        if (fresh.length) {
          for await (const msg of client.fetch(fresh.join(','), { envelope: true, uid: true }, { uid: true })) {
            summary.scanned++;
            const fromAddr = String(msg.envelope?.from?.[0]?.address || '').toLowerCase();
            if (CODE_RE.test(msg.envelope?.subject || '') || supplierEmails.has(fromAddr) || /mailer-daemon|postmaster/.test(fromAddr)) wanted.push(msg.uid);
            lastUid = Math.max(lastUid, msg.uid);
          }
        }
        for (const uid of wanted) {
          const m = await client.fetchOne(String(uid), { source: true }, { uid: true });
          try {
            const r = await processRaw(m.source, { ownAddress: c.user });
            if (r.status === 'saved') summary.saved++;
            else if (r.status === 'bounce') summary.bounces = (summary.bounces || 0) + 1;
            else summary.ignored++;
          } catch (e) {
            console.error('[bandeja] error procesando mensaje', uid, e.message);
          }
        }
        setSetting('imap_uidvalidity', validity);
        setSetting('imap_last_uid', lastUid);
      } finally {
        lock.release();
      }
      await client.logout();
    } catch (e) {
      summary.ok = false;
      summary.error = /auth|credentials|invalid/i.test(e.message + (e.responseText || ''))
        ? 'No se pudo entrar al correo: revisa la contraseña de aplicación'
        : e.message;
      try { client.close(); } catch (_) {}
    }
    // alert only after several consecutive failures (avoid noise from a transient network error)
    const fails = summary.ok ? 0 : Number(getSetting('inbox_failures') || 0) + 1;
    setSetting('inbox_failures', fails);
    if (fails === 3) {
      alerts.alert('bandeja', 'La app no puede leer las respuestas del correo',
        `Falló ${fails} veces seguidas.\nError: ${summary.error}\n\nMientras tanto las respuestas de proveedores no se registran solas.`).catch(() => {});
    }
    setSetting('inbox_last_check', JSON.stringify(summary));
    if (summary.saved) console.log(`[bandeja] ${summary.saved} respuesta(s) nueva(s)`);
    return (lastResult = summary);
  })().finally(() => { running = null; });
  return running;
}

function lastCheck() {
  if (lastResult) return lastResult;
  try { return JSON.parse(getSetting('inbox_last_check') || 'null'); } catch (_) { return null; }
}

function startPolling() {
  if (!inboxConfigured()) return;
  const ms = cfg().minutes * 60000;
  setTimeout(() => checkInbox().catch(() => {}), 5000);
  setInterval(() => checkInbox().catch(() => {}), ms).unref();
  console.log(`📥 Revisando respuestas de proveedores cada ${cfg().minutes} min en ${cfg().user}`);
}

module.exports = { processRaw, checkInbox, startPolling, lastCheck, inboxConfigured, extractPrice, stripQuoted, ATTACH_DIR };
