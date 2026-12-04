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

const DEFAULT_TYPES = [
  'Pantalla LED', 'Audio / Sonido', 'Iluminación', 'Generador eléctrico',
  'Escenario / Tarima', 'Carpa', 'Mobiliario', 'Proyector', 'Truss / Estructura',
];
const count = db.prepare('SELECT COUNT(*) AS n FROM equipment_types').get().n;
if (count === 0) {
  const ins = db.prepare('INSERT OR IGNORE INTO equipment_types (name) VALUES (?)');
  for (const t of DEFAULT_TYPES) ins.run(t);
}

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
