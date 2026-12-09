/* Cotizador – single page app (vanilla JS). Routes: #/ #/nueva #/proveedores #/panel #/status #/cotizacion/:id */
(function () {
  'use strict';

  // ---------- utils ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const view = $('#view');

  async function api(path, opts = {}) {
    const r = await fetch('api' + path, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'Content-Type': 'application/json' } : {},
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: 'same-origin',
    });
    const data = await r.json().catch(() => ({}));
    if (r.status === 401 && data.login && !path.startsWith('/auth/')) { me = null; renderAuth(); throw new Error('Debes iniciar sesión'); }
    if (!r.ok) throw new Error(data.error || 'Error ' + r.status);
    return data;
  }

  let me = null; // logged-in user
  const isAdmin = () => me?.role === 'admin';
  const canEdit = () => me?.role !== 'lector';
  const canConnectMail = () => ['admin', 'cotizador'].includes(me?.role);
  const ROLE = { admin: 'Administrador', cotizador: 'Cotizador', usuario: 'Usuario', lector: 'Solo ver' };
  const ROLE_HELP = {
    admin: 'Todo, más usuarios, avisos y borrar cotizaciones',
    cotizador: 'Cotiza y asigna; puede conectar su correo para enviar desde él',
    usuario: 'Cotiza y asigna; los correos salen desde la casilla de la empresa',
    lector: 'Solo mira: Panel, Status, proveedores e historial',
  };
  const roleOptions = (sel) => Object.entries(ROLE).map(([k, v]) => `<option value="${k}" ${k === sel ? 'selected' : ''}>${v}</option>`).join('');

  let toastTimer;
  function toast(text, isErr = false) {
    const t = $('#toast');
    t.textContent = text;
    t.className = 'toast' + (isErr ? ' err' : '');
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 3500);
  }

  function openSheet(html, onMount) {
    const s = $('#sheet');
    $('#toast').hidden = true;
    s.innerHTML = html;
    s.hidden = false;
    $('#sheetBackdrop').hidden = false;
    document.body.style.overflow = 'hidden';
    onMount && onMount(s);
  }
  function closeSheet() {
    $('#sheet').hidden = true;
    $('#sheetBackdrop').hidden = true;
    document.body.style.overflow = '';
  }
  $('#sheetBackdrop').addEventListener('click', closeSheet);

  const pad = (n) => String(n).padStart(2, '0');
  function fmtDate(v, withTime = true) {
    if (!v) return '—';
    const hasTime = v.includes('T') || v.includes(' ');
    const d = new Date(hasTime ? v.replace(' ', 'T') + (v.length === 19 && v.includes(' ') ? 'Z' : '') : v + 'T00:00');
    if (isNaN(d)) return v;
    let s = d.toLocaleDateString('es', { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined });
    if (hasTime && withTime) s += ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    return s;
  }
  const STATUS_LABEL = {
    en_espera: 'En espera', adjudicada: 'Adjudicada', cancelada: 'Cancelada',
    enviada: 'Enviada', respondida: 'Respondió', ganadora: 'Ganadora', no_seleccionada: 'No seleccionada',
    enviado: 'Enviado', simulado: 'No enviado (sin configurar)', error: 'Error', omitido: 'Omitido', rebotado: 'No le llegó (rebotó)',
  };
  const badge = (st) => `<span class="status st-${esc(st)}">${esc(STATUS_LABEL[st] || st)}</span>`;
  const itemsSummary = (items) => items.map((i) => `${i.quantity}× ${i.type}${i.model ? ' ' + i.model : ''}`).join(', ');

  let config = { emailConfigured: false, whatsappConfigured: false, company: 'Cotizador RLA SAV', appName: 'Cotizador RLA SAV' };

  // ---------- voice on a single field ----------
  let activeMic = null;
  function micButton(target) {
    return `<button type="button" class="mic" data-mic="${target}" aria-label="Dictar">🎤</button>`;
  }
  function bindMics(root) {
    $$('[data-mic]', root).forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = $('#' + btn.dataset.mic, root) || $('#' + btn.dataset.mic);
        if (activeMic) {
          activeMic.session.stop();
          const same = activeMic.btn === btn;
          activeMic = null;
          if (same) return;
        }
        const base = input.value && input.type !== 'number' ? input.value + ' ' : '';
        btn.classList.add('on');
        const session = Voice.listen({
          onText(final, interim) {
            const txt = (final + ' ' + interim).trim();
            if (input.type === 'number') {
              const n = Voice.parseNumber(txt);
              if (n != null) input.value = n;
            } else input.value = base + txt;
            input.dispatchEvent(new Event('input', { bubbles: true }));
          },
          onEnd() { btn.classList.remove('on'); activeMic = null; },
          onError(e) { btn.classList.remove('on'); activeMic = null; toast(e.message, true); },
        });
        activeMic = { session, btn };
      });
    });
  }

  // ================= HOME =================
  async function renderHome() {
    setHeader(config.appName || 'Cotizador RLA SAV', false);
    view.innerHTML = `
      <div class="hello"><span class="eyebrow">Cotizador RLA SAV</span><h2>Hola 👋</h2><p>¿Qué necesitas cotizar hoy?</p></div>
      <div class="menu">
        <a href="#/nueva" class="primary"><span class="mi">➕</span><span><strong>Hacer cotización</strong><br><small>Formulario o por voz · envío por email y WhatsApp</small></span></a>
        <a href="#/proveedores"><span class="mi">🏢</span><strong>Proveedores</strong><small>Agregar, editar o quitar proveedores</small></a>
        <a href="#/panel"><span class="mi">📊</span><strong>Panel</strong><small>Funnel, histórico y éxito por proveedor</small></a>
        <a href="#/status" style="grid-column:1/-1"><span class="mi">⏳</span><strong>Status</strong><small>Cotizaciones en espera: asignar proveedor y notificar</small></a>
      </div>
      <div class="kpis" id="homeKpis"></div>
      <div class="card user-card">
        <div class="who"><span class="avatar">${esc((me?.name || '?').trim().charAt(0).toUpperCase())}</span>
          <span><strong>${esc(me?.name || '')}</strong><small>${esc(me?.email || '')} · ${ROLE[me?.role] || ''}</small></span></div>
        ${canConnectMail() ? (me.mail_email
          ? `<p class="small" style="margin:10px 0 0">${me.mail_status === 'error' ? '⚠️' : '📧'} Tus cotizaciones salen desde <b>${esc(me.mail_email)}</b>${me.mail_status === 'error' ? ' — <span style="color:var(--bad)">hay un problema con la conexión, revísala</span>' : ''}</p>`
          : `<button type="button" class="btn small primary block" id="mailBtnHome" style="margin-top:10px">📧 Conectar mi correo para enviar cotizaciones</button>`) : ''}
        <div class="btn-row" style="margin-top:10px">
          <button type="button" class="btn small" id="accountBtn">👤 Mi cuenta</button>
          <button type="button" class="btn small" id="logoutBtn">Cerrar sesión</button>
        </div>
        ${isAdmin() ? `<div class="btn-row" style="margin-top:8px">
          <button type="button" class="btn small" id="usersBtn">👥 Usuarios <b class="count" id="usersPending" hidden></b></button>
          <button type="button" class="btn small" id="alertsBtn">🔔 Avisos</button>
        </div>` : ''}
      </div>`;
    $('#accountBtn').addEventListener('click', accountSheet);
    $('#mailBtnHome')?.addEventListener('click', mailSheet);
    if (profileMissing()) {
      const miss = [!String(me.phone || '').trim() && 'tu teléfono', !String(me.signature || '').trim() && 'tu pie de firma'].filter(Boolean).join(' y ');
      $('.hello').insertAdjacentHTML('afterend', `<button type="button" class="alert-banner" id="sigBanner">✍️ <b>Completa ${miss}</b> para que salgan en los correos de cotización que envíes · completar</button>`);
      $('#sigBanner').addEventListener('click', accountSheet);
    }
    $('#logoutBtn').addEventListener('click', async () => {
      if (!confirm('¿Cerrar sesión?')) return;
      await api('/auth/logout', { method: 'POST' }).catch(() => {});
      me = null;
      renderAuth();
    });
    if (!isAdmin()) return loadHomeKpis();
    $('#usersBtn').addEventListener('click', usersSheet);
    $('#alertsBtn').addEventListener('click', alertsSheet);
    api('/users').then((list) => {
      const n = list.filter((u) => u.status === 'pendiente').length;
      if (!n) return;
      $('#usersPending').textContent = n;
      $('#usersPending').hidden = false;
      $('.hello').insertAdjacentHTML('afterend', `<button type="button" class="alert-banner info" id="usersBanner">👥 <b>${n} persona${n > 1 ? 's' : ''}</b> pide${n > 1 ? 'n' : ''} acceso a la app · revisar</button>`);
      $('#usersBanner').addEventListener('click', usersSheet);
    }).catch(() => {});
    api('/alerts').then((a) => {
      if (!a.unseen) return;
      $('.hello').insertAdjacentHTML('afterend', `<button type="button" class="alert-banner" id="alertBanner">⚠️ <b>${a.unseen} aviso${a.unseen > 1 ? 's' : ''}</b> del sistema sin revisar · ver</button>`);
      $('#alertBanner').addEventListener('click', alertsSheet);
    }).catch(() => {});
    loadHomeKpis();
  }

  async function loadHomeKpis() {
    try {
      const s = await api('/stats');
      $('#homeKpis').innerHTML = `
        <div class="kpi"><b>${s.funnel.waiting}</b><span>En espera</span></div>
        <div class="kpi"><b>${s.funnel.awarded}</b><span>Adjudicadas</span></div>
        <div class="kpi"><b>${s.funnel.total}</b><span>Total enviadas</span></div>`;
    } catch (_) {}
  }

  // ================= CUENTAS =================
  function renderAuth(mode = 'login', msg = '') {
    closeSheet();
    document.body.classList.add('auth-mode');
    setHeader(config.appName || 'Cotizador RLA SAV', false);
    const reg = mode === 'register';
    view.innerHTML = `
      <div class="hello"><span class="eyebrow">Cotizador RLA SAV</span><h2>${reg ? 'Crear cuenta' : 'Bienvenido'}</h2>
        <p>${reg ? 'El administrador debe aprobar tu cuenta antes de que puedas entrar.' : 'Entra con tu correo y contraseña.'}</p></div>
      ${msg ? `<div class="notice info" style="margin-bottom:12px">${msg}</div>` : ''}
      <form class="card" id="authForm" autocomplete="on">
        ${reg ? `<div class="field"><label for="a_name">Nombre y apellido</label><input id="a_name" autocomplete="name" required></div>` : ''}
        <div class="field"><label for="a_email">Correo</label><input type="email" id="a_email" autocomplete="${reg ? 'email' : 'username'}" inputmode="email" required></div>
        ${reg ? `<div class="field"><label for="a_phone">Teléfono (va en la firma de los correos)</label><input type="tel" id="a_phone" autocomplete="tel" placeholder="+56 9 …"></div>` : ''}
        <div class="field"><label for="a_pass">Contraseña${reg ? ' (mínimo 8 caracteres)' : ''}</label><input type="password" id="a_pass" autocomplete="${reg ? 'new-password' : 'current-password'}" minlength="${reg ? 8 : 1}" required></div>
        <button type="submit" class="btn primary block">${reg ? 'Crear cuenta' : 'Entrar'}</button>
      </form>
      <p style="text-align:center">${reg ? '¿Ya tienes cuenta? <a href="#" id="authSwitch">Entrar</a>' : '¿No tienes cuenta? <a href="#" id="authSwitch">Crear una</a>'}</p>
      ${reg ? '' : '<p class="muted small" style="text-align:center">¿Olvidaste tu contraseña? Pídele al administrador que te asigne una nueva.</p>'}`;
    $('#authSwitch').addEventListener('click', (e) => { e.preventDefault(); renderAuth(reg ? 'login' : 'register'); });
    $('#authForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('#authForm button[type=submit]');
      btn.disabled = true;
      try {
        if (reg) {
          const r = await api('/auth/register', { method: 'POST', body: { name: $('#a_name').value, email: $('#a_email').value, phone: $('#a_phone').value, password: $('#a_pass').value } });
          if (r.pending) return renderAuth('login', '✅ Cuenta creada. Le avisamos al administrador; podrás entrar cuando la apruebe.');
          me = r.user;
        } else {
          me = (await api('/auth/login', { method: 'POST', body: { email: $('#a_email').value, password: $('#a_pass').value } })).user;
        }
        startApp();
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
      }
    });
  }

  function startApp() {
    document.body.classList.remove('auth-mode');
    document.body.classList.toggle('ro', !canEdit());
    refreshBadge();
    if (!location.hash) history.replaceState(null, '', '#/');
    route();
  }

  // default signature (what the emails use when the user didn't write one) and a suggestion to start from
  const sigDefault = (name = me.name, phone = me.phone) => [name, config.company, phone].filter(Boolean).join('\n');
  const sigSuggestion = (name = me.name, phone = me.phone) => [name, 'Cargo', config.company, phone || '+56 9 ….'].filter(Boolean).join('\n');
  const profileMissing = () => me && (!String(me.phone || '').trim() || !String(me.signature || '').trim());

  function accountSheet() {
    openSheet(`
      <h3>👤 Mi cuenta</h3>
      <form id="accForm">
        <div class="field"><label for="m_name">Nombre (aparece en la firma de los correos)</label><input id="m_name" value="${esc(me.name)}" required></div>
        <div class="field"><label for="m_phone">Teléfono</label><input type="tel" id="m_phone" value="${esc(me.phone || '')}" placeholder="+56 9 1234 5678"></div>
        <div class="field"><label for="m_sig">Pie de firma de tus correos de cotización</label>
          <textarea id="m_sig" rows="4" placeholder="${esc(sigSuggestion())}">${esc(me.signature || '')}</textarea>
          <small class="muted">Una línea por renglón: nombre, cargo, empresa, teléfono… Así termina cada correo que envíes a un proveedor:</small>
          <div class="sig-preview" id="m_sigPrev"></div></div>
        <div class="field"><label>Correo</label><input value="${esc(me.email)}" disabled></div>
        <div class="field"><label>Tipo de usuario</label><input value="${esc(ROLE[me.role] || me.role)}" disabled></div>
        ${canConnectMail() ? `<div class="mail-box">
          <strong>📧 Mi correo para enviar cotizaciones</strong>
          ${me.mail_email ? `<p class="small" style="margin:6px 0">${me.mail_status === 'error' ? `⚠️ <span style="color:var(--bad)">${esc(me.mail_error || 'Problema de conexión')}</span>` : '✅ Conectado'}: <b>${esc(me.mail_email)}</b></p>
            <label class="toggle ${me.mail_read_inbox ? 'checked' : ''}" style="margin:6px 0"><input type="checkbox" id="m_read" ${me.mail_read_inbox ? 'checked' : ''}><span class="t"><strong>Leer respuestas de este correo</strong><small>La app revisa tu bandeja y registra las respuestas de proveedores</small></span></label>
            <div class="btn-row"><button type="button" class="btn small" id="mailTest">Enviarme una prueba</button><button type="button" class="btn small" id="mailEdit">Cambiar</button><button type="button" class="btn small danger" id="mailOff">Desconectar</button></div>`
          : `<p class="small muted" style="margin:6px 0">Ahora tus cotizaciones salen desde ${esc(config.companyMailbox || 'la casilla de la empresa')}. Conecta tu correo para que salgan desde el tuyo.</p>
            <button type="button" class="btn small primary" id="mailEdit">Conectar mi correo</button>`}
        </div>` : ''}
        <details style="margin:8px 0 12px"><summary>Cambiar contraseña</summary>
          <div class="field" style="margin-top:8px"><label for="m_cur">Contraseña actual</label><input type="password" id="m_cur" autocomplete="current-password"></div>
          <div class="field"><label for="m_new">Nueva contraseña (mínimo 8)</label><input type="password" id="m_new" autocomplete="new-password" minlength="8"></div>
        </details>
        <div class="btn-row"><button type="button" class="btn" id="accClose">Cerrar</button><button type="submit" class="btn primary">Guardar</button></div>
      </form>`,
    (sh) => {
      const prev = () => {
        const sig = $('#m_sig', sh).value.trim() || sigDefault($('#m_name', sh).value, $('#m_phone', sh).value);
        $('#m_sigPrev', sh).innerHTML = 'Saludos cordiales,<br>' + sig.split('\n').map(esc).join('<br>');
      };
      ['#m_sig', '#m_name', '#m_phone'].forEach((id) => $(id, sh).addEventListener('input', prev));
      prev();
      if (!me.signature) $('#m_sig', sh).addEventListener('focus', (e) => { if (!e.target.value) { e.target.value = sigSuggestion($('#m_name', sh).value, $('#m_phone', sh).value); prev(); } }, { once: true });
      $('#accClose', sh).addEventListener('click', closeSheet);
      $('#mailEdit', sh)?.addEventListener('click', mailSheet);
      $('#mailOff', sh)?.addEventListener('click', async () => {
        if (!confirm('¿Desconectar tu correo? Tus cotizaciones saldrán desde la casilla de la empresa y se borrará la contraseña guardada.')) return;
        try { me = (await api('/auth/mail', { method: 'DELETE' })).user; toast('Correo desconectado'); accountSheet(); } catch (err) { toast(err.message, true); }
      });
      $('#mailTest', sh)?.addEventListener('click', async (e) => {
        e.target.disabled = true;
        try { const r = await api('/auth/mail/test', { method: 'POST' }); toast(`✓ Prueba enviada a ${r.to}. Revisa tu bandeja`); }
        catch (err) { toast(err.message, true); }
        e.target.disabled = false;
      });
      $('#m_read', sh)?.addEventListener('change', async (e) => {
        e.target.closest('.toggle').classList.toggle('checked', e.target.checked);
        try { me = (await api('/auth/mail', { method: 'PATCH', body: { read_inbox: e.target.checked } })).user; toast(e.target.checked ? 'Se leerán las respuestas de tu correo' : 'Ya no se leerá tu bandeja'); }
        catch (err) { toast(err.message, true); }
      });
      $('#accForm', sh).addEventListener('submit', async (e) => {
        e.preventDefault();
        const body = { name: $('#m_name', sh).value, phone: $('#m_phone', sh).value, signature: $('#m_sig', sh).value };
        if ($('#m_new', sh).value) Object.assign(body, { current_password: $('#m_cur', sh).value, new_password: $('#m_new', sh).value });
        try {
          me = (await api('/auth/me', { method: 'PUT', body })).user;
          closeSheet();
          toast('Cambios guardados');
          if (!location.hash || location.hash === '#/') renderHome();
        } catch (err) { toast(err.message, true); }
      });
    });
  }

  function mailSheet() {
    const presets = config.mailPresets || { google: 'Google (Gmail / Google Workspace)', microsoft: 'Microsoft 365 / Outlook', otro: 'Otro' };
    const guess = /gmail|googlemail/.test(me.email) ? 'google' : /outlook|hotmail|live\./.test(me.email) ? 'microsoft' : (me.mail_provider || 'google');
    openSheet(`
      <h3>📧 Conectar mi correo</h3>
      <p class="muted small" style="margin-top:-6px">Las cotizaciones que crees saldrán desde tu correo, firmadas con tu nombre, y las respuestas de los proveedores llegarán a tu bandeja (la app también las lee).</p>
      <form id="mailForm">
        <div class="field"><label for="ml_prov">Tipo de correo</label><select id="ml_prov">${Object.entries(presets).map(([k, v]) => `<option value="${k}" ${k === guess ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></div>
        <div class="field"><label for="ml_email">Tu correo</label><input type="email" id="ml_email" value="${esc(me.mail_email || me.email)}" required></div>
        <div class="field"><label for="ml_pass">Contraseña de aplicación</label><input type="password" id="ml_pass" autocomplete="off" placeholder="xxxx xxxx xxxx xxxx" required></div>
        <div class="notice bad small" id="ml_err" hidden></div>
        <div class="notice info small" id="ml_help"></div>
        <div id="ml_custom" hidden>
          <div class="row"><div class="field"><label for="ml_smtp">Servidor de salida (SMTP)</label><input id="ml_smtp" placeholder="smtp.miempresa.cl"></div>
            <div class="field" style="max-width:110px"><label for="ml_sport">Puerto</label><input type="number" id="ml_sport" value="465"></div></div>
          <div class="row"><div class="field"><label for="ml_imap">Servidor de entrada (IMAP)</label><input id="ml_imap" placeholder="imap.miempresa.cl"></div>
            <div class="field" style="max-width:110px"><label for="ml_iport">Puerto</label><input type="number" id="ml_iport" value="993"></div></div>
        </div>
        <label class="toggle checked"><input type="checkbox" id="ml_read" checked><span class="t"><strong>Leer respuestas de este correo</strong><small>Recomendado: así las respuestas de proveedores se registran solas</small></span></label>
        <div class="btn-row" style="margin-top:12px"><button type="button" class="btn" id="mlBack">Volver</button><button type="submit" class="btn primary">Probar y conectar</button></div>
      </form>`,
    (sh) => {
      const link = (href, text) => `<a href="${href}" target="_blank" rel="noopener">${text}</a>`;
      const faq = (list) => `<details class="mail-faq"><summary>¿Problemas? Casos comunes y cómo solucionarlos</summary>${list.map(([q, a]) => `<div class="faq-item"><b>${q}</b><p>${a}</p></div>`).join('')}</details>`;
      const HELP = {
        google: `<b>Google no acepta tu contraseña normal</b>: necesitas una <b>contraseña de aplicación</b> (16 letras, se crea una sola vez).
          <ol>
            <li>Activa la <b>verificación en 2 pasos</b> si no la tienes: ${link('https://myaccount.google.com/signinoptions/two-step-verification', 'myaccount.google.com → Verificación en 2 pasos')} → <i>Activar</i> (te pedirá tu celular).</li>
            <li>Entra a ${link('https://myaccount.google.com/apppasswords', 'myaccount.google.com/apppasswords')} con <b>este mismo correo</b>.</li>
            <li>Escribe de nombre <i>Cotizador</i> → <i>Crear</i>. Copia las 16 letras (con o sin espacios) y pégalas aquí.</li>
          </ol>`,
        microsoft: `Necesitas una <b>contraseña de aplicación</b>:
          <ol>
            <li>Activa la verificación en 2 pasos en ${link('https://account.microsoft.com/security', 'account.microsoft.com/security')} (cuentas de empresa: ${link('https://mysignins.microsoft.com/security-info', 'mysignins.microsoft.com')}).</li>
            <li>En esa misma página: <i>Contraseñas de aplicación</i> → <i>Crear</i>, y pégala aquí.</li>
          </ol>
          ⚠️ Microsoft está eliminando el acceso con contraseña a sus correos; si te da error aunque la contraseña esté bien, revisa los casos de abajo.`,
        otro: 'Pide a quien administra tu correo los datos del servidor de salida (SMTP) y de entrada (IMAP). Usa una contraseña de aplicación si tu proveedor la ofrece.',
      };
      const FAQ = {
        google: [
          ['No me aparece la opción "Contraseñas de aplicación" o dice "La configuración que buscas no está disponible para tu cuenta"',
            'Casi siempre es porque <b>no tienes activada la verificación en 2 pasos</b>. Actívala (paso 1), espera un minuto y vuelve a entrar a myaccount.google.com/apppasswords. Si ya la tienes activa, mira los casos siguientes.'],
          ['No me deja activar la verificación en 2 pasos (correo de empresa, ej. @rla-latam.com)',
            'En correos de empresa, el administrador de Google Workspace debe permitirla: <i>admin.google.com → Seguridad → Autenticación → Verificación en 2 pasos → "Permitir que los usuarios activen la verificación en 2 pasos"</i>. Pídeselo y luego vuelve al paso 1.'],
          ['Tengo la verificación en 2 pasos, pero igual no aparecen las contraseñas de aplicación',
            'Pasa si tu cuenta usa <b>solo llaves de seguridad</b> o el <b>Programa de Protección Avanzada</b>, o si tu empresa bloquea las contraseñas de aplicación. En una cuenta de empresa, pide al administrador de Workspace que lo revise. Mientras tanto puedes seguir usando la app sin conectar tu correo: tus cotizaciones saldrán desde la casilla de la empresa, firmadas con tu nombre.'],
          ['Dice "El correo rechazó la contraseña"',
            '• Pegaste tu contraseña normal en vez de la de aplicación.<br>• La contraseña de aplicación se creó con <b>otra cuenta de Google</b> (revisa arriba a la derecha en myaccount.google.com que sea este mismo correo).<br>• Se copió mal: bórrala en apppasswords, crea una nueva y pégala otra vez.'],
          ['Dice que no pudo <b>leer</b> correos (pero enviar sí funciona)',
            'En correos de empresa, el administrador puede tener IMAP desactivado: <i>admin.google.com → Apps → Google Workspace → Gmail → Acceso de usuarios finales → Acceso POP e IMAP</i>. Mientras tanto, desmarca <i>Leer respuestas de este correo</i>: igual podrás enviar, y anotas los precios a mano.'],
          ['Funcionaba y ahora aparece ⚠️ error en mi correo',
            'Si cambiaste la contraseña de tu cuenta de Google o borraste la contraseña de aplicación, Google la anula. Crea una nueva y vuelve a conectar aquí. Mientras tanto, tus cotizaciones salen desde la casilla de la empresa.'],
        ],
        microsoft: [
          ['No aparece "Contraseñas de aplicación"',
            'Primero activa la verificación en 2 pasos. En cuentas de empresa, el administrador de Microsoft 365 debe permitir las contraseñas de aplicación (MFA por usuario); si no lo permite, no se puede conectar con contraseña.'],
          ['Dice "SmtpClientAuthentication is disabled" o "Authentication unsuccessful"',
            'El administrador de Microsoft 365 debe habilitar <i>SMTP autenticado</i> para tu buzón (centro de administración → Usuarios → tu usuario → Correo → Administrar aplicaciones de correo electrónico). Si Microsoft ya no lo permite en tu cuenta, usa la app sin conectar tu correo.'],
          ['Correo personal @outlook.com / @hotmail.com da error de contraseña aunque esté bien',
            'Microsoft dejó de aceptar contraseñas para estas cuentas en aplicaciones externas. Usa la app sin conectar tu correo (salen desde la casilla de la empresa con tu nombre) o conecta un correo de Google.'],
        ],
        otro: [
          ['Dice que no se pudo conectar al servidor', 'Revisa el nombre del servidor y el puerto (normalmente 465 o 587 para enviar y 993 para leer).'],
          ['Dice que rechazó la contraseña', 'Revisa si tu proveedor exige una contraseña de aplicación en vez de la normal.'],
        ],
      };
      const sync = () => {
        const p = $('#ml_prov', sh).value;
        $('#ml_help', sh).innerHTML = HELP[p] + faq(FAQ[p]);
        $('#ml_custom', sh).hidden = p !== 'otro';
      };
      sync();
      $('#ml_prov', sh).addEventListener('change', sync);
      $('#ml_read', sh).addEventListener('change', (e) => e.target.closest('.toggle').classList.toggle('checked', e.target.checked));
      $('#mlBack', sh).addEventListener('click', accountSheet);
      $('#mailForm', sh).addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = $('#mailForm button[type=submit]', sh);
        btn.disabled = true; btn.textContent = 'Probando…';
        try {
          me = (await api('/auth/mail', { method: 'PUT', body: {
            provider: $('#ml_prov', sh).value, email: $('#ml_email', sh).value, password: $('#ml_pass', sh).value,
            smtp_host: $('#ml_smtp', sh).value, smtp_port: $('#ml_sport', sh).value, imap_host: $('#ml_imap', sh).value, imap_port: $('#ml_iport', sh).value,
            read_inbox: $('#ml_read', sh).checked,
          } })).user;
          toast(`✓ Conectado: tus cotizaciones saldrán desde ${me.mail_email}`);
          accountSheet();
          if (!location.hash || location.hash === '#/') renderHome();
        } catch (err) {
          toast(err.message, true);
          // show the error next to the help, with the common cases opened
          $('#ml_err', sh).hidden = false;
          $('#ml_err', sh).textContent = '⚠️ ' + err.message;
          const d = $('.mail-faq', sh);
          if (d) d.open = true;
          btn.disabled = false; btn.textContent = 'Probar y conectar';
        }
      });
    });
  }

  async function usersSheet() {
    let list;
    try { list = await api('/users'); } catch (e) { return toast(e.message, true); }
    const ST = { activo: ['Activo', 'st-adjudicada'], pendiente: ['Por aprobar', 'st-en_espera'], bloqueado: ['Desactivado', 'st-cancelada'] };
    openSheet(`
      <h3>👥 Usuarios</h3>
      <p class="muted small" style="margin-top:-6px">Cualquiera puede crear su cuenta desde la pantalla de entrada; tú decides quién entra y qué tipo de usuario es.</p>
      <div class="mail-box" style="margin-bottom:12px"><strong>📋 Encargado de orden de compra</strong>
        <p class="small muted" style="margin:4px 0 8px">Cuando se asigna una cotización, recibe un correo con el proveedor, el valor y los datos del evento para hacer la orden de compra. Déjalo vacío para no enviar.</p>
        <div class="resp"><input type="email" id="poEmail" value="${esc(config.purchaseEmail || '')}" placeholder="correo@empresa.cl"><button type="button" class="btn small" id="poSave">Guardar</button></div></div>
      <details class="small" style="margin-bottom:10px"><summary>¿Qué puede hacer cada tipo?</summary>
        <ul style="margin:6px 0 0;padding-left:18px">${Object.keys(ROLE).map((k) => `<li><b>${ROLE[k]}:</b> ${ROLE_HELP[k]}</li>`).join('')}</ul></details>
      ${list.map((u) => `
        <div class="list-item user-row" data-uid="${u.id}">
          <div class="top"><strong>${esc(u.name)}${u.role === 'admin' ? ' ⭐' : ''}</strong><span class="status ${ST[u.status][1]}">${ST[u.status][0]}</span></div>
          <div class="meta">${ROLE[u.role] || u.role}${u.mail_email ? ` · 📧 envía desde ${esc(u.mail_email)}${u.mail_status === 'error' ? ' ⚠️' : ''}` : ''}</div>
          <div class="meta">${esc(u.email)}${u.phone ? ' · ' + esc(u.phone) : ''}</div>
          <div class="meta">${u.quotes} cotizaci${u.quotes === 1 ? 'ón' : 'ones'} · ${u.last_login ? 'último ingreso ' + fmtDate(u.last_login.replace(' ', 'T') + 'Z') : 'nunca ha entrado'}</div>
          ${u.is_main_admin ? '<div class="meta">Administrador principal</div>' : `
          <div class="field" style="margin:8px 0 0"><label>Tipo de usuario</label><select class="roleSel">${roleOptions(u.role)}</select></div>
          <div class="btn-row" style="margin-top:8px;flex-wrap:wrap">
            ${u.status === 'pendiente' ? '<button class="btn small primary" data-act="aprobar">✓ Aprobar</button><button class="btn small danger" data-act="rechazar">Rechazar</button>' : ''}
            ${u.status === 'activo' ? '<button class="btn small" data-act="desactivar">Desactivar</button>' : ''}
            ${u.status === 'bloqueado' ? '<button class="btn small" data-act="aprobar">Reactivar</button>' : ''}
            ${u.status !== 'pendiente' ? '<button class="btn small" data-act="clave">🔑 Nueva contraseña</button>' : ''}
          </div>`}
        </div>`).join('')}
      <div class="btn-row" style="margin-top:12px"><button class="btn" id="usrClose">Cerrar</button><button class="btn primary" id="usrAdd">+ Agregar usuario</button></div>`,
    (sh) => {
      $('#poSave', sh).addEventListener('click', async () => {
        try {
          const r = await api('/settings/purchase', { method: 'PUT', body: { email: $('#poEmail', sh).value } });
          config.purchaseEmail = r.email;
          toast(r.email ? `✓ Las asignaciones se avisarán a ${r.email}` : 'No se avisará a nadie al asignar');
        } catch (err) { toast(err.message, true); }
      });
      $('#usrClose', sh).addEventListener('click', () => { closeSheet(); if (!location.hash || location.hash === '#/') renderHome(); });
      $('#usrAdd', sh).addEventListener('click', addUserSheet);
      // change the type right away for active / blocked users (pending ones take it when approved)
      $$('.roleSel', sh).forEach((sel) => sel.addEventListener('change', async () => {
        const row = sel.closest('[data-uid]');
        const u = list.find((x) => x.id === Number(row.dataset.uid));
        if (u.status === 'pendiente') return;
        if (u.mail_email && !['admin', 'cotizador'].includes(sel.value) && !confirm(`${u.name} tiene su correo conectado. Como ${ROLE[sel.value]} se desconectará y sus cotizaciones saldrán desde la casilla de la empresa. ¿Continuar?`)) { sel.value = u.role; return; }
        try { await api(`/users/${u.id}`, { method: 'PUT', body: { role: sel.value } }); toast(`${u.name} ahora es ${ROLE[sel.value]}`); usersSheet(); }
        catch (err) { toast(err.message, true); sel.value = u.role; }
      }));
      $$('[data-act]', sh).forEach((b) => b.addEventListener('click', async () => {
        const row = b.closest('[data-uid]');
        const u = list.find((x) => x.id === Number(row.dataset.uid));
        const act = b.dataset.act;
        try {
          if (act === 'aprobar') { await api(`/users/${u.id}`, { method: 'PUT', body: { status: 'activo', role: $('.roleSel', row).value } }); toast(`${u.name} ya puede entrar como ${ROLE[$('.roleSel', row).value]} ✓`); }
          if (act === 'desactivar') { if (!confirm(`¿Desactivar a ${u.name}? No podrá entrar (su historial se mantiene).`)) return; await api(`/users/${u.id}`, { method: 'PUT', body: { status: 'bloqueado' } }); toast('Desactivado'); }
          if (act === 'rechazar') { if (!confirm(`¿Rechazar la solicitud de ${u.name}?`)) return; await api(`/users/${u.id}`, { method: 'DELETE' }); toast('Solicitud rechazada'); }
          if (act === 'clave') {
            const p = prompt(`Nueva contraseña para ${u.name} (mínimo 8 caracteres). Dísela a la persona; podrá cambiarla en "Mi cuenta".`);
            if (!p) return;
            await api(`/users/${u.id}`, { method: 'PUT', body: { password: p } });
            toast('Contraseña cambiada');
          }
          usersSheet();
        } catch (err) { toast(err.message, true); }
      }));
    });
  }

  function addUserSheet() {
    openSheet(`
      <h3>+ Agregar usuario</h3>
      <form id="nuForm">
        <div class="field"><label for="nu_name">Nombre</label><input id="nu_name" required></div>
        <div class="field"><label for="nu_email">Correo</label><input type="email" id="nu_email" required></div>
        <div class="field"><label for="nu_phone">Teléfono</label><input type="tel" id="nu_phone"></div>
        <div class="field"><label for="nu_pass">Contraseña inicial (mínimo 8)</label><input id="nu_pass" minlength="8" required></div>
        <div class="field"><label for="nu_role">Tipo de usuario</label><select id="nu_role">${roleOptions('usuario')}</select></div>
        <div class="btn-row" style="margin-top:12px"><button type="button" class="btn" id="nuBack">Volver</button><button type="submit" class="btn primary">Crear</button></div>
      </form>`,
    (sh) => {
      $('#nuBack', sh).addEventListener('click', usersSheet);
      $('#nuForm', sh).addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await api('/users', { method: 'POST', body: { name: $('#nu_name', sh).value, email: $('#nu_email', sh).value, phone: $('#nu_phone', sh).value, password: $('#nu_pass', sh).value, role: $('#nu_role', sh).value } });
          toast('Usuario creado: ya puede entrar');
          usersSheet();
        } catch (err) { toast(err.message, true); }
      });
    });
  }

  async function alertsSheet() {
    const a = await api('/alerts');
    const ICON = { error: '🔴', warning: '🟠', info: '🟢' };
    openSheet(`
      <h3>🔔 Avisos al administrador</h3>
      <p class="muted small" style="margin-top:-6px">Se envían por email a <b>${esc(a.admin || '(sin configurar)')}</b> cuando un correo no se pudo enviar o rebotó, cuando la app no puede leer la bandeja o cuando se cae y vuelve.</p>
      ${a.alerts.length ? a.alerts.map((x) => `
        <div class="list-item" style="${x.seen ? 'opacity:.6' : ''}">
          <div class="top"><strong>${ICON[x.level] || '⚠️'} ${esc(x.title)}</strong></div>
          <div class="meta">${fmtDate(x.created_at)} · email: ${esc(({ enviado: 'enviado ✓', repetido: 'no repetido (ya se avisó hace poco)', 'sin destinatario': 'falta ADMIN_EMAIL', omitido: 'no enviado' })[x.emailed] || x.emailed || '—')}</div>
          ${x.details ? `<div class="reply-body small" style="-webkit-line-clamp:6">${esc(x.details)}</div>` : ''}
        </div>`).join('') : '<div class="empty">Sin avisos. Todo funcionando ✅</div>'}
      <div class="btn-row" style="margin-top:12px">
        <button class="btn" id="testAlert">Enviar aviso de prueba</button>
        <button class="btn primary" id="seenAlerts">${a.unseen ? 'Marcar como vistos' : 'Cerrar'}</button>
      </div>`,
    (sh) => {
      $('#testAlert', sh).addEventListener('click', async (e) => {
        e.target.disabled = true;
        const r = await api('/alerts/test', { method: 'POST' }).catch((err) => ({ emailed: 'error: ' + err.message }));
        toast(r.emailed === 'enviado' ? `✓ Aviso de prueba enviado a ${a.admin}` : `No se pudo enviar: ${r.emailed}`, r.emailed !== 'enviado');
        e.target.disabled = false;
      });
      $('#seenAlerts', sh).addEventListener('click', async () => {
        await api('/alerts/seen', { method: 'POST' }).catch(() => {});
        closeSheet();
        $('#alertBanner')?.remove();
      });
    });
  }

  // ================= NUEVA COTIZACIÓN =================
  let types = [];
  let suppliers = [];
  const newQuoteState = () => ({
    items: [{ type: '', model: '', quantity: 1 }],
    event_name: '', address: '', ot_number: '', entry_at: '', start_at: '', end_at: '',
    logistics_delivery: false, delivery_at: '', logistics_pickup: false, pickup_at: '',
    notes: '', supplier_ids: new Set(), send_email: true, send_whatsapp: true,
  });
  let form = newQuoteState();
  let manuallyDeselected = new Set();

  async function renderNew() {
    setHeader('Nueva cotización', true);
    [types, suppliers] = await Promise.all([api('/equipment-types'), api('/suppliers')]);
    drawNew();
  }

  function typeOptions(selected) {
    return `<option value="">Selecciona tipo de equipo…</option>` +
      types.map((t) => `<option ${t === selected ? 'selected' : ''}>${esc(t)}</option>`).join('') +
      (selected && !types.includes(selected) ? `<option selected>${esc(selected)}</option>` : '');
  }

  function matchingSuppliers() {
    const sel = form.items.map((i) => i.type.toLowerCase()).filter(Boolean);
    return suppliers
      .map((s) => ({ ...s, matches: s.equipment_types.filter((t) => sel.includes(t.toLowerCase())) }))
      .filter((s) => s.matches.length);
  }

  function drawNew() {
    const f = form;
    view.innerHTML = `
      <div class="card voice-card">
        <h3>🎙️ Dictar cotización</h3>
        <p>Habla de corrido y la app llena el formulario. Luego revisa y envía.</p>
        <textarea id="dictation" placeholder="Ej: equipo pantalla LED modelo P3 cantidad 4, evento Feria Navidad, dirección Av. Providencia 1234, fecha 15 de diciembre, entrada 14 de diciembre a las 8, salida 16 de diciembre a las 22, logística ida y vuelta, proveedores todos"></textarea>
        <div class="btn-row" style="margin-top:8px">
          <button type="button" class="btn white" id="recBtn">🎤 ${Voice.supported ? 'Hablar' : 'Dictado no disponible'}</button>
          <button type="button" class="btn light" id="applyDictation">✨ Llenar formulario</button>
        </div>
        <details><summary>Palabras clave que entiende</summary>
          <code>equipo · modelo · cantidad · evento · dirección · fecha · entrada / montaje · salida / desmontaje · ida / entrega · vuelta / retiro · ida y vuelta · notas · proveedores (nombres o "todos")</code>
        </details>
      </div>

      ${excelBar('api/excel/cotizaciones/plantilla')}

      <form id="quoteForm" autocomplete="off">
        <div class="card">
          <h3><span class="step">1</span> Equipos</h3>
          <div id="items">${f.items.map((it, i) => `
            <div class="item" data-i="${i}">
              <div class="item-head"><span>Equipo ${i + 1}</span>${f.items.length > 1 ? `<button type="button" class="btn ghost small" data-remove="${i}">Quitar</button>` : ''}</div>
              <div class="item-grid">
                <div class="full"><select data-k="type" aria-label="Tipo de equipo">${typeOptions(it.type)}</select></div>
                <div class="input-wrap"><input type="text" id="model${i}" data-k="model" placeholder="Modelo" value="${esc(it.model)}">${micButton('model' + i)}</div>
                <div><input type="number" data-k="quantity" min="1" inputmode="numeric" placeholder="Cant." value="${esc(it.quantity)}" aria-label="Cantidad"></div>
              </div>
            </div>`).join('')}
          </div>
          <button type="button" class="btn small" id="addItem">+ Agregar otro equipo</button>
        </div>

        <div class="card">
          <h3><span class="step">2</span> Evento</h3>
          <div class="field"><label for="event_name">Nombre del evento</label>
            <div class="input-wrap"><input type="text" id="event_name" value="${esc(f.event_name)}" placeholder="Ej: Lanzamiento producto X">${micButton('event_name')}</div></div>
          <div class="field"><label for="address">Dirección del evento</label>
            <div class="input-wrap"><textarea id="address" rows="2" placeholder="Calle, número, comuna/ciudad">${esc(f.address)}</textarea>${micButton('address')}</div></div>
          <div class="field"><label for="ot_number">N° OT (orden de trabajo)</label><input type="text" id="ot_number" value="${esc(f.ot_number)}" placeholder="Ej: OT-4521" autocomplete="off"></div>
          <div class="field"><label for="entry_at">🔧 Montaje (fecha y hora)</label><input type="datetime-local" id="entry_at" value="${esc(f.entry_at)}"></div>
          <div class="field"><label for="start_at">▶️ Inicio del evento (fecha y hora)</label><input type="datetime-local" id="start_at" value="${esc(f.start_at)}"></div>
          <div class="field"><label for="end_at">⏹️ Término del evento (fecha y hora)</label><input type="datetime-local" id="end_at" value="${esc(f.end_at)}"></div>
        </div>

        <div class="card">
          <h3><span class="step">3</span> Logística</h3>
          <p class="muted small" style="margin:-6px 0 10px">Marca si el proveedor debe llevar y/o retirar el equipo (se usan las horas de montaje y de término del evento).</p>
          <label class="toggle ${f.logistics_delivery ? 'checked' : ''}"><input type="checkbox" id="logistics_delivery" ${f.logistics_delivery ? 'checked' : ''}>
            <span class="t"><strong>🚚 Ida – llevar el equipo</strong><small>El proveedor entrega en la dirección del evento para el montaje</small></span></label>
          <label class="toggle ${f.logistics_pickup ? 'checked' : ''}"><input type="checkbox" id="logistics_pickup" ${f.logistics_pickup ? 'checked' : ''}>
            <span class="t"><strong>↩️ Vuelta – retirar el equipo</strong><small>El proveedor retira el equipo al término del evento</small></span></label>
          <div class="field" style="margin-top:12px"><label for="notes">Observaciones</label>
            <div class="input-wrap"><textarea id="notes" rows="2" placeholder="Horarios de acceso, contacto en sitio, potencia eléctrica…">${esc(f.notes)}</textarea>${micButton('notes')}</div></div>
        </div>

        <div class="card">
          <h3><span class="step">4</span> ¿A qué proveedores enviar?</h3>
          <div id="supplierPicker"></div>
        </div>

        <div class="card">
          <h3><span class="step">5</span> Enviar por</h3>
          <label class="toggle ${f.send_email ? 'checked' : ''}"><input type="checkbox" id="send_email" ${f.send_email ? 'checked' : ''}>
            <span class="t"><strong>✉️ Email</strong><small>${config.emailConfigured ? 'Configurado' : '⚠️ SMTP no configurado: se registrará sin enviar'}</small></span></label>
          <label class="toggle ${f.send_whatsapp ? 'checked' : ''}"><input type="checkbox" id="send_whatsapp" ${f.send_whatsapp ? 'checked' : ''}>
            <span class="t"><strong>💬 WhatsApp</strong><small>${config.whatsappConfigured ? 'WhatsApp Business conectado' : 'Aún sin conectar: tendrás un botón para enviarlo desde tu WhatsApp'}</small></span></label>
        </div>

        <div class="sticky-actions"><button type="submit" class="btn primary big block" id="sendBtn">Enviar cotización</button></div>
      </form>`;

    drawSupplierPicker();
    bindMics(view);
    bindNewEvents();
  }

  function drawSupplierPicker() {
    const box = $('#supplierPicker');
    if (!box) return;
    const anyType = form.items.some((i) => i.type);
    if (!anyType) {
      box.innerHTML = `<p class="muted small" style="margin:0">Primero elige el tipo de equipo: aquí aparecerán solo los proveedores que lo ofrecen.</p>`;
      return;
    }
    const list = matchingSuppliers();
    // Auto-select newly matching suppliers unless the user unchecked them
    const ids = new Set(list.map((s) => s.id));
    for (const id of [...form.supplier_ids]) if (!ids.has(id)) form.supplier_ids.delete(id);
    for (const s of list) if (!manuallyDeselected.has(s.id)) form.supplier_ids.add(s.id);

    if (!list.length) {
      box.innerHTML = `<div class="notice">No hay proveedores para <b>${esc(form.items.map((i) => i.type).filter(Boolean).join(', '))}</b>.</div>
        <a class="btn small" href="#/proveedores">+ Agregar proveedor</a>`;
      return;
    }
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
        <span class="muted small">${form.supplier_ids.size} de ${list.length} seleccionados</span>
        <button type="button" class="btn ghost small" id="toggleAllSup">${form.supplier_ids.size === list.length ? 'Quitar todos' : 'Seleccionar todos'}</button>
      </div>
      ${list.map((s) => `
        <label class="pick ${form.supplier_ids.has(s.id) ? 'on' : ''}">
          <input type="checkbox" data-sup="${s.id}" ${form.supplier_ids.has(s.id) ? 'checked' : ''}>
          <span class="info"><strong>${esc(s.company)}</strong>
            <small>${esc(s.contact || '')}${s.contact ? ' · ' : ''}${s.email ? '✉️ ' + esc(s.email) : '<span style="color:var(--bad)">sin email</span>'}${s.whatsapp || s.phone ? ' · 💬' : ''}</small>
            <span class="chips" style="margin-top:6px">${s.matches.map((t) => `<span class="chip">${esc(t)}</span>`).join('')}</span>
          </span>
        </label>`).join('')}`;
    $$('[data-sup]', box).forEach((cb) => cb.addEventListener('change', () => {
      const id = Number(cb.dataset.sup);
      if (cb.checked) { form.supplier_ids.add(id); manuallyDeselected.delete(id); }
      else { form.supplier_ids.delete(id); manuallyDeselected.add(id); }
      drawSupplierPicker();
    }));
    $('#toggleAllSup', box).addEventListener('click', () => {
      if (form.supplier_ids.size === list.length) list.forEach((s) => { form.supplier_ids.delete(s.id); manuallyDeselected.add(s.id); });
      else list.forEach((s) => { form.supplier_ids.add(s.id); manuallyDeselected.delete(s.id); });
      drawSupplierPicker();
    });
  }

  function readForm() {
    $$('#items .item').forEach((el) => {
      const it = form.items[Number(el.dataset.i)];
      if (!it) return;
      const sel = $('[data-k=type]', el).value;
      if (sel !== '__new') it.type = sel;
      it.model = $('[data-k=model]', el).value;
      it.quantity = Number($('[data-k=quantity]', el).value) || 1;
    });
    for (const k of ['event_name', 'address', 'ot_number', 'entry_at', 'start_at', 'end_at', 'notes']) {
      const el = $('#' + k);
      if (el) form[k] = el.value;
    }
    for (const k of ['logistics_delivery', 'logistics_pickup', 'send_email', 'send_whatsapp']) {
      const el = $('#' + k);
      if (el) form[k] = el.checked;
    }
  }

  function bindNewEvents() {
    const formEl = $('#quoteForm');
    formEl.addEventListener('change', (e) => {
      const t = e.target;
      if (t.dataset.k === 'type') {
        readForm();
        if (t.value === 'Otros') toast('Escribe en "Modelo" qué equipo es');
        drawSupplierPicker();
      }
      if (t.type === 'checkbox' && t.closest('.toggle')) {
        t.closest('.toggle').classList.toggle('checked', t.checked);
      }
    });
    $('#addItem').addEventListener('click', () => { readForm(); form.items.push({ type: '', model: '', quantity: 1 }); drawNew(); });
    $$('[data-remove]').forEach((b) => b.addEventListener('click', () => { readForm(); form.items.splice(Number(b.dataset.remove), 1); drawNew(); }));

    // full dictation
    let session = null;
    $('#recBtn').addEventListener('click', () => {
      const btn = $('#recBtn');
      const ta = $('#dictation');
      if (session) { session.stop(); return; }
      const base = ta.value ? ta.value + ' ' : '';
      btn.classList.add('rec');
      btn.textContent = '⏹ Detener';
      session = Voice.listen({
        continuous: true,
        onText(final, interim) { ta.value = (base + final + ' ' + interim).trim(); },
        onEnd() { session = null; btn.classList.remove('rec'); btn.textContent = '🎤 Hablar'; if (ta.value.trim()) applyDictation(); },
        onError(e) { session = null; btn.classList.remove('rec'); btn.textContent = '🎤 Hablar'; toast(e.message, true); },
      });
    });
    $('#applyDictation').addEventListener('click', applyDictation);
    bindXlsxInput(view, quoteImportPreview);

    formEl.addEventListener('submit', async (e) => {
      e.preventDefault();
      readForm();
      const items = form.items.filter((i) => i.type);
      if (!items.length) return toast('Elige al menos un tipo de equipo', true);
      if (!form.supplier_ids.size) return toast('Selecciona al menos un proveedor', true);
      if (!form.send_email && !form.send_whatsapp && !confirm('No marcaste email ni WhatsApp. ¿Registrar la cotización sin enviar?')) return;
      const btn = $('#sendBtn');
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner"></span> Enviando…';
      try {
        const res = await api('/quotes', { method: 'POST', body: { ...form, items, supplier_ids: [...form.supplier_ids] } });
        form = newQuoteState();
        manuallyDeselected = new Set();
        showSendResults([res], 'solicitud', 'Cotización ' + res.quote.code + ' enviada');
        refreshBadge();
        renderNew();
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
        btn.textContent = 'Enviar cotización';
      }
    });
  }

  function applyDictation() {
    const text = $('#dictation').value.trim();
    if (!text) return toast('Primero dicta o escribe la cotización', true);
    readForm();
    const p = Voice.parseDictation(text, { knownTypes: types, suppliers });
    if (p.items.length) {
      const filled = form.items.filter((i) => i.type);
      form.items = [...filled, ...p.items];
    }
    for (const k of ['event_name', 'address', 'ot_number', 'entry_at', 'start_at', 'end_at', 'notes']) if (p[k]) form[k] = p[k];
    if (p.logistics_delivery) form.logistics_delivery = true;
    if (p.logistics_pickup) form.logistics_pickup = true;
    // supplier selection from dictation
    if (Array.isArray(p.supplier_ids) && p.supplier_ids.length) {
      const chosen = new Set(p.supplier_ids);
      manuallyDeselected = new Set(suppliers.filter((s) => !chosen.has(s.id)).map((s) => s.id));
      form.supplier_ids = new Set();
    }
    const dict = $('#dictation').value;
    drawNew();
    $('#dictation').value = dict;
    const found = [p.items.length && 'equipos', p.event_name && 'evento', p.address && 'dirección', p.ot_number && 'OT',
      p.entry_at && 'montaje', p.start_at && 'inicio', p.end_at && 'término', (p.logistics_delivery || p.logistics_pickup) && 'logística'].filter(Boolean);
    toast(found.length ? '✓ Completado: ' + found.join(', ') + '. Revisa antes de enviar.' : 'No entendí datos. Usa palabras clave como "equipo", "modelo", "cantidad"…', !found.length);
  }

  /** batches: [{ quote, results }] – one per quote sent */
  async function showSendResults(batches, kind, title) {
    const waLinks = {};
    await Promise.all(batches.flatMap(({ quote, results }) => results
      .filter((r) => r.whatsapp && r.whatsapp.status === 'simulado')
      .map(async (r) => {
        const sid = r.supplier_id || quote.suppliers.find((s) => s.company === r.company)?.supplier_id;
        try { waLinks[quote.id + ':' + r.company] = (await api(`/quotes/${quote.id}/whatsapp/${sid}?kind=${r.kind || kind}`)).url; } catch (_) {}
      })));
    const many = batches.length > 1;
    openSheet(`
      <h3>✅ ${esc(title)}</h3>
      ${!config.emailConfigured ? '<div class="notice">El email aún no está configurado (SMTP), por eso no se envió realmente. Revisa el README para activarlo.</div>' : ''}
      ${batches.map(({ quote, results }) => `
        ${many ? `<div class="label" style="margin-top:8px"><a href="#/cotizacion/${quote.id}" class="goDetail">${esc(quote.code)}</a> ${esc(quote.event_name || '')}</div>` : ''}
        <ul class="result-list">${results.map((r) => {
          const wa = waLinks[quote.id + ':' + r.company];
          return `
          <li><strong>${esc(r.company)}</strong>${r.kind ? ` <span class="muted small">(${r.kind === 'aprobacion' ? 'aprobación' : r.kind === 'rechazo' ? 'agradecimiento' : r.kind === 'orden_compra' ? 'para hacer la orden de compra' : r.kind})</span>` : ''}
            <div class="small" style="margin-top:4px;display:flex;gap:6px;flex-wrap:wrap;align-items:center">
              ${r.email ? `✉️ ${badge(r.email.status)}` : ''}
              ${r.whatsapp ? `💬 ${r.whatsapp.status === 'simulado' && wa ? `<a class="btn ok small" target="_blank" rel="noopener" href="${esc(wa)}">Enviar por WhatsApp</a>` : badge(r.whatsapp.status)}` : ''}
            </div>
            ${[r.email, r.whatsapp].filter((x) => x && x.status === 'error').map((x) => `<div class="small" style="color:var(--bad)">${esc(x.error)}</div>`).join('')}
          </li>`;
        }).join('')}</ul>`).join('')}
      <div class="btn-row">${many ? '<a class="btn goDetail" href="#/status">Ver en Status</a>' : `<a class="btn goDetail" href="#/cotizacion/${batches[0].quote.id}">Ver cotización</a>`}<button class="btn primary" id="closeRes">Listo</button></div>`,
    (s) => {
      $('#closeRes', s).addEventListener('click', closeSheet);
      $$('.goDetail', s).forEach((a) => a.addEventListener('click', closeSheet));
    });
  }

  // ---------- Excel helpers ----------
  function excelBar(templateHref, extra = '') {
    return `
      <div class="card excel-card">
        <h3>📗 Desde Excel</h3>
        <p class="muted small" style="margin:-6px 0 10px">Descarga la plantilla, llénala en tu computador o celular y cárgala aquí. Verás una vista previa antes de guardar.</p>
        <div class="btn-row">
          <a class="btn small" href="${templateHref}" download>⬇️ Plantilla</a>
          ${extra}
          <label class="btn small primary" style="cursor:pointer">⬆️ Cargar Excel<input type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" class="xlsxInput" hidden></label>
        </div>
      </div>`;
  }

  async function uploadXlsx(path, file) {
    const r = await fetch('api' + path, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file, credentials: 'same-origin' });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Error ' + r.status);
    return data;
  }

  function bindXlsxInput(root, onFile) {
    $$('.xlsxInput', root).forEach((inp) => inp.addEventListener('change', async () => {
      const file = inp.files[0];
      inp.value = '';
      if (!file) return;
      if (!/\.xlsx$/i.test(file.name)) return toast('El archivo debe ser .xlsx (en Excel: Guardar como → Libro de Excel)', true);
      try { await onFile(file); } catch (e) { toast(e.message, true); }
    }));
  }

  const errorList = (errs) => errs.length ? `<div class="notice" style="background:var(--bad-soft);color:var(--bad)"><b>${errs.length} problema${errs.length > 1 ? 's' : ''}:</b><ul style="margin:6px 0 0;padding-left:18px">${errs.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>` : '';

  // ================= PROVEEDORES =================
  async function renderSuppliers() {
    setHeader('Proveedores', true);
    const [list, tps] = await Promise.all([api('/suppliers?all=1'), api('/equipment-types')]);
    types = tps;
    let filter = '';
    let typeFilter = '';
    const draw = () => {
      const q = Voice.norm(filter);
      const shown = list.filter((s) =>
        (!q || Voice.norm([s.company, s.contact, s.email, ...s.equipment_types].join(' ')).includes(q)) &&
        (!typeFilter || s.equipment_types.some((t) => t.toLowerCase() === typeFilter.toLowerCase())));
      $('#supList').innerHTML = shown.length ? shown.map((s) => `
        <a class="list-item" href="javascript:void 0" data-edit="${s.id}" style="${s.active ? '' : 'opacity:.55'}">
          <div class="top"><strong>${esc(s.company)}</strong>${s.active ? '' : '<span class="status st-cancelada">Inactivo</span>'}</div>
          <div class="meta">${esc(s.contact || '—')}${s.email ? ' · ' + esc(s.email) : ''}${s.whatsapp ? ' · 💬 ' + esc(s.whatsapp) : s.phone ? ' · 📞 ' + esc(s.phone) : ''}</div>
          <div class="chips" style="margin-top:6px">${s.equipment_types.map((t) => `<span class="chip">${esc(t)}</span>`).join('') || '<span class="muted small">Sin tipos de equipo</span>'}</div>
        </a>`).join('') : `<div class="empty"><div class="e">🏢</div>${list.length ? 'Sin resultados' : 'Aún no tienes proveedores.<br>Agrega el primero.'}</div>`;
      $$('[data-edit]').forEach((a) => a.addEventListener('click', () => (canEdit() ? supplierSheet(list.find((s) => s.id === Number(a.dataset.edit))) : supplierInfo(Number(a.dataset.edit)))));
    };
    view.innerHTML = `
      <button class="btn primary block big" id="addSup" style="margin-bottom:12px">+ Agregar proveedor</button>
      ${excelBar('api/excel/proveedores/plantilla', list.length ? '<a class="btn small" href="api/excel/proveedores/plantilla?datos=1" download>⬇️ Exportar actuales</a>' : '')}
      <div class="row" style="margin-bottom:12px">
        <input type="search" id="supSearch" placeholder="🔎 Buscar proveedor…">
        <select id="supType"><option value="">Todos los equipos</option>${types.map((t) => `<option>${esc(t)}</option>`).join('')}</select>
      </div>
      <div id="supList"></div>
      <details class="card" style="margin-top:16px"><summary><strong>Tipos de equipo</strong> <span class="muted small">(catálogo)</span></summary>
        <div class="chips" id="typeChips" style="margin:12px 0"></div>
        <div class="input-wrap"><input type="text" id="newType" placeholder="Nuevo tipo de equipo"><button class="btn small" id="addType">Agregar</button></div>
      </details>`;
    $('#addSup').addEventListener('click', () => supplierSheet(null));
    bindXlsxInput(view, supplierImportPreview);
    $('#supSearch').addEventListener('input', (e) => { filter = e.target.value; draw(); });
    $('#supType').addEventListener('change', (e) => { typeFilter = e.target.value; draw(); });
    const drawTypes = () => {
      $('#typeChips').innerHTML = types.map((t) => `<span class="chip">${esc(t)}<button data-deltype="${esc(t)}" aria-label="Eliminar">×</button></span>`).join('');
      $$('[data-deltype]').forEach((b) => b.addEventListener('click', async () => {
        await api('/equipment-types/' + encodeURIComponent(b.dataset.deltype), { method: 'DELETE' });
        types = await api('/equipment-types');
        drawTypes();
        toast('Si algún proveedor aún lo usa, seguirá apareciendo');
      }));
    };
    $('#addType').addEventListener('click', async () => {
      const v = $('#newType').value.trim();
      if (!v) return;
      await api('/equipment-types', { method: 'POST', body: { name: v } });
      types = await api('/equipment-types');
      $('#newType').value = '';
      drawTypes();
    });
    drawTypes();
    draw();
  }

  async function supplierImportPreview(file) {
    toast('Leyendo archivo…');
    const p = await uploadXlsx('/excel/proveedores?dry=1', file);
    openSheet(`
      <h3>📗 Vista previa: ${esc(file.name)}</h3>
      <div class="kpis" style="margin:0 0 12px">
        <div class="kpi"><b style="color:var(--ok)">${p.created}</b><span>Nuevos</span></div>
        <div class="kpi"><b style="color:var(--primary)">${p.updated}</b><span>Se actualizan</span></div>
        <div class="kpi"><b style="color:var(--bad)">${p.errors.length}</b><span>Con error</span></div>
      </div>
      ${errorList(p.errors)}
      ${p.errors.length && p.rows.length ? '<p class="small muted">Las filas con error se omitirán. Puedes corregirlas y volver a cargar el archivo después.</p>' : ''}
      ${p.rows.map((r) => `
        <div class="list-item">
          <div class="top"><strong>${esc(r.company)}</strong><span class="status ${r.action === 'nuevo' ? 'st-adjudicada' : 'st-respondida'}">${r.action === 'nuevo' ? 'Nuevo' : 'Actualizar'}</span></div>
          <div class="meta">Fila ${r.row} · ${esc(r.contact || '—')}${r.email ? ' · ' + esc(r.email) : ''}</div>
          <div class="chips" style="margin-top:6px">${r.equipment_types.map((t) => `<span class="chip">${esc(t)}</span>`).join('') || '<span class="muted small">Sin tipos de equipo</span>'}</div>
        </div>`).join('') || '<div class="empty">No hay proveedores válidos en el archivo.</div>'}
      <div class="btn-row" style="margin-top:12px">
        <button class="btn" id="impNo">Cancelar</button>
        ${p.rows.length ? `<button class="btn primary" id="impYes">Importar ${p.rows.length} proveedor${p.rows.length > 1 ? 'es' : ''}</button>` : ''}
      </div>`,
    (sh) => {
      $('#impNo', sh).addEventListener('click', closeSheet);
      $('#impYes', sh)?.addEventListener('click', async (e) => {
        e.target.disabled = true;
        try {
          const r = await uploadXlsx('/excel/proveedores', file);
          closeSheet();
          toast(`✓ ${r.created} nuevo(s), ${r.updated} actualizado(s)`);
          renderSuppliers();
        } catch (err) { toast(err.message, true); e.target.disabled = false; }
      });
    });
  }

  async function quoteImportPreview(file) {
    toast('Leyendo archivo…');
    const p = await uploadXlsx('/excel/cotizaciones?dry=1', file);
    const bad = p.errors.length + p.quotes.filter((q) => q.errors.length).length;
    const log = (q) => [q.logistics_delivery && 'Ida', q.logistics_pickup && 'Vuelta'].filter(Boolean).join(' + ') || 'Sin logística';
    openSheet(`
      <h3>📗 ${p.quotes.length} cotizaci${p.quotes.length === 1 ? 'ón' : 'ones'} en ${esc(file.name)}</h3>
      ${errorList(p.errors)}
      ${bad ? '<div class="notice">Corrige en el Excel lo marcado en rojo y vuelve a cargarlo. No se enviará nada hasta que todo esté bien.</div>' : ''}
      ${p.quotes.map((q) => `
        <div class="sup-row" style="${q.errors.length ? 'border-color:var(--bad)' : ''}">
          <div class="top" style="display:flex;justify-content:space-between;gap:8px"><strong>N° ${esc(q.group)} ${esc(q.event_name)}</strong><span class="muted small">fila${q.rows.length > 1 ? 's' : ''} ${q.rows.join(', ')}</span></div>
          <dl class="kv" style="margin-top:6px">
            <dt>Equipos</dt><dd>${q.items.map((i) => `${esc(i.quantity)}× ${esc(i.type)}${i.model ? ' – ' + esc(i.model) : ''}`).join('<br>') || '—'}</dd>
            ${q.address ? `<dt>Dirección</dt><dd>${esc(q.address)}</dd>` : ''}
            ${datesHtml(q)}
            <dt>Logística</dt><dd>${log(q)}</dd>
            <dt>Enviar a</dt><dd>${q.supplier_names.map(esc).join(', ') || '—'}</dd>
          </dl>
          ${q.errors.length ? `<div class="small" style="color:var(--bad);margin-top:6px">⚠️ ${q.errors.map(esc).join('<br>⚠️ ')}</div>` : ''}
        </div>`).join('')}
      ${!bad && p.quotes.length ? `
        <label class="toggle checked"><input type="checkbox" id="impEmail" checked><span class="t"><strong>✉️ Email</strong></span></label>
        <label class="toggle checked"><input type="checkbox" id="impWa" checked><span class="t"><strong>💬 WhatsApp</strong></span></label>` : ''}
      <div class="btn-row" style="margin-top:12px">
        <button class="btn" id="impNo">Cancelar</button>
        ${!bad && p.quotes.length === 1 ? '<button class="btn" id="impForm">Revisar en formulario</button>' : ''}
        ${!bad && p.quotes.length ? `<button class="btn primary" id="impYes">Enviar ${p.quotes.length > 1 ? p.quotes.length + ' cotizaciones' : 'cotización'}</button>` : ''}
      </div>`,
    (sh) => {
      $('#impNo', sh).addEventListener('click', closeSheet);
      $$('.toggle input', sh).forEach((c) => c.addEventListener('change', () => c.closest('.toggle').classList.toggle('checked', c.checked)));
      $('#impForm', sh)?.addEventListener('click', () => {
        const q = p.quotes[0];
        form = { ...newQuoteState(), ...q, items: q.items.map((i) => ({ ...i })), supplier_ids: new Set(q.supplier_ids),
          entry_at: q.entry_at || '', start_at: q.start_at || '', end_at: q.end_at || '', ot_number: q.ot_number || '' };
        manuallyDeselected = new Set(suppliers.filter((s) => !q.supplier_ids.includes(s.id)).map((s) => s.id));
        closeSheet();
        drawNew();
        toast('Formulario completado desde el Excel. Revisa y envía.');
      });
      $('#impYes', sh)?.addEventListener('click', async (e) => {
        const qs = `?email=${$('#impEmail', sh).checked ? 1 : 0}&whatsapp=${$('#impWa', sh).checked ? 1 : 0}`;
        e.target.disabled = true;
        e.target.innerHTML = '<span class="spinner"></span> Enviando…';
        try {
          const r = await uploadXlsx('/excel/cotizaciones' + qs, file);
          closeSheet();
          refreshBadge();
          showSendResults(r.sent, 'solicitud', r.sent.length > 1 ? `${r.sent.length} cotizaciones enviadas` : `Cotización ${r.sent[0].quote.code} enviada`);
        } catch (err) { toast(err.message, true); e.target.disabled = false; e.target.textContent = 'Enviar'; }
      });
    });
  }

  function supplierSheet(s, onDone = renderSuppliers) {
    const isNew = !s;
    s = s || { company: '', contact: '', email: '', phone: '', whatsapp: '', equipment_types: [], active: true };
    const selected = new Set(s.equipment_types);
    const allTypes = [...new Set([...types, ...s.equipment_types])];
    openSheet(`
      <h3>${isNew ? 'Nuevo proveedor' : 'Editar proveedor'}</h3>
      <form id="supForm">
        <div class="field"><label for="s_company">Nombre del proveedor (empresa) *</label>
          <div class="input-wrap"><input type="text" id="s_company" required value="${esc(s.company)}">${micButton('s_company')}</div></div>
        <div class="field"><label for="s_contact">Nombre de la persona</label>
          <div class="input-wrap"><input type="text" id="s_contact" value="${esc(s.contact)}">${micButton('s_contact')}</div></div>
        <div class="field"><label for="s_email">Email</label><input type="email" id="s_email" inputmode="email" value="${esc(s.email)}" placeholder="ventas@proveedor.com"></div>
        <div class="row">
          <div class="field"><label for="s_phone">Teléfono</label><input type="tel" id="s_phone" value="${esc(s.phone)}" placeholder="+56 9 …"></div>
          <div class="field"><label for="s_whatsapp">WhatsApp</label><input type="tel" id="s_whatsapp" value="${esc(s.whatsapp)}" placeholder="+56 9 …"></div>
        </div>
        <div class="field"><span class="label">Tipos de equipo que ofrece</span>
          <div class="chips" id="s_types">${allTypes.map((t) => `<span class="chip sel ${selected.has(t) ? 'on' : ''}" data-t="${esc(t)}">${esc(t)}</span>`).join('')}</div>
          <div class="input-wrap" style="margin-top:8px"><input type="text" id="s_newtype" placeholder="Otro tipo…"><button type="button" class="btn small" id="s_addtype">+</button></div>
        </div>
        ${isNew ? '' : `<label class="toggle ${s.active ? 'checked' : ''}"><input type="checkbox" id="s_active" ${s.active ? 'checked' : ''}><span class="t"><strong>Activo</strong><small>Los inactivos no aparecen al cotizar</small></span></label>`}
        <div class="btn-row" style="margin-top:12px">
          ${isNew ? '' : '<button type="button" class="btn danger" id="s_delete">Eliminar</button>'}
          <button type="submit" class="btn primary">${isNew ? 'Agregar' : 'Guardar'}</button>
        </div>
      </form>`,
    (root) => {
      bindMics(root);
      const bindChips = () => $$('#s_types .chip', root).forEach((c) => (c.onclick = () => {
        const t = c.dataset.t;
        if (selected.has(t)) selected.delete(t); else selected.add(t);
        c.classList.toggle('on');
      }));
      bindChips();
      $('#s_addtype', root).addEventListener('click', () => {
        const v = $('#s_newtype', root).value.trim();
        if (!v) return;
        selected.add(v);
        if (!$$('#s_types .chip', root).some((c) => c.dataset.t.toLowerCase() === v.toLowerCase())) {
          $('#s_types', root).insertAdjacentHTML('beforeend', `<span class="chip sel on" data-t="${esc(v)}">${esc(v)}</span>`);
          bindChips();
        }
        $('#s_newtype', root).value = '';
      });
      $('#s_delete', root)?.addEventListener('click', async () => {
        if (!confirm(`¿Eliminar a ${s.company}?`)) return;
        const r = await api('/suppliers/' + s.id, { method: 'DELETE' });
        closeSheet();
        toast(r.deactivated ? 'Tiene historial: se marcó como inactivo' : 'Proveedor eliminado');
        onDone();
      });
      $('#supForm', root).addEventListener('submit', async (e) => {
        e.preventDefault();
        const body = {
          company: $('#s_company', root).value, contact: $('#s_contact', root).value, email: $('#s_email', root).value,
          phone: $('#s_phone', root).value, whatsapp: $('#s_whatsapp', root).value, equipment_types: [...selected],
          active: isNew ? true : $('#s_active', root).checked,
        };
        if (!body.email && !body.whatsapp && !body.phone && !confirm('Este proveedor no tiene email ni WhatsApp. ¿Guardar igual?')) return;
        try {
          await api('/suppliers' + (isNew ? '' : '/' + s.id), { method: isNew ? 'POST' : 'PUT', body });
          closeSheet();
          toast(isNew ? 'Proveedor agregado' : 'Cambios guardados');
          onDone();
        } catch (err) { toast(err.message, true); }
      });
    });
  }

  // ---------- supplier card (tap a supplier name anywhere) ----------
  const supLink = (id, name) => id ? `<button type="button" class="sup-link" data-sup-info="${id}">${esc(name)}</button>` : esc(name);
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-sup-info]');
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    supplierInfo(Number(b.dataset.supInfo));
  }, true);

  async function supplierInfo(id) {
    let s;
    try { s = await api(`/suppliers/${id}/info`); } catch (e) { return toast(e.message, true); }
    const wa = (s.whatsapp || s.phone || '').replace(/[^\d]/g, '');
    const row = (icon, label, value, href) => value ? `<div class="info-row"><span>${icon}</span><div><small>${label}</small>${href ? `<a href="${href}" target="_blank" rel="noopener">${esc(value)}</a>` : esc(value)}</div></div>` : '';
    openSheet(`
      <h3 style="margin-bottom:4px">${esc(s.company)} ${s.active ? '' : '<span class="status st-cancelada">Inactivo</span>'}</h3>
      ${s.equipment_types.length ? `<div class="chips" style="margin-bottom:10px">${s.equipment_types.map((t) => `<span class="chip">${esc(t)}</span>`).join('')}</div>` : ''}
      <div class="info-list">
        ${row('👤', 'Contacto', s.contact)}
        ${row('✉️', 'Email', s.email, s.email ? 'mailto:' + s.email : '')}
        ${row('📞', 'Teléfono', s.phone, s.phone ? 'tel:' + s.phone.replace(/\s/g, '') : '')}
        ${row('💬', 'WhatsApp', s.whatsapp, wa ? 'https://wa.me/' + wa : '')}
        ${!s.contact && !s.email && !s.phone && !s.whatsapp ? '<p class="muted small">Sin datos de contacto</p>' : ''}
      </div>
      <div class="kpis" style="margin:12px 0">
        <div class="kpi"><b>${s.stats.invited}</b><span>Invitado</span></div>
        <div class="kpi"><b>${s.stats.responded}</b><span>Respondió</span></div>
        <div class="kpi"><b>${s.stats.won}</b><span>Ganó</span></div>
      </div>
      ${s.quotes.length ? `<div class="label">Últimas cotizaciones</div>
        ${s.quotes.map((q) => `<a class="list-item" href="#/cotizacion/${q.id}">
          <div class="top"><strong>${esc(q.code)} ${esc(q.event_name || '')}</strong>${badge(q.status)}</div>
          <div class="meta">${fmtDate(q.created_at, false)}${q.price ? ' · 💲 ' + esc(q.price) : ''}</div></a>`).join('')}` : ''}
      <div class="btn-row" style="margin-top:12px">
        <button type="button" class="btn" id="supInfoEdit">✏️ Editar</button>
        <button type="button" class="btn primary" id="supInfoClose">Cerrar</button>
      </div>`,
    (sh) => {
      $('#supInfoClose', sh).addEventListener('click', closeSheet);
      $('#supInfoEdit', sh).addEventListener('click', () => supplierSheet(s, () => route()));
    });
  }

  // ---------- Excel in Google Drive ----------
  async function driveSheet() {
    const d = await api('/drive').catch(() => ({ configured: false, last: {} }));
    const last = d.last || {};
    const mins = (iso) => (iso ? Math.round((Date.now() - new Date(iso).getTime()) / 60000) : null);
    const ago = (iso) => { const m = mins(iso); return m < 1 ? 'recién' : m < 60 ? `hace ${m} min` : m < 2880 ? `hace ${Math.round(m / 60)} h` : `hace ${Math.round(m / 1440)} días`; };
    const howNow = `<b>Para actualizar al tiro:</b> entra a <a href="https://script.google.com" target="_blank" rel="noopener">script.google.com</a> con la cuenta donde instalaste el script → abre el proyecto → arriba elige la función <b>sincronizar</b> → <b>▶ Ejecutar</b>. Abajo, en "Registro de ejecución", debe decir <i>Actualizado</i> o <i>Sin cambios</i>; si sale un error en rojo, ese es el problema.`;
    let diag = '';
    if (d.mode === 'pull') {
      const pullM = mins(d.lastPull);
      const badRecent = d.badTokenAt && (!d.lastPull || new Date(d.badTokenAt) > new Date(d.lastPull)) && mins(d.badTokenAt) < 1440;
      if (badRecent) {
        diag = `<div class="notice bad small">🔑 <b>El script de Google sí está preguntando, pero con una clave distinta</b> (${ago(d.badTokenAt)}).<br>En el script, la línea <code>const TOKEN = '…'</code> debe ser <b>exactamente igual</b> a la variable <code>DRIVE_WEBHOOK_TOKEN</code> de Render (sin espacios extra). Corrígela, guarda (💾) y ejecuta <b>sincronizar</b>.</div>`;
      } else if (!d.lastPull) {
        diag = `<div class="notice bad small">📭 <b>El script de Google todavía no le ha pedido datos a la app.</b> Causas posibles:
          <ol style="margin:6px 0 0;padding-left:18px">
            <li><b>Falta el activador automático:</b> en el script, elige la función <b>instalar</b> → ▶ Ejecutar (una sola vez). En el menú izquierdo ⏰ <i>Activadores</i> debe aparecer "sincronizar – cada 5 minutos".</li>
            <li><b>APP_URL mal escrita</b> (línea 15): debe ser <code>${esc(location.origin)}</code></li>
            <li>Lo instalaste hace menos de 5 minutos, o la app se acaba de actualizar: espera 5 minutos y vuelve a abrir esta pantalla.</li>
          </ol></div>`;
      } else if (pullM > 30) {
        diag = `<div class="notice bad small">⏸️ <b>El script de Google dejó de preguntar</b> (última vez ${ago(d.lastPull)}).<br>Revisa en script.google.com → ⏰ <i>Activadores</i> que siga el de "sincronizar" (Google lo desactiva si falla muchas veces seguidas; te llega un correo de Google con el error). Si no está, ejecuta <b>instalar</b> otra vez. Mira también ☰ <i>Ejecuciones</i> para ver el error.</div>`;
      } else if (last.at && !last.ok) {
        diag = `<div class="notice bad small">⚠️ <b>El script pide los datos pero no pudo escribir la hoja:</b> ${esc(last.error || '')}<br>Ejecuta <b>instalar</b> otra vez y acepta todos los permisos que pida Google (Drive y Hojas de cálculo).</div>`;
      } else {
        diag = `<div class="notice ok-soft small">✅ <b>Funcionando.</b> Google preguntó por cambios ${ago(d.lastPull)}${last.at ? `; la hoja se escribió por última vez ${ago(last.at)} (${fmtDate(last.at)})` : ''}. Si no ves cambios recientes, puede que aún no pasen los 5 minutos.</div>`;
      }
    }
    openSheet(`
      <h3>📁 Excel en Google Drive</h3>
      ${d.configured ? `
        <p class="muted small" style="margin-top:-6px">Todas las cotizaciones, proveedores invitados, respuestas y asignaciones se guardan solas en la hoja <b>Cotizaciones RLA SAV</b> de la carpeta <b>Cotizaciones</b>${d.mode === 'pull' ? ', cada 5 minutos' : ''}.</p>
        ${d.mode === 'pull' ? diag : `<p class="small">${last.at ? `Última actualización: <b>${fmtDate(last.at)}</b> ${last.ok ? '✅' : '⚠️ ' + esc(last.error || '')}` : 'Aún no se ha actualizado.'}</p>`}
        ${d.mode === 'pull' ? `<p class="small">${howNow}</p>
          ${isAdmin() ? `<details class="small" style="margin-bottom:10px"><summary><b>¿Borraste, moviste o editaste la hoja a mano?</b></summary>
            <p>El script solo escribe cuando hay cambios. Pulsa <b>Reescribir hoja completa</b> y en la próxima pasada (o al ejecutar <i>sincronizar</i>) se vuelve a crear/escribir entera.${d.forcePending ? ' <b>✔ Ya está pedido.</b>' : ''}</p>
            <button class="btn small" id="driveRewrite">Reescribir hoja completa</button></details>` : ''}` : ''}
        <div class="btn-row">${last.url ? `<a class="btn" href="${esc(last.url)}" target="_blank" rel="noopener">Abrir en Drive</a>` : ''}${d.mode === 'push' ? '<button class="btn primary" id="driveNow">Actualizar ahora</button>' : '<button class="btn primary" id="driveClose">Cerrar</button>'}</div>`
      : `<p class="small">Aún no está conectado. Hay que instalar un pequeño script en tu Google Drive (5 minutos): ver la sección <b>“Excel en Google Drive”</b> del README.</p>
         <div class="btn-row"><button class="btn primary" id="driveClose">Entendido</button></div>`}`,
    (sh) => {
      $('#driveClose', sh)?.addEventListener('click', closeSheet);
      $('#driveRewrite', sh)?.addEventListener('click', async () => {
        try { await api('/drive/rewrite', { method: 'POST' }); toast('✓ Pedido: la hoja se reescribirá en la próxima pasada (máx. 5 min)'); driveSheet(); }
        catch (err) { toast(err.message, true); }
      });
      $('#driveNow', sh)?.addEventListener('click', async (e) => {
        e.target.disabled = true; e.target.textContent = 'Actualizando…';
        try { await api('/drive/sync', { method: 'POST' }); toast('✓ Excel actualizado en Drive'); driveSheet(); }
        catch (err) { toast(err.message, true); e.target.disabled = false; e.target.textContent = 'Actualizar ahora'; }
      });
    });
  }

  // ================= PANEL =================
  async function renderPanel() {
    setHeader('Panel', true);
    const [stats, quotes] = await Promise.all([api('/stats'), api('/quotes')]);
    const f = stats.funnel;
    const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
    const w = (n) => Math.max(40, f.total ? Math.round((n / f.total) * 100) : 40);
    const waitingNo = quotes.filter((q) => q.status === 'en_espera' && !q.responded_count);
    const waitingYes = quotes.filter((q) => q.status === 'en_espera' && q.responded_count);
    const awarded = quotes.filter((q) => q.status === 'adjudicada');
    const cancelled = quotes.filter((q) => q.status === 'cancelada');
    const kcard = (q) => `<a class="kcard" href="#/cotizacion/${q.id}"><b>${esc(q.code)}</b> ${esc(q.event_name || '')}
      <small>${esc(itemsSummary(q.items))}</small><small>${q.awarded_company ? '🏆 ' + esc(q.awarded_company) : fmtDate(q.start_at || q.needed_date)}</small></a>`;

    view.innerHTML = `
      <div class="card" id="candCard"></div>
      <div class="card">
        <h3>Funnel de cotizaciones</h3>
        ${f.total ? `
        <div class="funnel">
          <div class="stage s1" style="width:${w(f.total)}%"><span>Enviadas</span><b>${f.total}</b></div>
          <div class="stage s2" style="width:${w(f.withResponse)}%"><span>Con respuesta</span><b>${f.withResponse}</b></div>
          <div class="stage s3" style="width:${w(f.awarded)}%"><span>Adjudicadas</span><b>${f.awarded}</b></div>
        </div>
        <div class="funnel-legend">
          <div class="kpi"><b>${pct(f.awarded, f.total - f.waiting)}%</b><span>Éxito (de las cerradas)</span></div>
          <div class="kpi"><b>${stats.requestsSent}</b><span>Solicitudes a proveedores</span></div>
          <div class="kpi"><b style="color:var(--warn)">${f.waiting}</b><span>En espera</span></div>
          <div class="kpi"><b style="color:var(--bad)">${f.cancelled}</b><span>Canceladas</span></div>
        </div>` : '<div class="empty"><div class="e">📊</div>Aún no hay cotizaciones. <a href="#/nueva">Crea la primera</a>.</div>'}
      </div>

      <div class="card">
        <h3>Estado actual</h3>
        <div class="kanban">
          <div class="kcol"><h4><span>⏳ Sin respuesta</span><span>${waitingNo.length}</span></h4>${waitingNo.map(kcard).join('') || '<span class="muted small">—</span>'}</div>
          <div class="kcol"><h4><span>💬 Con respuesta</span><span>${waitingYes.length}</span></h4>${waitingYes.map(kcard).join('') || '<span class="muted small">—</span>'}</div>
          <div class="kcol"><h4><span>🏆 Adjudicadas</span><span>${awarded.length}</span></h4>${awarded.slice(0, 15).map(kcard).join('') || '<span class="muted small">—</span>'}</div>
          <div class="kcol"><h4><span>✖️ Canceladas</span><span>${cancelled.length}</span></h4>${cancelled.slice(0, 15).map(kcard).join('') || '<span class="muted small">—</span>'}</div>
        </div>
      </div>

      ${stats.bySupplier.length ? `
      <div class="card">
        <h3>Éxito por proveedor</h3>
        <table class="rank"><thead><tr><th>Proveedor</th><th>Invitado</th><th>Respondió</th><th>Ganó</th><th>% éxito</th></tr></thead>
        <tbody>${stats.bySupplier.map((s) => `<tr><td>${supLink(s.id, s.company)}<div class="bar"><i style="width:${pct(s.won, s.invited)}%"></i></div></td>
          <td>${s.invited}</td><td>${s.responded}</td><td>${s.won}</td><td><b>${pct(s.won, s.invited)}%</b></td></tr>`).join('')}</tbody></table>
      </div>` : ''}

      <div class="card">
        <h3 style="justify-content:space-between">Histórico <span class="btn-row" style="margin:0;gap:6px"><button type="button" class="btn small" id="driveBtn">📁 Drive</button>${quotes.length ? '<a class="btn small" href="api/excel/historial" download>⬇️ Excel</a>' : ''}</span></h3>
        <input type="search" id="histSearch" placeholder="🔎 Buscar por código, evento, equipo, proveedor…" style="margin-bottom:10px">
        <div class="seg" id="histSeg">
          <button data-f="" class="on">Todas (${quotes.length})</button>
          <button data-f="en_espera">En espera (${f.waiting})</button>
          <button data-f="adjudicada">Exitosas (${f.awarded})</button>
          <button data-f="cancelada">No concretadas (${f.cancelled})</button>
        </div>
        <div id="histList"></div>
      </div>`;

    let st = '';
    let q = '';
    const drawHist = () => {
      const nq = Voice.norm(q);
      const rows = quotes.filter((x) => (!st || x.status === st) &&
        (!nq || Voice.norm([x.code, x.event_name, x.address, x.awarded_company, itemsSummary(x.items)].join(' ')).includes(nq)));
      $('#histList').innerHTML = rows.length ? rows.map((x) => `
        <a class="list-item" href="#/cotizacion/${x.id}">
          <div class="top"><strong>${esc(x.code)} ${esc(x.event_name || '')}</strong>${badge(x.status)}</div>
          <div class="meta">${esc(itemsSummary(x.items))}</div>
          <div class="meta">📅 ${fmtDate(x.start_at || x.needed_date)}${x.ot_number ? ' · OT ' + esc(x.ot_number) : ''} · enviada ${fmtDate(x.created_at, false)} · ${x.sent_count} prov. · ${x.responded_count} resp.${x.awarded_company ? ' · 🏆 ' + esc(x.awarded_company) : ''}${x.created_by_name ? ' · 👤 ' + esc(x.created_by_name) : ''}</div>
        </a>`).join('') : '<div class="empty">Sin cotizaciones</div>';
    };
    $$('#histSeg button').forEach((b) => b.addEventListener('click', () => {
      $$('#histSeg button').forEach((x) => x.classList.remove('on'));
      b.classList.add('on');
      st = b.dataset.f;
      drawHist();
    }));
    $('#histSearch').addEventListener('input', (e) => { q = e.target.value; drawHist(); });
    $('#driveBtn').addEventListener('click', driveSheet);
    drawHist();
    if (isAdmin() || me.mail_email) drawCandidates('pendiente'); else $('#candCard')?.remove();
  }

  // ---------- "Posibles respuestas" (emails without quote code) ----------
  async function drawCandidates(state) {
    const box = $('#candCard');
    if (!box) return;
    let data;
    try { data = await api('/inbox/candidates?state=' + state); } catch (_) { box.remove(); return; }
    const other = state === 'pendiente' ? null : await api('/inbox/candidates?state=pendiente').catch(() => null);
    const pendingCount = state === 'pendiente' ? data.rows.length : other?.rows.length || 0;
    if (!config.inboxConfigured && !data.rows.length && state === 'pendiente') { box.remove(); return; }
    const quoteOpts = (sel) => `<option value="">Elegir cotización…</option>` + data.quotes.map((q) =>
      `<option value="${q.id}" ${q.id === sel ? 'selected' : ''}>${esc(q.code)}${q.event_name ? ' · ' + esc(q.event_name) : ''}${q.status !== 'en_espera' ? ' (' + esc(STATUS_LABEL[q.status] || q.status) + ')' : ''}</option>`).join('');
    const supOpts = (qid, sel) => {
      const q = data.quotes.find((x) => x.id === Number(qid));
      if (!q) return '<option value="">Proveedor…</option>';
      return `<option value="">Proveedor (opcional)…</option>` + q.suppliers.map((s) => `<option value="${s.id}" ${s.id === sel ? 'selected' : ''}>${esc(s.company)}</option>`).join('');
    };
    box.innerHTML = `
      <h3>📥 Posibles respuestas</h3>
      <p class="muted small" style="margin:-6px 0 10px">Correos nuevos sin número de cotización que parecen respuesta de un proveedor${isAdmin() ? ` (casilla de la empresa${me.mail_email ? ' y tu correo' : ''})` : ` (de tu correo ${esc(me.mail_email || '')})`}. Solo tú los ves. Asígnalos a su cotización o descártalos.</p>
      <div class="seg"><button data-st="pendiente" class="${state === 'pendiente' ? 'on' : ''}">Por revisar (${pendingCount})</button><button data-st="descartada" class="${state === 'descartada' ? 'on' : ''}">Descartados</button></div>
      ${data.rows.length ? data.rows.map((r) => `
        <div class="sup-row cand" data-cand="${r.id}">
          <div class="top" style="display:flex;justify-content:space-between;gap:8px"><strong>${esc(r.from_name || r.from_addr)}</strong><span class="muted small">${fmtDate(r.received_at)}</span></div>
          <div class="muted small">${esc(r.from_addr)}</div>
          <div style="margin-top:4px"><b>${esc(r.subject || '(sin asunto)')}</b>${r.price_detected ? ` <span class="status st-respondida">💲 ${esc(r.price_detected)}</span>` : ''}</div>
          ${r.body ? `<div class="reply-body">${esc(r.body)}</div>` : ''}
          ${attachmentsHtml(r)}
          ${r.reason ? `<div class="chips" style="margin-top:6px">${r.reason.split(' · ').map((x) => `<span class="chip" style="background:var(--bg);color:var(--muted)">${esc(x)}</span>`).join('')}</div>` : ''}
          ${state === 'pendiente' ? `
            <div class="row" style="margin-top:10px">
              <select class="candQuote">${quoteOpts(r.suggested_quote_id)}</select>
              <select class="candSup">${supOpts(r.suggested_quote_id, r.suggested_supplier_id)}</select>
            </div>
            <div class="btn-row" style="margin-top:8px">
              <button type="button" class="btn small candDiscard">🗂️ Descartar</button>
              <button type="button" class="btn small primary candAssign">✓ Asignar</button>
            </div>` : `
            <div class="btn-row" style="margin-top:8px">
              <button type="button" class="btn small danger candDelete">Eliminar</button>
              <button type="button" class="btn small candRestore">↩️ Restaurar</button>
            </div>`}
        </div>`).join('') : `<div class="empty" style="padding:16px">${state === 'pendiente' ? 'Nada por revisar ✅' : 'No hay correos descartados'}</div>`}`;

    $$('.seg button', box).forEach((b) => b.addEventListener('click', () => drawCandidates(b.dataset.st)));
    const act = async (fn, okMsg) => {
      try { await fn(); if (okMsg) toast(okMsg); refreshBadge(); drawCandidates(state); } catch (e) { toast(e.message, true); }
    };
    $$('[data-cand]', box).forEach((row) => {
      const id = row.dataset.cand;
      $('.candQuote', row)?.addEventListener('change', (e) => { $('.candSup', row).innerHTML = supOpts(e.target.value, null); });
      $('.candAssign', row)?.addEventListener('click', () => {
        const quote_id = Number($('.candQuote', row).value);
        if (!quote_id) return toast('Elige a qué cotización corresponde', true);
        const supplier_id = Number($('.candSup', row).value) || null;
        if (!supplier_id && !confirm('No elegiste proveedor: el correo quedará en la cotización pero el funnel no marcará a nadie como "respondió". ¿Continuar?')) return;
        act(() => api(`/replies/${id}/assign`, { method: 'POST', body: { quote_id, supplier_id } }), 'Asignado a la cotización ✓');
      });
      $('.candDiscard', row)?.addEventListener('click', () => act(() => api(`/replies/${id}/discard`, { method: 'POST' }), 'Movido a Descartados'));
      $('.candRestore', row)?.addEventListener('click', () => act(() => api(`/replies/${id}/restore`, { method: 'POST' }), 'Restaurado a "Por revisar"'));
      $('.candDelete', row)?.addEventListener('click', () => {
        if (!confirm('¿Eliminar definitivamente este correo de la app? (No se borra de tu Gmail)')) return;
        act(() => api(`/replies/${id}`, { method: 'DELETE' }), 'Eliminado');
      });
    });
  }

  // ================= STATUS (asignar) =================
  let statusOpen = null; // quote whose detail is open in Status
  async function renderStatus() {
    setHeader('Status', true);
    const list = await api('/quotes?status=en_espera');
    if (!list.length) {
      view.innerHTML = (await inboxBar()) + `<div class="empty"><div class="e">🎉</div>No hay cotizaciones en espera.<br><br><a class="btn primary" href="#/nueva">+ Nueva cotización</a></div>`;
      return;
    }
    const [full, bar] = await Promise.all([Promise.all(list.map((q) => api('/quotes/' + q.id))), inboxBar()]);
    const answered = (q) => q.suppliers.filter((s) => s.responded_at || s.status === 'respondida').length;
    view.innerHTML = bar + `<p class="muted small" style="margin-top:0">${full.length} en espera. Toca una cotización para ver su detalle${canEdit() ? ' y asignar' : ''}.</p>
      <div class="qgrid">${full.map((q) => `<button type="button" class="qtile ${answered(q) ? 'has' : ''}" data-q="${q.id}" aria-expanded="false" title="${esc(q.event_name || '')}">
        <b>${esc(q.code)}</b>${answered(q) ? '<i class="dot" aria-label="con respuestas"></i>' : ''}
        <span class="ev">${esc(q.event_name || 'Sin nombre')}</span>
        <small>📅 ${q.start_at || q.needed_date ? esc(fmtDate(q.start_at || q.needed_date)) : 'sin fecha'}</small>
        <small>OT ${q.ot_number ? esc(q.ot_number) : '—'}</small></button>`).join('')}</div>
      <div id="qDetail"></div>`;
    const show = (id, scroll = true) => {
      const q = full.find((x) => x.id === id);
      statusOpen = q ? id : null;
      $$('.qtile').forEach((t) => { const on = Number(t.dataset.q) === statusOpen; t.classList.toggle('on', on); t.setAttribute('aria-expanded', on); });
      const box = $('#qDetail');
      if (!q) { box.innerHTML = ''; return; }
      box.innerHTML = `<div class="card" id="q${q.id}">${assignCard(q)}</div>`;
      bindAssign($('#q' + q.id), q, renderStatus);
      bindReplies($('#q' + q.id), q, renderStatus);
      if (scroll) box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    $$('.qtile').forEach((t) => t.addEventListener('click', () => show(Number(t.dataset.q) === statusOpen ? null : Number(t.dataset.q))));
    if (statusOpen) show(statusOpen, false);
    bindInboxBar(renderStatus);
  }

  // montaje / inicio / término; quotes created before these fields show their old dates
  function datesHtml(q) {
    if (q.start_at || q.end_at || (q.entry_at && !q.exit_at && !q.needed_date)) {
      return `<dt>Montaje</dt><dd>${fmtDate(q.entry_at)}</dd><dt>Inicio evento</dt><dd>${fmtDate(q.start_at)}</dd><dt>Término evento</dt><dd>${fmtDate(q.end_at)}</dd>`;
    }
    return `<dt>Se necesita</dt><dd>${fmtDate(q.needed_date)}</dd>` +
      (q.entry_at || q.exit_at ? `<dt>Montaje</dt><dd>${fmtDate(q.entry_at)}</dd><dt>Salida</dt><dd>${fmtDate(q.exit_at)}</dd>` : '');
  }

  function quoteSummary(q) {
    const log = [q.logistics_delivery && 'Ida (llevar)', q.logistics_pickup && 'Vuelta (retirar)'].filter(Boolean).join(' · ') || 'Sin logística';
    return `
      <dl class="kv">
        <dt>Equipos</dt><dd>${q.items.map((i) => `${esc(i.quantity)}× ${esc(i.type)}${i.model ? ' – ' + esc(i.model) : ''}`).join('<br>')}</dd>
        ${q.address ? `<dt>Dirección</dt><dd>${esc(q.address)}</dd>` : ''}
        ${q.ot_number ? `<dt>N° OT</dt><dd><b>${esc(q.ot_number)}</b></dd>` : ''}
        ${datesHtml(q)}
        <dt>Logística</dt><dd>${log}</dd>
        ${q.notes ? `<dt>Notas</dt><dd>${esc(q.notes)}</dd>` : ''}
        ${q.created_by_name ? `<dt>Creada por</dt><dd>${esc(q.created_by_name)}</dd>` : ''}
        ${q.sent_from ? `<dt>Enviada desde</dt><dd>${esc(q.sent_from)}</dd>` : ''}
        ${q.closed_by_name && q.status !== 'en_espera' ? `<dt>${q.status === 'adjudicada' ? 'Asignada por' : 'Cancelada por'}</dt><dd>${esc(q.closed_by_name)}</dd>` : ''}
      </dl>`;
  }

  function assignCard(q) {
    const open = q.status === 'en_espera' && canEdit();
    return `
      <div class="top" style="display:flex;justify-content:space-between;gap:8px;align-items:baseline">
        <h3 style="margin:0"><a href="#/cotizacion/${q.id}" style="text-decoration:none">${esc(q.code)}</a> ${esc(q.event_name || '')}</h3>${badge(q.status)}
      </div>
      <p class="muted small" style="margin:2px 0 10px">Enviada ${fmtDate(q.created_at)}</p>
      ${quoteSummary(q)}
      <div class="label" style="margin-top:14px">Proveedores ${open ? '· elige al ganador' : ''}</div>
      ${q.suppliers.map((s) => `
        <div class="sup-row ${s.status === 'ganadora' ? 'win' : ''}" data-sid="${s.supplier_id}">
          <label class="head">
            ${open ? `<input type="radio" name="win${q.id}" value="${s.supplier_id}">` : ''}
            <span class="info"><strong>${supLink(s.supplier_id, s.company)}</strong><span class="muted small">${esc(s.contact || '')}${s.price ? ' · 💲 ' + esc(s.price) : ''}</span></span>
            ${badge(s.status)}
          </label>
          ${repliesHtml(q, (q.replies || []).filter((r) => r.supplier_id === s.supplier_id))}
          ${open ? `<div class="resp"><input type="text" class="price" placeholder="Precio / respuesta recibida" value="${esc(s.price || '')}"><button type="button" class="btn small saveResp">Guardar</button></div>` : s.response_notes ? `<p class="small muted">${esc(s.response_notes)}</p>` : ''}
          ${open ? `<div class="btn-row" style="margin-top:6px"><button type="button" class="btn ghost small resend">↻ Recordatorio</button>${s.whatsapp || s.phone ? '<button type="button" class="btn ghost small wa">💬 WhatsApp</button>' : ''}</div>` : ''}
        </div>`).join('')}
      ${unmatchedHtml(q)}
      ${open ? `
        <label class="toggle checked" style="margin-top:10px"><input type="checkbox" class="notifyOthers" checked><span class="t"><strong>Avisar a los no seleccionados</strong><small>Email de agradecimiento: "en esta oportunidad se ha decidido no avanzar con esta propuesta"</small></span></label>
        <div class="btn-row">
          <button type="button" class="btn danger cancelQ">Cancelar</button>
          <button type="button" class="btn ok award" disabled>🏆 Asignar y notificar</button>
        </div>` : ''}`;
  }

  // ---------- supplier replies read from the mailbox ----------
  const fmtSize = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
  function attachmentsHtml(r) {
    return r.attachments.length ? `<div class="chips" style="margin-top:6px">${r.attachments.map((a, i) =>
      `<a class="chip" style="text-decoration:none" target="_blank" rel="noopener" href="api/replies/${r.id}/files/${i}">📎 ${esc(a.name)} <span class="muted">${fmtSize(a.size)}</span></a>`).join('')}</div>` : '';
  }
  function repliesHtml(q, list) {
    if (!list.length) return '';
    return list.map((r) => `
      <div class="reply ${r.direction === 'saliente' ? 'ours' : ''}">
        <div class="reply-head">${r.direction === 'saliente'
          ? `↩️ <b>Respondimos</b> ${fmtDate(r.received_at)}${r.from_name || r.from_addr ? ` <span class="muted">· ${esc(r.from_name || r.from_addr)}</span>` : ''}`
          : `📩 <b>Respondió</b> ${fmtDate(r.received_at)}${r.price_detected ? ` · <span class="status st-respondida">💲 ${esc(r.price_detected)}</span>` : ''}`}</div>
        ${r.body ? `<div class="reply-body">${esc(r.body)}</div>` : '<div class="muted small">(sin texto)</div>'}
        ${attachmentsHtml(r)}
        ${r.body && r.body.length > 220 ? `<button type="button" class="btn ghost small seeReply" data-reply="${r.id}">Ver respuesta completa</button>` : ''}
      </div>`).join('');
  }
  function unmatchedHtml(q) {
    const list = (q.replies || []).filter((r) => !r.supplier_id);
    if (!list.length) return '';
    return `<div class="label" style="margin-top:12px">Respuestas de remitentes no reconocidos</div>` + list.map((r) => `
      <div class="sup-row" data-unmatched="${r.id}">
        <div class="reply-head">📩 <b>${esc(r.from_name || r.from_addr)}</b> <span class="muted small">${esc(r.from_addr)} · ${fmtDate(r.received_at)}</span></div>
        ${r.body ? `<div class="reply-body">${esc(r.body)}</div>` : ''}
        ${attachmentsHtml(r)}
        ${canEdit() ? `<div class="resp"><select class="assignReply"><option value="">¿De qué proveedor es?</option>${q.suppliers.map((s) => `<option value="${s.supplier_id}">${esc(s.company)}</option>`).join('')}</select>
          <button type="button" class="btn small doAssignReply">Asignar</button></div>` : ''}
      </div>`).join('');
  }
  function bindReplies(root, q, after) {
    if (!root) return;
    $$('.seeReply', root).forEach((b) => b.addEventListener('click', () => {
      const r = q.replies.find((x) => x.id === Number(b.dataset.reply));
      openSheet(`<h3>📩 ${esc(r.company || r.from_name || r.from_addr)}</h3>
        <p class="muted small" style="margin-top:-8px">${esc(r.from_addr)} · ${fmtDate(r.received_at)}<br>${esc(r.subject)}</p>
        ${r.price_detected ? `<p>Precio detectado: <b>${esc(r.price_detected)}</b></p>` : ''}
        <div class="reply-body full">${esc(r.body)}</div>${attachmentsHtml(r)}
        <div class="btn-row" style="margin-top:12px"><button class="btn primary" id="closeReply">Cerrar</button></div>`,
      (sh) => $('#closeReply', sh).addEventListener('click', closeSheet));
    }));
    $$('[data-unmatched]', root).forEach((row) => $('.doAssignReply', row)?.addEventListener('click', async () => {
      const sid = $('.assignReply', row).value;
      if (!sid) return toast('Elige el proveedor', true);
      try {
        await api('/replies/' + row.dataset.unmatched, { method: 'PUT', body: { supplier_id: Number(sid) } });
        toast('Respuesta asignada');
        after();
      } catch (e) { toast(e.message, true); }
    }));
  }

  async function inboxBar() {
    if (!config.inboxConfigured) {
      return `<div class="notice info small">📥 La lectura automática de respuestas se activa cuando el email (SMTP) está configurado. Mientras tanto anota los precios a mano.</div>`;
    }
    let info = null;
    try { info = await api('/inbox'); } catch (_) {}
    const last = info?.last;
    const when = last?.at ? timeAgo(last.at) : 'aún no';
    return `<div class="inbox-bar ${last && !last.ok ? 'err' : ''}">
      <span>📥 ${last && !last.ok ? esc(last.error) : `Respuestas revisadas ${when}`}</span>
      ${canEdit() ? '<button type="button" class="btn small" id="checkInbox">Revisar ahora</button>' : ''}</div>
      ${info?.pending ? `<a class="alert-banner" style="text-decoration:none;border-color:var(--warn);background:var(--warn-soft);color:var(--warn)" href="#/panel">📥 <b>${info.pending} correo${info.pending > 1 ? 's' : ''}</b> que podría${info.pending > 1 ? 'n' : ''} ser respuesta de un proveedor · revisar en el Panel</a>` : ''}`;
  }
  function timeAgo(iso) {
    const m = Math.round((Date.now() - new Date(iso)) / 60000);
    if (m < 1) return 'recién';
    if (m < 60) return `hace ${m} min`;
    const h = Math.round(m / 60);
    return h < 24 ? `hace ${h} h` : fmtDate(iso);
  }
  function bindInboxBar(after) {
    $('#checkInbox')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      e.target.innerHTML = '<span class="spinner" style="border-color:rgba(0,0,0,.2);border-top-color:var(--primary)"></span>';
      try {
        const r = await api('/inbox/check', { method: 'POST' });
        if (!r.ok) toast(r.error, true);
        else toast(r.saved || r.candidates ? `📩 ${r.saved || 0} respuesta(s) nueva(s)${r.candidates ? ` · ${r.candidates} por revisar en el Panel` : ''}` : 'Sin respuestas nuevas');
        refreshBadge();
        after();
      } catch (err) { toast(err.message, true); e.target.disabled = false; e.target.textContent = 'Revisar ahora'; }
    });
  }

  function bindAssign(root, q, after) {
    if (!root || q.status !== 'en_espera' || !canEdit()) return;
    const awardBtn = $('.award', root);
    $$(`input[name=win${q.id}]`, root).forEach((r) => r.addEventListener('change', () => {
      awardBtn.disabled = false;
      $$('.sup-row[data-sid]', root).forEach((row) => row.classList.toggle('win', Number(row.dataset.sid) === Number(r.value) && r.checked));
    }));
    $$('.sup-row[data-sid]', root).forEach((row) => {
      const sid = Number(row.dataset.sid);
      $('.saveResp', row).addEventListener('click', async () => {
        const price = $('.price', row).value.trim();
        try {
          await api(`/quotes/${q.id}/suppliers/${sid}`, { method: 'PUT', body: { price, responded: !!price } });
          toast(price ? 'Respuesta registrada' : 'Respuesta borrada');
          after();
        } catch (e) { toast(e.message, true); }
      });
      $('.resend', row).addEventListener('click', async () => {
        try {
          const r = await api(`/quotes/${q.id}/resend`, { method: 'POST', body: { supplier_id: sid, send_whatsapp: false } });
          toast(`Recordatorio por email: ${STATUS_LABEL[r.results[0]?.email?.status] || '—'}`);
        } catch (e) { toast(e.message, true); }
      });
      $('.wa', row)?.addEventListener('click', async () => {
        const r = await api(`/quotes/${q.id}/whatsapp/${sid}?kind=solicitud`);
        if (r.url) window.open(r.url, '_blank');
      });
    });
    awardBtn.addEventListener('click', () => {
      const sel = $(`input[name=win${q.id}]:checked`, root);
      if (!sel) return;
      const winner = q.suppliers.find((s) => s.supplier_id === Number(sel.value));
      const others = q.suppliers.filter((s) => s.supplier_id !== winner.supplier_id);
      const notifyOthers = $('.notifyOthers', root).checked;
      // offers received during the negotiation (oldest → newest); the latest one is proposed as the final value
      const offers = (q.replies || []).filter((r) => r.supplier_id === winner.supplier_id && r.direction !== 'saliente' && r.price_detected);
      const proposal = winner.price || offers.at(-1)?.price_detected || '';
      const chips = [...new Map([...(winner.price ? [[winner.price, 'registrado']] : []), ...offers.map((r) => [r.price_detected, fmtDate(r.received_at)])]).entries()];
      openSheet(`
        <h3>Asignar a ${esc(winner.company)}</h3>
        <div class="field"><label for="awPrice">Valor final acordado</label><input id="awPrice" value="${esc(proposal)}" placeholder="Ej: $1.850.000 + IVA">
          ${chips.length ? `<small class="muted">Valores recibidos (toca uno para usarlo):</small><div class="chips" style="margin-top:4px">${chips.map(([p, when]) => `<button type="button" class="chip offer" data-p="${esc(p)}">💲 ${esc(p)} <span class="muted">${esc(when)}</span></button>`).join('')}</div>` : '<small class="muted">No se detectaron precios en las respuestas: escríbelo tú.</small>'}</div>
        <div class="field"><label for="awMsg">Mensaje adicional en el correo (opcional)</label><textarea id="awMsg" rows="2" placeholder="Ej: incluye el ajuste de horario conversado y despacho el 17/12."></textarea></div>
        <div class="label">Así se verá el correo de aprobación</div>
        <div class="mail-preview"><div class="mp-head" id="awHead"></div><iframe id="awFrame" title="Vista previa del correo"></iframe></div>
        <ul class="result-list" style="margin-top:10px">
          ${others.length ? `<li>${notifyOthers ? '✉️' : '🔕'} ${others.map((o) => esc(o.company)).join(', ')} ${notifyOthers ? 'recibirán el email de agradecimiento ("se ha decidido no avanzar con esta propuesta").' : 'no serán notificados.'}</li>` : ''}
          ${config.purchaseEmail ? `<li>📋 El encargado de orden de compra (<b>${esc(config.purchaseEmail)}</b>) recibirá los datos para hacer la orden de compra.</li>` : ''}
        </ul>
        <label class="toggle"><input type="checkbox" id="awWa"><span class="t"><strong>También por WhatsApp</strong><small>${config.whatsappConfigured ? 'Vía WhatsApp Business' : 'Te daré los botones para enviarlo'}</small></span></label>
        <div class="btn-row"><button class="btn" id="awNo">Volver</button><button class="btn ok" id="awYes">✅ Aceptar y enviar</button></div>`,
      (s) => {
        let timer = null;
        const preview = async () => {
          try {
            const p = await api(`/quotes/${q.id}/preview/${winner.supplier_id}?kind=aprobacion&price=${encodeURIComponent($('#awPrice', s).value)}&message=${encodeURIComponent($('#awMsg', s).value)}`);
            $('#awHead', s).innerHTML = `<div><span>Para</span>${esc(p.to || '(sin email)')}</div><div><span>De</span>${esc(p.from || '—')}</div><div><span>Asunto</span><b>${esc(p.subject)}</b></div>`;
            const f = $('#awFrame', s);
            f.onload = () => { try { f.style.height = f.contentDocument.body.scrollHeight + 16 + 'px'; } catch (_) {} };
            f.srcdoc = p.html;
          } catch (err) { $('#awHead', s).textContent = err.message; }
        };
        const later = () => { clearTimeout(timer); timer = setTimeout(preview, 350); };
        $('#awPrice', s).addEventListener('input', later);
        $('#awMsg', s).addEventListener('input', later);
        s.querySelectorAll('.offer').forEach((b) => b.addEventListener('click', () => { $('#awPrice', s).value = b.dataset.p; preview(); }));
        preview();
        $('#awNo', s).addEventListener('click', closeSheet);
        $('#awYes', s).addEventListener('click', async (e) => {
          e.target.disabled = true;
          e.target.innerHTML = '<span class="spinner"></span> Enviando…';
          try {
            const r = await api(`/quotes/${q.id}/award`, { method: 'POST', body: { supplier_id: winner.supplier_id, notify_others: notifyOthers, send_whatsapp: $('#awWa', s).checked, final_price: $('#awPrice', s).value, message: $('#awMsg', s).value } });
            closeSheet();
            refreshBadge();
            showSendResults([r], 'aprobacion', `${q.code} adjudicada a ${winner.company}`);
            after();
          } catch (err) { toast(err.message, true); e.target.disabled = false; e.target.textContent = '✅ Aceptar y enviar'; }
        });
      });
    });
    $('.cancelQ', root).addEventListener('click', async () => {
      if (!confirm(`¿Cancelar ${q.code}? Se avisará por email a los proveedores que la solicitud fue cancelada.`)) return;
      try {
        await api(`/quotes/${q.id}/cancel`, { method: 'POST', body: { notify: true } });
        toast('Cotización cancelada y proveedores avisados');
        refreshBadge();
        after();
      } catch (e) { toast(e.message, true); }
    });
  }

  // ================= DETALLE =================
  async function renderDetail(id) {
    setHeader('Cotización', true);
    const q = await api('/quotes/' + id);
    setHeader(q.code, true);
    const KIND = { solicitud: 'Solicitud', aprobacion: 'Aprobación', rechazo: 'Agradecimiento', cancelacion: 'Cancelación', orden_compra: 'Orden de compra' };
    view.innerHTML = `
      <div class="card" id="detailCard">${assignCard(q)}</div>
      <div class="card msg-log">
        <h3>Mensajes enviados</h3>
        ${q.messages.length ? `<ul>${q.messages.map((m) => {
          const sup = q.suppliers.find((s) => s.supplier_id === m.supplier_id);
          const wa = m.channel === 'whatsapp' && m.status === 'simulado';
          return `<li><span>${m.channel === 'email' ? '✉️' : '💬'} <b>${esc(KIND[m.kind] || m.kind)}</b> → ${sup ? supLink(sup.supplier_id, sup.company) : ''}<br><span class="muted">${fmtDate(m.created_at)}${m.error && m.status === 'error' ? ' · ' + esc(m.error) : ''}</span></span>
            <span>${wa ? `<button class="btn ok small" data-wa="${m.supplier_id}" data-kind="${m.kind}">Enviar</button>` : badge(m.status)}</span></li>`;
        }).join('')}</ul>` : '<p class="muted small">Sin mensajes</p>'}
      </div>
      ${isAdmin() ? '<button class="btn danger block" id="delQuote">Eliminar cotización del historial</button>' : ''}`;
    bindAssign($('#detailCard'), q, () => renderDetail(id));
    bindReplies($('#detailCard'), q, () => renderDetail(id));
    $$('[data-wa]').forEach((b) => b.addEventListener('click', async () => {
      const r = await api(`/quotes/${q.id}/whatsapp/${b.dataset.wa}?kind=${b.dataset.kind}`);
      if (r.url) window.open(r.url, '_blank');
    }));
    $('#delQuote')?.addEventListener('click', async () => {
      if (!confirm('¿Eliminar definitivamente? No se notificará a nadie.')) return;
      await api('/quotes/' + q.id, { method: 'DELETE' });
      toast('Eliminada');
      location.hash = '#/panel';
    });
  }

  // ---------- router ----------
  function setHeader(title, back) {
    $('#title').textContent = title;
    $('#backBtn').hidden = !back;
  }
  $('#backBtn').addEventListener('click', () => (history.length > 1 ? history.back() : (location.hash = '#/')));

  async function refreshBadge() {
    if (!me) return;
    try {
      const s = await api('/stats');
      const b = $('#waitBadge');
      b.textContent = s.funnel.waiting;
      b.hidden = !s.funnel.waiting;
      const i = await api('/inbox');
      const pb = $('#panelBadge');
      pb.textContent = i.pending;
      pb.hidden = !i.pending;
    } catch (_) {}
  }

  async function route() {
    if (!me) return renderAuth();
    if (activeMic) { activeMic.session.stop(); activeMic = null; }
    closeSheet();
    const [, page, id] = (location.hash || '#/').split('/');
    $$('#tabbar a').forEach((a) => a.classList.toggle('active', a.dataset.tab === page));
    window.scrollTo(0, 0);
    try {
      if (page === 'nueva') await renderNew();
      else if (page === 'proveedores') await renderSuppliers();
      else if (page === 'panel') await renderPanel();
      else if (page === 'status') await renderStatus();
      else if (page === 'cotizacion' && id) await renderDetail(id);
      else await renderHome();
    } catch (e) {
      view.innerHTML = `<div class="empty"><div class="e">⚠️</div>${esc(e.message)}</div>`;
    }
  }

  window.addEventListener('hashchange', route);
  setInterval(() => {
    refreshBadge();
    if (location.hash.startsWith('#/status') && $('#sheet').hidden && !document.activeElement?.matches('input,select,textarea')) renderStatus().catch(() => {});
  }, 120000);
  (async () => {
    document.title = config.appName;
    try { me = (await api('/auth/me')).user; } catch (_) {}
    if (!me) renderAuth();
    else {
      try { config = await api('/config'); } catch (_) {}
      document.title = config.appName || 'Cotizador RLA SAV';
      startApp();
    }
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  })();
})();
