const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cotizador-alerts-'));
process.env.ADMIN_EMAIL = 'ignacio@legadocondor.cl';
delete process.env.APP_PASSWORD;
process.env.AUTH_DISABLED = '1';
const msg = require('../src/messaging');
const { setSetting } = require('../src/db');

// capture every email instead of sending it
const sent = [];
msg.sendEmail = async (to, t) => {
  sent.push({ to, ...t });
  if (to === 'malo@proveedor.cl') return { status: 'error', error: '550 5.1.1 mailbox unavailable' };
  return { status: 'enviado' };
};
const app = require('../src/server');
const inbox = require('../src/inbox');
const alerts = require('../src/alerts');

let base, server;
test.before(() => new Promise((r) => { server = app.listen(0, () => { base = `http://localhost:${server.address().port}/api`; r(); }); }));
test.after(() => server.close());
const call = async (p, method = 'GET', body) => {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
};
const toAdmin = () => sent.filter((m) => m.to === 'ignacio@legadocondor.cl' && m.isAlert);
const wait = () => new Promise((r) => setTimeout(r, 50));

test('error al enviar → aviso al administrador (sin repetir)', async () => {
  const s = (await call('/suppliers', 'POST', { company: 'Proveedor Malo', email: 'malo@proveedor.cl', equipment_types: ['Carpa'] })).data;
  await call('/quotes', 'POST', { items: [{ type: 'Carpa', quantity: 1 }], supplier_ids: [s.id], send_whatsapp: false });
  await wait();
  assert.equal(toAdmin().length, 1);
  assert.match(toAdmin()[0].subject, /No se pudo enviar un email a Proveedor Malo/);
  assert.match(toAdmin()[0].text, /550 5\.1\.1/);
  await call('/quotes', 'POST', { items: [{ type: 'Carpa', quantity: 1 }], supplier_ids: [s.id], send_whatsapp: false });
  await wait();
  assert.equal(toAdmin().length, 1, 'mismo problema no se repite dentro de 30 min');
  const a = (await call('/alerts')).data;
  assert.equal(a.alerts.length, 2, 'pero queda registrado en la app');
  assert.equal(a.unseen, 2);
  await call('/alerts/seen', 'POST');
  assert.equal((await call('/alerts')).data.unseen, 0);
});

test('rebote (no le llegó) → marca el mensaje y avisa', async () => {
  const s = (await call('/suppliers', 'POST', { company: 'Pantallas Sur', email: 'pedro@pantallassur.cl', equipment_types: ['Pantalla LED'] })).data;
  const q = (await call('/quotes', 'POST', { items: [{ type: 'Pantalla LED', quantity: 2 }], supplier_ids: [s.id], send_whatsapp: false })).data.quote;
  const before = toAdmin().length;
  const raw = Buffer.from([
    'From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>', 'To: ignacio@legadocondor.cl',
    'Subject: Delivery Status Notification (Failure)', 'Message-ID: <bounce1@google.com>', 'X-Failed-Recipients: pedro@pantallassur.cl',
    'Auto-Submitted: auto-replied', 'MIME-Version: 1.0', 'Content-Type: multipart/report; report-type=delivery-status; boundary="R"', '',
    '--R', 'Content-Type: text/plain; charset=utf-8', '', 'No se ha encontrado la dirección', '',
    "Tu mensaje no se ha entregado a pedro@pantallassur.cl porque no se ha encontrado la dirección.", '',
    '--R', 'Content-Type: message/delivery-status', '', 'Final-Recipient: rfc822; pedro@pantallassur.cl', 'Action: failed', 'Status: 5.1.1',
    'Diagnostic-Code: smtp; 550 5.1.1 The email account that you tried to reach does not exist.', '',
    '--R', 'Content-Type: text/rfc822-headers', '', `Subject: Solicitud de cotización ${q.code}`, '', '--R--', '',
  ].join('\r\n'));
  const r = await inbox.processRaw(raw, { ownAddress: 'ignacio@legadocondor.cl' });
  assert.equal(r.status, 'bounce');
  assert.equal(r.quoteId, q.id);
  const full = (await call(`/quotes/${q.id}`)).data;
  const m = full.messages.find((x) => x.channel === 'email');
  assert.equal(m.status, 'rebotado');
  assert.match(m.error, /does not exist/);
  assert.equal(toAdmin().length, before + 1);
  assert.match(toAdmin().at(-1).subject, /no le llegó a Pantallas Sur/);
  assert.match(toAdmin().at(-1).text, new RegExp(q.code));
  assert.equal((await inbox.processRaw(raw)).status, 'duplicate');
});

test('caída detectada al volver', async () => {
  const before = toAdmin().length;
  setSetting('heartbeat', new Date(Date.now() - 45 * 60000).toISOString());
  setSetting('clean_shutdown', '');
  alerts.startHeartbeat({ handlers: false });
  await wait();
  assert.equal(toAdmin().length, before + 1);
  assert.match(toAdmin().at(-1).subject, /estuvo detenida/);
  assert.match(toAdmin().at(-1).text, /inesperada/);
});

test('botón de prueba y salud', async () => {
  const r = (await call('/alerts/test', 'POST')).data;
  assert.equal(r.emailed, 'enviado');
  assert.match(toAdmin().at(-1).subject, /Prueba de aviso/);
  assert.equal(toAdmin().at(-1).to, 'ignacio@legadocondor.cl');
  const h = await fetch(base.replace('/api', '') + '/healthz');
  assert.equal(h.status, 200);
});
