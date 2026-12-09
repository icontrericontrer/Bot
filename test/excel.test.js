const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cotizador-xl-'));
delete process.env.APP_PASSWORD;
process.env.AUTH_DISABLED = '1';
delete process.env.SMTP_HOST;
const app = require('../src/server');

let base, server;
test.before(() => new Promise((r) => { server = app.listen(0, () => { base = `http://localhost:${server.address().port}/api`; r(); }); }));
test.after(() => server.close());

const download = async (p) => {
  const r = await fetch(base + p);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /spreadsheetml/);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await r.arrayBuffer()));
  return wb;
};
const upload = async (p, wb) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.from(await wb.xlsx.writeBuffer()) });
  return { status: r.status, data: await r.json() };
};
const put = (ws, n, vals) => { ws.getRow(n).values = vals; };
const utc = (y, m, d, h = 0, mi = 0) => new Date(Date.UTC(y, m - 1, d, h, mi));

test('proveedores: plantilla → carga → actualización', async () => {
  const wb = await download('/excel/proveedores/plantilla');
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['Proveedores', 'Tipos de equipo', 'Instrucciones']);
  const ws = wb.getWorksheet('Proveedores');
  assert.equal(ws.getCell('A1').value, 'Proveedor (empresa) *');
  put(ws, 2, ['Pantallas Sur', 'Pedro Soto', { text: 'pedro@sur.cl', hyperlink: 'mailto:pedro@sur.cl' }, '+56 2 2222', '+56 9 1111 2222', 'pantalla led, Truss / Estructura', 'Sí']);
  put(ws, 3, ['Generadores Max', 'Luis', 'luis@max.cl', '', '+56 9 3333', 'Generador eléctrico', '']);
  put(ws, 4, ['', 'Sin empresa', 'x@x.cl']);
  put(ws, 5, ['Mal Email', '', 'no-es-email']);

  const prev = await upload('/excel/proveedores?dry=1', wb);
  assert.equal(prev.status, 200);
  assert.equal(prev.data.created, 2);
  assert.equal(prev.data.errors.length, 2);
  assert.equal((await (await fetch(base + '/suppliers')).json()).length, 0, 'dry run no guarda');

  const res = await upload('/excel/proveedores', wb);
  assert.equal(res.data.created, 2);
  const list = await (await fetch(base + '/suppliers')).json();
  const sur = list.find((s) => s.company === 'Pantallas Sur');
  assert.equal(sur.email, 'pedro@sur.cl');
  assert.deepEqual(sur.equipment_types, ['Pantalla LED', 'Truss / Estructura']);

  // exportar con datos, modificar y volver a cargar => actualiza, no duplica
  const wb2 = await download('/excel/proveedores/plantilla?datos=1');
  const ws2 = wb2.getWorksheet('Proveedores');
  assert.equal(ws2.getCell('A2').value, 'Generadores Max');
  ws2.getCell('B2').value = 'Luis Pérez';
  const r2 = await upload('/excel/proveedores', wb2);
  assert.equal(r2.data.updated, 2);
  assert.equal(r2.data.created, 0);
  const list2 = await (await fetch(base + '/suppliers')).json();
  assert.equal(list2.length, 2);
  assert.equal(list2.find((s) => s.company === 'Generadores Max').contact, 'Luis Pérez');
});

test('cotizaciones: plantilla → vista previa → envío', async () => {
  const wb = await download('/excel/cotizaciones/plantilla');
  const ws = wb.getWorksheet('Cotizaciones');
  // fila con fechas reales de Excel
  put(ws, 2, [1, 'Pantalla LED', 'P3', 4, 'OT-100', 'Feria Navidad', 'Av. Providencia 1234', utc(2026, 12, 14), utc(1899, 12, 30, 8, 0),
    utc(2026, 12, 15), '19:00', utc(2026, 12, 16), 0.9166666667, 'Sí', 'Sí', 'Acceso lateral', 'todos']);
  put(ws, 3, [1, 'Generador eléctrico', '100 kVA', 1]);
  // fechas como texto, proveedor por nombre
  put(ws, 4, [2, 'Generador eléctrico', '', '', '', 'Concierto', 'Parque', '', '', '20/12/2026', '', '', '', 'No', 'no', '', 'generadores max']);
  // errores
  put(ws, 5, [3, 'Carpa', '', 2, '', '', '', '', '', '32-13-2026', '', '', '', 'quizás', '', '', 'Proveedor Fantasma']);

  const prev = await upload('/excel/cotizaciones?dry=1', wb);
  assert.equal(prev.status, 200);
  const [q1, q2, q3] = prev.data.quotes;
  assert.equal(q1.items.length, 2);
  assert.equal(q1.ot_number, 'OT-100');
  assert.equal(q1.entry_at, '2026-12-14T08:00');
  assert.equal(q1.start_at, '2026-12-15T19:00');
  assert.equal(q1.end_at, '2026-12-16T22:00');
  assert.equal(q1.delivery_at, '2026-12-14T08:00', 'ida = montaje');
  assert.equal(q1.pickup_at, '2026-12-16T22:00');
  assert.deepEqual(q1.supplier_names.sort(), ['Generadores Max', 'Pantallas Sur']);
  assert.equal(q1.errors.length, 0);
  assert.equal(q2.start_at, '2026-12-20T09:00');
  assert.deepEqual(q2.supplier_names, ['Generadores Max']);
  assert.ok(!q2.logistics_delivery && !q2.logistics_pickup);
  assert.equal(q3.errors.length, 3, JSON.stringify(q3.errors));

  // con errores no se envía
  assert.equal((await upload('/excel/cotizaciones', wb)).status, 400);
  put(ws, 5, []);
  const sent = await upload('/excel/cotizaciones?whatsapp=0', wb);
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  assert.equal(sent.data.sent.length, 2);
  assert.equal(sent.data.sent[0].quote.code, 'COT-0001');
  assert.equal(sent.data.sent[0].results.length, 2);
  assert.ok(!sent.data.sent[0].results[0].whatsapp);

  const hist = await download('/excel/historial');
  const h = hist.getWorksheet('Cotizaciones');
  assert.equal(h.rowCount, 3);
});

test('archivo inválido', async () => {
  const r = await fetch(base + '/excel/proveedores?dry=1', { method: 'POST', body: Buffer.from('hola') });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /xlsx/);
});
