#!/usr/bin/env bash
# Convierte un Mac (Mac Mini) en el servidor del Cotizador.
#  - Node.js con Homebrew, la app corre como servicio del sistema (arranca sola al encender)
#  - El Mac no se duerme y se reinicia solo tras un corte de luz
#  - Tailscale Funnel publica la app en https://<tu-mac>.<tu-red>.ts.net sin abrir puertos del router
# Uso (en el Mac, en la carpeta del proyecto, SIN sudo):  ./deploy/mac/instalar-mac.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
APP_DIR="$(pwd)"
LABEL="cl.legadocondor.cotizador"
PLIST="/Library/LaunchDaemons/$LABEL.plist"
PORT=3000

say() { printf '\n\033[1;34m▶ %s\033[0m\n' "$*"; }
setvar() { KEY="$1" VAL="$2" awk 'BEGIN{k=ENVIRON["KEY"]; v=ENVIRON["VAL"]} $0 ~ "^"k"=" {print k"="v; f=1; next} {print} END{if(!f) print k"="v}' .env > .env.tmp && mv .env.tmp .env; }
getvar() { grep -E "^$1=" .env | head -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }

[ "$(uname)" = "Darwin" ] || { echo "Este script es para macOS."; exit 1; }
[ "$(id -u)" -ne 0 ] || { echo "Ejecútalo SIN sudo (te pedirá la clave del Mac cuando haga falta)."; exit 1; }
case "$APP_DIR" in
  */Documents/*|*/Desktop/*|*/Downloads/*|*/Documentos/*|*/Escritorio/*|*/Descargas/*)
    echo "macOS no deja que un servicio lea Documentos/Escritorio/Descargas."
    echo "Mueve la carpeta a tu carpeta personal:  mv \"$APP_DIR\" ~/cotizador && cd ~/cotizador"; exit 1;;
esac
sudo -v

# 1. Homebrew + Node + Tailscale
if ! command -v brew >/dev/null 2>&1; then
  say "Instalando Homebrew…"
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  eval "$(/opt/homebrew/bin/brew shellenv 2>/dev/null || /usr/local/bin/brew shellenv)"
fi
say "Instalando Node.js y Tailscale…"
brew install node@22 tailscale
NODE="$(brew --prefix node@22)/bin/node"
NPM="$(brew --prefix node@22)/bin/npm"
TS="$(brew --prefix)/bin/tailscale"

say "Instalando dependencias de la app…"
PATH="$(dirname "$NODE"):$PATH" "$NPM" ci --omit=dev --no-audit --no-fund

# 2. Configuración (.env)
if [ ! -f .env ]; then
  cp .env.condor .env
  chmod 600 .env
  say "Configuración (Legado Cóndor)"
  read -rsp "Contraseña para entrar a la app (Enter = generar una): " p; echo
  if [ -z "$p" ]; then p="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 14)"; echo "  Contraseña generada: $p  (guárdala)"; fi
  setvar APP_PASSWORD "$p"
  echo "Contraseña de aplicación de Google para $(getvar SMTP_USER)"
  echo "  (créala en https://myaccount.google.com/apppasswords – 16 letras)"
  read -rsp "  Pégala aquí: " s; echo
  setvar SMTP_PASS "$(printf '%s' "$s" | tr -d ' ')"
  read -rp "Tu teléfono para la firma de los correos (opcional): " t
  [ -n "$t" ] && setvar SENDER_PHONE "$t"
fi
setvar HOST 127.0.0.1
setvar PORT "$PORT"

say "Probando el envío de correo…"
"$NODE" --no-warnings scripts/probar-email.js || echo "⚠  El correo falló; corrige SMTP_PASS en .env y prueba con: npm run probar-email"

# 3. Servicio que arranca con el Mac (aunque nadie inicie sesión)
say "Creando el servicio del sistema…"
mkdir -p "$APP_DIR/data" "$APP_DIR/logs"
sudo tee "$PLIST" >/dev/null <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>UserName</key><string>$(id -un)</string>
  <key>WorkingDirectory</key><string>$APP_DIR</string>
  <key>ProgramArguments</key>
  <array><string>$NODE</string><string>--no-warnings</string><string>src/server.js</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>NODE_ENV</key><string>production</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$APP_DIR/logs/app.log</string>
  <key>StandardErrorPath</key><string>$APP_DIR/logs/app.log</string>
</dict>
</plist>
PL
sudo chown root:wheel "$PLIST"
sudo chmod 644 "$PLIST"
sudo launchctl bootout "system/$LABEL" 2>/dev/null || true
sudo launchctl bootstrap system "$PLIST"
sleep 2
if curl -fsS -o /dev/null "http://127.0.0.1:$PORT/manifest.webmanifest" -u "x:$(getvar APP_PASSWORD)"; then echo "✓ App corriendo"; else echo "⚠  La app no responde; mira logs/app.log"; fi

# 4. Que el Mac no se duerma y vuelva solo tras un corte de luz
say "Ajustando energía (no dormir, reinicio automático)…"
sudo pmset -a sleep 0 disksleep 0 autorestart 1 womp 1
sudo pmset -a displaysleep 10
sudo systemsetup -setrestartfreeze on >/dev/null 2>&1 || true

# 5. Publicar en internet con HTTPS (Tailscale Funnel)
say "Conectando Tailscale…"
sudo brew services start tailscale >/dev/null
sleep 2
if ! sudo "$TS" status >/dev/null 2>&1; then
  echo "Se abrirá un enlace: inicia sesión (puedes usar tu cuenta Google de legadocondor.cl)."
  sudo "$TS" up
fi
echo "Si aparece un enlace para habilitar Funnel, ábrelo y acéptalo; luego el comando sigue solo."
sudo "$TS" funnel --bg "$PORT"
URL="$(sudo "$TS" funnel status 2>/dev/null | grep -Eo 'https://[^ ]+' | head -1 || true)"
setvar PUBLIC_URL "${URL%/}"
sudo launchctl kickstart -k "system/$LABEL"

say "¡Listo!"
echo "Tu app: ${URL:-revisa: sudo tailscale funnel status}"
echo "Ábrela en el celular, entra con la contraseña y agrégala a la pantalla de inicio."
