const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const ctx = { window: {}, navigator: { language: 'es-CL' } };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'voice.js'), 'utf8'), ctx);
const V = ctx.window.Voice;
const now = new Date(2026, 10, 30, 10, 0); // 30 nov 2026
const opts = {
  now,
  knownTypes: ['Pantalla LED', 'Audio / Sonido', 'Generador eléctrico', 'Carpa'],
  suppliers: [{ id: 1, company: 'Pantallas Sur', contact: 'Pedro Soto' }, { id: 2, company: 'LED Vision', contact: 'Ana' }],
};

test('dictado completo', () => {
  const r = V.parseDictation(
    'Equipo pantalla LED modelo P3 outdoor cantidad cuatro, evento Feria Navidad, dirección Avenida Providencia 1234 Santiago, ' +
    'OT 4521, montaje el 14 de diciembre a las 8 de la mañana, inicio del evento 15 de diciembre a las 7 de la tarde, término del evento 16 de diciembre a las 10 de la noche, ' +
    'logística ida y vuelta, proveedores Pantallas Sur y LED Vision', opts);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].type, 'Pantalla LED');
  assert.equal(r.items[0].model, 'P3 outdoor');
  assert.equal(r.items[0].quantity, 4);
  assert.equal(r.event_name, 'Feria Navidad');
  assert.equal(r.address, 'Avenida Providencia 1234 Santiago');
  assert.equal(r.ot_number, '4521');
  assert.equal(r.entry_at, '2026-12-14T08:00');
  assert.equal(r.start_at, '2026-12-15T19:00');
  assert.equal(r.end_at, '2026-12-16T22:00');
  assert.ok(r.logistics_delivery && r.logistics_pickup);
  assert.deepEqual([...r.supplier_ids], [1, 2]);
});

test('varios equipos y solo ida', () => {
  const r = V.parseDictation('equipo 2 generadores eléctricos modelo 100 kva y equipo carpa cantidad 3 con entrega el viernes a las 9', opts);
  assert.equal(r.items.length, 2);
  assert.equal(r.items[0].type, 'Generador eléctrico');
  assert.equal(r.items[0].quantity, 2);
  assert.equal(r.items[0].model, '100 kva');
  assert.equal(r.items[1].type, 'Carpa');
  assert.equal(r.items[1].quantity, 3);
  assert.ok(r.logistics_delivery);
  assert.ok(!r.logistics_pickup);
  assert.equal(r.delivery_at, '2026-12-04T09:00');
});

test('numeros y fechas', () => {
  assert.equal(V.parseNumber('veinticinco'), 25);
  assert.equal(V.parseNumber('12 unidades'), 12);
  assert.deepEqual({ ...V.parseDateTime('mañana a las 3 de la tarde', now) }, { date: '2026-12-01', time: '15:00' });
  assert.deepEqual({ ...V.parseDateTime('5 de enero', now) }, { date: '2027-01-05', time: null });
});
