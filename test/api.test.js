const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cotizador-'));
delete process.env.APP_PASSWORD;
process.env.AUTH_DISABLED = '1';
delete process.env.SMTP_HOST;
const app = require('../src/server');

let base, server;
test.before(() => new Promise((r) => { server = app.listen(0, () => { base = `http://localhost:${server.address().port}/api`; r(); }); }));
test.after(() => server.close());

const call = async (p, method = 'GET', body) => {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
};

test('flujo completo: proveedores → cotización → asignación', async () => {
  const a = (await call('/suppliers', 'POST', { company: 'Pantallas Sur', contact: 'Pedro', email: 'p@sur.cl', whatsapp: '+56 9 1111 2222', equipment_types: ['Pantalla LED'] })).data;
  const b = (await call('/suppliers', 'POST', { company: 'LED Vision', email: 'v@led.cl', equipment_types: ['Pantalla LED', 'Audio / Sonido'] })).data;
  const c = (await call('/suppliers', 'POST', { company: 'Generadores Max', email: 'g@max.cl', equipment_types: ['Generador eléctrico'] })).data;

  const led = (await call('/suppliers?type=' + encodeURIComponent('pantalla led'))).data;
  assert.deepEqual(led.map((s) => s.company).sort(), ['LED Vision', 'Pantallas Sur']);

  const r = await call('/quotes', 'POST', {
    items: [{ type: 'Pantalla LED', model: 'P3', quantity: 4 }], event_name: 'Feria', address: 'Av 123',
    needed_date: '2026-12-15', entry_at: '2026-12-14T08:00', exit_at: '2026-12-16T22:00',
    logistics_delivery: true, delivery_at: '2026-12-14T08:00', logistics_pickup: false,
    supplier_ids: [a.id, b.id],
  });
  assert.equal(r.status, 201);
  const q = r.data.quote;
  assert.equal(q.code, 'COT-0001');
  assert.equal(r.data.results.length, 2);
  assert.equal(r.data.results[0].email.status, 'simulado');
  assert.equal(r.data.results[0].whatsapp.status, 'simulado');

  const wa = (await call(`/quotes/${q.id}/whatsapp/${a.id}`)).data;
  assert.match(wa.url, /^https:\/\/wa\.me\/56911112222\?text=/);

  await call(`/quotes/${q.id}/suppliers/${a.id}`, 'PUT', { price: '$500.000' });
  let s = (await call('/stats')).data;
  assert.equal(s.funnel.waiting, 1);
  assert.equal(s.funnel.withResponse, 1);

  const aw = await call(`/quotes/${q.id}/award`, 'POST', { supplier_id: a.id, send_whatsapp: false });
  assert.equal(aw.status, 200);
  assert.equal(aw.data.quote.status, 'adjudicada');
  assert.deepEqual(aw.data.results.map((x) => x.kind).sort(), ['aprobacion', 'orden_compra', 'rechazo']);
  const byId = Object.fromEntries(aw.data.quote.suppliers.map((x) => [x.supplier_id, x.status]));
  assert.equal(byId[a.id], 'ganadora');
  assert.equal(byId[b.id], 'no_seleccionada');

  assert.equal((await call(`/quotes/${q.id}/award`, 'POST', { supplier_id: b.id })).status, 400);

  s = (await call('/stats')).data;
  assert.equal(s.funnel.awarded, 1);
  assert.equal(s.funnel.waiting, 0);
  const sur = s.bySupplier.find((x) => x.company === 'Pantallas Sur');
  assert.equal(sur.won, 1);

  // cancelar otra
  const q2 = (await call('/quotes', 'POST', { items: [{ type: 'Generador eléctrico', quantity: 1 }], supplier_ids: [c.id], send_whatsapp: false })).data.quote;
  const cn = await call(`/quotes/${q2.id}/cancel`, 'POST', {});
  assert.equal(cn.data.quote.status, 'cancelada');

  // proveedor con historial se desactiva, no se borra
  const del = (await call('/suppliers/' + b.id, 'DELETE')).data;
  assert.equal(del.deactivated, true);
  assert.equal((await call('/suppliers')).data.length, 2);

  // validaciones
  assert.equal((await call('/quotes', 'POST', { items: [], supplier_ids: [a.id] })).status, 400);
  assert.equal((await call('/quotes', 'POST', { items: [{ type: 'X' }], supplier_ids: [] })).status, 400);
});
