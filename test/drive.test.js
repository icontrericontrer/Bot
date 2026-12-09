const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cotizador-drive-'));
delete process.env.APP_PASSWORD;
process.env.AUTH_DISABLED = '1';
delete process.env.SMTP_HOST;

test('sincroniza cotizaciones, proveedores y respuestas con Google Drive', async () => {
  const received = [];
  const hook = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const d = JSON.parse(b);
      received.push(d);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(d.token === 'secreto' ? { ok: true, url: 'https://docs.google.com/spreadsheets/d/x' } : { ok: false, error: 'Clave (token) incorrecta' }));
    });
  });
  await new Promise((r) => hook.listen(0, r));
  process.env.DRIVE_WEBHOOK_URL = `http://localhost:${hook.address().port}/exec`;
  process.env.DRIVE_WEBHOOK_TOKEN = 'secreto';

  const app = require('../src/server');
  const drive = require('../src/drive');
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://localhost:${server.address().port}/api`;
  const call = async (p, method = 'GET', body) => (await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })).json();

  const s1 = await call('/suppliers', 'POST', { company: 'Audio Pro', contact: 'Ana', email: 'ana@audiopro.cl', equipment_types: ['Audio / Sonido'] });
  await call('/quotes', 'POST', { items: [{ type: 'Audio / Sonido', quantity: 20 }], event_name: 'ClaroVTR', ot_number: 'OT-77', entry_at: '2026-12-12T09:30', start_at: '2026-12-12T18:00', end_at: '2026-12-12T22:30', logistics_delivery: true, supplier_ids: [s1.id], send_whatsapp: false });

  const info = await call(`/suppliers/${s1.id}/info`);
  assert.equal(info.stats.invited, 1);
  assert.equal(info.quotes[0].code, 'COT-0001');

  const r = await call('/drive/sync', 'POST');
  assert.ok(r.ok, JSON.stringify(r));
  const d = received.at(-1);
  assert.equal(d.folder, 'Cotizaciones');
  assert.equal(d.sheets.Cotizaciones[1][0], 'COT-0001');
  assert.equal(d.sheets.Cotizaciones[0][1], 'N° OT');
  assert.equal(d.sheets.Cotizaciones[1][1], 'OT-77');
  assert.equal(d.sheets.Cotizaciones[1][7], '2026-12-12 09:30'); // montaje
  assert.equal(d.sheets.Cotizaciones[1][8], '2026-12-12 18:00'); // inicio
  assert.equal(d.sheets.Cotizaciones[1][9], '2026-12-12 22:30'); // término
  assert.equal(d.sheets.Cotizaciones[1][10], 'Ida');
  assert.equal(d.sheets['Proveedores por cotización'][1][2], 'Audio Pro');
  assert.equal(d.sheets.Proveedores[1][0], 'Audio Pro');

  // sin cambios → no vuelve a enviar
  const n = received.length;
  assert.ok((await drive.syncNow()).unchanged);
  assert.equal(received.length, n);

  // logística guardada con la hora de entrada
  const q = await call('/quotes/1');
  assert.equal(q.delivery_at, '2026-12-12T09:30');
  assert.equal(q.pickup_at, null);

  // clave incorrecta → error visible
  process.env.DRIVE_WEBHOOK_TOKEN = 'otra';
  const bad = await drive.syncNow({ force: true });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /token/);
  assert.equal(drive.lastSync().ok, false);

  server.close();
  hook.close();
});

test('modo pull: el script de Google pide los datos con su clave', async () => {
  delete process.env.DRIVE_WEBHOOK_URL;
  process.env.DRIVE_WEBHOOK_TOKEN = 'clave-pull';
  process.env.APP_PASSWORD = 'secreta-app';
  const app = require('../src/server');
  const drive = require('../src/drive');
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://localhost:${server.address().port}`;
  assert.equal(drive.driveMode(), 'pull');

  assert.equal((await fetch(base + '/drive-export?token=mala')).status, 403);
  const r1 = await (await fetch(base + '/drive-export?token=clave-pull')).json();
  assert.ok(r1.ok && r1.sheets.Cotizaciones.length >= 2 && r1.hash);
  const r2 = await (await fetch(`${base}/drive-export?token=clave-pull&since=${r1.hash}`)).json();
  assert.ok(r2.unchanged && !r2.sheets);
  // diagnosis: the app knows the script asked, and that a wrong key was used before
  const st = drive.status();
  assert.ok(st.lastPull && st.badTokenAt);
  // "Reescribir hoja completa": the next pull sends everything even without changes, only once
  drive.forceRewrite();
  const r3 = await (await fetch(`${base}/drive-export?token=clave-pull&since=${r1.hash}`)).json();
  assert.ok(!r3.unchanged && r3.sheets);
  const r4 = await (await fetch(`${base}/drive-export?token=clave-pull&since=${r1.hash}`)).json();
  assert.ok(r4.unchanged);

  const ack = await fetch(base + '/drive-export/ack', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'clave-pull', hash: r1.hash, url: 'https://docs.google.com/spreadsheets/d/y' }) });
  assert.equal(ack.status, 200);
  assert.equal(drive.lastSync().url, 'https://docs.google.com/spreadsheets/d/y');
  assert.equal(drive.lastSync().ok, true);
  // el resto de la app sigue protegida: pide iniciar sesión
  process.env.AUTH_DISABLED = '0';
  assert.equal((await fetch(base + '/api/drive')).status, 401);
  process.env.AUTH_DISABLED = '1';
  delete process.env.APP_PASSWORD;
  server.close();
});
