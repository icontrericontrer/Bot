/* Excel templates, import parsing and exports (exceljs). */
const ExcelJS = require('exceljs');

const BLUE = 'FF0B5CAD';
const MAX_ROWS = 300;

const norm = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

// ---------- column definitions ----------
const SUPPLIER_COLS = [
  { key: 'company', header: 'Proveedor (empresa)', width: 28, required: true, note: 'Obligatorio. Nombre de la empresa proveedora.' },
  { key: 'contact', header: 'Persona de contacto', width: 24 },
  { key: 'email', header: 'Email', width: 30, note: 'A este correo llegan las solicitudes de cotización.' },
  { key: 'phone', header: 'Teléfono', width: 18, note: 'Con código de país, ej: +56 9 1234 5678' },
  { key: 'whatsapp', header: 'WhatsApp', width: 18, note: 'Con código de país, ej: +56 9 1234 5678' },
  { key: 'equipment_types', header: 'Tipos de equipo', width: 45, note: 'Separados por coma. Ej: Pantalla LED, Audio, Video. Mira la hoja "Tipos de equipo".' },
  { key: 'active', header: 'Activo (Sí/No)', width: 14, note: 'Vacío = Sí. "No" lo oculta al cotizar.' },
];

const QUOTE_COLS = [
  { key: 'group', header: 'N° cotización', width: 13, required: true, note: 'Obligatorio. Las filas con el mismo número forman UNA cotización (una fila por cada equipo).' },
  { key: 'type', header: 'Tipo de equipo', width: 24, required: true, note: 'Obligatorio. Elige de la lista o escribe uno nuevo.' },
  { key: 'model', header: 'Modelo', width: 18 },
  { key: 'quantity', header: 'Cantidad', width: 10, note: 'Vacío = 1' },
  { key: 'ot_number', header: 'N° OT', width: 12, note: 'Número de orden de trabajo (opcional).' },
  { key: 'event_name', header: 'Nombre del evento', width: 24, note: 'Datos del evento: basta con llenarlos en la PRIMERA fila de cada cotización.' },
  { key: 'address', header: 'Dirección del evento', width: 34 },
  { key: 'entry_date', header: 'Montaje fecha', width: 14, date: true, note: 'Formato dd-mm-aaaa' },
  { key: 'entry_time', header: 'Montaje hora', width: 12, time: true, note: 'Formato hh:mm (24 h)' },
  { key: 'start_date', header: 'Inicio evento fecha', width: 14, date: true },
  { key: 'start_time', header: 'Inicio evento hora', width: 12, time: true },
  { key: 'end_date', header: 'Término evento fecha', width: 14, date: true },
  { key: 'end_time', header: 'Término evento hora', width: 12, time: true },
  { key: 'delivery', header: 'Logística ida (Sí/No)', width: 14, yesno: true, note: 'Sí = el proveedor lleva el equipo' },
  { key: 'pickup', header: 'Logística vuelta (Sí/No)', width: 14, yesno: true, note: 'Sí = el proveedor retira el equipo' },
  { key: 'notes', header: 'Observaciones', width: 30 },
  { key: 'suppliers', header: 'Proveedores', width: 36, note: 'Nombres separados por coma. Vacío o "todos" = todos los que ofrecen ese tipo de equipo.' },
];

// ---------- cell helpers ----------
function cellText(v) {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map((r) => r.text).join('');
    if (v.text != null) return cellText(v.text);
    if (v.result != null) return cellText(v.result);
    if (v.hyperlink) return String(v.hyperlink).replace(/^mailto:/, '');
    return '';
  }
  return String(v).trim();
}
const pad = (n) => String(n).padStart(2, '0');

function cellDate(v) {
  if (v && typeof v === 'object' && !(v instanceof Date) && v.result != null) v = v.result;
  if (v instanceof Date) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  if (typeof v === 'number' && v > 20000) return cellDate(new Date(Math.round((v - 25569) * 864e5)));
  const s = cellText(v);
  if (!s) return null;
  let y, mo, d;
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) [y, mo, d] = [m[1], m[2], m[3]];
  else if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/))) [y, mo, d] = [m[3].length === 2 ? '20' + m[3] : m[3], m[2], m[1]];
  else return undefined; // present but not understood
  const dt = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (dt.getUTCMonth() !== Number(mo) - 1 || dt.getUTCDate() !== Number(d)) return undefined;
  return `${y}-${pad(mo)}-${pad(d)}`;
}

function cellTime(v) {
  if (v && typeof v === 'object' && !(v instanceof Date) && v.result != null) v = v.result;
  if (v instanceof Date) return `${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}`;
  if (typeof v === 'number' && v >= 0 && v < 1) {
    const mins = Math.round(v * 1440);
    return `${pad(Math.floor(mins / 60) % 24)}:${pad(mins % 60)}`;
  }
  const s = cellText(v).toLowerCase();
  if (!s) return null;
  const m = s.match(/^(\d{1,2})(?:[:.h](\d{2}))?\s*(am|pm|hrs?|h)?$/);
  if (!m) return undefined;
  let h = Number(m[1]);
  if (m[3] === 'pm' && h < 12) h += 12;
  if (m[3] === 'am' && h === 12) h = 0;
  if (h > 23) return undefined;
  return `${pad(h)}:${m[2] || '00'}`;
}

function cellYesNo(v) {
  const s = norm(cellText(v));
  if (!s) return null;
  if (['si', 's', 'yes', 'y', 'x', '1', 'verdadero', 'true'].includes(s)) return true;
  if (['no', 'n', '0', 'falso', 'false'].includes(s)) return false;
  return undefined;
}

// ---------- workbook building ----------
function styleHeader(ws, cols) {
  ws.columns = cols.map((c) => ({ header: c.header + (c.required ? ' *' : ''), key: c.key, width: c.width }));
  const row = ws.getRow(1);
  row.height = 32;
  row.eachCell((cell, i) => {
    const c = cols[i - 1];
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: c.required ? 'FF07457F' : BLUE } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    if (c.note) cell.note = c.note;
  });
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  cols.forEach((c, i) => {
    const col = ws.getColumn(i + 1);
    if (c.date) col.numFmt = 'dd-mm-yyyy';
    if (c.time) col.numFmt = 'hh:mm';
  });
}

function addListSheet(wb, title, values) {
  const ws = wb.addWorksheet(title);
  ws.columns = [{ header: title, key: 'v', width: 34 }];
  ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  ws.getRow(1).getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BLUE } };
  values.forEach((v) => ws.addRow({ v }));
  return ws;
}

function addInstructions(wb, lines) {
  const ws = wb.addWorksheet('Instrucciones');
  ws.getColumn(1).width = 110;
  lines.forEach((l, i) => {
    const r = ws.addRow([l.text ?? l]);
    r.getCell(1).alignment = { wrapText: true, vertical: 'top' };
    if (l.title) r.getCell(1).font = { bold: true, size: i === 0 ? 16 : 12, color: { argb: BLUE } };
  });
  return ws;
}

async function supplierWorkbook(types, suppliers = []) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Cotizador RLA SAV';
  const ws = wb.addWorksheet('Proveedores');
  styleHeader(ws, SUPPLIER_COLS);
  for (const s of suppliers) {
    ws.addRow({ ...s, equipment_types: s.equipment_types.join(', '), active: s.active ? 'Sí' : 'No' });
  }
  for (let r = 2; r <= MAX_ROWS; r++) {
    ws.getCell(r, 7).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Sí,No"'] };
  }
  addListSheet(wb, 'Tipos de equipo', types);
  addInstructions(wb, [
    { title: true, text: 'Cómo cargar proveedores' },
    '1. Llena la hoja "Proveedores": una fila por proveedor. Solo el nombre de la empresa es obligatorio (columna con *).',
    '2. En "Tipos de equipo" escribe todos los que ofrece, separados por coma. Usa los nombres de la hoja "Tipos de equipo" para que coincidan; si escribes uno nuevo, se agrega al catálogo.',
    '3. Teléfono y WhatsApp con código de país (ej: +56 9 1234 5678).',
    '4. En la app: Proveedores → "Cargar Excel". Verás una vista previa antes de guardar.',
    '',
    { title: true, text: 'Si el proveedor ya existe' },
    'Se reconoce por el email (o por el nombre si no tiene email) y se ACTUALIZA con los datos del archivo. Las celdas vacías no borran lo que ya había.',
    'Truco: usa "Exportar proveedores" en la app, corrige en Excel y vuelve a cargarlo.',
    '',
    { title: true, text: 'Ejemplo' },
    'Pantallas Sur | Pedro Soto | pedro@pantallassur.cl | +56 2 2345 6789 | +56 9 1234 5678 | Pantalla LED, Truss / Estructura | Sí',
  ]);
  return wb.xlsx.writeBuffer();
}

async function quoteWorkbook(types, suppliers) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Cotizador RLA SAV';
  const ws = wb.addWorksheet('Cotizaciones');
  styleHeader(ws, QUOTE_COLS);
  const typesSheet = addListSheet(wb, 'Tipos de equipo', types);
  const supSheet = wb.addWorksheet('Proveedores');
  supSheet.columns = [
    { header: 'Proveedor', key: 'company', width: 28 },
    { header: 'Tipos de equipo que ofrece', key: 't', width: 60 },
  ];
  supSheet.getRow(1).font = { bold: true };
  suppliers.forEach((s) => supSheet.addRow({ company: s.company, t: s.equipment_types.join(', ') }));
  const typeRange = `'Tipos de equipo'!$A$2:$A$${Math.max(2, types.length + 1)}`;
  const col = (key) => QUOTE_COLS.findIndex((c) => c.key === key) + 1;
  for (let r = 2; r <= MAX_ROWS; r++) {
    ws.getCell(r, col('type')).dataValidation = {
      type: 'list', allowBlank: true, formulae: [typeRange], showErrorMessage: false,
    };
    for (const k of ['delivery', 'pickup']) ws.getCell(r, col(k)).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Sí,No"'] };
    ws.getCell(r, col('quantity')).dataValidation = { type: 'whole', operator: 'greaterThan', allowBlank: true, formulae: [0], showErrorMessage: true, error: 'Cantidad debe ser un número entero' };
  }
  void typesSheet;
  addInstructions(wb, [
    { title: true, text: 'Cómo cargar cotizaciones' },
    '1. En la hoja "Cotizaciones" escribe UNA FILA POR EQUIPO.',
    '2. Las filas con el mismo "N° cotización" forman una sola solicitud. Ej: si un evento necesita pantallas y audio, usa 2 filas con el número 1.',
    '3. Los datos del evento (nombre, dirección, fechas, logística, observaciones, proveedores) basta con escribirlos en la primera fila de cada número.',
    '4. Fechas en formato dd-mm-aaaa (ej: 15-12-2026) y horas en hh:mm de 24 h (ej: 20:30).',
    '5. Logística: "Sí" en ida (llevar el equipo para la entrada) y/o vuelta (retirarlo a la salida).',
    '6. Proveedores: escribe sus nombres separados por coma (ver hoja "Proveedores"), o deja vacío / "todos" para enviar a todos los que ofrecen ese tipo de equipo.',
    '7. En la app: Hacer cotización → "Cargar Excel". Verás una vista previa y eliges enviar.',
    '',
    { title: true, text: 'Ejemplo (2 cotizaciones, la primera con 2 equipos)' },
    '1 | Pantalla LED | P3 outdoor | 4 | Feria Navidad | Av. Providencia 1234 | 15-12-2026 | 14-12-2026 | 08:00 | 16-12-2026 | 22:00 | Sí | | | Sí | | | Acceso por calle lateral | todos',
    '1 | Audio / Sonido | Line array | 2 | (vacío: usa los datos de la fila anterior)',
    '2 | Generador eléctrico | 100 kVA | 1 | Concierto Parque | Parque O\'Higgins | 20-12-2026 | ... | ... | Generadores Max',
  ]);
  return wb.xlsx.writeBuffer();
}

// ---------- reading ----------
async function readSheet(buffer, preferredName, cols) {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch (_) {
    const e = new Error('No pude leer el archivo. Debe ser un Excel .xlsx (si es .xls o .csv, ábrelo y "Guardar como" .xlsx).');
    e.status = 400;
    throw e;
  }
  const ws = wb.getWorksheet(preferredName) || wb.worksheets[0];
  if (!ws) {
    const e = new Error('El archivo no tiene hojas');
    e.status = 400;
    throw e;
  }
  // map header names -> keys (tolerant: accents, case, "*")
  const headerMap = {};
  const aliases = (c) => [c.header, c.key].map(norm);
  ws.getRow(1).eachCell((cell, colNumber) => {
    const h = norm(cellText(cell.value));
    const c = cols.find((x) => aliases(x).includes(h)) || cols.find((x) => h && norm(x.header).startsWith(h));
    if (c) headerMap[colNumber] = c.key;
  });
  const missing = cols.filter((c) => c.required && !Object.values(headerMap).includes(c.key));
  if (missing.length) {
    const e = new Error(`Faltan columnas: ${missing.map((c) => c.header).join(', ')}. Usa la plantilla descargada desde la app.`);
    e.status = 400;
    throw e;
  }
  const rows = [];
  ws.eachRow({ includeEmpty: false }, (row, n) => {
    if (n === 1) return;
    const obj = { _row: n };
    let any = false;
    for (const [col, key] of Object.entries(headerMap)) {
      const v = row.getCell(Number(col)).value;
      obj[key] = v;
      if (cellText(v) !== '') any = true;
    }
    if (any) rows.push(obj);
  });
  return rows;
}

const splitList = (s) => cellText(s).split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);

async function parseSuppliers(buffer, knownTypes) {
  const rows = await readSheet(buffer, 'Proveedores', SUPPLIER_COLS);
  const out = [];
  const errors = [];
  for (const r of rows) {
    const company = cellText(r.company);
    if (!company) { errors.push(`Fila ${r._row}: falta el nombre del proveedor`); continue; }
    const email = cellText(r.email).replace(/^mailto:/i, '');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { errors.push(`Fila ${r._row} (${company}): email no válido "${email}"`); continue; }
    const types = splitList(r.equipment_types).map((t) => knownTypes.find((k) => norm(k) === norm(t)) || t);
    const active = cellYesNo(r.active);
    out.push({
      _row: r._row, company, email,
      contact: cellText(r.contact), phone: cellText(r.phone), whatsapp: cellText(r.whatsapp),
      equipment_types: [...new Set(types)],
      active: active === null || active === undefined ? null : active,
    });
  }
  return { rows: out, errors };
}

async function parseQuotes(buffer, { suppliers, knownTypes }) {
  const rows = await readSheet(buffer, 'Cotizaciones', QUOTE_COLS);
  const errors = [];
  const groups = new Map();
  let lastGroup = null;
  for (const r of rows) {
    const g = cellText(r.group) || lastGroup;
    if (!g) { errors.push(`Fila ${r._row}: falta el N° de cotización`); continue; }
    lastGroup = g;
    if (!groups.has(g)) groups.set(g, { group: g, rows: [] });
    groups.get(g).rows.push(r);
  }

  const quotes = [];
  for (const { group, rows: grs } of groups.values()) {
    const errs = [];
    const first = (k) => { for (const r of grs) { const t = cellText(r[k]); if (t !== '') return r[k]; } return null; };
    const items = [];
    for (const r of grs) {
      const t = cellText(r.type);
      if (!t) { if (cellText(r.model) || cellText(r.quantity)) errs.push(`Fila ${r._row}: falta el tipo de equipo`); continue; }
      const qn = Number(cellText(r.quantity) || 1);
      if (!Number.isFinite(qn) || qn <= 0) errs.push(`Fila ${r._row}: cantidad no válida`);
      const known = knownTypes.find((k) => norm(k) === norm(t));
      // equipment not in the list goes as "Otros", keeping its name in the model
      items.push({ type: known || 'Otros', model: known ? cellText(r.model) : [t, cellText(r.model)].filter(Boolean).join(' – '), quantity: qn > 0 ? qn : 1 });
    }
    if (!items.length) errs.push('no tiene ningún equipo');

    const date = (k, label) => {
      const v = cellDate(first(k));
      if (v === undefined) errs.push(`${label}: fecha no válida (usa dd-mm-aaaa)`);
      return v || null;
    };
    const time = (k, label) => {
      const v = cellTime(first(k));
      if (v === undefined) errs.push(`${label}: hora no válida (usa hh:mm)`);
      return v || null;
    };
    const dt = (d, t) => (d ? `${d}T${t || '09:00'}` : null);
    const yn = (k, label) => {
      const v = cellYesNo(first(k));
      if (v === undefined) errs.push(`${label}: escribe Sí o No`);
      return !!v;
    };

    const entry_at = dt(date('entry_date', 'Montaje'), time('entry_time', 'Montaje'));
    const start_at = dt(date('start_date', 'Inicio del evento'), time('start_time', 'Inicio del evento'));
    const end_at = dt(date('end_date', 'Término del evento'), time('end_time', 'Término del evento'));
    const logistics_delivery = yn('delivery', 'Logística ida');
    const logistics_pickup = yn('pickup', 'Logística vuelta');
    const delivery_at = logistics_delivery ? entry_at : null;
    const pickup_at = logistics_pickup ? end_at : null;

    // suppliers
    const itemTypes = items.map((i) => norm(i.type));
    const covering = suppliers.filter((s) => s.equipment_types.some((t) => itemTypes.includes(norm(t))));
    const supText = cellText(first('suppliers'));
    let chosen = [];
    if (!supText || norm(supText) === 'todos') {
      chosen = covering;
      if (!chosen.length && items.length) errs.push(`no hay proveedores que ofrezcan ${items.map((i) => i.type).join(', ')}`);
    } else {
      for (const name of splitList(supText)) {
        const n = norm(name);
        const s = suppliers.find((x) => norm(x.company) === n || norm(x.email) === n)
          || suppliers.find((x) => norm(x.company).includes(n) || n.includes(norm(x.company)));
        if (s) { if (!chosen.includes(s)) chosen.push(s); }
        else errs.push(`proveedor "${name}" no existe en la app`);
      }
    }

    quotes.push({
      group,
      rows: grs.map((r) => r._row),
      items,
      event_name: cellText(first('event_name')),
      address: cellText(first('address')),
      ot_number: cellText(first('ot_number')),
      needed_date: start_at ? start_at.slice(0, 10) : null,
      entry_at, start_at, end_at, logistics_delivery, delivery_at, logistics_pickup, pickup_at,
      notes: cellText(first('notes')),
      supplier_ids: chosen.map((s) => s.id),
      supplier_names: chosen.map((s) => s.company),
      errors: errs,
    });
  }
  return { quotes, errors };
}

// ---------- history export ----------
const STATUS = { en_espera: 'En espera', adjudicada: 'Adjudicada', cancelada: 'Cancelada', enviada: 'Enviada', respondida: 'Respondió', ganadora: 'Ganadora', no_seleccionada: 'No seleccionada' };

async function historyWorkbook(quotes) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Cotizador RLA SAV';
  const ws = wb.addWorksheet('Cotizaciones');
  const cols = [
    { key: 'code', header: 'Código', width: 11 }, { key: 'status', header: 'Estado', width: 12 },
    { key: 'created', header: 'Enviada', width: 17 }, { key: 'event_name', header: 'Evento', width: 24 },
    { key: 'address', header: 'Dirección', width: 30 }, { key: 'items', header: 'Equipos', width: 40 },
    { key: 'ot_number', header: 'N° OT', width: 12 }, { key: 'entry_at', header: 'Montaje', width: 17 },
    { key: 'start_at', header: 'Inicio del evento', width: 17 }, { key: 'end_at', header: 'Término del evento', width: 17 },
    { key: 'logistics', header: 'Logística', width: 22 },
    { key: 'suppliers', header: 'Proveedores invitados', width: 40 }, { key: 'awarded', header: 'Adjudicada a', width: 22 },
    { key: 'price', header: 'Precio adjudicado', width: 16 }, { key: 'closed', header: 'Cerrada', width: 17 },
    { key: 'notes', header: 'Observaciones', width: 30 },
  ];
  styleHeader(ws, cols);
  const fmt = (v) => (v ? v.replace('T', ' ') : '');
  for (const q of quotes) {
    const win = q.suppliers.find((s) => s.status === 'ganadora');
    ws.addRow({
      code: q.code, status: STATUS[q.status] || q.status, created: q.created_at, event_name: q.event_name, address: q.address,
      items: q.items.map((i) => `${i.quantity} x ${i.type}${i.model ? ' ' + i.model : ''}`).join('; '),
      ot_number: q.ot_number || '', entry_at: fmt(q.entry_at), start_at: fmt(q.start_at) || q.needed_date || '', end_at: fmt(q.end_at) || fmt(q.exit_at),
      logistics: [q.logistics_delivery && 'Ida', q.logistics_pickup && 'Vuelta'].filter(Boolean).join(' + ') || 'No',
      suppliers: q.suppliers.map((s) => `${s.company} (${STATUS[s.status] || s.status}${s.price ? ': ' + s.price : ''})`).join('; '),
      awarded: win?.company || '', price: win?.price || '', closed: q.closed_at || '', notes: q.notes,
    });
  }
  ws.autoFilter = { from: 'A1', to: { row: 1, column: cols.length } };
  return wb.xlsx.writeBuffer();
}

module.exports = { supplierWorkbook, quoteWorkbook, parseSuppliers, parseQuotes, historyWorkbook, norm };
