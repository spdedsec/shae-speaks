# Shae Speaks

Minimal, zero-account, WebRTC audio-only calling application engineered for legacy **iOS 12.5.8 / Safari 12.1 (iPhone 5s)** interoperability alongside modern desktop and mobile browsers.

## Features

- **1-on-1 Audio Calling**: Direct WebRTC peer-to-peer Opus audio with automatic TURN relay fallback.
- **Ephemeral Invite Links**: `POST /api/rooms` creates a short-lived room (`ROOM_TTL_MS`, default 1 hour) and returns `/r/<roomId>#t=<token>`. The room token stays in the URL hash fragment and is never sent to HTTP access logs.
- **Glare-Free Signaling**: Stateful WebSocket relay (`/ws`) assigns `shouldOffer: false` to the joining peer and `shouldOffer: true` to the existing peer, preventing simultaneous SDP offer collisions.
- **Zero-Database Architecture**: Rooms live in memory (`RoomManager`) with SHA-256 hashed tokens (`crypto.timingSafeEqual`), automatic expiration sweeps, and WebSocket ping/pong heartbeats.
- **Ephemeral Coturn Credentials**: `/api/ice` mints time-limited HMAC-SHA1 TURN credentials (`use-auth-secret`) for production Coturn and optionally merges static dev TURN servers (`TURN_URL` / `TURN_USER` / `TURN_PASS`).

## Architecture

```text
+--------------------+         HTTPS / WSS          +-----------------------+
|  Browser / iPhone  | <--------------------------> |  Caddy v2 (TLS 1.2+)  |
|  Safari 12.1+      |                              |  Port 80, 443         |
+--------------------+                              +-----------+-----------+
         ^                                                      |
         | STUN / TURN / TURNS                                  | HTTP / WS
         | (UDP 3478, TLS 5349,                                 v
         |  Media UDP 49152-50000)                  +-----------------------+
         v                                          |  shae-speaks (Node 22)|
+--------------------+                              |  :3000                |
|  Coturn Relay      | <--- shared HMAC secret ---> |  - Static web bundle  |
|  (use-auth-secret) |      & Caddy ACME certs      |  - /api/rooms         |
+--------------------+                              |  - /api/ice           |
                                                    |  - /ws (ws signaling) |
                                                    |  - /healthz           |
                                                    +-----------------------+
```

### Repository Layout

```text
.
├── apps/
│   ├── server/          # Node 22 HTTP + ws signaling server & tests
│   └── web/             # Safari 12-compatible frontend bundle
├── packages/
│   └── shared/          # Shared TypeScript REST & WebSocket protocol types
├── infrastructure/
│   ├── Caddyfile             # TLS reverse proxy + ACME cert issuer for Coturn
│   ├── coturn-entrypoint.sh  # Waits for Caddy ACME certs, fixes permissions, drops to nobody
│   ├── turnserver.conf       # Hardened Coturn configuration (TLS 1.2+, SSRF deny list)
│   └── shae-speaks.service   # Hardened systemd unit for bare-metal VPS
├── scripts/
│   ├── dev-tunnel.sh    # Local dev server + cloudflared HTTPS quick tunnel
│   └── deploy-vps.sh    # Pre-flight validation, docker compose up, healthcheck poll
├── docs/
│   └── DEPLOYMENT.md    # Complete dev, tunnel, TURN, VPS, and PaaS guide
├── Dockerfile           # Multi-stage Node 22 Alpine production image
├── docker-compose.yml   # shae-speaks + Caddy + Coturn stack
├── fly.toml             # Fly.io persistent WebSocket deployment config
└── render.yaml          # Render persistent Web Service blueprint
```

## The 6 Safari 12.5.8 / iOS 12.1 Interoperability Fixes

Legacy WebKit on iOS 12.5.8 (iPhone 5s) diverges from modern WebRTC implementations in several critical ways. Shae Speaks addresses all six:

1. **ES2018 / IIFE Target (`esbuild --target=safari12 --format=iife`)**: Safari 12.1 lacks optional chaining (`?.`), nullish coalescing (`??`), `Promise.allSettled`, `crypto.randomUUID()`, and full ES module ergonomics in constrained contexts. Compiling the client to a single minified IIFE with `--target=safari12` avoids syntax and runtime errors.
2. **SDP Plan-B / Unified-Plan & Offerer Coordination**: iOS 12.1 defaults to legacy SDP semantics and expects explicit receive intent (`offerToReceiveAudio: true`) plus compatibility handling for both `ontrack` and legacy stream events (`addStream` / `onaddstream`). Server-assigned `shouldOffer` guarantees only one side initiates an offer.
3. **iOS Autoplay & Audio Session Unlock on User Gesture**: Mobile Safari blocks remote `<audio>` playback unless `.play()` (and any Web Audio unlock) is triggered inside a synchronous user interaction (e.g., tapping *Join* / *Call*) with `autoplay` and `playsinline` attributes set.
4. **Conservative `getUserMedia` Constraints over HTTPS**: iOS 12 requires a secure HTTPS context for microphone access and rejects newer constraint keys with `OverconstrainedError`. Requesting simple `{ audio: true, video: false }` works reliably across Safari 12 and modern browsers.
5. **Defensive Clipboard & Fragment Token Handling**: Safari 12 lacks unrestricted `navigator.clipboard.writeText`, so invite copying falls back to a temporary `<textarea>` + `document.execCommand("copy")`, while keeping `#t=<token>` out of server requests.
6. **TURNS (TCP/TLS 5349) + TURN (UDP/TCP 3478) & End-of-Candidates Guard**: Carrier-grade NAT and strict firewalls often block direct UDP peer-to-peer media; provisioning `turn:` (UDP/TCP) and `turns:` (TLS 5349) alongside empty-candidate filtering prevents ICE stalls on iOS 12.

## Quick Start (Local Development)

Prerequisites: **Node.js >= 20** (Node 22 recommended) and `npm`.

```bash
cp .env.example .env
npm ci
npm run typecheck
npm run build
npm test
npm run dev
```

The server listens on `http://0.0.0.0:3000` by default (`GET /healthz` returns JSON health status).

### Testing on a Real iPhone 5s via Cloudflare Quick Tunnel

iOS Safari refuses `navigator.mediaDevices.getUserMedia` on plain `http://` LAN IPs. Use [`scripts/dev-tunnel.sh`](scripts/dev-tunnel.sh) to expose your local server over a valid HTTPS `trycloudflare.com` URL:

```bash
./scripts/dev-tunnel.sh
```

If `cloudflared` is not installed, the script prints OS-specific install commands. For full instructions—including free dev TURN via Metered or Cloudflare, production VPS deployment with Docker Compose or systemd + Caddy + Coturn, Fly.io/Render guides, and firewall configuration—see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Environment Variables

See [`.env.example`](.env.example) for the complete list:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP/WebSocket listen port |
| `HOST` | `0.0.0.0` | HTTP/WebSocket bind address |
| `ROOM_TTL_MS` | `3600000` | Ephemeral room TTL in ms (1 hour) |
| `MAX_ROOMS` | `10000` | Max concurrent rooms before HTTP `503` |
| `HEARTBEAT_INTERVAL_MS` | `30000` | WebSocket ping/pong interval in ms |
| `STUN_URL` | `stun:stun.l.google.com:19302` | Public STUN URL |
| `TURN_HOST` | — | Coturn hostname (enables HMAC-SHA1 creds with `TURN_SECRET`) |
| `TURN_SECRET` | — | Shared Coturn `use-auth-secret` |
| `TURN_TTL_SECONDS` | `3600` | Coturn credential TTL in seconds |
| `TURN_URL` | — | Static dev/PaaS TURN URL (requires `TURN_USER` & `TURN_PASS`) |
| `TURN_USER` | — | Static TURN username |
| `TURN_PASS` | — | Static TURN credential |
| `DOMAIN` | `call.example.com` | Primary web/signaling domain (Caddy) |
| `TURN_DOMAIN` | `turn.example.com` | Dedicated domain for Coturn TLS cert (Caddy) |

## Why Serverless Functions Cannot Host Shae Speaks

Stateless serverless platforms (such as Vercel Functions, AWS Lambda, or Netlify Functions) terminate execution after an HTTP response and cannot maintain persistent stateful WebSocket (`/ws`) connections or an in-memory `RoomManager` across invocations. Deploy Shae Speaks to a long-lived container/VM host (Docker VPS, systemd VPS, Fly.io, or Render).
