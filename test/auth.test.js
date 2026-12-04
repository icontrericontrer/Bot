const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cotizador-auth-'));
process.env.ADMIN_EMAIL = 'icontreras@rla-latam.com';
process.env.APP_PASSWORD = 'clave-admin-123';
delete process.env.AUTH_DISABLED;
delete process.env.SMTP_HOST;
const app = require('../src/server');

let base, server;
test.before(() => new Promise((r) => { server = app.listen(0, () => { base = `http://localhost:${server.address().port}/api`; r(); }); }));
test.after(() => server.close());

/** tiny client that keeps the session cookie */
function client() {
  let cookie = '';
  return async (p, method = 'GET', body) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
    const set = r.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: r.status, data: await r.json() };
  };
}

test('usuarios: registro, aprobación del admin, permisos y firma', async () => {
  const anon = client();
  assert.equal((await anon('/quotes')).status, 401, 'sin sesión no hay datos');
  assert.equal((await anon('/auth/me')).data.user, null);

  // el admin se crea solo con ADMIN_EMAIL + APP_PASSWORD
  const admin = client();
  assert.equal((await admin('/auth/login', 'POST', { email: 'icontreras@rla-latam.com', password: 'mala' })).status, 401);
  const la = await admin('/auth/login', 'POST', { email: 'ICONTRERAS@rla-latam.com', password: 'clave-admin-123' });
  assert.equal(la.status, 200);
  assert.equal(la.data.user.role, 'admin');

  // otra persona se registra → queda pendiente
  const ana = client();
  assert.equal((await ana('/auth/register', 'POST', { name: 'Ana Pérez', email: 'ana@rla-latam.com', phone: '+56 9 5555 4444', password: 'corta' })).status, 400);
  const reg = await ana('/auth/register', 'POST', { name: 'Ana Pérez', email: 'ana@rla-latam.com', phone: '+56 9 5555 4444', password: 'ana-segura-1' });
  assert.equal(reg.status, 201);
  assert.ok(reg.data.pending);
  const pend = await ana('/auth/login', 'POST', { email: 'ana@rla-latam.com', password: 'ana-segura-1' });
  assert.equal(pend.status, 403);
  assert.match(pend.data.error, /aprobación/);

  // el admin ve la solicitud (usuario + aviso) y la aprueba
  const users = (await admin('/users')).data;
  const anaRow = users.find((u) => u.email === 'ana@rla-latam.com');
  assert.equal(anaRow.status, 'pendiente');
  assert.ok((await admin('/alerts')).data.alerts.some((a) => /Ana Pérez pide acceso/.test(a.title)));
  assert.equal((await admin(`/users/${anaRow.id}`, 'PUT', { status: 'activo' })).data.status, 'activo');

  // Ana entra y trabaja con cotizaciones
  assert.equal((await ana('/auth/login', 'POST', { email: 'ana@rla-latam.com', password: 'ana-segura-1' })).status, 200);
  const sup = (await ana('/suppliers', 'POST', { company: 'Audio Pro', email: 'ventas@audiopro.cl', equipment_types: ['Audio / Sonido'] })).data;
  const created = await ana('/quotes', 'POST', { items: [{ type: 'Audio / Sonido', quantity: 2 }], event_name: 'Lanzamiento', supplier_ids: [sup.id], send_whatsapp: false });
  assert.equal(created.status, 201);
  const q = created.data.quote;
  assert.equal(q.created_by_name, 'Ana Pérez');
  const award = await ana(`/quotes/${q.id}/award`, 'POST', { supplier_id: sup.id, send_whatsapp: false });
  assert.equal(award.status, 200);
  assert.equal(award.data.quote.closed_by_name, 'Ana Pérez');

  // la firma del correo es de quien creó la cotización
  const msg = require('../src/messaging');
  const tpl = msg.TEMPLATES.solicitud(q, sup);
  assert.match(tpl.text, /Ana Pérez/);
  assert.match(tpl.text, /\+56 9 5555 4444/);

  // pero no administra
  assert.equal((await ana('/users')).status, 403);
  assert.equal((await ana('/alerts')).status, 403);
  assert.equal((await ana(`/quotes/${q.id}`, 'DELETE')).status, 403);

  // el admin principal no se puede desactivar
  const me = users.find((u) => u.is_main_admin);
  assert.equal((await admin(`/users/${me.id}`, 'PUT', { status: 'bloqueado' })).status, 400);

  // bloquear a Ana corta su sesión; como tiene cotizaciones, "eliminar" la bloquea
  const del = await admin(`/users/${anaRow.id}`, 'DELETE');
  assert.ok(del.data.blocked);
  assert.equal((await ana('/quotes')).status, 401);

  // cambio de contraseña propia
  assert.equal((await admin('/auth/me', 'PUT', { name: 'Ignacio', current_password: 'x', new_password: 'nueva-clave-9' })).status, 400);
  assert.equal((await admin('/auth/me', 'PUT', { name: 'Ignacio', current_password: 'clave-admin-123', new_password: 'nueva-clave-9' })).status, 200);
  await admin('/auth/logout', 'POST');
  assert.equal((await admin('/quotes')).status, 401);
  assert.equal((await admin('/auth/login', 'POST', { email: 'icontreras@rla-latam.com', password: 'nueva-clave-9' })).data.user.name, 'Ignacio');
});

test('posibles respuestas de la casilla: solo el administrador', async () => {
  const inbox = require('../src/inbox');
  const admin = client();
  await admin('/auth/login', 'POST', { email: 'icontreras@rla-latam.com', password: 'nueva-clave-9' });
  const sup = (await admin('/suppliers', 'POST', { company: 'Luces SpA', email: 'ventas@luces.cl', equipment_types: ['Iluminación'] })).data;
  const q = (await admin('/quotes', 'POST', { items: [{ type: 'Iluminación', quantity: 4 }], event_name: 'Gala', supplier_ids: [sup.id], send_whatsapp: false })).data.quote;
  const raw = Buffer.from(['From: Ventas <ventas@luces.cl>', 'To: ignacio@legadocondor.cl', 'Subject: Propuesta iluminación Gala',
    'Message-ID: <cand1@luces.cl>', 'Date: Mon, 07 Dec 2026 10:15:00 -0300', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '',
    'Hola, nuestra cotización para la Gala es $800.000 + IVA'].join('\r\n'));
  const r = await inbox.processRaw(raw, { ownAddress: 'ignacio@legadocondor.cl' });
  assert.equal(r.status, 'candidate');

  // usuario normal
  const reg = client();
  await reg('/auth/register', 'POST', { name: 'José Landaeta', email: 'jose@rla-latam.com', password: 'jose-segura-1' });
  const jose = (await admin('/users')).data.find((u) => u.email === 'jose@rla-latam.com');
  await admin(`/users/${jose.id}`, 'PUT', { status: 'activo' });
  await reg('/auth/login', 'POST', { email: 'jose@rla-latam.com', password: 'jose-segura-1' });
  assert.equal((await reg('/inbox')).data.pending, 0);
  assert.equal((await reg('/inbox/candidates')).status, 403);
  assert.equal((await reg(`/replies/${r.replyId}/discard`, 'POST')).status, 403);
  assert.equal((await reg(`/replies/${r.replyId}/assign`, 'POST', { quote_id: q.id, supplier_id: sup.id })).status, 403);

  // el admin sí lo ve y lo asigna; desde ahí el equipo lo ve dentro de la cotización
  assert.equal((await admin('/inbox')).data.pending, 1);
  assert.equal((await admin('/inbox/candidates')).data.rows.length, 1);
  assert.equal((await admin(`/replies/${r.replyId}/assign`, 'POST', { quote_id: q.id, supplier_id: sup.id })).status, 200);
  const seen = (await reg(`/quotes/${q.id}`)).data;
  assert.equal(seen.replies.length, 1);
  assert.equal(seen.suppliers[0].price, '$800.000 + IVA');
});
