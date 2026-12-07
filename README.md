# Cotizador RLA SAV 📱

App web para el celular (se instala como app) que envía **solicitudes de cotización automáticas** a proveedores por **email** y **WhatsApp**, y lleva el seguimiento hasta adjudicar.

## Las 4 secciones

| Botón | Qué hace |
|---|---|
| **➕ Hacer cotización** | Formulario **o dictado por voz**: tipo de equipo, modelo y cantidad (puedes poner varios equipos), nombre y dirección del evento, fecha en que se necesita, fecha/hora de **entrada** y **salida**, logística **ida** (llevar) y/o **vuelta** (retirar) — solo se marca, se usan las horas de entrada y salida —, y observaciones. Al elegir el tipo de equipo **solo aparecen los proveedores que lo ofrecen**; marcas a cuáles enviar y si va por email, WhatsApp o ambos. |
| **🏢 Proveedores** | Agregar, editar, desactivar o eliminar proveedores: empresa, persona de contacto, email, teléfono, WhatsApp y tipos de equipo que ofrecen. También el catálogo de tipos de equipo. |
| **📊 Panel** | Funnel (Enviadas → Con respuesta → Adjudicadas), tablero por estado (sin respuesta / con respuesta / adjudicadas / canceladas), **% de éxito por proveedor** e **histórico** con buscador y filtros (todas, en espera, exitosas, no concretadas). |
| **⏳ Status** | Cotizaciones en espera. Anotas el precio que te respondió cada proveedor, eliges al ganador y la app envía el **email de aprobación** al elegido y un **email de agradecimiento** ("en esta oportunidad trabajaremos con otro proveedor") al resto. Todo el panel se actualiza solo. También puedes enviar un recordatorio o cancelar la cotización (avisa a todos). |

### Dictado por voz
En "Hacer cotización" toca **🎤 Hablar** y di todo de corrido, por ejemplo:

> "Equipo pantalla LED modelo P3 cantidad 4, evento Feria Navidad, dirección Avenida Providencia 1234, fecha 15 de diciembre, entrada 14 de diciembre a las 8 de la mañana, salida 16 de diciembre a las 10 de la noche, logística ida y vuelta, proveedores todos"

La app llena el formulario y tú revisas antes de enviar. Cada campo de texto tiene además su propio 🎤.
Funciona en Chrome (Android) y Safari (iPhone) y **requiere HTTPS**. Si tu navegador no lo soporta, usa el micrófono del teclado sobre el cuadro de texto y toca "Llenar formulario".

## 🚀 Instalación en tu servidor (Legado Cóndor)

Ya viene configurada para enviar desde **ignacio@legadocondor.cl** (Google Workspace), con copia oculta a la misma casilla para que cada envío quede en tu bandeja. El HTTPS es automático con Caddy y Let's Encrypt.

**Antes (una sola vez):**
1. **Contraseña de aplicación de Google**: entra con ignacio@legadocondor.cl a https://myaccount.google.com/apppasswords y crea una llamada "Cotizador". Necesitas la verificación en 2 pasos activa. Si la página dice que no está disponible, el administrador de Google Workspace de legadocondor.cl debe permitir las contraseñas de aplicación.
2. **DNS**: crea un registro **A** `cotizaciones.legadocondor.cl` → IP de tu servidor (o el subdominio que prefieras).
3. El servidor debe tener abiertos los puertos **80 y 443**.

**Instalar** (Ubuntu/Debian, en el servidor):
```bash
git clone -b claude/supplier-quotation-app-x4olrk https://github.com/icontrericontrer/Bot.git cotizador
cd cotizador
sudo ./deploy/instalar.sh
```
El script instala Docker si falta y te pide el dominio, la contraseña para entrar a la app y la contraseña de aplicación de Google (no se muestran en pantalla y solo quedan en `.env` del servidor). Luego levanta todo y **te envía un correo de prueba**.

**Actualizar** a una versión nueva: `git pull && sudo ./deploy/instalar.sh`
**Probar el correo**: `docker compose exec app npm run probar-email`
**Ver registros**: `docker compose logs -f app`
**Respaldo de datos**: `docker compose cp app:/data ./respaldo-$(date +%F)`

## ☁️ En la nube con Render (recomendado: sin computador encendido)

Costo aproximado: **US$7/mes** (plan Starter) + **US$0,25/mes** (disco de 1 GB para los datos). El plan gratuito no sirve: bloquea el envío de correo y borra los datos.

1. Crea una cuenta en https://render.com (puedes entrar con GitHub) y agrega una tarjeta de pago.
2. Abre https://dashboard.render.com/blueprints → **New Blueprint Instance** → conecta GitHub y elige el repositorio **icontrericontrer/Bot**, rama `claude/supplier-quotation-app-x4olrk`.
3. Render lee `render.yaml` y te pide 3 datos:
   - `APP_PASSWORD`: la contraseña para entrar a la app (invéntala).
   - `SMTP_PASS`: la contraseña de aplicación de Google de ignacio@legadocondor.cl (16 letras, sin espacios).
   - `SENDER_PHONE`: tu teléfono para la firma (opcional).
4. **Apply**. En 3–5 minutos la app queda en `https://cotizador-condor.onrender.com` (o similar; la ves arriba en el servicio).
5. Prueba el correo: en el servicio → **Shell** → `npm run probar-email`.

Cada vez que se actualice el código en GitHub, Render la vuelve a publicar sola. Para usar `cotizaciones.legadocondor.cl`: servicio → Settings → Custom Domains.

## 🍎 Usar un Mac Mini como servidor

El Mac queda encendido 24/7 corriendo la app. **Tailscale Funnel** la publica en internet con HTTPS (`https://mac-mini.xxxx.ts.net`) **sin abrir puertos del router ni comprar dominio**, y funciona aunque tu internet no tenga IP fija.

**Preparar el Mac (una vez):**
1. Conéctalo **por cable de red** y a la corriente (ideal: una UPS pequeña).
2. Ajustes del Sistema → **Usuarios y grupos**: activa "Iniciar sesión automáticamente" con tu usuario (opcional pero recomendado).
3. **FileVault**: si está activado, tras un corte de luz el Mac se queda esperando tu contraseña y la app no vuelve sola. Para un servidor, desactívalo en Ajustes → Privacidad y seguridad → FileVault (o acepta que tendrás que ir a escribir la clave).
4. Ajustes → General → **Compartir**: activa "Sesión remota" (SSH) si quieres administrarlo desde otro computador.
5. Crea la contraseña de aplicación de Google para ignacio@legadocondor.cl (ver sección de servidor).

**Instalar** (en Terminal del Mac, sin `sudo`):
```bash
cd ~
git clone -b claude/supplier-quotation-app-x4olrk https://github.com/icontrericontrer/Bot.git cotizador
cd cotizador
./deploy/mac/instalar-mac.sh
```
(La primera vez que uses `git`, macOS ofrecerá instalar las "herramientas de línea de comandos": acepta.)

El script instala Node y Tailscale, te pide las claves, prueba el correo, deja la app como servicio que arranca sola con el Mac, desactiva el reposo, activa el reinicio tras un corte de luz y al final te muestra la dirección pública.

**Mantenimiento:**
- Actualizar: `cd ~/cotizador && git pull && sudo launchctl kickstart -k system/cl.legadocondor.cotizador`
- Ver registros: `tail -f ~/cotizador/logs/app.log`
- Dirección pública: `sudo tailscale funnel status`
- Respaldo: la base de datos está en `~/cotizador/data/` (Time Machine la respalda).
- Usar tu propio dominio (ej. `cotizaciones.legadocondor.cl`): se hace con Cloudflare Tunnel en vez de Tailscale, pero requiere que el DNS del dominio esté en Cloudflare.

## 📗 Carga masiva con Excel

- **Proveedores → "Desde Excel"**: descarga la **plantilla** (con instrucciones y la lista de tipos de equipo), llénala y súbela con **Cargar Excel**. Verás una vista previa (nuevos, actualizados, errores por fila) antes de importar. Si un proveedor ya existe (mismo email o nombre) se actualiza en vez de duplicarse. **Exportar actuales** descarga tus proveedores en el mismo formato para editarlos y volver a subirlos.
- **Hacer cotización → "Desde Excel"**: plantilla con **una fila por equipo**; las filas con el mismo *N° cotización* forman una solicitud, así puedes enviar varias cotizaciones de una vez. Listas desplegables para tipo de equipo y logística Sí/No. La vista previa muestra a qué proveedores irá cada una y no envía nada si hay errores. Con una sola cotización puedes elegir *Revisar en formulario*.
- **Panel → Histórico → "⬇️ Excel"**: descarga todo el historial (estado, proveedores invitados, precios, adjudicado).

## 📩 Lectura automática de respuestas

La app revisa la bandeja de entrada de la casilla que envía (ignacio@legadocondor.cl) **cada 3 minutos** por IMAP, con la misma contraseña de aplicación del SMTP (no requiere configuración extra):

- Reconoce la respuesta por el código **COT-XXXX** del asunto (o por venir de un email de proveedor registrado) y por el remitente; si responde un colega con el mismo dominio de la empresa proveedora, también la asocia.
- Marca al proveedor como **Respondió** → el funnel se actualiza solo.
- **Detecta el precio** escrito en el correo (ej. "$450.000 + IVA", "35 UF", "USD 3.500") y lo pone en Status; siempre puedes corregirlo.
- Guarda el texto (sin el historial citado) y los **adjuntos** (PDF de la cotización) para abrirlos desde la app.
- Ignora respuestas automáticas ("fuera de oficina"), rebotes y tus propias copias.
- Respuestas de remitentes desconocidos quedan en la cotización para asignarlas a mano.

En **Status** está el botón "Revisar ahora". Variables opcionales: `MAIL_POLL_MINUTES` (frecuencia), `IMAP_HOST`/`IMAP_USER`/`IMAP_PASS` (si la casilla que recibe es otra), `IMAP_DISABLED=true` para apagarlo.
Limitación: el precio se lee del texto del correo; si solo viene dentro del PDF, ábrelo y anótalo.

### Posibles respuestas (sin número de cotización)
Si un proveedor escribe un correo nuevo o cambia el asunto, la app igual lo revisa: analiza **todos los correos nuevos** (excepto boletines, listas de correo y los tuyos) y, si parece una respuesta (viene de un proveedor o de su dominio, habla de cotización/precio, menciona el evento, el equipo o el modelo, trae un PDF de cotización), lo deja en **Panel → 📥 Posibles respuestas** con la cotización y el proveedor sugeridos y los motivos.
- **Asignar**: lo vincula a la cotización y proveedor elegidos y actualiza el funnel.
- **Descartar**: lo mueve a *Descartados*, desde donde se puede **Restaurar** o **Eliminar** (eliminar solo lo quita de la app, no de Gmail).
Los correos que no parecen respuestas no se guardan.

## 🔔 Avisos al administrador

La app envía un email a `ADMIN_EMAIL` (icontreras@rla-latam.com) cuando:

| Situación | Aviso |
|---|---|
| Un email a un proveedor **no se pudo enviar** | Inmediato (máx. 1 cada 30 min por proveedor) |
| Google **rechaza la contraseña** del correo | Inmediato (se guarda en la app; ver nota) |
| Un email **rebotó / no le llegó** al proveedor (dirección inexistente, casilla llena…) | Inmediato, con la cotización y el motivo. El mensaje queda marcado "No le llegó" |
| La app **no puede leer la bandeja** (3 intentos seguidos fallidos) | 1 aviso |
| La app **tuvo un error grave** y se reinició | Inmediato |
| La app **estuvo detenida** más de 10 min y volvió | Al volver, con el horario de la caída |
| Un WhatsApp no se pudo enviar | Inmediato |

En la app: Inicio → "🔔 Avisos al administrador" muestra el historial y tiene **Enviar aviso de prueba**. Si hay avisos sin revisar aparece una franja roja en el inicio.

**Nota:** si lo que falla es el propio correo (contraseña rechazada), el aviso no puede salir por email; queda en la app. Y si el servidor completo se cae, la app no puede avisar de sí misma: para eso usa un vigilante externo (abajo).

### Vigilancia externa (si el servidor se cae)
1. **Render**: Account Settings → Notifications → *Only failure notifications* (email cuando falla un deploy o el servicio).
2. **UptimeRobot** (gratis): crea un monitor HTTP(s) a `https://TU-APP.onrender.com/healthz` cada 5 min con alerta por email a ignacio@legadocondor.cl. `/healthz` no requiere contraseña y verifica que la app y la base de datos respondan.

## Ejecutar en local

Requiere Node.js 22.13 o superior.

```bash
npm install
cp .env.example .env    # y completa tus datos
npm start               # http://localhost:3000
npm test                # pruebas
```

Sin SMTP configurado la app funciona igual, pero los correos quedan registrados como "No enviado (sin configurar)".

## Configurar el email

En `.env` (o en las variables de entorno del hosting):

```
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=tu-correo@gmail.com
SMTP_PASS=<contraseña de aplicación>
MAIL_FROM="Mi Empresa <tu-correo@gmail.com>"
COMPANY_NAME=Mi Empresa
SENDER_NAME=Tu Nombre
SENDER_PHONE=+56 9 ...
```

- **Gmail / Google Workspace**: activa la verificación en 2 pasos y crea una *contraseña de aplicación* en https://myaccount.google.com/apppasswords.
- **Outlook / Microsoft 365**: `smtp.office365.com`, puerto `587`, `SMTP_SECURE=false`.
- Para mejor entrega a escala puedes usar Brevo, SendGrid, Resend o Amazon SES (todos dan datos SMTP).

Los proveedores responden directamente a tu correo. Usa `MAIL_BCC` si quieres copia de cada envío.

## WhatsApp

**Mientras no conectes WhatsApp Business**, cada envío muestra un botón verde **"Enviar por WhatsApp"** que abre tu WhatsApp con el mensaje ya escrito para ese proveedor (un toque y enviar).

**Para envío automático** (WhatsApp Business Cloud API de Meta):
1. Crea una app en https://developers.facebook.com, agrega el producto WhatsApp y registra tu número.
2. Copia el *token permanente* y el *Phone number ID* en `WHATSAPP_TOKEN` y `WHATSAPP_PHONE_NUMBER_ID`.
3. Meta exige una **plantilla aprobada** para iniciar conversación con alguien que no te escribió en las últimas 24 h. Crea una plantilla de categoría *Utility* con un parámetro en el cuerpo (ej: `Hola, tenemos una solicitud: {{1}}`) y pon su nombre en `WHATSAPP_TEMPLATE`.

## Publicarla para usarla en el celular

Necesitas un hosting con HTTPS (requerido para el micrófono e instalar la app). Opciones simples:

- **Railway / Render / Fly.io**: conecta este repositorio, usa el `Dockerfile` incluido, configura las variables de `.env.example` y **monta un volumen persistente en `/data`** (ahí vive la base de datos SQLite).
- **Servidor propio (VPS)**: `docker build -t cotizador . && docker run -d -p 3000:3000 -v cotizador-data:/data --env-file .env cotizador` detrás de Caddy/Nginx con HTTPS.

**Pon siempre `APP_PASSWORD`** cuando esté en internet: el navegador pedirá usuario (cualquiera) y esa contraseña.

### Instalar en el celular
Abre la URL → **Android (Chrome)**: menú ⋮ → *Agregar a pantalla principal*. **iPhone (Safari)**: Compartir → *Agregar a inicio*. Queda como una app con su ícono.

## Estructura

```
src/server.js      API REST (proveedores, cotizaciones, adjudicación, estadísticas)
src/db.js          Base de datos SQLite (node:sqlite, sin dependencias nativas)
src/messaging.js   Plantillas de correo/WhatsApp y envío (SMTP + WhatsApp Cloud API)
public/            App móvil (HTML/CSS/JS, PWA instalable)
public/voice.js    Dictado por voz e interpretación del texto en español
test/              Pruebas (npm test)
```

Estados: una cotización está **en espera**, **adjudicada** o **cancelada**; cada proveedor dentro de ella está **enviada**, **respondió**, **ganadora** o **no seleccionada**.


## Excel en Google Drive
La app mantiene actualizada la hoja **Cotizaciones RLA SAV** dentro de la carpeta **Cotizaciones** de tu Google Drive,
con pestañas *Cotizaciones*, *Proveedores por cotización*, *Respuestas*, *Proveedores* e *Info*. Un pequeño script en tu
cuenta de Google le pide los datos a la app cada 5 minutos (solo reescribe la hoja si hubo cambios). Se puede descargar
como Excel (Archivo → Descargar → .xlsx). En el Panel, el botón **📁 Drive** muestra la última actualización.

Instalación (una vez, con la cuenta de Google donde quieres la carpeta):
1. Inventa una clave larga (ej. 30 letras y números). En Render → tu servicio → **Environment**: crea `DRIVE_WEBHOOK_TOKEN` con esa clave
   y **borra** `DRIVE_WEBHOOK_URL` si existe → Save.
2. Abre https://script.google.com → **Proyecto nuevo** y pega el contenido de [`deploy/google-drive/Codigo.gs`](deploy/google-drive/Codigo.gs).
3. Completa `APP_URL` (la dirección de la app, ej. `https://cotizador-condor.onrender.com`) y `TOKEN` (la clave del paso 1). Guarda.
4. Elige la función **`instalar`** → **Ejecutar** → acepta los permisos (Drive, Hojas de cálculo, conexión externa y activadores).
5. Listo. Para forzar una actualización: función **`sincronizar`** → Ejecutar. Los activadores se ven en el menú ⏰ *Activadores*.

No hace falta "Implementar" el script, por eso funciona aunque Google Workspace bloquee las aplicaciones web públicas.
Si el script deja de pedir datos por más de 1 hora, el administrador recibe un aviso.


## Usuarios
La app pide **correo y contraseña**. El administrador es el correo de `ADMIN_EMAIL` (icontreras@rla-latam.com): la primera
vez entra con ese correo y la contraseña de `APP_PASSWORD` (puede cambiarla en *Inicio → Mi cuenta*).
- Cualquier persona puede **crear su cuenta** desde la pantalla de entrada; queda *por aprobar* y el administrador recibe un correo.
- El administrador, en *Inicio → 👥 Usuarios*: aprueba o rechaza, elige el **tipo de usuario**, desactiva, asigna una
  contraseña nueva o crea usuarios directamente.

| Tipo | Qué puede hacer |
|---|---|
| **Administrador** | Todo: usuarios, avisos, borrar cotizaciones y las *Posibles respuestas* de la casilla de la empresa. |
| **Cotizador** | Todo lo de Usuario **+ conectar su propio correo**: sus cotizaciones salen desde su correo y la app lee sus respuestas. |
| **Usuario** | Crear y enviar cotizaciones, registrar precios, asignar, cancelar y editar proveedores. Los correos salen de la casilla de la empresa firmados con su nombre (recibe copia oculta). |
| **Solo ver** | Ve el Panel, el Status, las cotizaciones y los proveedores, sin poder cambiar nada. |

- Cada cotización guarda quién la creó, desde qué correo se envió y quién la asignó/canceló (también en la hoja de Drive).

### Conectar el correo de un Cotizador
En *Inicio → 📧 Conectar mi correo* (o *Mi cuenta*):
- **Google / Gmail / Workspace**: crear una *contraseña de aplicación* en myaccount.google.com/apppasswords (requiere
  verificación en 2 pasos) y pegar las 16 letras.
- **Microsoft 365 / Outlook**: el administrador de Microsoft debe tener habilitado *SMTP AUTH* para ese buzón.
- La app prueba el envío (y la lectura, si está marcada) antes de guardar. La contraseña queda **cifrada** (clave en
  `CRED_KEY` si la defines en Render; si no, se genera una en el disco de datos).
- Si el correo personal falla al enviar, la cotización sale igual desde la casilla de la empresa y el administrador recibe un aviso.
- Los correos sin número de cotización que lleguen al correo personal (*Posibles respuestas*) solo los ve su dueño; los de la
  casilla de la empresa, solo el administrador.

### Negociar con un proveedor
- Responde al proveedor **desde el mismo correo** donde te llegó su respuesta (Gmail, etc.), sin quitar el código COT del asunto.
  La app lee la carpeta *Enviados* de ese correo y deja tu mensaje en la conversación de la cotización (↩️ *Respondimos*).
  Si el proveedor responde con un nuevo precio, ese pasa a ser el valor registrado.
- Al **asignar**, la app propone el último valor recibido (puedes editarlo o tocar otro de los valores recibidos), permite
  agregar un mensaje y muestra **cómo quedará el correo de aprobación** antes de *Aceptar y enviar*.

### Pie de firma
Cada usuario pone su teléfono y su pie de firma en *Inicio → Mi cuenta*; la app muestra un aviso hasta que lo complete.
Los correos a proveedores terminan con "Saludos cordiales," y ese pie de firma.
