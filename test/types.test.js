const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cotizador-types-'));

test('"Audio y Video" se separa en dos familias: Audio y Video', () => {
  let { db } = require('../src/db');
  const names = () => db.prepare('SELECT name FROM equipment_types').all().map((r) => r.name);
  assert.ok(names().includes('Audio') && names().includes('Video'));
  // a database from before: combined families, used by suppliers
  db.prepare("DELETE FROM equipment_types WHERE name IN ('Audio', 'Video')").run();
  db.prepare("INSERT INTO equipment_types (name) VALUES ('Audio y Video'), ('Audio / Sonido')").run();
  const add = db.prepare('INSERT INTO suppliers (company, email, equipment_types) VALUES (?,?,?)');
  add.run('AV Pro', 'av@pro.cl', JSON.stringify(['Audio y Video', 'Iluminación']));
  add.run('Solo Sonido', 's@s.cl', JSON.stringify(['Audio / Sonido']));
  db.prepare("DELETE FROM settings WHERE key = 'mig_audio_video'").run();
  // the app starts again
  delete require.cache[require.resolve('../src/db')];
  ({ db } = require('../src/db'));
  const n = names();
  assert.ok(n.includes('Audio') && n.includes('Video'));
  assert.ok(!n.some((x) => /audio y video|audio \/ sonido/i.test(x)));
  const types = (c) => JSON.parse(db.prepare('SELECT equipment_types FROM suppliers WHERE company = ?').get(c).equipment_types);
  assert.deepEqual(types('AV Pro'), ['Audio', 'Video', 'Iluminación']);
  assert.deepEqual(types('Solo Sonido'), ['Audio']);
});
