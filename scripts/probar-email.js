// Envía un correo de prueba con la configuración SMTP actual. Uso: npm run probar-email [destino]
const path = require('node:path');
const fs = require('node:fs');
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const { sendEmail, emailConfigured } = require('../src/messaging');
(async () => {
  if (!emailConfigured()) {
    console.error('✗ Falta SMTP_HOST, SMTP_USER o SMTP_PASS en .env');
    process.exit(1);
  }
  const to = process.argv[2] || process.env.SMTP_USER;
  const r = await sendEmail(to, {
    subject: 'Prueba del Cotizador ✔',
    text: 'Si lees esto, el envío de cotizaciones por email funciona.',
    html: '<p>Si lees esto, el envío de cotizaciones por email <b>funciona</b>. ✔</p>',
  });
  if (r.status === 'enviado') console.log(`✓ Correo de prueba enviado a ${to}`);
  else {
    console.error(`✗ No se pudo enviar: ${r.error}`);
    if (/535|Username and Password not accepted|BadCredentials/i.test(r.error || ''))
      console.error('  → Revisa la contraseña de aplicación (16 letras, sin espacios) y que la verificación en 2 pasos esté activa.');
    process.exit(1);
  }
})();
