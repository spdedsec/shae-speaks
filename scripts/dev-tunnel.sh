#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ -f ".env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source ".env"
  set +a
fi

PORT="${PORT:-3000}"

print_install_instructions() {
  cat <<'EOF'
Error: `cloudflared` is not installed or not in PATH.

Install `cloudflared` for your OS:
  macOS (Homebrew):
    brew install cloudflared

  Ubuntu / Debian:
    curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
    echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" | sudo tee /etc/apt/sources.list.d/cloudflared.list
    sudo apt-get update && sudo apt-get install -y cloudflared

  Arch Linux:
    sudo pacman -S cloudflared

  Windows (winget):
    winget install --id Cloudflare.cloudflared

Then re-run: ./scripts/dev-tunnel.sh
EOF
}

if ! command -v cloudflared >/dev/null 2>&1; then
  print_install_instructions >&2
  exit 1
fi

if [[ ! -d "node_modules" ]]; then
  echo "Error: node_modules not found. Run 'npm ci' first." >&2
  exit 1
fi

DEV_PID=""
cleanup() {
  local exit_code=$?
  trap - EXIT INT TERM
  if [[ -n "$DEV_PID" ]] && kill -0 "$DEV_PID" 2>/dev/null; then
    echo ""
    echo "Stopping local Shae Speaks dev server (PID $DEV_PID)..."
    pkill -TERM -P "$DEV_PID" 2>/dev/null || true
    kill "$DEV_PID" 2>/dev/null || true
    wait "$DEV_PID" 2>/dev/null || true
  fi
  exit "$exit_code"
}
trap cleanup EXIT INT TERM

echo "Starting Shae Speaks dev server on http://127.0.0.1:${PORT}..."
PORT="$PORT" npm run dev &
DEV_PID=$!

echo "Waiting for http://127.0.0.1:${PORT}/healthz..."
ready=0
for _ in $(seq 1 30); do
  if ! kill -0 "$DEV_PID" 2>/dev/null; then
    echo "Error: local dev server exited prematurely." >&2
    exit 1
  fi
  if PORT="$PORT" node -e 'const port = process.env.PORT; fetch("http://127.0.0.1:" + port + "/healthz").then(function(r){process.exit(r.ok?0:1)}).catch(function(){process.exit(1)})' 2>/dev/null; then
    ready=1
    break
  fi
  sleep 1
done

if [[ "$ready" -ne 1 ]]; then
  echo "Error: server did not become healthy on port ${PORT} within 30s." >&2
  exit 1
fi

echo ""
echo "Local server is ready. Starting Cloudflare Quick Tunnel..."
echo "Open the https://*.trycloudflare.com URL printed below on your iPhone 5s (Safari 12.1)."
echo ""

cloudflared tunnel --url "http://localhost:${PORT}"
