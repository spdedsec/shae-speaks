# Shae Speaks Deployment & Operations Guide

This guide covers every stage from local iPhone 5s testing to hardened production deployments.

---

## 1. Local Development & iPhone 5s Testing (`cloudflared`)

iOS 12.5.8 / Safari 12.1 enforces a strict **Secure Context** requirement: `navigator.mediaDevices.getUserMedia` and WebRTC audio capture fail over `http://<lan-ip>:3000` (with the exception of `localhost` on the same machine).

To test on a physical iPhone 5s on the same or external network:

1. Copy `.env.example` and install dependencies:
   ```bash
   cp .env.example .env
   npm ci
   ```
2. Clear `TURN_HOST` / `TURN_SECRET` in `.env` (or configure free dev TURN as shown in Section 2) so Safari doesn't wait on an unreachable Coturn host during local testing.
3. Run the tunnel script:
   ```bash
   ./scripts/dev-tunnel.sh
   ```
   What this script does:
   - Checks that `cloudflared` is installed (printing OS-specific install commands if missing).
   - Launches `npm run dev` in the background with a cleanup trap on `EXIT`/`INT`/`TERM`.
   - Polls `http://127.0.0.1:${PORT:-3000}/healthz` until healthy.
   - Starts `cloudflared tunnel --url http://localhost:${PORT:-3000}` and prints a temporary `https://<random>.trycloudflare.com` URL.
4. Open the `https://*.trycloudflare.com` URL on your desktop browser, create a room, and open the generated `/r/<roomId>#t=<token>` invite link on your iPhone 5s.

---

## 2. Free Development TURN (Metered / Cloudflare)

When testing between two different networks (for example, desktop on home Wi-Fi and iPhone 5s on LTE/cellular), STUN alone often fails due to symmetric NAT. You can configure a free third-party TURN server in `.env` using the static credential variables:

```env
STUN_URL=stun:stun.l.google.com:19302
TURN_HOST=
TURN_SECRET=

TURN_URL=turn:global.relay.metered.ca:80
TURN_USER=<your-metered-or-cloudflare-username>
TURN_PASS=<your-metered-or-cloudflare-credential>
```

### Option A: Metered Open Relay (Free Tier)
1. Create a free account at Metered and open **TURN Server** credentials.
2. Copy one of the TURN URLs (e.g., `turn:standard.relay.metered.ca:80` or `turns:standard.relay.metered.ca:443?transport=tcp`), `username`, and `credential` into `TURN_URL`, `TURN_USER`, and `TURN_PASS`.

### Option B: Cloudflare Calls TURN
1. In the Cloudflare dashboard, create a TURN key under **Calls -> TURN**.
2. Generate short-lived or test credentials via the Cloudflare TURN API and set `TURN_URL`, `TURN_USER`, and `TURN_PASS` (or mint credentials dynamically if extending `/api/ice`).

Verify the server returns your ICE config:
```bash
curl -s http://127.0.0.1:3000/api/ice
```

---

## 3. Production VPS Deployment (Docker Compose + Caddy + Coturn)

### Prerequisites
- Linux VPS (Ubuntu 22.04/24.04 or Debian 12 recommended) with a public IPv4 address.
- Docker Engine and Docker Compose v2 (`docker compose version`).
- Two DNS `A` (and optional `AAAA`) records pointing to your VPS public IP:
  - `call.example.com` -> VPS IP (`DOMAIN`)
  - `turn.example.com` -> VPS IP (`TURN_DOMAIN`)

### Firewall Ports

Open these ports in both your cloud provider security group and host firewall (`ufw`):

| Port / Protocol | Service | Purpose |
| --- | --- | --- |
| `80/tcp` | Caddy | ACME HTTP-01 challenge & HTTP->HTTPS redirect |
| `443/tcp` | Caddy | HTTPS web UI, `/api/*`, and `wss://` `/ws` signaling |
| `443/udp` | Caddy | HTTP/3 (QUIC) |
| `3478/udp` | Coturn | STUN & TURN over UDP |
| `3478/tcp` | Coturn | STUN & TURN over TCP |
| `5349/tcp` | Coturn | TURNS (TURN over TLS 1.2+) |
| `49152-50000/udp` | Coturn | WebRTC media relay UDP port range |

Example `ufw` setup:
```bash
sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 443/udp
sudo ufw allow 3478/tcp
sudo ufw allow 3478/udp
sudo ufw allow 5349/tcp
sudo ufw allow 49152:50000/udp
sudo ufw enable
```

> **Security Note:** Port `3000` is bound strictly to `127.0.0.1` in `docker-compose.yml` so external traffic must pass through Caddy TLS.

### Configure & Deploy

1. Clone the repository and prepare `.env`:
   ```bash
   git clone https://github.com/spdedsec/shae-speaks.git
   cd shae-speaks
   cp .env.example .env
   ```
2. Generate a strong `TURN_SECRET`:
   ```bash
   openssl rand -hex 32
   ```
3. Edit `.env`:
   ```env
   PORT=3000
   HOST=0.0.0.0
   STUN_URL=stun:stun.l.google.com:19302
   TURN_HOST=turn.example.com
   TURN_SECRET=<paste-openssl-hex-secret>
   TURN_TTL_SECONDS=3600
   DOMAIN=call.example.com
   TURN_DOMAIN=turn.example.com
   ```
4. Deploy with the helper script:
   ```bash
   ./scripts/deploy-vps.sh
   ```
   `deploy-vps.sh` validates `.env` and `TURN_SECRET`, builds and starts `shae-speaks`, `caddy`, and `coturn`, and polls `http://127.0.0.1:3000/healthz`.

5. **First-Boot Coturn TLS Cert Check**:
   Caddy provisions the Let's Encrypt certificate for `$TURN_DOMAIN` on first startup and writes it into the shared `caddy_data` volume. `infrastructure/coturn-entrypoint.sh` automatically waits up to 60 seconds for those certificates, copies them to `/run/coturn-certs` readable by `nobody`, and drops privileges before starting `turnserver`. If ACME issuance takes longer than 60 seconds, Coturn will automatically retry via `restart: unless-stopped`, or you can inspect its logs:
   ```bash
   docker compose logs --tail=50 coturn
   ```

> **Note on Coturn `network_mode: host`**: `docker-compose.yml` runs `coturn` with `network_mode: host` so Docker does not allocate ~850 `docker-proxy` NAT processes for `49152-50000/udp` and relay candidates use the VPS's public interface directly. If you run on a platform that disallows `network_mode: host`, switch to the commented `ports:` and `networks:` block in `docker-compose.yml`.

---

## 4. Bare-Metal Ubuntu/Debian VPS Deployment (`systemd` + Caddy + Coturn)

If you prefer running Node.js, Caddy, and Coturn directly on the host without Docker:

1. Install **Node.js 22**, **Caddy**, and **Coturn**:
   ```bash
   sudo apt-get update && sudo apt-get install -y coturn caddy
   ```
2. Create a dedicated system user and install the app in `/opt/shae-speaks`:
   ```bash
   sudo useradd --system --home-dir /opt/shae-speaks --shell /usr/sbin/nologin shae
   sudo mkdir -p /opt/shae-speaks
   sudo chown -R "$USER":"$USER" /opt/shae-speaks
   git clone https://github.com/spdedsec/shae-speaks.git /opt/shae-speaks
   cd /opt/shae-speaks
   npm ci && npm run build
   cp .env.example .env
   # Edit .env with DOMAIN, TURN_DOMAIN, TURN_HOST, TURN_SECRET
   sudo chown -R shae:shae /opt/shae-speaks
   sudo chmod 600 /opt/shae-speaks/.env
   ```
3. Install the hardened systemd unit:
   ```bash
   sudo cp /opt/shae-speaks/infrastructure/shae-speaks.service /etc/systemd/system/shae-speaks.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now shae-speaks
   sudo systemctl status shae-speaks
   ```
4. Configure Caddy (`/etc/caddy/Caddyfile`) using `infrastructure/Caddyfile`, replacing `reverse_proxy shae-speaks:3000` with `reverse_proxy 127.0.0.1:3000`.
5. Configure `/etc/turnserver.conf` from `infrastructure/turnserver.conf`, uncommenting `static-auth-secret`, `realm`, `cert`, and `pkey` (pointing to Caddy's certificate directory, readable by `turnserver`), and restart `coturn`:
   ```bash
   sudo systemctl enable --now coturn
   ```

---

## 5. Cloudflare Workers + Durable Objects + Cloudflare TURN (Recommended Free Serverless)

`apps/worker` runs the signaling API, SPA static assets, and per-room `VoiceRoom` SQLite Durable Objects (using WebSocket Hibernation) on Cloudflare Workers Free, paired with Cloudflare Realtime TURN (`turn.cloudflare.com`).

1. Install dependencies & build the Safari 12 frontend:
   ```bash
   npm ci
   npm --prefix apps/worker ci
   npm run build:web
   ```
2. Configure Cloudflare Realtime TURN secrets (`TURN_KEY_ID` and `TURN_KEY_API_TOKEN` from **Cloudflare Dashboard → Realtime → TURN Server**):
   ```bash
   cd apps/worker
   npx wrangler secret put TURN_KEY_ID
   npx wrangler secret put TURN_KEY_API_TOKEN
   ```
3. Deploy:
   ```bash
   npm --prefix apps/worker run deploy
   ```

---

## 6. PaaS Deployment (Fly.io & Render)

PaaS platforms only expose HTTP/HTTPS (`80`/`443`), so they **cannot** run Coturn on UDP ports `3478`/`49152-50000`. Pair your Fly.io or Render signaling server with an external TURN service (either your own Coturn VM via `TURN_HOST` + `TURN_SECRET`, or Cloudflare/Metered via `TURN_URL` + `TURN_USER` + `TURN_PASS`).

### Fly.io (`fly.toml`)
```bash
fly launch --copy-config --no-deploy --ha=false
fly secrets set TURN_URL="turn:..." TURN_USER="..." TURN_PASS="..."
fly deploy --ha=false
```
> **Important (Single Instance & `--copy-config` Required):** Always pass `--copy-config` so `fly launch` preserves `internal_port = 3000` instead of resetting it to `8080`, and pass `--ha=false` (or run `fly scale count 1`) because `RoomManager` stores active rooms in memory and `POST /api/rooms` + `/ws` must hit the exact same single instance.
> **Note on Fly.io Trial Accounts:** Accounts without a billing method on file run in Fly Trial mode, which stops machines after 5 minutes of uptime. Add a billing card in Fly.io to keep `min_machines_running = 1` online continuously.

`fly.toml` keeps `min_machines_running = 1` and `auto_stop_machines = "off"` so active rooms and WebSocket signaling connections are never dropped mid-call.

### Render (`render.yaml`)
1. Connect the repository as a **Blueprint** in the Render Dashboard (`render.yaml`).
2. Set `TURN_HOST` + `TURN_SECRET` (or `TURN_URL` + `TURN_USER` + `TURN_PASS`) in the Render service environment settings.
3. Render automatically runs `npm ci --include=dev && npm run build`, starts `node apps/server/dist/index.js`, and monitors `/healthz`.

---

## 7. Why Stateless Serverless Hosts Cannot Host Shae Speaks

Shae Speaks relies on two stateful primitives inside `apps/server`:
1. **Long-lived WebSocket connections (`/ws`)** with `30s` ping/pong heartbeats for real-time SDP offer/answer and ICE candidate exchange.
2. **In-memory `RoomManager`** storing active rooms, SHA-256 token hashes, peer WebSocket handles, and 1-hour expiration timers.

Stateless serverless hosts without Durable Objects (such as **Vercel Functions**, **AWS Lambda**, or **Netlify Functions**) spin down request handlers as soon as an HTTP response finishes, do not support persistent bi-directional WebSockets on a shared in-memory process, and would lose all room state between invocations. Deploy either on **Cloudflare Workers + Durable Objects** (`apps/worker`) or on a persistent Node.js process (VPS Docker Compose, systemd, Fly.io, or Render).
