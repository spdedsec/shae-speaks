#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ ! -f ".env" ]]; then
  echo "Error: .env file not found in ${ROOT_DIR}." >&2
  echo "Create it first: cp .env.example .env && \$EDITOR .env" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1091
source ".env"
set +a

PORT="${PORT:-3000}"
TURN_SECRET_VALUE="${TURN_SECRET:-}"
TURN_SECRET_LOWER="$(printf '%s' "$TURN_SECRET_VALUE" | tr '[:upper:]' '[:lower:]')"

if [[ -z "$TURN_SECRET_VALUE" ]] ||
  [[ "$TURN_SECRET_LOWER" == *"change_me"* ]] ||
  [[ "$TURN_SECRET_LOWER" == *"change-me"* ]] ||
  [[ "$TURN_SECRET_LOWER" == *"changeme"* ]] ||
  [[ "$TURN_SECRET_LOWER" == *"replace_with"* ]] ||
  [[ "$TURN_SECRET_LOWER" == *"placeholder"* ]]; then
  echo "Error: TURN_SECRET in .env is missing or still set to a placeholder value." >&2
  echo "Generate a strong secret with: openssl rand -hex 32" >&2
  exit 1
fi

if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  echo "Error: Docker and Docker Compose v2 ('docker compose') are required." >&2
  exit 1
fi

echo "Building and starting Shae Speaks stack (shae-speaks, caddy, coturn)..."
docker compose up -d --build

HEALTH_URL="http://127.0.0.1:${PORT}/healthz"
echo "Polling ${HEALTH_URL}..."

healthy=0
for attempt in $(seq 1 30); do
  if command -v curl >/dev/null 2>&1; then
    if curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
      healthy=1
      break
    fi
  elif command -v node >/dev/null 2>&1; then
    if PORT="$PORT" node -e 'const port = process.env.PORT; fetch("http://127.0.0.1:" + port + "/healthz").then(function(r){process.exit(r.ok?0:1)}).catch(function(){process.exit(1)})' 2>/dev/null; then
      healthy=1
      break
    fi
  else
    if docker compose exec -T shae-speaks node -e 'fetch("http://127.0.0.1:3000/healthz").then(function(r){process.exit(r.ok?0:1)}).catch(function(){process.exit(1)})' 2>/dev/null; then
      healthy=1
      break
    fi
  fi
  echo "  attempt ${attempt}/30: waiting for service..."
  sleep 2
done

if [[ "$healthy" -ne 1 ]]; then
  echo "Error: Shae Speaks did not become healthy at ${HEALTH_URL} within 60s." >&2
  docker compose ps >&2
  docker compose logs --tail=50 shae-speaks >&2
  exit 1
fi

echo "Deployment healthy!"
if command -v curl >/dev/null 2>&1; then
  curl -fsS "$HEALTH_URL"
  echo ""
fi
docker compose ps
