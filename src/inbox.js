/* Reads supplier replies from the mailbox (IMAP), links them to quotes and updates the funnel. */
const fs = require('node:fs');
const path = require('node:path');
const { simpleParser } = require('mailparser');
const { db, DATA_DIR, getSetting, setSetting } = require('./db');
const alerts = require('./alerts');
const mail = require('./mailaccounts');

const ATTACH_DIR = path.join(DATA_DIR, 'adjuntos');

// migrate: candidate inbox columns
{
  const cols = db.prepare('PRAGMA table_info(replies)').all().map((c) => c.name);
  const add = (name, def) => { if (!cols.includes(name)) db.exec(`ALTER TABLE replies ADD COLUMN ${name} ${def}`); };
  add('state', "TEXT NOT NULL DEFAULT 'asignada'"); // asignada | pendiente | descartada
  add('score', 'INTEGER');
  add('reason', 'TEXT');
  add('suggested_quote_id', 'INTEGER');
  add('suggested_supplier_id', 'INTEGER');
  add('direction', "TEXT NOT NULL DEFAULT 'entrante'"); // entrante (supplier → us) | saliente (us → supplier)
}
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

const AMOUNT = String.raw`(?:(?:US\$|USD|CLP|UF|\$|€|EUR)\s*)?\d{1,3}(?:[.,\s]\d{3})+(?:[.,]\d{1,2})?(?:\s*(?:(?:UF|USD|CLP|pesos|d[oó]lares)\b|\$|€))?|(?:US\$|USD|CLP|UF|\$|€|EUR)\s*\d+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?\s*(?:(?:UF|USD|CLP|pesos|d[oó]lares)\b|\$|€)`;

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

// ---------- possible replies without a quote code ----------
const KEYWORDS = /\b(cotizaci[oó]n|cotizamos|cotizar|presupuesto|propuesta|precio|valor|tarifa|arriendo|disponibilidad|oferta|quote)\b/i;
const PUBLIC_DOMAINS = /^(gmail|googlemail|hotmail|outlook|live|yahoo|icloud|me|msn|aol|proton(mail)?)\./i;
const words = (s) => norm(s).split(' ').filter((w) => w.length > 3);
function norm(s) {
  return String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9@.]+/g, ' ').trim();
}

/**
 * Score how likely an email without a COT code is a supplier reply, and suggest the quote/supplier.
 * Returns { score, reasons[], quoteId, supplierId }
 */
function scoreCandidate({ fromAddr, subject, body, attachments }) {
  const reasons = [];
  let base = 0;
  const domain = fromAddr.split('@')[1] || '';
  const suppliers = db.prepare("SELECT id, company, lower(email) AS email FROM suppliers WHERE email <> ''").all();
  let sup = suppliers.find((x) => x.email === fromAddr);
  if (sup) { base += 5; reasons.push(`Remitente es ${sup.company}`); }
  else if (domain && !PUBLIC_DOMAINS.test(domain)) {
    const same = suppliers.filter((x) => x.email.endsWith('@' + domain));
    if (same.length === 1) { sup = same[0]; base += 4; reasons.push(`Mismo dominio que ${sup.company}`); }
  }
  const hay = norm(`${subject}\n${body}`);
  if (KEYWORDS.test(`${subject}\n${body}`)) { base += 2; reasons.push('Habla de cotización / precio'); }
  if (extractPrice(body)) { base += 1; reasons.push('Incluye un monto'); }
  if (attachments.some((a) => /cotiz|presup|propuesta|oferta|quote/i.test(a.name))) { base += 2; reasons.push('Adjunta una cotización'); }
  else if (attachments.some((a) => /pdf/i.test(a.type || a.name))) base += 1;

  // best matching quote: open ones first, plus ones closed in the last 30 days
  const quotes = db.prepare(
    "SELECT id, code, event_name, address, items, status FROM quotes WHERE status = 'en_espera' OR closed_at > datetime('now','-30 days') ORDER BY id DESC LIMIT 200"
  ).all();
  let best = null;
  for (const q of quotes) {
    let sc = 0;
    const why = [];
    const invited = sup && db.prepare('SELECT 1 FROM quote_suppliers WHERE quote_id = ? AND supplier_id = ?').get(q.id, sup.id);
    if (invited) { sc += 3; why.push(`${sup.company} fue invitado a ${q.code}`); }
    const ev = words(q.event_name);
    if (ev.length && ev.filter((w) => hay.includes(w)).length >= Math.min(2, ev.length)) { sc += 3; why.push(`Menciona "${q.event_name}"`); }
    for (const it of JSON.parse(q.items || '[]')) {
      if (it.type && hay.includes(norm(it.type))) { sc += 2; why.push(`Menciona ${it.type}`); break; }
    }
    for (const it of JSON.parse(q.items || '[]')) {
      if (it.model && norm(it.model).length > 2 && hay.includes(norm(it.model))) { sc += 2; why.push(`Menciona el modelo ${it.model}`); break; }
    }
    const ad = words(q.address);
    if (ad.length && ad.filter((w) => hay.includes(w)).length >= 2) { sc += 1; why.push('Menciona la dirección'); }
    if (q.status === 'en_espera') sc += 1;
    if (!best || sc > best.sc) best = { q, sc, why };
  }
  const quoteScore = best && best.sc > 1 ? best.sc : 0;
  return {
    score: base + quoteScore,
    reasons: [...reasons, ...(quoteScore ? best.why : [])],
    quoteId: quoteScore ? best.q.id : null,
    supplierId: sup ? sup.id : null,
    fromSupplier: !!sup,
  };
}
const CANDIDATE_MIN = 5;

function saveAttachments(replyId, parsed) {
  const saved = [];
  const files = (parsed.attachments || []).filter(
    (a) => a.content && a.size <= MAX_ATTACHMENT && !(a.contentDisposition === 'inline' && /^image\//.test(a.contentType)) && !a.related
  );
  if (!files.length) return saved;
  const dir = path.join(ATTACH_DIR, String(replyId));
  fs.mkdirSync(dir, { recursive: true });
  files.forEach((a, i) => {
    const name = safeName(a.filename || `adjunto-${i + 1}`);
    const file = `${i}-${name}`;
    fs.writeFileSync(path.join(dir, file), a.content);
    saved.push({ name, file, size: a.size, type: a.contentType });
  });
  db.prepare('UPDATE replies SET attachments = ? WHERE id = ?').run(JSON.stringify(saved), replyId);
  return saved;
}

/** Mark a supplier as having answered a quote (funnel update). */
function markResponded(quoteId, supplierId, receivedAt, price, body) {
  const snippet = String(body || '').replace(/\s+/g, ' ').slice(0, 300);
  db.prepare(
    `UPDATE quote_suppliers SET
       responded_at = COALESCE(responded_at, ?),
       price = CASE WHEN ? IS NOT NULL THEN ? ELSE price END,
       response_notes = CASE WHEN response_notes IS NULL OR response_notes = '' THEN ? ELSE response_notes END,
       status = CASE WHEN status = 'enviada' THEN 'respondida' ELSE status END
     WHERE quote_id = ? AND supplier_id = ?`
  ).run(receivedAt, price, price, snippet, quoteId, supplierId);
}

const htmlToText = (h) => String(h || '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ');

/**
 * Our own mailbox address is normally ignored (it's what we send from). The exception: that same
 * address is registered as a supplier of the quote and this message is a reply ("Re:" / In-Reply-To)
 * carrying the quote code — e.g. a supplier that shares the mailbox, or a test.
 */
function ownAddressIsSupplierReply(parsed, fromAddr) {
  const subject = String(parsed.subject || '');
  const isReply = /^\s*(re|rv|aw|sv)\s*:/i.test(subject) || !!parsed.inReplyTo;
  const code = (subject.match(CODE_RE) || [])[0];
  if (!isReply || !code) return false;
  return !!db.prepare(
    `SELECT 1 FROM quotes q JOIN quote_suppliers qs ON qs.quote_id = q.id JOIN suppliers s ON s.id = qs.supplier_id
     WHERE upper(q.code) = ? AND lower(s.email) = ?`
  ).get(code.toUpperCase(), fromAddr);
}

/**
 * Process one raw RFC822 message. Returns { status: 'saved' | 'candidate' | 'bounce' | 'ignored' | 'duplicate', ... }
 */
async function processRaw(raw, { ownAddress = cfg().user, mailboxUserId = null } = {}) {
  const parsed = await simpleParser(raw);
  const from = parsed.from?.value?.[0] || {};
  const fromAddr = String(from.address || '').toLowerCase();
  if (!fromAddr) return { status: 'ignored', reason: 'sin remitente' };
  // our own messages (company or personal mailboxes connected to the app) are not supplier replies
  const own = mail.ownAddresses();
  if (ownAddress) own.add(ownAddress.toLowerCase());
  if (own.has(fromAddr) && !ownAddressIsSupplierReply(parsed, fromAddr)) {
    return { status: 'ignored', reason: 'enviado por nosotros' };
  }
  if (isBounce(parsed, fromAddr)) return handleBounce(parsed, raw);
  if (/mailer-daemon|postmaster|no-?reply/i.test(fromAddr)) return { status: 'ignored', reason: 'automático' };
  if (isAutoReply(parsed)) return { status: 'ignored', reason: 'respuesta automática' };

  const messageId = parsed.messageId || `${fromAddr}|${parsed.date?.toISOString()}|${parsed.subject}`;
  if (db.prepare('SELECT 1 FROM replies WHERE message_id = ?').get(messageId)) return { status: 'duplicate' };

  const text = parsed.text || htmlToText(parsed.html);
  const body = stripQuoted(text).slice(0, 20000);
  const subject = String(parsed.subject || '');
  const price = extractPrice(body) || extractPrice(subject);
  const receivedAt = (parsed.date || new Date()).toISOString();
  const code = (subject.match(CODE_RE) || text.match(CODE_RE) || [])[0];
  const quote = code ? db.prepare('SELECT id, status FROM quotes WHERE upper(code) = ?').get(code.toUpperCase()) : null;
  const insert = db.prepare(
    `INSERT INTO replies (quote_id, supplier_id, message_id, from_addr, from_name, subject, body, price_detected, received_at,
       state, score, reason, suggested_quote_id, suggested_supplier_id, mailbox_user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  );

  if (quote) {
    // clear case: the reply carries the quote code
    const supplierId = findSupplier(fromAddr, quote.id);
    const r = insert.run(quote.id, supplierId, messageId, fromAddr, from.name || '', subject, body, price, receivedAt, 'asignada', null, `Código ${code.toUpperCase()}`, null, null, mailboxUserId);
    const replyId = Number(r.lastInsertRowid);
    saveAttachments(replyId, parsed);
    if (supplierId) markResponded(quote.id, supplierId, receivedAt, price, body);
    return { status: 'saved', replyId, quoteId: quote.id, supplierId, price };
  }

  // no (valid) code: is it probably a reply to one of our quotes?
  if (parsed.headers.get('list-id') || parsed.headers.get('list-unsubscribe')) {
    // newsletters / mailing lists – only consider if they come from a registered supplier
    if (!db.prepare('SELECT 1 FROM suppliers WHERE lower(email) = ?').get(fromAddr)) return { status: 'ignored', reason: 'boletín / lista' };
  }
  const atts = (parsed.attachments || []).filter((a) => !a.related).map((a) => ({ name: a.filename || '', type: a.contentType }));
  const c = scoreCandidate({ fromAddr, subject, body, attachments: atts });
  if (code) c.reasons.unshift(`Menciona ${code.toUpperCase()}, que no existe`);
  if (c.score < CANDIDATE_MIN || (!c.fromSupplier && !KEYWORDS.test(`${subject}\n${body}`))) {
    return { status: 'ignored', reason: 'no parece respuesta a una cotización', score: c.score };
  }
  const r = insert.run(null, null, messageId, fromAddr, from.name || '', subject, body, price, receivedAt,
    'pendiente', c.score, c.reasons.join(' · '), c.quoteId, c.supplierId, mailboxUserId);
  const replyId = Number(r.lastInsertRowid);
  saveAttachments(replyId, parsed);
  return { status: 'candidate', replyId, score: c.score, suggestedQuoteId: c.quoteId, suggestedSupplierId: c.supplierId, price };
}

/**
 * A message from our "Enviados" folder: a reply we wrote to a supplier from the mailbox itself (negotiation:
 * counter-offer, change in the request…). Recorded in the quote's conversation, not as a supplier reply.
 */
async function processSent(raw, { mailboxUserId = null } = {}) {
  const parsed = await simpleParser(raw);
  if (parsed.headers.get('x-cotizador')) return { status: 'ignored', reason: 'enviado por la app' };
  const subject = String(parsed.subject || '');
  const text = parsed.text || htmlToText(parsed.html);
  const code = (subject.match(CODE_RE) || [])[0] || (text.match(CODE_RE) || [])[0];
  const quote = code ? db.prepare('SELECT id FROM quotes WHERE upper(code) = ?').get(code.toUpperCase()) : null;
  if (!quote) return { status: 'ignored', reason: 'sin cotización' };
  // emails sent by the app before this header existed have exactly the subject we logged
  if (db.prepare('SELECT 1 FROM messages WHERE quote_id = ? AND subject = ?').get(quote.id, subject)) return { status: 'ignored', reason: 'enviado por la app' };
  const to = [...(parsed.to?.value || []), ...(parsed.cc?.value || [])].map((a) => String(a.address || '').toLowerCase()).filter(Boolean);
  let supplierId = null;
  for (const addr of to) {
    const id = findSupplier(addr, quote.id);
    if (id && db.prepare('SELECT 1 FROM quote_suppliers WHERE quote_id = ? AND supplier_id = ?').get(quote.id, id)) { supplierId = id; break; }
  }
  if (!supplierId) return { status: 'ignored', reason: 'no va a un proveedor de la cotización' };
  const fromAddr = String(parsed.from?.value?.[0]?.address || '').toLowerCase();
  const messageId = parsed.messageId || `sent|${fromAddr}|${parsed.date?.toISOString()}|${subject}`;
  if (db.prepare('SELECT 1 FROM replies WHERE message_id = ?').get(messageId)) return { status: 'duplicate' };
  const body = stripQuoted(text).slice(0, 20000);
  const r = db.prepare(
    `INSERT INTO replies (quote_id, supplier_id, message_id, from_addr, from_name, subject, body, price_detected, received_at, state, reason, mailbox_user_id, direction)
     VALUES (?,?,?,?,?,?,?,?,?,'asignada',?,?,'saliente')`
  ).run(quote.id, supplierId, messageId, fromAddr, parsed.from?.value?.[0]?.name || '', subject, body,
    extractPrice(body), (parsed.date || new Date()).toISOString(), 'Respuesta enviada desde el correo', mailboxUserId);
  saveAttachments(Number(r.lastInsertRowid), parsed);
  return { status: 'sent', replyId: Number(r.lastInsertRowid), quoteId: quote.id, supplierId };
}

/** Read the mailbox's sent folder for replies we wrote to suppliers. */
async function checkSent(client, b, summary) {
  const boxes = await client.list();
  const sent = boxes.find((m) => m.specialUse === '\\Sent') || boxes.find((m) => /^(sent|enviados|elementos enviados|sent items|\[gmail\]\/(sent mail|enviados))$/i.test(m.path));
  if (!sent) return;
  const key = b.key + ':sent';
  const lock = await client.getMailboxLock(sent.path);
  try {
    const validity = String(client.mailbox.uidValidity);
    let lastUid = getSetting('imap_uidvalidity' + key) === validity ? Number(getSetting('imap_last_uid' + key) || 0) : 0;
    const sinceSetting = b.userId ? getSetting('imap_since' + b.key) : null;
    const since = sinceSetting ? new Date(sinceSetting) : new Date(Date.now() - 14 * 864e5);
    const uids = ((await client.search(lastUid ? { uid: `${lastUid + 1}:*` } : { since }, { uid: true })) || []).filter((u) => u > lastUid);
    const wanted = [];
    if (uids.length) {
      for await (const m of client.fetch(uids.join(','), { envelope: true, uid: true }, { uid: true })) {
        if (CODE_RE.test(m.envelope?.subject || '')) wanted.push(m.uid);
        lastUid = Math.max(lastUid, m.uid);
      }
    }
    for (const uid of wanted) {
      const m = await client.fetchOne(String(uid), { source: true }, { uid: true });
      try {
        const r = await processSent(m.source, { mailboxUserId: b.userId });
        if (r.status === 'sent') summary.sent = (summary.sent || 0) + 1;
      } catch (e) {
        console.error('[enviados] error procesando mensaje', uid, e.message);
      }
    }
    setSetting('imap_uidvalidity' + key, validity);
    setSetting('imap_last_uid' + key, lastUid);
  } finally {
    lock.release();
  }
}

/** Assign a reply (candidate or unmatched) to a quote and supplier. */
function assignReply(replyId, quoteId, supplierId) {
  const r = db.prepare('SELECT * FROM replies WHERE id = ?').get(replyId);
  if (!r) throw Object.assign(new Error('Correo no encontrado'), { status: 404 });
  const q = db.prepare('SELECT id FROM quotes WHERE id = ?').get(quoteId);
  if (!q) throw Object.assign(new Error('Cotización no encontrada'), { status: 404 });
  if (supplierId && !db.prepare('SELECT 1 FROM quote_suppliers WHERE quote_id = ? AND supplier_id = ?').get(quoteId, supplierId)) {
    throw Object.assign(new Error('Ese proveedor no está en la cotización'), { status: 400 });
  }
  db.prepare("UPDATE replies SET quote_id = ?, supplier_id = ?, state = 'asignada' WHERE id = ?").run(quoteId, supplierId || null, replyId);
  if (supplierId) markResponded(quoteId, supplierId, r.received_at, r.price_detected, r.body);
}

// ---------- IMAP polling (company mailbox + personal mailboxes of "cotizadores") ----------
let running = null;
let lastResult = null;

function mailboxes() {
  const list = [];
  const c = cfg();
  if (inboxConfigured()) list.push({ key: '', label: c.user, host: c.host, port: c.port, user: c.user, pass: c.pass, mailbox: c.mailbox, userId: null });
  for (const a of mail.mailboxesToRead()) {
    list.push({ key: `:u${a.userId}`, label: a.email, host: a.imap.host, port: a.imap.port, user: a.email, pass: a.imap.pass, mailbox: 'INBOX', userId: a.userId });
  }
  return list;
}

async function checkMailbox(b, summary) {
  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow({ host: b.host, port: b.port, secure: true, auth: { user: b.user, pass: b.pass }, logger: false });
  await client.connect();
  const lock = await client.getMailboxLock(b.mailbox);
  try {
    const validity = String(client.mailbox.uidValidity);
    let lastUid = getSetting('imap_uidvalidity' + b.key) === validity ? Number(getSetting('imap_last_uid' + b.key) || 0) : 0;
    // first run: company mailbox looks at the last 30 days; a personal mailbox only from when it was connected
    const sinceSetting = b.userId ? getSetting('imap_since' + b.key) : null;
    const since = sinceSetting ? new Date(sinceSetting) : new Date(Date.now() - 30 * 864e5);
    const uids = (await client.search(lastUid ? { uid: `${lastUid + 1}:*` } : { since }, { uid: true })) || [];
    const fresh = uids.filter((u) => u > lastUid);
    const wanted = [];
    const supplierEmails = new Set(db.prepare("SELECT lower(email) AS e FROM suppliers WHERE email <> ''").all().map((r) => r.e));
    const supplierDomains = new Set([...supplierEmails].map((e) => e.split('@')[1]).filter((d) => d && !PUBLIC_DOMAINS.test(d)));
    if (fresh.length) {
      for await (const msg of client.fetch(fresh.join(','), { envelope: true, uid: true, size: true, headers: ['list-id', 'list-unsubscribe', 'precedence'] }, { uid: true })) {
        summary.scanned++;
        const fromAddr = String(msg.envelope?.from?.[0]?.address || '').toLowerCase();
        const known = CODE_RE.test(msg.envelope?.subject || '') || supplierEmails.has(fromAddr) ||
          supplierDomains.has(fromAddr.split('@')[1]) || /mailer-daemon|postmaster/.test(fromAddr);
        const bulk = /list-id|list-unsubscribe|precedence:\s*(bulk|list|junk)/i.test(msg.headers ? msg.headers.toString() : '');
        if (known || (fromAddr !== b.user.toLowerCase() && !bulk && (msg.size || 0) < 20 * 1024 * 1024)) wanted.push(msg.uid);
        lastUid = Math.max(lastUid, msg.uid);
      }
    }
    for (const uid of wanted) {
      const m = await client.fetchOne(String(uid), { source: true }, { uid: true });
      try {
        const r = await processRaw(m.source, { ownAddress: b.user, mailboxUserId: b.userId });
        if (r.status === 'saved') summary.saved++;
        else if (r.status === 'candidate') summary.candidates = (summary.candidates || 0) + 1;
        else if (r.status === 'bounce') summary.bounces = (summary.bounces || 0) + 1;
        else summary.ignored++;
      } catch (e) {
        console.error('[bandeja] error procesando mensaje', uid, e.message);
      }
    }
    setSetting('imap_uidvalidity' + b.key, validity);
    setSetting('imap_last_uid' + b.key, lastUid);
  } finally {
    lock.release();
  }
  try {
    await checkSent(client, b, summary);
  } catch (e) {
    console.error('[enviados]', b.label, e.message);
  }
  await client.logout().catch(() => {});
}

async function checkInbox() {
  if (running) return running;
  running = (async () => {
    const boxes = mailboxes();
    if (!boxes.length) return (lastResult = { ok: false, error: 'Bandeja no configurada (falta IMAP/SMTP usuario o contraseña)', at: new Date().toISOString() });
    const summary = { ok: true, scanned: 0, saved: 0, ignored: 0, at: new Date().toISOString(), boxes: [] };
    for (const b of boxes) {
      let error = null;
      try {
        await checkMailbox(b, summary);
      } catch (e) {
        error = /auth|credentials|invalid/i.test(e.message + (e.responseText || ''))
          ? 'No se pudo entrar al correo: revisa la contraseña de aplicación'
          : e.message;
      }
      summary.boxes.push({ mailbox: b.label, ok: !error, error });
      // alert only after several consecutive failures (avoid noise from a transient network error)
      const fails = error ? Number(getSetting('inbox_failures' + b.key) || 0) + 1 : 0;
      setSetting('inbox_failures' + b.key, fails);
      if (b.userId) {
        if (error && fails >= 3) mail.markError(b.userId, error);
        if (!error) mail.markOk(b.userId);
      } else if (error) {
        summary.ok = false;
        summary.error = error;
      }
      if (fails === 3) {
        alerts.alert('bandeja' + b.key, `La app no puede leer las respuestas del correo ${b.label}`,
          `Falló ${fails} veces seguidas.\nError: ${error}\n\nMientras tanto las respuestas de proveedores que lleguen a ese correo no se registran solas.` +
          (b.userId ? '\nEl usuario puede volver a conectarlo en Inicio → Mi cuenta → Mi correo.' : '')).catch(() => {});
      }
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
  // always poll: personal mailboxes can be connected at any time
  const ms = cfg().minutes * 60000;
  setTimeout(() => checkInbox().catch(() => {}), 5000);
  setInterval(() => { if (mailboxes().length) checkInbox().catch(() => {}); }, ms).unref();
  console.log(`📥 Revisando respuestas de proveedores cada ${cfg().minutes} min${inboxConfigured() ? ' en ' + cfg().user : ''} (+ correos personales conectados)`);
}

module.exports = { assignReply, markResponded, scoreCandidate, processRaw, processSent, checkInbox, startPolling, lastCheck, inboxConfigured, extractPrice, stripQuoted, ATTACH_DIR };
