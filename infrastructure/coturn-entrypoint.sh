#!/bin/sh
set -eu

TURN_DOMAIN="${TURN_DOMAIN:-turn.example.com}"
CERT_BASE="/certs/caddy/certificates/acme-v02.api.letsencrypt.org-directory/${TURN_DOMAIN}"
CERT_SRC="${CERT_BASE}/${TURN_DOMAIN}.crt"
KEY_SRC="${CERT_BASE}/${TURN_DOMAIN}.key"

CERT_DST_DIR="/run/coturn-certs"
CERT_DST="${CERT_DST_DIR}/${TURN_DOMAIN}.crt"
KEY_DST="${CERT_DST_DIR}/${TURN_DOMAIN}.key"

WAIT_SECONDS=60
elapsed=0
while [ ! -s "$CERT_SRC" ] || [ ! -s "$KEY_SRC" ]; do
  if [ "$elapsed" -ge "$WAIT_SECONDS" ]; then
    echo "Error: Timed out after ${WAIT_SECONDS}s waiting for Caddy TLS certificates:" >&2
    echo "  cert: ${CERT_SRC}" >&2
    echo "  key:  ${KEY_SRC}" >&2
    exit 1
  fi
  if [ "$elapsed" -eq 0 ]; then
    echo "Waiting up to ${WAIT_SECONDS}s for TLS certificates for ${TURN_DOMAIN}..."
  fi
  sleep 1
  elapsed=$((elapsed + 1))
done

mkdir -p "$CERT_DST_DIR"
cp "$CERT_SRC" "$CERT_DST"
cp "$KEY_SRC" "$KEY_DST"
chmod 644 "$CERT_DST"
chmod 600 "$KEY_DST"

if [ "$(id -u)" -eq 0 ]; then
  RUN_USER="nobody"
  RUN_GROUP="$(id -gn "$RUN_USER" 2>/dev/null || echo nogroup)"
  chown "$RUN_USER:$RUN_GROUP" "$CERT_DST_DIR" "$CERT_DST" "$KEY_DST"
  chmod 750 "$CERT_DST_DIR"

  if command -v su-exec >/dev/null 2>&1; then
    exec su-exec "$RUN_USER:$RUN_GROUP" turnserver "$@"
  elif command -v gosu >/dev/null 2>&1; then
    exec gosu "$RUN_USER:$RUN_GROUP" turnserver "$@"
  elif command -v setpriv >/dev/null 2>&1 && setpriv --help 2>&1 | grep -q -- --reuid; then
    exec setpriv --reuid="$(id -u "$RUN_USER")" --regid="$(id -g "$RUN_USER")" --clear-groups turnserver "$@"
  elif command -v su >/dev/null 2>&1; then
    exec su -s /bin/sh -c 'exec turnserver "$@"' -- "$RUN_USER" turnserver "$@"
  elif command -v chroot >/dev/null 2>&1 && chroot --help 2>&1 | grep -q -- --userspec; then
    exec chroot --userspec="$(id -u "$RUN_USER"):$(id -g "$RUN_USER")" / turnserver "$@"
  else
    echo "Error: No supported privilege-drop utility (su-exec, gosu, util-linux setpriv, su, GNU chroot) available." >&2
    exit 1
  fi
fi

exec turnserver "$@"
