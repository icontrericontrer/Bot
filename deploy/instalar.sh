#!/usr/bin/env bash
# Instala/actualiza el Cotizador en un servidor Linux (Ubuntu/Debian) con HTTPS automático.
# Uso (en el servidor, dentro de la carpeta del proyecto):  sudo ./deploy/instalar.sh
set -euo pipefail
cd "$(dirname "$0")/.."

say() { printf '\n\033[1;34m▶ %s\033[0m\n' "$*"; }
setvar() { # setvar CLAVE valor  -> reemplaza la línea CLAVE=... en .env
  KEY="$1" VAL="$2" awk 'BEGIN{k=ENVIRON["KEY"]; v=ENVIRON["VAL"]} $0 ~ "^"k"=" {print k"="v; f=1; next} {print} END{if(!f) print k"="v}' .env > .env.tmp && mv .env.tmp .env
}
getvar() { grep -E "^$1=" .env | head -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }

if ! command -v docker >/dev/null 2>&1; then
  say "Instalando Docker…"
  curl -fsSL https://get.docker.com | sh
fi

if [ ! -f .env ]; then
  cp .env.condor .env
  chmod 600 .env
  say "Configuración inicial (Legado Cóndor)"

  read -rp "Dominio para la app [$(getvar DOMAIN)]: " d
  d="${d:-$(getvar DOMAIN)}"; setvar DOMAIN "$d"; setvar PUBLIC_URL "https://$d"

  read -rsp "Contraseña para entrar a la app (Enter = generar una): " p; echo
  if [ -z "$p" ]; then p="$(tr -dc 'A-Za-z0-9' </dev/urandom | head -c 14)"; echo "  Contraseña generada: $p  (guárdala)"; fi
  setvar APP_PASSWORD "$p"

  echo "Contraseña de aplicación de Google para $(getvar SMTP_USER)"
  echo "  (créala en https://myaccount.google.com/apppasswords – 16 letras)"
  read -rsp "  Pégala aquí: " s; echo
  setvar SMTP_PASS "$(printf '%s' "$s" | tr -d ' ')"

  read -rp "Tu teléfono para la firma de los correos (opcional): " t
  [ -n "$t" ] && setvar SENDER_PHONE "$t"
fi

DOMAIN="$(getvar DOMAIN)"
IP="$(curl -fsS https://api.ipify.org || true)"
DNS="$(getent hosts "$DOMAIN" | awk '{print $1}' | head -1 || true)"
if [ -n "$IP" ] && [ "$DNS" != "$IP" ]; then
  echo "⚠  $DOMAIN apunta a '${DNS:-nada}' y este servidor es $IP."
  echo "   Crea un registro DNS tipo A: $DOMAIN → $IP (si no, el certificado HTTPS no se emitirá)."
fi

say "Construyendo e iniciando…"
docker compose --env-file .env up -d --build

say "Probando el envío de correo…"
sleep 3
docker compose exec -T app npm run -s probar-email || echo "⚠  Revisa SMTP_PASS en .env y vuelve a correr: docker compose exec app npm run probar-email"

say "Listo: https://$DOMAIN"
echo "Ábrela en el celular y agrégala a la pantalla de inicio."
