/* Voice input: Web Speech API wrapper + Spanish dictation parser.
   Exposes window.Voice = { supported, listen(), parseDictation(), parseNumber(), parseDateTime() } */
(function () {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const lang = (navigator.language || '').toLowerCase().startsWith('es') ? navigator.language : 'es-ES';

  /** Start listening. onText(finalText, interimText). Returns { stop() }. */
  function listen({ continuous = false, onText, onEnd, onError } = {}) {
    if (!SR) {
      onError && onError(new Error('Tu navegador no soporta dictado. Usa el micrófono del teclado.'));
      return { stop() {} };
    }
    const rec = new SR();
    rec.lang = lang;
    rec.continuous = continuous;
    rec.interimResults = true;
    let finalText = '';
    let stopped = false;
    rec.onresult = (ev) => {
      let interim = '';
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const r = ev.results[i];
        if (r.isFinal) finalText += (finalText ? ' ' : '') + r[0].transcript.trim();
        else interim += r[0].transcript;
      }
      onText && onText(finalText, interim);
    };
    rec.onerror = (e) => {
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      onError && onError(new Error(e.error === 'not-allowed' ? 'Permiso de micrófono denegado' : 'Error de dictado: ' + e.error));
    };
    rec.onend = () => {
      // Mobile browsers stop after silence; keep going in continuous mode until the user stops.
      if (continuous && !stopped) {
        try { rec.start(); return; } catch (_) { /* fallthrough */ }
      }
      onEnd && onEnd(finalText);
    };
    rec.start();
    return {
      stop() {
        stopped = true;
        try { rec.stop(); } catch (_) {}
      },
    };
  }

  // ---------- parsing helpers ----------
  /** Lowercase + strip accents, keeping the same length so indexes map back to the original text. */
  function norm(s) {
    let out = '';
    for (const ch of s) {
      const base = ch.normalize('NFD')[0];
      out += base.length === ch.length ? base.toLowerCase() : ch.toLowerCase();
    }
    return out;
  }

  const NUMBERS = {
    un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10,
    once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18,
    diecinueve: 19, veinte: 20, veintiuno: 21, veintidos: 22, veintitres: 23, veinticuatro: 24, veinticinco: 25,
    treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90, cien: 100, ciento: 100,
    doscientos: 200, trescientos: 300, quinientos: 500, mil: 1000,
  };

  function parseNumber(text) {
    const t = norm(String(text));
    const d = t.match(/\d+([.,]\d+)?/);
    if (d) return Number(d[0].replace(',', '.'));
    let total = 0;
    let found = false;
    for (const w of t.split(/[\s-]+/)) {
      if (w in NUMBERS) {
        found = true;
        total = NUMBERS[w] === 1000 ? (total || 1) * 1000 : total + NUMBERS[w];
      }
    }
    return found ? total : null;
  }

  const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  const WEEKDAYS = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  /** Returns { date: 'YYYY-MM-DD' | null, time: 'HH:MM' | null } */
  function parseDateTime(text, now = new Date()) {
    const t = norm(String(text)).replace(/setiembre/g, 'septiembre');
    let date = null;
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    if (/\bpasado manana\b/.test(t)) date = new Date(today.getTime() + 2 * 864e5);
    else if (/(?<!de la )\bmanana\b/.test(t)) date = new Date(today.getTime() + 864e5);
    else if (/\bhoy\b/.test(t)) date = today;

    // "15 de diciembre (de 2026)"
    let m = t.match(/\b(\d{1,2}|[a-z]+)\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)(?:\s+(?:de|del)\s+(\d{4}))?/);
    if (m) {
      const day = /^\d+$/.test(m[1]) ? Number(m[1]) : m[1] === 'primero' ? 1 : NUMBERS[m[1]];
      if (day) {
        const month = MONTHS.indexOf(m[2]);
        let year = m[3] ? Number(m[3]) : now.getFullYear();
        let d = new Date(year, month, day);
        if (!m[3] && d < today) d = new Date(year + 1, month, day);
        date = d;
      }
    }
    // "15/12" or "15-12-2026"
    if (!m) {
      m = t.match(/\b(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?\b/);
      if (m) {
        let year = m[3] ? Number(m[3].length === 2 ? '20' + m[3] : m[3]) : now.getFullYear();
        let d = new Date(year, Number(m[2]) - 1, Number(m[1]));
        if (!m[3] && d < today) d = new Date(year + 1, Number(m[2]) - 1, Number(m[1]));
        date = d;
      }
    }
    // "el viernes" / "el proximo lunes"
    if (!date) {
      const wd = WEEKDAYS.findIndex((w) => new RegExp('\\b' + w + '\\b').test(t));
      if (wd >= 0) {
        let diff = (wd - today.getDay() + 7) % 7 || 7;
        date = new Date(today.getTime() + diff * 864e5);
      }
    }

    // time: "a las 8", "a las 8:30", "a las 8 y media", "20 horas", "8 de la noche", "8 pm"
    let time = null;
    const tm = t.match(/\b(?:a\s+las|a\s+la|las|desde\s+las|hasta\s+las)\s+(\d{1,2}|[a-z]+)(?:[:.](\d{2}))?(\s+y\s+media|\s+y\s+cuarto)?(?:\s*(am|pm|de la manana|de la tarde|de la noche|horas|hrs|h))?/)
      || t.match(/\b(\d{1,2})(?:[:.](\d{2}))?(\s+y\s+media)?\s*(am|pm|de la manana|de la tarde|de la noche|horas|hrs)\b/);
    if (tm) {
      let h = /^\d+$/.test(tm[1]) ? Number(tm[1]) : NUMBERS[tm[1]];
      if (h != null && h <= 24) {
        let min = tm[2] ? Number(tm[2]) : 0;
        if (tm[3] && tm[3].includes('media')) min = 30;
        if (tm[3] && tm[3].includes('cuarto')) min = 15;
        const suf = tm[4] || '';
        if ((suf === 'pm' || suf.includes('tarde') || suf.includes('noche')) && h < 12) h += 12;
        if ((suf === 'am' || suf.includes('manana')) && h === 12) h = 0;
        time = `${pad(h % 24)}:${pad(min)}`;
      }
    }
    return { date: date ? ymd(date) : null, time };
  }

  // Keyword -> field. Longest phrases first so "tipo de equipo" wins over "tipo".
  const KEYWORDS = [
    ['nombre del evento', 'event_name'], ['tipo de equipo', 'type'], ['fecha requerida', 'start_at'],
    ['inicio del evento', 'start_at'], ['termino del evento', 'end_at'], ['fin del evento', 'end_at'],
    ['orden de trabajo', 'ot_number'], ['numero de ot', 'ot_number'],
    ['se necesita para', 'start_at'], ['se necesita el', 'start_at'], ['fecha de entrada', 'entry_at'],
    ['fecha de montaje', 'entry_at'], ['fecha de salida', 'end_at'], ['ida y vuelta', 'both'], ['sin logistica', 'no_logistics'],
    ['observaciones', 'notes'], ['comentarios', 'notes'], ['notas', 'notes'], ['nota', 'notes'],
    ['proveedores', 'suppliers'], ['proveedor', 'suppliers'], ['enviar a', 'suppliers'],
    ['direccion', 'address'], ['ubicacion', 'address'], ['lugar', 'address'],
    ['montaje', 'entry_at'], ['entrada', 'entry_at'], ['llegada', 'entry_at'],
    ['desmontaje', 'end_at'], ['salida', 'end_at'], ['termino', 'end_at'], ['termina', 'end_at'],
    ['inicio', 'start_at'], ['comienza', 'start_at'], ['empieza', 'start_at'], ['ot', 'ot_number'],
    ['cantidad', 'quantity'], ['unidades', 'quantity'],
    ['modelo', 'model'], ['equipos', 'type'], ['equipo', 'type'],
    ['evento', 'event_name'], ['fecha', 'start_at'],
    ['entrega', 'delivery'], ['llevar', 'delivery'], ['ida', 'delivery'],
    ['retiro', 'pickup'], ['retirar', 'pickup'], ['vuelta', 'pickup'], ['devolucion', 'pickup'],
  ];

  const clean = (s) => s.replace(/^[\s,.;:]+|[\s,.;:]+$/g, '').replace(/\s+(y|e|con|para|el|la|de|logistica|logística)$/i, '').replace(/[\s,.;:]+$/g, '').replace(/^(es|son|de|del|el|la|los|las|en|para|:)\s+/i, '').trim();
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  /**
   * Turn free dictation into form data.
   * knownTypes: array of equipment type names; suppliers: [{id, company, contact}]
   */
  function parseDictation(text, { knownTypes = [], suppliers = [], now = new Date() } = {}) {
    const original = String(text).replace(/\s+/g, ' ').trim();
    const n = norm(original);
    const marks = [];
    for (const [kw, field] of KEYWORDS) {
      const re = new RegExp('\\b' + kw.replace(/ /g, '\\s+') + '\\b', 'g');
      let m;
      while ((m = re.exec(n))) {
        const overlaps = marks.some((x) => m.index < x.end && m.index + m[0].length > x.start);
        if (!overlaps) marks.push({ start: m.index, end: m.index + m[0].length, field });
      }
    }
    marks.sort((a, b) => a.start - b.start);

    const out = { items: [], logistics_delivery: false, logistics_pickup: false, supplier_ids: [] };
    const curItem = () => {
      if (!out.items.length) out.items.push({ type: '', model: '', quantity: 1 });
      return out.items[out.items.length - 1];
    };
    const matchType = (seg) => {
      const s = norm(seg);
      const exact = knownTypes.find((t) => norm(t) === s);
      if (exact) return exact;
      const partial = knownTypes.find((t) => s.includes(norm(t)) || norm(t).includes(s))
        || knownTypes.find((t) => norm(t).split(/[\s/]+/).some((w) => w.length > 3 && s.includes(w)));
      return partial || (knownTypes.some((t) => norm(t) === 'otros') ? 'Otros' : cap(seg));
    };
    // "Otros": keep what was said as the model
    const setType = (it, seg) => { it.type = matchType(seg); if (it.type === 'Otros' && !it.model) it.model = cap(seg); };
    const dt = (seg) => {
      const r = parseDateTime(seg, now);
      return r.date ? r.date + 'T' + (r.time || '09:00') : null;
    };

    // Text before the first keyword may contain "4 pantallas LED"
    const lead = clean(original.slice(0, marks[0] ? marks[0].start : original.length));

    marks.forEach((mk, i) => {
      const seg = clean(original.slice(mk.end, marks[i + 1] ? marks[i + 1].start : original.length));
      switch (mk.field) {
        case 'type': {
          if (!seg) break;
          const it = out.items.length && !out.items[out.items.length - 1].type ? curItem() : (out.items.push({ type: '', model: '', quantity: 1 }), curItem());
          const q = seg.match(/^(\S+)\s+(.+)/);
          if (q && (/^\d+$/.test(q[1]) || NUMBERS[norm(q[1])] !== undefined)) {
            it.quantity = parseNumber(q[1]);
            setType(it, q[2]);
          } else setType(it, seg);
          break;
        }
        case 'model': if (seg) curItem().model = seg; break;
        case 'quantity': { const v = parseNumber(seg); if (v) curItem().quantity = v; break; }
        case 'event_name': if (seg) out.event_name = cap(seg); break;
        case 'address': if (seg) out.address = cap(seg); break;
        case 'notes': if (seg) out.notes = cap(seg); break;
        case 'start_at': { const v = dt(seg); if (v) out.start_at = v; break; }
        case 'entry_at': { const v = dt(seg); if (v) out.entry_at = v; break; }
        case 'end_at': { const v = dt(seg); if (v) out.end_at = v; break; }
        case 'ot_number': { const m = seg.match(/[A-Za-z0-9][\w-]*/); if (m) out.ot_number = m[0].toUpperCase(); break; }
        case 'delivery': { out.logistics_delivery = true; const v = dt(seg); if (v) out.delivery_at = v; break; }
        case 'pickup': { out.logistics_pickup = true; const v = dt(seg); if (v) out.pickup_at = v; break; }
        case 'both': out.logistics_delivery = true; out.logistics_pickup = true; break;
        case 'no_logistics': out.logistics_delivery = false; out.logistics_pickup = false; break;
        case 'suppliers': {
          const s = norm(seg);
          if (/\btodos\b/.test(s)) out.supplier_ids = 'all';
          else for (const sup of suppliers) {
            const names = [sup.company, sup.contact].filter(Boolean).map(norm);
            if (names.some((nm) => s.includes(nm) || nm.split(/\s+/).some((w) => w.length > 3 && new RegExp('\\b' + w + '\\b').test(s))))
              if (Array.isArray(out.supplier_ids)) out.supplier_ids.push(sup.id);
          }
          break;
        }
      }
    });

    if (!out.items.length && lead) {
      const q = lead.match(/^(\S+)\s+(.+)/);
      if (q && (/^\d+$/.test(q[1]) || NUMBERS[norm(q[1])] !== undefined)) { const it = { type: '', model: '', quantity: parseNumber(q[1]) }; setType(it, q[2]); out.items.push(it); }
    }
    out.items = out.items.filter((i) => i.type);
    return out;
  }

  window.Voice = { supported: !!SR, listen, parseDictation, parseNumber, parseDateTime, norm };
})();
