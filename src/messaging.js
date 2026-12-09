const nodemailer = require('nodemailer');

const cfg = () => ({
  company: process.env.COMPANY_NAME || 'Nuestra empresa',
  sender: process.env.SENDER_NAME || '',
  senderPhone: process.env.SENDER_PHONE || '',
});

let transporter = null;
function emailConfigured() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}
function getTransporter() {
  if (!transporter && emailConfigured()) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 465),
      secure: String(process.env.SMTP_SECURE ?? 'true') !== 'false',
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return transporter;
}

function whatsappConfigured() {
  return Boolean(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);
}

// ---------- formatting helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtDate(value) {
  if (!value) return '';
  const hasTime = value.includes('T');
  const d = new Date(hasTime ? value : value + 'T00:00');
  if (Number.isNaN(d.getTime())) return value;
  const opts = { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' };
  let s = d.toLocaleDateString('es', opts);
  if (hasTime) s += ' a las ' + d.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', hour12: false });
  return s;
}

/** Items relevant for a supplier (only the equipment types they handle). */
function itemsFor(quote, supplier) {
  const types = (supplier?.equipment_types || []).map((t) => t.toLowerCase());
  const filtered = quote.items.filter((i) => types.includes(String(i.type).toLowerCase()));
  return filtered.length ? filtered : quote.items;
}

function detailRows(quote) {
  const rows = [];
  if (quote.ot_number) rows.push(['N° OT', quote.ot_number]);
  if (quote.event_name) rows.push(['Evento', quote.event_name]);
  if (quote.address) rows.push(['Dirección del evento', quote.address]);
  const modern = quote.start_at || quote.end_at;
  if (!modern && quote.needed_date) rows.push(['Fecha requerida', fmtDate(quote.needed_date)]);
  if (quote.entry_at) rows.push(['Montaje', fmtDate(quote.entry_at)]);
  if (quote.start_at) rows.push(['Inicio del evento', fmtDate(quote.start_at)]);
  if (quote.end_at) rows.push(['Término del evento', fmtDate(quote.end_at)]);
  if (!modern && quote.exit_at) rows.push(['Salida / desmontaje', fmtDate(quote.exit_at)]);
  const log = [];
  if (quote.logistics_delivery) log.push('Ida (llevar el equipo para el montaje)');
  if (quote.logistics_pickup) log.push('Vuelta (retirar el equipo al término del evento)');
  rows.push(['Logística requerida', log.length ? log.join(' · ') : 'No (sin transporte)']);
  if (quote.notes) rows.push(['Observaciones', quote.notes]);
  return rows;
}

function layout(title, bodyHtml) {
  return `<!doctype html><html><body style="margin:0;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#1f2933">
<div style="max-width:620px;margin:0 auto;padding:24px 16px">
<div style="background:#fff;border-radius:12px;padding:24px;border:1px solid #e4e7eb">
<h2 style="margin:0 0 16px;font-size:20px;color:#0b0b0c;border-left:4px solid #e30613;padding-left:10px">${esc(title)}</h2>
${bodyHtml}
</div>
<p style="font-size:12px;color:#7b8794;text-align:center;margin-top:16px">${esc(cfg().company)}</p>
</div></body></html>`;
}

function sender(quote) {
  const c = cfg();
  return { ...c, sender: quote?.created_by_name || c.sender, senderPhone: quote?.created_by_name ? quote.created_by_phone || '' : c.senderPhone };
}
// the creator's own "pie de firma" (Mi cuenta) replaces the default name / company / phone lines
const ownSignature = (quote) => String(quote?.created_by_signature || '').trim();
function signature(quote) {
  if (ownSignature(quote)) return `<p style="margin-top:24px">Saludos cordiales,<br>${ownSignature(quote).split('\n').map((l) => esc(l)).join('<br>')}</p>`;
  const c = sender(quote);
  const lines = [c.sender ? `<strong>${esc(c.sender)}</strong>` : '', c.sender ? esc(c.company) : `<strong>${esc(c.company)}</strong>`, esc(c.senderPhone)].filter(Boolean);
  return `<p style="margin-top:24px">Saludos cordiales,<br>${lines.join('<br>')}</p>`;
}
function signatureText(quote) {
  if (ownSignature(quote)) return `Saludos cordiales,\n${ownSignature(quote)}`;
  const c = sender(quote);
  return ['Saludos cordiales,', c.sender, c.company, c.senderPhone].filter(Boolean).join('\n');
}

// ---------- templates ----------
function replyBox(code) {
  return `<div style="margin:16px 0;padding:12px 14px;border-radius:10px;background:#fff4e0;border:1px solid #f5c26b;color:#7a4a00">
<strong>📩 Para responder:</strong> por favor use el botón <strong>«Responder»</strong> de este mismo correo, <strong>sin cambiar el asunto</strong>,
e indique el número de cotización <strong>${esc(code)}</strong> en su respuesta. Así su propuesta queda registrada automáticamente.</div>`;
}
const replyText = (code) =>
  `IMPORTANTE: para responder use el botón "Responder" de este mismo correo, sin cambiar el asunto, e indique el número de cotización ${code} en su respuesta.`;

function requestTemplate(quote, supplier) {
  const items = itemsFor(quote, supplier);
  const subject = `Solicitud de cotización ${quote.code}${quote.event_name ? ' – ' + quote.event_name : ''}`;
  const itemsHtml = `<table style="width:100%;border-collapse:collapse;margin:8px 0 16px">
<tr style="background:#eef4fb"><th style="text-align:left;padding:8px;border:1px solid #d9e2ec">Tipo de equipo</th><th style="text-align:left;padding:8px;border:1px solid #d9e2ec">Modelo</th><th style="text-align:right;padding:8px;border:1px solid #d9e2ec">Cantidad</th></tr>
${items.map((i) => `<tr><td style="padding:8px;border:1px solid #d9e2ec">${esc(i.type)}</td><td style="padding:8px;border:1px solid #d9e2ec">${esc(i.model || '—')}</td><td style="padding:8px;border:1px solid #d9e2ec;text-align:right">${esc(i.quantity)}</td></tr>`).join('')}
</table>`;
  const rowsHtml = `<table style="width:100%;border-collapse:collapse">${detailRows(quote)
    .map(([k, v]) => `<tr><td style="padding:6px 8px 6px 0;color:#52606d;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:6px 0"><strong>${esc(v)}</strong></td></tr>`)
    .join('')}</table>`;
  const html = layout(subject, `
<p>Hola ${esc(supplier.contact || supplier.company)},</p>
<p>Le solicitamos por favor una cotización para el siguiente requerimiento (<strong>N° ${esc(quote.code)}</strong>):</p>
${replyBox(quote.code)}
${itemsHtml}
${rowsHtml}
<p style="margin-top:16px">Agradeceríamos que en su respuesta indique <strong>valor total, disponibilidad y condiciones</strong>.</p>
<p style="color:#7a4a00"><strong>Recuerde:</strong> responda directamente a este correo indicando la cotización <strong>${esc(quote.code)}</strong>.</p>
${signature(quote)}`);

  const text = [
    `Hola ${supplier.contact || supplier.company},`,
    '',
    `Le solicitamos una cotización (N° ${quote.code}):`,
    '',
    replyText(quote.code),
    '',
    ...items.map((i) => `• ${i.quantity} x ${i.type}${i.model ? ' – modelo ' + i.model : ''}`),
    '',
    ...detailRows(quote).map(([k, v]) => `${k}: ${v}`),
    '',
    'Por favor indique valor total, disponibilidad y condiciones.',
    `Recuerde: responda directamente a este correo indicando la cotización ${quote.code}.`,
    '',
    signatureText(quote),
  ].join('\n');
  return { subject, html, text };
}

function approvalTemplate(quote, supplier, qs) {
  const subject = `Cotización ${quote.code} APROBADA${quote.event_name ? ' – ' + quote.event_name : ''}`;
  const items = itemsFor(quote, supplier);
  const html = layout(subject, `
<p>Hola ${esc(supplier.contact || supplier.company)},</p>
<p>¡Buenas noticias! Le confirmamos que <strong>su cotización ha sido aprobada</strong> y queremos trabajar con ustedes en este servicio.</p>
<ul>${items.map((i) => `<li>${esc(i.quantity)} x ${esc(i.type)}${i.model ? ' – ' + esc(i.model) : ''}</li>`).join('')}</ul>
${qs?.price ? `<p>Valor acordado: <strong>${esc(qs.price)}</strong></p>` : ''}
${qs?.final_message ? `<p>${esc(qs.final_message).replace(/\n/g, '<br>')}</p>` : ''}
<table style="width:100%;border-collapse:collapse">${detailRows(quote)
    .map(([k, v]) => `<tr><td style="padding:6px 8px 6px 0;color:#52606d;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:6px 0"><strong>${esc(v)}</strong></td></tr>`)
    .join('')}</table>
<p style="margin-top:16px">Por favor confírmenos la recepción <strong>respondiendo a este mismo correo</strong> (cotización ${esc(quote.code)}) y los próximos pasos (orden de compra, factura, coordinación de logística).</p>
${signature(quote)}`);
  const text = [
    `Hola ${supplier.contact || supplier.company},`,
    '',
    `Le confirmamos que su cotización ${quote.code} ha sido APROBADA.`,
    ...items.map((i) => `• ${i.quantity} x ${i.type}${i.model ? ' – ' + i.model : ''}`),
    qs?.price ? `Valor acordado: ${qs.price}` : '',
    qs?.final_message ? `\n${qs.final_message}` : '',
    '',
    ...detailRows(quote).map(([k, v]) => `${k}: ${v}`),
    '',
    `Por favor confírmenos la recepción respondiendo a este mismo correo (cotización ${quote.code}) y los próximos pasos.`,
    '',
    signatureText(quote),
  ].filter((l) => l !== null).join('\n');
  return { subject, html, text };
}

function rejectionTemplate(quote, supplier) {
  const subject = `Cotización ${quote.code}${quote.event_name ? ' – ' + quote.event_name : ''}: gracias por su propuesta`;
  const html = layout(subject, `
<p>Hola ${esc(supplier.contact || supplier.company)},</p>
<p>Muchas gracias por su tiempo y por la cotización enviada para <strong>${esc(quote.event_name || quote.code)}</strong>.</p>
<p>Le informamos que en esta oportunidad se ha decidido no avanzar con esta propuesta. Agradecemos mucho su disposición y esperamos contar con ustedes en los próximos proyectos.</p>
${signature(quote)}`);
  const text = `Hola ${supplier.contact || supplier.company},\n\nMuchas gracias por su tiempo y por la cotización enviada para ${quote.event_name || quote.code}.\n\nLe informamos que en esta oportunidad se ha decidido no avanzar con esta propuesta. Agradecemos mucho su disposición y esperamos contar con ustedes en los próximos proyectos.\n\n${signatureText(quote)}`;
  return { subject, html, text };
}

function cancellationTemplate(quote, supplier) {
  const subject = `Cotización ${quote.code}${quote.event_name ? ' – ' + quote.event_name : ''}: solicitud cancelada`;
  const html = layout(subject, `
<p>Hola ${esc(supplier.contact || supplier.company)},</p>
<p>Le informamos que la solicitud de cotización <strong>${esc(quote.code)}</strong> ha sido cancelada por decisión interna de la compañía. De igual forma, muchas gracias por su tiempo y disposición.</p>
${signature(quote)}`);
  const text = `Hola ${supplier.contact || supplier.company},\n\nLe informamos que la solicitud de cotización ${quote.code} ha sido cancelada por decisión interna de la compañía. De igual forma, muchas gracias por su tiempo y disposición.\n\n${signatureText(quote)}`;
  return { subject, html, text };
}

/** To the person in charge of purchase orders, once a quote is assigned. */
function purchaseOrderTemplate(quote, supplier, qs, { assignedBy = '', appUrl = '' } = {}) {
  const subject = `Generar orden de compra: ${quote.code}${quote.ot_number ? ' · OT ' + quote.ot_number : ''} – ${supplier.company}`;
  const items = itemsFor(quote, supplier);
  const supRows = [
    ['Proveedor', supplier.company], ['Contacto', supplier.contact], ['Email', supplier.email],
    ['Teléfono', supplier.phone || supplier.whatsapp], ['Valor acordado', qs?.price || '(sin valor registrado)'],
  ].filter(([, v]) => v);
  const who = [
    quote.created_by_name && ['Cotización creada por', quote.created_by_name],
    assignedBy && ['Asignada por', assignedBy],
  ].filter(Boolean);
  const table = (rows) => `<table style="width:100%;border-collapse:collapse">${rows
    .map(([k, v]) => `<tr><td style="padding:6px 8px 6px 0;color:#52606d;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:6px 0"><strong>${esc(v)}</strong></td></tr>`).join('')}</table>`;
  const html = layout(subject, `
<p>Hola,</p>
<p>La cotización <strong>${esc(quote.code)}</strong>${quote.event_name ? ` (${esc(quote.event_name)})` : ''} fue <strong>asignada a ${esc(supplier.company)}</strong>. Por favor generar la <strong>orden de compra</strong>.</p>
<h3 style="font-size:15px;margin:18px 0 6px">Proveedor</h3>
${table(supRows)}
${qs?.final_message ? `<p style="margin-top:10px"><em>Mensaje enviado al proveedor:</em> ${esc(qs.final_message).replace(/\n/g, '<br>')}</p>` : ''}
<h3 style="font-size:15px;margin:18px 0 6px">Equipos</h3>
<ul>${items.map((i) => `<li>${esc(i.quantity)} x ${esc(i.type)}${i.model ? ' – ' + esc(i.model) : ''}</li>`).join('')}</ul>
<h3 style="font-size:15px;margin:18px 0 6px">Evento</h3>
${table([...detailRows(quote), ...who])}
${appUrl ? `<p style="margin-top:16px"><a href="${esc(appUrl)}" style="color:#e30613;font-weight:bold">Ver la cotización en la app</a></p>` : ''}
<p style="color:#7b8794;font-size:12px;margin-top:20px">Correo automático del Cotizador RLA SAV.</p>`);
  const text = [
    'Hola,', '',
    `La cotización ${quote.code}${quote.event_name ? ` (${quote.event_name})` : ''} fue asignada a ${supplier.company}. Por favor generar la orden de compra.`, '',
    'PROVEEDOR', ...supRows.map(([k, v]) => `${k}: ${v}`),
    qs?.final_message ? `Mensaje enviado al proveedor: ${qs.final_message}` : '', '',
    'EQUIPOS', ...items.map((i) => `• ${i.quantity} x ${i.type}${i.model ? ' – ' + i.model : ''}`), '',
    'EVENTO', ...[...detailRows(quote), ...who].map(([k, v]) => `${k}: ${v}`),
    appUrl ? `\nVer en la app: ${appUrl}` : '',
  ].join('\n');
  return { subject, html, text };
}

const TEMPLATES = {
  solicitud: requestTemplate,
  aprobacion: approvalTemplate,
  rechazo: rejectionTemplate,
  cancelacion: cancellationTemplate,
};

// ---------- senders ----------
const personal = new Map();
function accountTransport(acc) {
  const k = `${acc.userId}|${acc.version}`;
  if (!personal.has(k)) personal.set(k, nodemailer.createTransport(acc.smtp));
  return personal.get(k);
}

const APP_HEADERS = { 'X-Cotizador': 'RLA SAV' };
async function sendEmail(to, { subject, html, text, isAlert = false, bcc = '', account = null, exclude = [] }) {
  if (!to) return { status: 'omitido', error: 'Proveedor sin email' };
  // hidden copies: never to the recipient itself nor to an excluded address (another supplier of the same quote)
  const skip = new Set([String(to).toLowerCase(), ...exclude.map((e) => String(e).toLowerCase())]);
  const bccList = isAlert ? '' : [...new Set([process.env.MAIL_BCC, bcc].filter(Boolean).map((x) => x.trim().toLowerCase()))]
    .filter((x) => !skip.has(x)).join(', ');
  if (account) {
    // personal mailbox of the user who created the quote
    try {
      await accountTransport(account).sendMail({
        from: { name: account.name, address: account.email }, to, subject, html, text, headers: APP_HEADERS,
        bcc: bccList || undefined,
      });
      return { status: 'enviado', from: account.email };
    } catch (e) {
      return { status: 'error', error: e.message, from: account.email };
    }
  }
  const t = getTransporter();
  if (!t) {
    console.log(`[email simulado] -> ${to} | ${subject}`);
    return { status: 'simulado', error: 'SMTP no configurado' };
  }
  try {
    await t.sendMail({
      from: process.env.MAIL_FROM || process.env.SMTP_USER,
      to,
      bcc: bccList || undefined,
      subject,
      html,
      text,
      headers: APP_HEADERS,
    });
    return { status: 'enviado' };
  } catch (e) {
    return { status: 'error', error: e.message };
  }
}

function normalizePhone(p) {
  return String(p || '').replace(/[^\d]/g, '');
}

async function sendWhatsapp(phone, text) {
  const to = normalizePhone(phone);
  if (!to) return { status: 'omitido', error: 'Proveedor sin WhatsApp' };
  if (!whatsappConfigured()) return { status: 'simulado', error: 'WhatsApp Business aún no conectado' };
  const url = `https://graph.facebook.com/v21.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`;
  const template = process.env.WHATSAPP_TEMPLATE;
  const body = template
    ? {
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: {
          name: template,
          language: { code: process.env.WHATSAPP_TEMPLATE_LANG || 'es' },
          components: [{ type: 'body', parameters: [{ type: 'text', text: text.slice(0, 1000).replace(/\n+/g, ' | ') }] }],
        },
      }
    : { messaging_product: 'whatsapp', to, type: 'text', text: { body: text.slice(0, 4000) } };
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) return { status: 'error', error: `WhatsApp API ${r.status}: ${(await r.text()).slice(0, 300)}` };
    return { status: 'enviado' };
  } catch (e) {
    return { status: 'error', error: e.message };
  }
}

module.exports = {
  purchaseOrderTemplate,
  TEMPLATES,
  sendEmail,
  sendWhatsapp,
  emailConfigured,
  whatsappConfigured,
  normalizePhone,
};
