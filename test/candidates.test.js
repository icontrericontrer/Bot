const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cotizador-cand-'));
delete process.env.APP_PASSWORD;
process.env.AUTH_DISABLED = '1';
delete process.env.SMTP_HOST;
const app = require('../src/server');
const inbox = require('../src/inbox');
const msg = require('../src/messaging');

let base, server;
test.before(() => new Promise((r) => { server = app.listen(0, () => { base = `http://localhost:${server.address().port}/api`; r(); }); }));
test.after(() => server.close());
const call = async (p, method = 'GET', body) => {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const txt = await r.text();
  try { return { status: r.status, data: JSON.parse(txt) }; } catch (e) { throw new Error(`${method} ${p} -> ${r.status}: ${txt.slice(0, 300)}`); }
};
const eml = ({ from, subject, body, headers = [], attachment }) => {
  const head = [`From: ${from}`, 'To: ignacio@legadocondor.cl', `Subject: ${subject}`, `Message-ID: <${Math.random().toString(36).slice(2)}@t>`,
    'Date: Tue, 08 Dec 2026 09:00:00 -0300', 'MIME-Version: 1.0', ...headers, 'Content-Type: multipart/mixed; boundary="B"'].join('\r\n');
  let out = `${head}\r\n\r\n--B\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n`;
  if (attachment) out += `--B\r\nContent-Type: application/pdf; name="${attachment}"\r\nContent-Disposition: attachment; filename="${attachment}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from('%PDF').toString('base64')}\r\n`;
  return Buffer.from(out + '--B--\r\n');
};
const proc = (o) => inbox.processRaw(eml(o), { ownAddress: 'ignacio@legadocondor.cl' });

test('el email pide responder en la misma cadena con el código', () => {
  const t = msg.TEMPLATES.solicitud({ code: 'COT-0007', items: [{ type: 'Carpa', quantity: 1 }] }, { company: 'X', equipment_types: ['Carpa'] });
  assert.match(t.text, /botón "Responder" de este mismo correo, sin cambiar el asunto, e indique el número de cotización COT-0007/);
  assert.match(t.html, /«Responder»/);
  assert.match(t.html, /sin cambiar el asunto/);
});

test('posibles respuestas: detectar, asignar, descartar, restaurar y eliminar', async () => {
  const sur = (await call('/suppliers', 'POST', { company: 'Pantallas Sur', email: 'pedro@pantallassur.cl', equipment_types: ['Pantalla LED'] })).data;
  const gen = (await call('/suppliers', 'POST', { company: 'Generadores Max', email: 'luis@genmax.cl', equipment_types: ['Generador eléctrico'] })).data;
  await call('/quotes', 'POST', { items: [{ type: 'Generador eléctrico', model: '100 kVA', quantity: 1 }], event_name: 'Concierto Parque', supplier_ids: [gen.id], send_whatsapp: false });
  const q = (await call('/quotes', 'POST', { items: [{ type: 'Pantalla LED', model: 'P3', quantity: 4 }], event_name: 'Feria Navidad', address: 'Av Providencia 1234', supplier_ids: [sur.id], send_whatsapp: false })).data.quote;

  // 1. proveedor escribe un correo nuevo, sin código
  let r = await proc({ from: 'Pedro <pedro@pantallassur.cl>', subject: 'Propuesta pantallas', body: 'Hola Ignacio, para la Feria Navidad las 4 pantallas P3 quedan en $430.000 + IVA.', attachment: 'Cotizacion 88.pdf' });
  assert.equal(r.status, 'candidate');
  assert.equal(r.suggestedQuoteId, q.id);
  assert.equal(r.suggestedSupplierId, sur.id);
  const candId = r.replyId;

  // 2. desconocido que menciona el evento y el precio
  r = await proc({ from: 'Rosa <rosa@eventosrosa.cl>', subject: 'Cotización pantallas', body: 'Les envío cotización para Feria Navidad: pantalla LED 4 unidades, valor $500.000.' });
  assert.equal(r.status, 'candidate');
  assert.equal(r.suggestedQuoteId, q.id);
  assert.equal(r.suggestedSupplierId, null);
  const unknownId = r.replyId;

  // 3. ignorados: correo personal, boletín
  assert.equal((await proc({ from: 'Amigo <amigo@gmail.com>', subject: 'Almuerzo', body: '¿Almorzamos el jueves?' })).status, 'ignored');
  assert.equal((await proc({ from: 'Tienda <news@tienda.cl>', subject: 'Ofertas en pantallas LED', body: 'Precio especial $99.990', headers: ['List-Unsubscribe: <mailto:x@tienda.cl>'] })).status, 'ignored');

  // la cotización NO se marca como respondida hasta asignar
  let full = (await call(`/quotes/${q.id}`)).data;
  assert.equal(full.suppliers[0].status, 'enviada');
  assert.equal(full.replies.length, 0);
  assert.equal((await call('/inbox')).data.pending, 2);

  const list = (await call('/inbox/candidates')).data;
  assert.equal(list.rows.length, 2);
  const c = list.rows.find((x) => x.id === candId);
  assert.equal(c.suggested_code, q.code);
  assert.match(c.reason, /Remitente es Pantallas Sur/);
  assert.match(c.reason, /Feria Navidad/);
  assert.equal(c.attachments[0].name, 'Cotizacion 88.pdf');
  assert.ok(list.quotes.find((x) => x.id === q.id).suppliers.length === 1);

  // asignar
  const a = await call(`/replies/${candId}/assign`, 'POST', { quote_id: q.id, supplier_id: sur.id });
  assert.equal(a.status, 200);
  full = a.data.quote;
  assert.equal(full.suppliers[0].status, 'respondida');
  assert.equal(full.suppliers[0].price, '$430.000 + IVA');
  assert.equal(full.replies.length, 1);
  assert.equal((await call('/inbox')).data.pending, 1);
  assert.equal((await call(`/replies/${unknownId}/assign`, 'POST', { quote_id: q.id, supplier_id: gen.id })).status, 400, 'proveedor no invitado');

  // descartar → restaurar → descartar → eliminar
  assert.equal((await call(`/replies/${unknownId}`, 'DELETE')).status, 400, 'no se borra sin descartar');
  await call(`/replies/${unknownId}/discard`, 'POST');
  assert.equal((await call('/inbox/candidates')).data.rows.length, 0);
  assert.equal((await call('/inbox/candidates?state=descartada')).data.rows.length, 1);
  await call(`/replies/${unknownId}/restore`, 'POST');
  assert.equal((await call('/inbox/candidates')).data.rows.length, 1);
  await call(`/replies/${unknownId}/discard`, 'POST');
  assert.equal((await call(`/replies/${unknownId}`, 'DELETE')).status, 200);
  assert.equal((await call('/inbox/candidates?state=descartada')).data.rows.length, 0);
});
