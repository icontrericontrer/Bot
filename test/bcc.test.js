const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// capture every email instead of sending it
const sent = [];
const nodemailer = require('nodemailer');
nodemailer.createTransport = () => ({ sendMail: async (m) => { sent.push(m); return {}; }, verify: async () => true });
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cotizador-bcc-'));
process.env.AUTH_DISABLED = '1';
delete process.env.APP_PASSWORD;
Object.assign(process.env, { SMTP_HOST: 'smtp.test', SMTP_USER: 'casilla@empresa.cl', SMTP_PASS: 'x', MAIL_BCC: 'ganador@prov.cl' });
const app = require('../src/server');

test('aprobación solo al ganador y agradecimiento solo a los demás (sin copias cruzadas)', async () => {
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://localhost:${server.address().port}/api`;
  const call = async (p, method = 'GET', body) => (await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })).json();
  const a = await call('/suppliers', 'POST', { company: 'Ganador', email: 'ganador@prov.cl', equipment_types: ['Audio'] });
  const b = await call('/suppliers', 'POST', { company: 'Perdedor', email: 'perdedor@prov.cl', equipment_types: ['Audio'] });
  const q = (await call('/quotes', 'POST', { items: [{ type: 'Audio', quantity: 1 }], supplier_ids: [a.id, b.id], send_whatsapp: false })).quote;
  sent.length = 0;
  await call(`/quotes/${q.id}/award`, 'POST', { supplier_id: a.id, send_whatsapp: false });
  const all = (m) => [m.to, m.bcc].filter(Boolean).join(',').split(/,\s*/);
  const approval = sent.filter((m) => /APROBADA/.test(m.subject));
  const thanks = sent.filter((m) => /gracias por su propuesta/.test(m.subject));
  assert.deepEqual(approval.flatMap(all), ['ganador@prov.cl']);
  // MAIL_BCC is the winner's address here: it must NOT get the thank-you email as a hidden copy
  assert.deepEqual(thanks.flatMap(all), ['perdedor@prov.cl']);
  // the purchase-order manager gets the data of the assignment
  const po = sent.filter((m) => /orden de compra/i.test(m.subject));
  assert.equal(po.length, 1);
  assert.equal(po[0].to, 'ignacio@legadocondor.cl');
  assert.match(po[0].subject, /COT-0001 – Ganador/);
  assert.match(po[0].text, /Proveedor: Ganador/);
  // it can be changed (or emptied) by the administrator
  await fetch(base + '/settings/purchase', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'compras@rla.cl' }) });
  assert.equal((await call('/settings/purchase')).email, 'compras@rla.cl');
  // equipment that is not in the list goes as "Otros"
  const q2 = (await call('/quotes', 'POST', { items: [{ type: 'Drone con cámara', model: '4K', quantity: 1 }], supplier_ids: [a.id], send_whatsapp: false })).quote;
  assert.deepEqual(q2.items[0], { type: 'Otros', model: 'Drone con cámara – 4K', quantity: 1 });
  server.close();
  delete process.env.MAIL_BCC;
  for (const k of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS']) delete process.env[k];
});
