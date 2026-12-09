const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(process.env.DB_FILE || path.join(DATA_DIR, 'cotizador.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company TEXT NOT NULL,
  contact TEXT,
  email TEXT,
  phone TEXT,
  whatsapp TEXT,
  equipment_types TEXT NOT NULL DEFAULT '[]',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS equipment_types (
  name TEXT PRIMARY KEY COLLATE NOCASE
);

CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE,
  event_name TEXT,
  address TEXT,
  needed_date TEXT,
  entry_at TEXT,
  exit_at TEXT,
  logistics_delivery INTEGER NOT NULL DEFAULT 0,
  delivery_at TEXT,
  logistics_pickup INTEGER NOT NULL DEFAULT 0,
  pickup_at TEXT,
  notes TEXT,
  items TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'en_espera',      -- en_espera | adjudicada | cancelada
  awarded_supplier_id INTEGER REFERENCES suppliers(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at TEXT
);

CREATE TABLE IF NOT EXISTS quote_suppliers (
  quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  status TEXT NOT NULL DEFAULT 'enviada',        -- enviada | respondida | ganadora | no_seleccionada
  price TEXT,
  response_notes TEXT,
  responded_at TEXT,
  PRIMARY KEY (quote_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  quote_id INTEGER REFERENCES quotes(id) ON DELETE CASCADE,
  supplier_id INTEGER REFERENCES suppliers(id),
  channel TEXT NOT NULL,                         -- email | whatsapp
  kind TEXT NOT NULL,                            -- solicitud | aprobacion | rechazo | cancelacion
  recipient TEXT,
  subject TEXT,
  status TEXT NOT NULL,                          -- enviado | simulado | error | omitido
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Supplier replies read from the mailbox (IMAP)
CREATE TABLE IF NOT EXISTS replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  quote_id INTEGER REFERENCES quotes(id) ON DELETE CASCADE,
  supplier_id INTEGER REFERENCES suppliers(id),
  message_id TEXT UNIQUE,
  from_addr TEXT,
  from_name TEXT,
  subject TEXT,
  body TEXT,
  price_detected TEXT,
  attachments TEXT NOT NULL DEFAULT '[]',
  received_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
`);

// quotes: N° OT and the three event times (montaje = entry_at, inicio = start_at, término = end_at)
{
  const cols = db.prepare('PRAGMA table_info(quotes)').all().map((c) => c.name);
  for (const [c, def] of [['ot_number', 'TEXT'], ['start_at', 'TEXT'], ['end_at', 'TEXT']]) {
    if (!cols.includes(c)) db.exec(`ALTER TABLE quotes ADD COLUMN ${c} ${def}`);
  }
}

const DEFAULT_TYPES = [
  'Pantalla LED', 'Audio', 'Video', 'Iluminación', 'Generador eléctrico',
  'Escenario / Tarima', 'Carpa', 'Mobiliario', 'Proyector', 'Truss / Estructura',
];
const count = db.prepare('SELECT COUNT(*) AS n FROM equipment_types').get().n;
if (count === 0) {
  const ins = db.prepare('INSERT OR IGNORE INTO equipment_types (name) VALUES (?)');
  for (const t of DEFAULT_TYPES) ins.run(t);
}

// One-time: "Audio" and "Video" are separate equipment families (no combined "Audio y Video" / "Audio / Sonido").
// A supplier that had the combined family gets both; one with "Audio / Sonido" gets "Audio".
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'mig_audio_video'").get()) {
  const isCombined = (t) => /audio/i.test(t) && /video|v[ií]deo/i.test(t);
  const isAudioOnly = (t) => /^audio\s*(\/|y|e|&|-)?\s*sonido$/i.test(String(t).trim());
  const all = db.prepare('SELECT name FROM equipment_types').all().map((r) => r.name);
  const touched = all.some((t) => isCombined(t) || isAudioOnly(t));
  if (touched) {
    const ins = db.prepare('INSERT OR IGNORE INTO equipment_types (name) VALUES (?)');
    ins.run('Audio');
    if (all.some(isCombined)) ins.run('Video');
    for (const t of all) if (isCombined(t) || isAudioOnly(t)) db.prepare('DELETE FROM equipment_types WHERE name = ?').run(t);
    for (const s of db.prepare('SELECT id, equipment_types FROM suppliers').all()) {
      let list;
      try { list = JSON.parse(s.equipment_types || '[]'); } catch (_) { continue; }
      if (!list.some((t) => isCombined(t) || isAudioOnly(t))) continue;
      const out = [];
      for (const t of list) {
        if (isCombined(t)) out.push('Audio', 'Video');
        else if (isAudioOnly(t)) out.push('Audio');
        else out.push(t);
      }
      db.prepare('UPDATE suppliers SET equipment_types = ? WHERE id = ?').run(JSON.stringify([...new Set(out)]), s.id);
    }
  }
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('mig_audio_video', '1')").run();
}

// equipment that is not in the list goes as "Otros" (the quote form can't create new types)
db.prepare("INSERT OR IGNORE INTO equipment_types (name) VALUES ('Otros')").run();

/** Run fn inside a transaction. */
function tx(fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

const getSetting = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value ?? null;
const setSetting = (k, v) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));

module.exports = { db, tx, DATA_DIR, getSetting, setSetting };
