const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cotizador-inbox-'));
delete process.env.APP_PASSWORD;
process.env.AUTH_DISABLED = '1';
delete process.env.SMTP_HOST;
const app = require('../src/server');
const inbox = require('../src/inbox');

let base, server;
test.before(() => new Promise((r) => { server = app.listen(0, () => { base = `http://localhost:${server.address().port}/api`; r(); }); }));
test.after(() => server.close());
const call = async (p, method = 'GET', body) => {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
};

const eml = ({ from, subject, body, headers = '', attachment }) => {
  const b = 'XBOUNDARY';
  const head = [
    `From: ${from}`, 'To: Ignacio <ignacio@legadocondor.cl>', `Subject: ${subject}`,
    `Message-ID: <${Math.random().toString(36).slice(2)}@mail.test>`, 'Date: Mon, 07 Dec 2026 10:15:00 -0300', 'MIME-Version: 1.0',
    ...(headers ? [headers] : []), `Content-Type: multipart/mixed; boundary="${b}"`,
  ].join('\r\n');
  let out = `${head}\r\n\r\n--${b}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${body.replace(/\n/g, '\r\n')}\r\n`;
  if (attachment) out += `--${b}\r\nContent-Type: application/pdf; name="${attachment}"\r\nContent-Disposition: attachment; filename="${attachment}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from('%PDF-1.4 cotizacion').toString('base64')}\r\n`;
  return Buffer.from(out + `--${b}--\r\n`);
};

test('extractPrice', () => {
  assert.equal(inbox.extractPrice('Hola, el valor total es $450.000 + IVA. Saludos'), '$450.000 + IVA');
  assert.equal(inbox.extractPrice('Precio: 1.250.000 neto, entrega incluida'), '1.250.000 neto');
  assert.equal(inbox.extractPrice('Cotizamos USD 3,500.00 por los 4 equipos'), 'USD 3,500.00');
  assert.equal(inbox.extractPrice('El arriendo queda en 35 UF'), '35 UF');
  assert.equal(inbox.extractPrice('Tenemos disponibilidad, llámeme al +56 9 1234 5678'), null);
  assert.equal(inbox.extractPrice('Son 4 pantallas para el 15/12/2026'), null);
  assert.equal(inbox.extractPrice('Unitario $100.000, total $400.000'), '$400.000');
  assert.equal(inbox.extractPrice('Tengo dispoble a 2000$'), '2000$');
  assert.equal(inbox.extractPrice('Tengo disponible a 10.000$ + IVA'), '10.000$ + IVA');
});

test('stripQuoted', () => {
  const t = 'Hola Ignacio,\nValor $200.000\n\nEl lun, 7 dic 2026 a las 9:00, Ignacio <ignacio@legadocondor.cl> escribió:\n> Le solicitamos $999.999';
  assert.equal(inbox.stripQuoted(t), 'Hola Ignacio,\nValor $200.000');
});

test('respuestas de proveedores actualizan el funnel', async () => {
  const sur = (await call('/suppliers', 'POST', { company: 'Pantallas Sur', email: 'pedro@pantallassur.cl', equipment_types: ['Pantalla LED'] })).data;
  const led = (await call('/suppliers', 'POST', { company: 'LED Vision', email: 'ventas@ledvision.cl', equipment_types: ['Pantalla LED'] })).data;
  const gen = (await call('/suppliers', 'POST', { company: 'Gen Max', email: 'luis@gmail.com', equipment_types: ['Pantalla LED'] })).data;
  const q = (await call('/quotes', 'POST', { items: [{ type: 'Pantalla LED', quantity: 4 }], event_name: 'Feria', supplier_ids: [sur.id, led.id, gen.id], send_whatsapp: false })).data.quote;
  assert.equal(q.code, 'COT-0001');

  // 1. respuesta directa con precio y PDF, con historial citado que contiene otro monto
  let r = await inbox.processRaw(eml({
    from: 'Pedro Soto <Pedro@PantallasSur.cl>', subject: 'RE: Solicitud de cotización COT-0001 – Feria',
    body: 'Hola Ignacio,\n\nTenemos disponibilidad. El valor total es $450.000 + IVA, incluye ida y vuelta.\n\nSaludos\nPedro\n\nEl lun, 7 dic 2026 a las 9:00, Ignacio <ignacio@legadocondor.cl> escribió:\n> Le solicitamos una cotización COT-0001 por $1.000.000',
    attachment: 'Cotizacion 123.pdf',
  }), { ownAddress: 'ignacio@legadocondor.cl' });
  assert.equal(r.status, 'saved');
  assert.equal(r.price, '$450.000 + IVA');

  // 2. un colega del mismo dominio responde, sin precio
  r = await inbox.processRaw(eml({ from: 'Ana <ana@ledvision.cl>', subject: 'Re: Solicitud de cotización COT-0001', body: 'Hola, te adjunto nuestra propuesta en PDF.' }), { ownAddress: 'ignacio@legadocondor.cl' });
  assert.equal(r.status, 'saved');
  assert.equal(r.supplierId, led.id);
  assert.equal(r.price, null);

  // 3. ignorados
  const ign = async (o) => (await inbox.processRaw(eml(o), { ownAddress: 'ignacio@legadocondor.cl' })).status;
  assert.equal(await ign({ from: 'Luis <luis@gmail.com>', subject: 'Respuesta automática: COT-0001', body: 'Estoy fuera de la oficina' }), 'ignored');
  assert.equal(await ign({ from: 'Luis <luis@gmail.com>', subject: 'Re: COT-0001', body: 'x', headers: 'Auto-Submitted: auto-replied' }), 'ignored');
  assert.equal(await ign({ from: 'Ignacio <ignacio@legadocondor.cl>', subject: 'Solicitud de cotización COT-0001', body: 'copia oculta' }), 'ignored');
  assert.equal(await ign({ from: 'X <x@x.cl>', subject: 'Re: COT-9999', body: 'x' }), 'ignored');
  assert.equal(await ign({ from: 'X <x@x.cl>', subject: 'Hola', body: 'sin código' }), 'ignored');

  // 4. remitente desconocido con el código => se guarda sin proveedor y se puede asignar
  r = await inbox.processRaw(eml({ from: 'Otro <otro@hotmail.com>', subject: 'Re: COT-0001', body: 'Les cotizamos 380.000 pesos' }), { ownAddress: 'ignacio@legadocondor.cl' });
  assert.equal(r.status, 'saved');
  assert.equal(r.supplierId, null);
  assert.equal((await call('/inbox')).data.unmatched, 1);

  // estado de la cotización
  let full = (await call(`/quotes/${q.id}`)).data;
  const by = Object.fromEntries(full.suppliers.map((s) => [s.supplier_id, s]));
  assert.equal(by[sur.id].status, 'respondida');
  assert.equal(by[sur.id].price, '$450.000 + IVA');
  assert.ok(by[sur.id].responded_at);
  assert.equal(by[led.id].status, 'respondida');
  assert.equal(by[gen.id].status, 'enviada');
  assert.equal(full.replies.length, 3);
  const pdfReply = full.replies.find((x) => x.attachments.length);
  assert.equal(pdfReply.attachments[0].name, 'Cotizacion 123.pdf');
  assert.ok(!pdfReply.body.includes('1.000.000'), 'no incluye el historial citado');

  const f = await fetch(`${base}/replies/${pdfReply.id}/files/0`);
  assert.equal(f.status, 200);
  assert.equal(f.headers.get('content-type'), 'application/pdf');
  assert.match(await f.text(), /^%PDF/);

  // asignar la respuesta desconocida a Gen Max
  const unknown = full.replies.find((x) => !x.supplier_id);
  full = (await call(`/replies/${unknown.id}`, 'PUT', { supplier_id: gen.id })).data;
  const g = full.suppliers.find((s) => s.supplier_id === gen.id);
  assert.equal(g.status, 'respondida');
  assert.equal(g.price, '380.000 pesos');

  // funnel
  const st = (await call('/stats')).data;
  assert.equal(st.funnel.withResponse, 1);
  assert.equal(st.funnel.waitingWithResponse, 1);

  // duplicado
  const raw = eml({ from: 'Pedro <pedro@pantallassur.cl>', subject: 'Re: COT-0001', body: 'Valor $1.000' });
  await inbox.processRaw(raw);
  assert.equal((await inbox.processRaw(raw)).status, 'duplicate');

  // sin configuración IMAP
  const chk = (await call('/inbox/check', 'POST')).data;
  assert.equal(chk.ok, false);
});

test('respuesta desde nuestra propia casilla cuando es proveedor de la cotización', async () => {
  const own = 'ignacio@legadocondor.cl';
  const me = (await call('/suppliers', 'POST', { company: 'Proveedor Interno', email: 'Ignacio@legadocondor.cl', equipment_types: ['Audio'] })).data;
  const q = (await call('/quotes', 'POST', { items: [{ type: 'Audio', quantity: 20 }], event_name: 'ClaroVTR', supplier_ids: [me.id], send_whatsapp: false })).data.quote;
  // la solicitud original (enviada por nosotros) se sigue ignorando
  let r = await inbox.processRaw(eml({ from: `Ignacio <${own}>`, subject: `Solicitud de cotización ${q.code} – ClaroVTR`, body: 'Le solicitamos una cotización' }), { ownAddress: own });
  assert.equal(r.status, 'ignored');
  // la respuesta sí se registra
  r = await inbox.processRaw(eml({ from: `Ignacio <${own}>`, subject: `Re: Solicitud de cotización ${q.code} – ClaroVTR`, body: 'Tengo disponible a 10000$\nEnviado desde mi iPhone' }), { ownAddress: own });
  assert.equal(r.status, 'saved');
  assert.equal(r.supplierId, me.id);
  // nuestras respuestas a otra cotización donde no somos proveedor se ignoran
  r = await inbox.processRaw(eml({ from: `Ignacio <${own}>`, subject: 'Re: Solicitud de cotización COT-0001 – Feria', body: 'Gracias' }), { ownAddress: own });
  assert.equal(r.status, 'ignored');
});

test('negociación: nuestra respuesta desde Enviados, nueva oferta y valor final editable con vista previa', async () => {
  const s = (await call('/suppliers', 'POST', { company: 'Negocia Audio', contact: 'Rosa', email: 'rosa@negocia.cl', equipment_types: ['Audio / Sonido'] })).data;
  const q = (await call('/quotes', 'POST', { items: [{ type: 'Audio / Sonido', quantity: 4 }], event_name: 'Gala', supplier_ids: [s.id], send_whatsapp: false })).data.quote;
  const own = 'ignacio@legadocondor.cl';
  // 1) the supplier offers
  await inbox.processRaw(eml({ from: 'Rosa <rosa@negocia.cl>', subject: `Re: Solicitud de cotización ${q.code} – Gala`, body: 'El valor total es $900.000 + IVA' }), { ownAddress: own });
  // 2) we answer from Gmail (it lands in "Enviados")
  const sentEml = (subject, body, headers = '') => Buffer.from(eml({ from: `Ignacio <${own}>`, subject, body, headers }).toString().replace('To: Ignacio <ignacio@legadocondor.cl>', 'To: Rosa <rosa@negocia.cl>'));
  let r = await inbox.processSent(sentEml(`Re: Solicitud de cotización ${q.code} – Gala`, '¿Pueden mejorar el precio? Necesitamos bajar a 800.000'));
  assert.equal(r.status, 'sent');
  // copies of emails sent by the app itself are not taken as our reply
  assert.equal((await inbox.processSent(sentEml(`Re: Solicitud de cotización ${q.code} – Gala`, 'x', 'X-Cotizador: RLA SAV'))).status, 'ignored');
  assert.equal((await inbox.processSent(sentEml(`Solicitud de cotización ${q.code} – Gala`, 'Le solicitamos'))).status, 'ignored');
  // 3) the supplier lowers the price: the registered price follows the latest offer
  await inbox.processRaw(eml({ from: 'Rosa <rosa@negocia.cl>', subject: `Re: Solicitud de cotización ${q.code} – Gala`, body: 'Ok, lo dejamos en $820.000 + IVA' }), { ownAddress: own });
  let full = (await call(`/quotes/${q.id}`)).data;
  assert.deepEqual(full.replies.map((x) => x.direction), ['entrante', 'saliente', 'entrante']);
  assert.equal(full.suppliers[0].price, '$820.000 + IVA');
  // 4) preview with an adjusted value and a message, then accept
  const pv = (await call(`/quotes/${q.id}/preview/${s.id}?kind=aprobacion&price=${encodeURIComponent('$810.000 + IVA')}&message=${encodeURIComponent('Despacho el 17/12')}`)).data;
  assert.match(pv.html, /\$810\.000 \+ IVA/);
  assert.match(pv.html, /Despacho el 17\/12/);
  const aw = await call(`/quotes/${q.id}/award`, 'POST', { supplier_id: s.id, send_whatsapp: false, final_price: '$810.000 + IVA', message: 'Despacho el 17/12' });
  assert.equal(aw.status, 200);
  full = (await call(`/quotes/${q.id}`)).data;
  assert.equal(full.suppliers[0].price, '$810.000 + IVA');
});

test('textos nuevos y pie de firma propio', () => {
  const msg = require('../src/messaging');
  const q = { code: 'COT-0099', event_name: 'X', items: [{ type: 'Audio', quantity: 1 }], created_by_name: 'José', created_by_signature: 'José Landaeta\nJefe de Producción\nRLA' };
  const sup = { company: 'A' };
  assert.match(msg.TEMPLATES.cancelacion(q, sup).text, /cancelada por decisión interna de la compañía\. De igual forma, muchas gracias/);
  assert.match(msg.TEMPLATES.rechazo(q, sup).text, /se ha decidido no avanzar con esta propuesta\. Agradecemos mucho su disposición/);
  assert.match(msg.TEMPLATES.solicitud(q, sup).text, /Saludos cordiales,\nJosé Landaeta\nJefe de Producción\nRLA$/);
  assert.match(msg.TEMPLATES.solicitud(q, sup).html, /José Landaeta<br>Jefe de Producción<br>RLA/);
});
