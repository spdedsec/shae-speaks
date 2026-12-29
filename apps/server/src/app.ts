import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type {
  ClientSignalMessage,
  CreateRoomResponse,
  HealthResponse,
  IceCandidatePayload,
  ServerSignalMessage,
  SessionDescriptionPayload,
  SignalErrorCode,
} from "../../../packages/shared/src/protocol.js";
import { getIceConfig } from "./ice.js";
import { parseRoomTtlMs, RoomManager } from "./rooms.js";

export const DEFAULT_MAX_WS_PAYLOAD_BYTES = 64 * 1024;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
export const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

export interface RelayServerOptions {
  port?: number;
  host?: string;
  webDistDir?: string;
  roomTtlMs?: number;
  heartbeatIntervalMs?: number;
  sweepIntervalMs?: number;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

export interface RelayServerInstance {
  server: http.Server;
  wss: WebSocketServer;
  roomManager: RoomManager<WebSocket>;
  port: number;
  close: () => Promise<void>;
}

interface SocketSession {
  isAlive: boolean;
  roomId: string | null;
  peerId: string | null;
}

type ParsedSignalResult =
  | { ok: true; message: ClientSignalMessage }
  | { ok: false; code: SignalErrorCode; message: string };

const ROOM_PAGE_PATTERN = /^\/r\/[A-Za-z0-9_-]+$/;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveWebDistDir(explicitDir: string | undefined, env: NodeJS.ProcessEnv): string {
  if (explicitDir) {
    return explicitDir;
  }
  const envDir = env.WEB_DIST?.trim();
  if (envDir) {
    return envDir;
  }
  const relativeDist = path.resolve(import.meta.dirname, "../../apps/web/dist");
  if (fs.existsSync(relativeDist)) {
    return relativeDist;
  }
  return path.resolve("apps/web/dist");
}

function applySecurityHeaders(res: http.ServerResponse, isApi: boolean): void {
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (isApi) {
    res.setHeader("Cache-Control", "no-store");
  }
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  applySecurityHeaders(res, true);
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function sendText(res: http.ServerResponse, statusCode: number, body: string): void {
  applySecurityHeaders(res, false);
  res.writeHead(statusCode, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(body);
}

async function sendStaticFile(
  res: http.ServerResponse,
  filePath: string,
  contentType: string,
): Promise<void> {
  try {
    const content = await fsp.readFile(filePath);
    applySecurityHeaders(res, false);
    res.writeHead(200, { "Content-Type": contentType });
    res.end(content);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      sendText(res, 404, "Not Found");
      return;
    }
    sendText(res, 500, "Internal Server Error");
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidSdpPayload(
  value: unknown,
  expectedType: "offer" | "answer",
): value is SessionDescriptionPayload {
  return (
    isPlainObject(value) &&
    value.type === expectedType &&
    typeof value.sdp === "string" &&
    value.sdp.length > 0
  );
}

function isValidIceCandidatePayload(value: unknown): value is IceCandidatePayload {
  if (!isPlainObject(value) || typeof value.candidate !== "string") {
    return false;
  }
  if (value.sdpMid !== undefined && value.sdpMid !== null && typeof value.sdpMid !== "string") {
    return false;
  }
  if (
    value.sdpMLineIndex !== undefined &&
    value.sdpMLineIndex !== null &&
    typeof value.sdpMLineIndex !== "number"
  ) {
    return false;
  }
  return true;
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

function parseClientSignalMessage(data: RawData, isBinary: boolean): ParsedSignalResult {
  if (isBinary) {
    return {
      ok: false,
      code: "INVALID_MESSAGE",
      message: "Binary frames are not supported",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawDataToString(data));
  } catch {
    return {
      ok: false,
      code: "INVALID_JSON",
      message: "Malformed JSON payload",
    };
  }

  if (!isPlainObject(parsed) || typeof parsed.type !== "string") {
    return {
      ok: false,
      code: "INVALID_MESSAGE",
      message: "Message must be a JSON object with a string type",
    };
  }

  switch (parsed.type) {
    case "room:join":
      if (!isNonEmptyString(parsed.roomId) || !isNonEmptyString(parsed.token)) {
        return {
          ok: false,
          code: "INVALID_MESSAGE",
          message: "room:join requires non-empty roomId and token",
        };
      }
      return {
        ok: true,
        message: {
          type: "room:join",
          roomId: parsed.roomId,
          token: parsed.token,
        },
      };

    case "webrtc:offer":
      if (!isValidSdpPayload(parsed.sdp, "offer")) {
        return {
          ok: false,
          code: "INVALID_MESSAGE",
          message: "webrtc:offer requires a valid offer SDP payload",
        };
      }
      return {
        ok: true,
        message: {
          type: "webrtc:offer",
          sdp: parsed.sdp,
        },
      };

    case "webrtc:answer":
      if (!isValidSdpPayload(parsed.sdp, "answer")) {
        return {
          ok: false,
          code: "INVALID_MESSAGE",
          message: "webrtc:answer requires a valid answer SDP payload",
        };
      }
      return {
        ok: true,
        message: {
          type: "webrtc:answer",
          sdp: parsed.sdp,
        },
      };

    case "ice:candidate":
      if (!isValidIceCandidatePayload(parsed.candidate)) {
        return {
          ok: false,
          code: "INVALID_MESSAGE",
          message: "ice:candidate requires a valid candidate payload",
        };
      }
      return {
        ok: true,
        message: {
          type: "ice:candidate",
          candidate: parsed.candidate,
        },
      };

    default:
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: `Unsupported message type: ${parsed.type}`,
      };
  }
}

function sendSignal(ws: WebSocket, message: ServerSignalMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function sendSignalError(ws: WebSocket, code: SignalErrorCode, message: string): void {
  sendSignal(ws, { type: "error", code, message });
}

function relayToOtherPeers(
  roomManager: RoomManager<WebSocket>,
  session: SocketSession,
  ws: WebSocket,
  buildPayload: (fromPeerId: string) => ServerSignalMessage,
): void {
  if (!session.roomId || !session.peerId) {
    sendSignalError(ws, "NOT_IN_ROOM", "Join a room before sending signaling messages");
    return;
  }

  const others = roomManager.getOtherPeers(session.roomId, session.peerId);
  const payload = buildPayload(session.peerId);
  for (const peer of others) {
    sendSignal(peer.meta, payload);
  }
}

export async function createRelayServer(
  options: RelayServerOptions = {},
): Promise<RelayServerInstance> {
  const env = options.env ?? process.env;
  const host = options.host ?? "0.0.0.0";
  const port = options.port ?? 3000;
  const webDistDir = resolveWebDistDir(options.webDistDir, env);
  const roomTtlMs = options.roomTtlMs ?? parseRoomTtlMs(env.ROOM_TTL_MS);
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ??
    parsePositiveInt(env.HEARTBEAT_INTERVAL_MS, DEFAULT_HEARTBEAT_INTERVAL_MS);
  const sweepIntervalMs =
    options.sweepIntervalMs ?? parsePositiveInt(env.SWEEP_INTERVAL_MS, DEFAULT_SWEEP_INTERVAL_MS);

  const roomManager = new RoomManager<WebSocket>({
    roomTtlMs,
    now: options.now,
  });

  const sessions = new WeakMap<WebSocket, SocketSession>();

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      sendText(res, 400, "Bad Request");
      return;
    }

    if (pathname === "/healthz") {
      if (method !== "GET") {
        sendText(res, 405, "Method Not Allowed");
        return;
      }
      const health: HealthResponse = {
        ok: true,
        status: "ok",
        uptimeSeconds: Math.floor(process.uptime()),
        activeRooms: roomManager.getRoomCount(),
      };
      sendJson(res, 200, health);
      return;
    }

    if (pathname === "/api/rooms") {
      if (method !== "POST") {
        sendText(res, 405, "Method Not Allowed");
        return;
      }
      const created = roomManager.createRoom();
      const body: CreateRoomResponse = {
        roomId: created.roomId,
        token: created.token,
        joinPath: `/r/${created.roomId}#t=${created.token}`,
        expiresAt: created.expiresAt,
      };
      sendJson(res, 201, body);
      return;
    }

    if (pathname === "/api/ice") {
      if (method !== "GET") {
        sendText(res, 405, "Method Not Allowed");
        return;
      }
      sendJson(res, 200, getIceConfig(env));
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      sendText(res, 405, "Method Not Allowed");
      return;
    }

    if (pathname === "/app.js") {
      await sendStaticFile(
        res,
        path.join(webDistDir, "app.js"),
        "application/javascript; charset=utf-8",
      );
      return;
    }

    if (pathname === "/styles.css") {
      await sendStaticFile(res, path.join(webDistDir, "styles.css"), "text/css; charset=utf-8");
      return;
    }

    if (pathname === "/" || ROOM_PAGE_PATTERN.test(pathname)) {
      await sendStaticFile(res, path.join(webDistDir, "index.html"), "text/html; charset=utf-8");
      return;
    }

    sendText(res, 404, "Not Found");
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: DEFAULT_MAX_WS_PAYLOAD_BYTES,
  });

  server.on("upgrade", (req, socket, head) => {
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    if (pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  const handleDisconnect = (ws: WebSocket): void => {
    const session = sessions.get(ws);
    if (!session || !session.roomId || !session.peerId) {
      return;
    }

    const { roomId, peerId } = session;
    session.roomId = null;
    session.peerId = null;

    const left = roomManager.leaveRoom(roomId, peerId);
    if (!left) {
      return;
    }

    for (const remaining of left.remainingPeers) {
      sendSignal(remaining.meta, {
        type: "peer:left",
        roomId,
        peerId,
      });
    }
  };

  wss.on("connection", (ws) => {
    const session: SocketSession = {
      isAlive: true,
      roomId: null,
      peerId: null,
    };
    sessions.set(ws, session);

    ws.on("pong", () => {
      session.isAlive = true;
    });

    ws.on("message", (data, isBinary) => {
      const parsed = parseClientSignalMessage(data, isBinary);
      if (!parsed.ok) {
        sendSignalError(ws, parsed.code, parsed.message);
        return;
      }

      const msg = parsed.message;
      switch (msg.type) {
        case "room:join": {
          if (session.roomId !== null) {
            sendSignalError(ws, "ALREADY_IN_ROOM", "Socket is already in a room");
            return;
          }

          const joined = roomManager.joinRoom(msg.roomId, msg.token, ws);
          if (!joined.ok) {
            sendSignalError(ws, joined.code, joined.message);
            return;
          }

          session.roomId = joined.roomId;
          session.peerId = joined.peerId;

          sendSignal(ws, {
            type: "room:joined",
            roomId: joined.roomId,
            peerId: joined.peerId,
            peerCount: joined.peerCount,
            shouldOffer: false,
          });

          // Glare-free offerer selection: only existing peer initiates an offer.
          for (const existingPeer of joined.otherPeers) {
            sendSignal(existingPeer.meta, {
              type: "peer:joined",
              roomId: joined.roomId,
              peerId: joined.peerId,
              shouldOffer: true,
            });
          }
          break;
        }

        case "webrtc:offer":
          relayToOtherPeers(roomManager, session, ws, (from) => ({
            type: "webrtc:offer",
            from,
            sdp: msg.sdp,
          }));
          break;

        case "webrtc:answer":
          relayToOtherPeers(roomManager, session, ws, (from) => ({
            type: "webrtc:answer",
            from,
            sdp: msg.sdp,
          }));
          break;

        case "ice:candidate":
          relayToOtherPeers(roomManager, session, ws, (from) => ({
            type: "ice:candidate",
            from,
            candidate: msg.candidate,
          }));
          break;
      }
    });

    ws.on("close", () => {
      handleDisconnect(ws);
    });

    ws.on("error", () => {
      handleDisconnect(ws);
    });
  });

  const heartbeatTimer = setInterval(() => {
    for (const client of wss.clients) {
      const session = sessions.get(client);
      if (!session) {
        continue;
      }
      if (!session.isAlive) {
        client.terminate();
        continue;
      }
      session.isAlive = false;
      if (client.readyState === WebSocket.OPEN) {
        client.ping();
      }
    }
  }, heartbeatIntervalMs);

  const sweepTimer = setInterval(() => {
    const swept = roomManager.sweepExpired();
    for (const room of swept) {
      for (const peer of room.peers) {
        const session = sessions.get(peer.meta);
        if (session) {
          session.roomId = null;
          session.peerId = null;
        }
        sendSignalError(peer.meta, "ROOM_EXPIRED", "Room has expired");
        if (
          peer.meta.readyState === WebSocket.OPEN ||
          peer.meta.readyState === WebSocket.CONNECTING
        ) {
          peer.meta.close(1000, "Room expired");
        }
      }
    }
  }, sweepIntervalMs);

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const address = server.address() as AddressInfo | null;
  const boundPort = address ? address.port : port;

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) {
      return closePromise;
    }
    closePromise = (async () => {
      clearInterval(heartbeatTimer);
      clearInterval(sweepTimer);

      for (const client of wss.clients) {
        if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
          client.close(1001, "Server shutting down");
        }
      }

      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });

      for (const client of wss.clients) {
        client.terminate();
      }

      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err && (err as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
            reject(err);
            return;
          }
          resolve();
        });
        server.closeAllConnections?.();
      });
    })();
    return closePromise;
  };

  return {
    server,
    wss,
    roomManager,
    port: boundPort,
    close,
  };
}
