import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { WebSocket } from "ws";
import type {
  ApiErrorResponse,
  CreateRoomResponse,
  HealthResponse,
  IceConfigResponse,
  ServerSignalMessage,
} from "../../../packages/shared/src/protocol.js";
import { createRelayServer } from "../src/app.js";
import { parsePort, parsePositiveInt } from "../src/env.js";
import {
  DEFAULT_STUN_URL,
  DEFAULT_TURN_TTL_SECONDS,
  getIceConfig,
  getIceServers,
} from "../src/ice.js";
import { RoomManager } from "../src/rooms.js";

class SignalClient {
  readonly ws: WebSocket;
  private readonly queue: ServerSignalMessage[] = [];
  private readonly waiters: Array<{
    resolve: (msg: ServerSignalMessage) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private closedError: Error | null = null;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (data) => {
      const parsed = JSON.parse(data.toString("utf8")) as ServerSignalMessage;
      const waiter = this.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(parsed);
      } else {
        this.queue.push(parsed);
      }
    });
    ws.on("close", () => {
      this.closedError = new Error("WebSocket closed");
      while (this.waiters.length > 0) {
        const waiter = this.waiters.shift()!;
        clearTimeout(waiter.timer);
        waiter.reject(this.closedError);
      }
    });
  }

  static connect(url: string): Promise<SignalClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.once("open", () => resolve(new SignalClient(ws)));
      ws.once("error", reject);
    });
  }

  sendJson(payload: unknown): void {
    this.ws.send(JSON.stringify(payload));
  }

  sendRaw(payload: string | Buffer): void {
    this.ws.send(payload);
  }

  nextMessage(timeoutMs = 2000): Promise<ServerSignalMessage> {
    if (this.queue.length > 0) {
      return Promise.resolve(this.queue.shift()!);
    }
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((w) => w.timer === timer);
        if (index !== -1) {
          this.waiters.splice(index, 1);
        }
        reject(new Error(`Timed out waiting for WebSocket message after ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push({ resolve, reject, timer });
    });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.ws.once("close", () => resolve());
      this.ws.close();
    });
  }
}

async function openSilentWebSocket(port: number, requestPath = "/ws"): Promise<net.Socket> {
  const socket = net.connect(port, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.once("connect", () => {
      const wsKey = crypto.randomBytes(16).toString("base64");
      socket.write(
        [
          `GET ${requestPath} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${wsKey}`,
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n"),
      );
      resolve();
    });
  });
  return socket;
}

describe("env integer parsers", () => {
  test("strictly parses positive integers and ports", () => {
    assert.equal(parsePositiveInt("1800", 60), 1800);
    assert.equal(parsePositiveInt(" 42 ", 60), 42);
    assert.equal(parsePositiveInt("1800abc", 60), 60);
    assert.equal(parsePositiveInt("0", 60), 60);
    assert.equal(parsePositiveInt("-5", 60), 60);

    assert.equal(parsePort("0", 3000), 0);
    assert.equal(parsePort("8080", 3000), 8080);
    assert.equal(parsePort("65536", 3000), 3000);
    assert.equal(parsePort("3000px", 3000), 3000);
  });
});

describe("getIceServers & getIceConfig", () => {
  test("returns Google STUN by default and supports STUN_URL override", () => {
    assert.deepEqual(getIceServers({}), [{ urls: DEFAULT_STUN_URL }]);
    assert.deepEqual(getIceServers({ STUN_URL: "stun:stun.example.org:3478" }), [
      { urls: "stun:stun.example.org:3478" },
    ]);
  });

  test("getIceConfig omits ttlSeconds when Coturn is not configured", () => {
    const config = getIceConfig({});
    assert.deepEqual(config, { iceServers: [{ urls: DEFAULT_STUN_URL }] });
    assert.equal("ttlSeconds" in config, false);
  });

  test("generates Coturn HMAC-SHA1 ephemeral credentials when TURN_HOST and TURN_SECRET are set", () => {
    const nowMs = 1_700_000_000_000;
    const secret = "super-secret-coturn-key";
    const servers = getIceServers(
      {
        TURN_HOST: "turn.example.com",
        TURN_SECRET: secret,
        TURN_TTL_SECONDS: "1800",
      },
      nowMs,
    );

    assert.equal(servers.length, 2);
    const turn = servers[1]!;
    assert.deepEqual(turn.urls, [
      "turn:turn.example.com:3478?transport=udp",
      "turn:turn.example.com:3478?transport=tcp",
      "turns:turn.example.com:5349?transport=tcp",
    ]);

    assert.ok(turn.username);
    assert.ok(turn.credential);

    const [expiryPart, tagPart] = turn.username.split(":");
    assert.equal(Number(expiryPart), Math.floor(nowMs / 1000) + 1800);
    assert.equal(tagPart, "shae");

    const expectedHmac = crypto
      .createHmac("sha1", secret)
      .update(turn.username)
      .digest("base64");
    assert.equal(turn.credential, expectedHmac);
  });

  test("falls back to default TURN TTL when TURN_TTL_SECONDS is invalid", () => {
    const nowMs = 1_700_000_000_000;
    const servers = getIceServers(
      {
        TURN_HOST: "turn.example.com",
        TURN_SECRET: "secret",
        TURN_TTL_SECONDS: "1800abc",
      },
      nowMs,
    );

    const turn = servers[1]!;
    const [expiryPart] = turn.username!.split(":");
    assert.equal(Number(expiryPart), Math.floor(nowMs / 1000) + DEFAULT_TURN_TTL_SECONDS);
  });

  test("includes static dev TURN when TURN_URL, TURN_USER, and TURN_PASS are set", () => {
    const servers = getIceServers({
      TURN_URL: "turn:127.0.0.1:3478",
      TURN_USER: "devuser",
      TURN_PASS: "devpass",
    });

    assert.deepEqual(servers, [
      { urls: DEFAULT_STUN_URL },
      {
        urls: "turn:127.0.0.1:3478",
        username: "devuser",
        credential: "devpass",
      },
    ]);
  });
});

describe("RoomManager", () => {
  test("creates room, allows two peers, and rejects a third peer", () => {
    const manager = new RoomManager<string>();
    const created = manager.createRoom();
    assert.equal(created.ok, true);
    if (!created.ok) return;

    assert.ok(created.roomId.length > 0);
    assert.ok(created.token.length > 0);
    assert.equal(manager.getRoomCount(), 1);

    const join1 = manager.joinRoom(created.roomId, created.token, "peer-a");
    assert.equal(join1.ok, true);
    if (!join1.ok) return;
    assert.equal(join1.peerCount, 1);
    assert.deepEqual(join1.otherPeers, []);

    const join2 = manager.joinRoom(created.roomId, created.token, "peer-b");
    assert.equal(join2.ok, true);
    if (!join2.ok) return;
    assert.equal(join2.peerCount, 2);
    assert.deepEqual(join2.otherPeers, [{ peerId: join1.peerId, meta: "peer-a" }]);

    const join3 = manager.joinRoom(created.roomId, created.token, "peer-c");
    assert.equal(join3.ok, false);
    if (join3.ok) return;
    assert.equal(join3.code, "ROOM_FULL");
  });

  test("rejects invalid token and unknown room", () => {
    const manager = new RoomManager<string>();
    const created = manager.createRoom();
    assert.equal(created.ok, true);
    if (!created.ok) return;

    const wrongToken = manager.joinRoom(created.roomId, "wrong-token", "peer-a");
    assert.equal(wrongToken.ok, false);
    if (!wrongToken.ok) {
      assert.equal(wrongToken.code, "INVALID_TOKEN");
    }

    const missingRoom = manager.joinRoom("non-existent-room", created.token, "peer-a");
    assert.equal(missingRoom.ok, false);
    if (!missingRoom.ok) {
      assert.equal(missingRoom.code, "ROOM_NOT_FOUND");
    }
  });

  test("allows peer to leave and another peer to join", () => {
    const manager = new RoomManager<string>();
    const created = manager.createRoom();
    assert.equal(created.ok, true);
    if (!created.ok) return;

    const join1 = manager.joinRoom(created.roomId, created.token, "socket-1");
    const join2 = manager.joinRoom(created.roomId, created.token, "socket-2");
    assert.ok(join1.ok && join2.ok);
    if (!join1.ok || !join2.ok) return;

    const left = manager.leaveRoom(created.roomId, join1.peerId);
    assert.ok(left);
    assert.deepEqual(left.remainingPeers, [{ peerId: join2.peerId, meta: "socket-2" }]);

    const join3 = manager.joinRoom(created.roomId, created.token, "socket-3");
    assert.equal(join3.ok, true);
    if (join3.ok) {
      assert.equal(join3.peerCount, 2);
      assert.deepEqual(join3.otherPeers, [{ peerId: join2.peerId, meta: "socket-2" }]);
    }
  });

  test("checks token before expiration, keeps occupied expired rooms until sweep, and excludes expired rooms from count", () => {
    let clock = 1_000_000;
    const manager = new RoomManager<string>({
      roomTtlMs: 5_000,
      now: () => clock,
    });

    const roomA = manager.createRoom();
    const roomB = manager.createRoom();
    assert.ok(roomA.ok && roomB.ok);
    if (!roomA.ok || !roomB.ok) return;

    const joinA = manager.joinRoom(roomA.roomId, roomA.token, "peer-a");
    assert.equal(joinA.ok, true);

    clock += 4_999;
    assert.deepEqual(manager.sweepExpired(), []);
    assert.equal(manager.getRoomCount(), 2);

    clock += 1; // exactly at TTL
    assert.equal(manager.getRoomCount(), 0);

    // Unauthenticated caller with bad token gets INVALID_TOKEN, not ROOM_EXPIRED
    const unauthExpired = manager.joinRoom(roomA.roomId, "wrong-token", "intruder");
    assert.equal(unauthExpired.ok, false);
    if (!unauthExpired.ok) {
      assert.equal(unauthExpired.code, "INVALID_TOKEN");
    }

    // Authenticated caller on occupied expired room gets ROOM_EXPIRED without prematurely deleting peer-a
    const authExpiredOccupied = manager.joinRoom(roomA.roomId, roomA.token, "peer-a2");
    assert.equal(authExpiredOccupied.ok, false);
    if (!authExpiredOccupied.ok) {
      assert.equal(authExpiredOccupied.code, "ROOM_EXPIRED");
    }

    // Sweep returns occupied roomA (plus empty roomB) with peer-a intact
    const swept = manager.sweepExpired();
    assert.equal(swept.length, 2);
    const sweptA = swept.find((r) => r.roomId === roomA.roomId);
    assert.ok(sweptA);
    assert.equal(sweptA.peers.length, 1);
    assert.equal(sweptA.peers[0]!.meta, "peer-a");
    assert.equal(manager.getRoomCount(), 0);
  });

  test("enforces maxRooms after sweeping expired rooms", () => {
    let clock = 5_000;
    const manager = new RoomManager<string>({
      roomTtlMs: 1_000,
      maxRooms: 2,
      now: () => clock,
    });

    const r1 = manager.createRoom();
    const r2 = manager.createRoom();
    assert.ok(r1.ok && r2.ok);

    // At cap with active rooms -> rejected
    const r3Rejected = manager.createRoom();
    assert.equal(r3Rejected.ok, false);
    if (!r3Rejected.ok) {
      assert.equal(r3Rejected.code, "ROOM_CAPACITY_REACHED");
    }

    // Advance past TTL -> createRoom sweeps expired rooms and succeeds
    clock += 1_000;
    const r3Allowed = manager.createRoom();
    assert.equal(r3Allowed.ok, true);
  });
});

describe("HTTP & WebSocket Relay Server", () => {
  test("serves /healthz, POST /api/rooms, GET /api/ice, static SPA files, security headers, and 404/405", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "shae-speaks-web-"));
    await fsp.writeFile(path.join(tmpDir, "index.html"), "<html><body>Shae Speaks</body></html>");
    await fsp.writeFile(path.join(tmpDir, "app.js"), "console.log('app');");
    await fsp.writeFile(path.join(tmpDir, "styles.css"), "body { color: #000; }");

    const relay = await createRelayServer({
      port: 0,
      host: "127.0.0.1",
      webDistDir: tmpDir,
      env: {
        TURN_HOST: "turn.example.com",
        TURN_SECRET: "test-secret",
      },
    });

    try {
      const baseUrl = `http://127.0.0.1:${relay.port}`;

      const healthRes = await fetch(`${baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.headers.get("referrer-policy"), "no-referrer");
      assert.equal(healthRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(healthRes.headers.get("x-frame-options"), "DENY");
      assert.match(healthRes.headers.get("content-security-policy") ?? "", /default-src 'self'/);
      assert.equal(healthRes.headers.get("cache-control"), "no-store");
      const healthBody = (await healthRes.json()) as HealthResponse;
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.status, "ok");
      assert.equal(healthBody.activeRooms, 0);

      const createRes = await fetch(`${baseUrl}/api/rooms`, { method: "POST" });
      assert.equal(createRes.status, 201);
      assert.equal(createRes.headers.get("cache-control"), "no-store");
      const roomBody = (await createRes.json()) as CreateRoomResponse;
      assert.ok(roomBody.roomId);
      assert.ok(roomBody.token);
      assert.equal(roomBody.joinPath, `/r/${roomBody.roomId}#t=${roomBody.token}`);
      assert.ok(roomBody.expiresAt > Date.now());

      const iceRes = await fetch(`${baseUrl}/api/ice`);
      assert.equal(iceRes.status, 200);
      assert.equal(iceRes.headers.get("cache-control"), "no-store");
      const iceBody = (await iceRes.json()) as IceConfigResponse;
      assert.equal(iceBody.iceServers.length, 2);
      assert.equal(iceBody.ttlSeconds, DEFAULT_TURN_TTL_SECONDS);

      const indexRes = await fetch(`${baseUrl}/`);
      assert.equal(indexRes.status, 200);
      assert.match(indexRes.headers.get("content-type") ?? "", /text\/html/);
      assert.equal(indexRes.headers.get("x-frame-options"), "DENY");
      assert.equal(await indexRes.text(), "<html><body>Shae Speaks</body></html>");

      const spaRes = await fetch(`${baseUrl}/r/${roomBody.roomId}`);
      assert.equal(spaRes.status, 200);
      assert.equal(await spaRes.text(), "<html><body>Shae Speaks</body></html>");

      const jsRes = await fetch(`${baseUrl}/app.js`);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get("content-type") ?? "", /application\/javascript/);

      const cssRes = await fetch(`${baseUrl}/styles.css`);
      assert.equal(cssRes.status, 200);
      assert.match(cssRes.headers.get("content-type") ?? "", /text\/css/);

      // 404 & 405 checks
      const notFoundRes = await fetch(`${baseUrl}/does-not-exist`);
      assert.equal(notFoundRes.status, 404);

      const healthPostRes = await fetch(`${baseUrl}/healthz`, { method: "POST" });
      assert.equal(healthPostRes.status, 405);

      const roomsGetRes = await fetch(`${baseUrl}/api/rooms`, { method: "GET" });
      assert.equal(roomsGetRes.status, 405);

      const icePostRes = await fetch(`${baseUrl}/api/ice`, { method: "POST" });
      assert.equal(icePostRes.status, 405);

      const staticDeleteRes = await fetch(`${baseUrl}/`, { method: "DELETE" });
      assert.equal(staticDeleteRes.status, 405);
    } finally {
      await relay.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("returns 503 ROOM_CAPACITY_REACHED when maxRooms is reached and rejects invalid WS upgrade paths", async () => {
    const relay = await createRelayServer({
      port: 0,
      host: "127.0.0.1",
      maxRooms: 1,
    });
    const baseUrl = `http://127.0.0.1:${relay.port}`;

    try {
      const firstRes = await fetch(`${baseUrl}/api/rooms`, { method: "POST" });
      assert.equal(firstRes.status, 201);

      const secondRes = await fetch(`${baseUrl}/api/rooms`, { method: "POST" });
      assert.equal(secondRes.status, 503);
      const errBody = (await secondRes.json()) as ApiErrorResponse;
      assert.deepEqual(errBody, {
        ok: false,
        code: "ROOM_CAPACITY_REACHED",
        message: "Server room capacity reached",
      });

      // Invalid WebSocket upgrade path returns HTTP 404 and closes socket
      const badUpgrade = await openSilentWebSocket(relay.port, "/not-ws");
      const responseText = await new Promise<string>((resolve) => {
        const chunks: Buffer[] = [];
        badUpgrade.on("data", (chunk: Buffer) => chunks.push(chunk));
        badUpgrade.once("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
      });
      assert.match(responseText, /^HTTP\/1\.1 404 Not Found/);
    } finally {
      await relay.close();
    }
  });

  test("relays sanitized two-peer signaling flow with glare-free offerer selection", async () => {
    const relay = await createRelayServer({ port: 0, host: "127.0.0.1" });
    const baseUrl = `http://127.0.0.1:${relay.port}`;
    const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;

    try {
      const createRes = await fetch(`${baseUrl}/api/rooms`, { method: "POST" });
      const { roomId, token } = (await createRes.json()) as CreateRoomResponse;

      const peer1 = await SignalClient.connect(wsUrl);
      const peer2 = await SignalClient.connect(wsUrl);

      peer1.sendJson({ type: "room:join", roomId, token });
      const joined1 = await peer1.nextMessage();
      assert.equal(joined1.type, "room:joined");
      if (joined1.type !== "room:joined") return;
      assert.equal(joined1.roomId, roomId);
      assert.equal(joined1.peerCount, 1);
      assert.equal(joined1.shouldOffer, false);

      peer2.sendJson({ type: "room:join", roomId, token });
      const joined2 = await peer2.nextMessage();
      assert.equal(joined2.type, "room:joined");
      if (joined2.type !== "room:joined") return;
      assert.equal(joined2.peerCount, 2);
      assert.equal(joined2.shouldOffer, false);

      const peerJoinedFor1 = await peer1.nextMessage();
      assert.deepEqual(peerJoinedFor1, {
        type: "peer:joined",
        roomId,
        peerId: joined2.peerId,
        shouldOffer: true,
      });

      // Extra unexpected fields on SDP and ICE candidate must be stripped
      peer1.sendJson({
        type: "webrtc:offer",
        sdp: {
          type: "offer",
          sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n",
          injectedField: "should-be-stripped",
        },
      });
      const relayedOffer = await peer2.nextMessage();
      assert.deepEqual(relayedOffer, {
        type: "webrtc:offer",
        from: joined1.peerId,
        sdp: { type: "offer", sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n" },
      });

      peer2.sendJson({
        type: "webrtc:answer",
        sdp: { type: "answer", sdp: "v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\n" },
      });
      const relayedAnswer = await peer1.nextMessage();
      assert.deepEqual(relayedAnswer, {
        type: "webrtc:answer",
        from: joined2.peerId,
        sdp: { type: "answer", sdp: "v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\n" },
      });

      peer1.sendJson({
        type: "ice:candidate",
        candidate: {
          candidate: "candidate:1 1 UDP 2122252543 192.0.2.1 50000 typ host",
          sdpMid: "0",
          sdpMLineIndex: 0,
          usernameFragment: "ufrag1",
          extra: 123,
        },
      });
      const relayedIce = await peer2.nextMessage();
      assert.deepEqual(relayedIce, {
        type: "ice:candidate",
        from: joined1.peerId,
        candidate: {
          candidate: "candidate:1 1 UDP 2122252543 192.0.2.1 50000 typ host",
          sdpMid: "0",
          sdpMLineIndex: 0,
          usernameFragment: "ufrag1",
        },
      });

      await peer2.close();
      const leftMsg = await peer1.nextMessage();
      assert.deepEqual(leftMsg, {
        type: "peer:left",
        roomId,
        peerId: joined2.peerId,
      });

      await peer1.close();
    } finally {
      await relay.close();
    }
  });

  test("handles malformed JSON, binary frames, invalid payloads, state errors, 3rd peer rejection, and oversized payloads", async () => {
    const relay = await createRelayServer({ port: 0, host: "127.0.0.1" });
    const baseUrl = `http://127.0.0.1:${relay.port}`;
    const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;

    try {
      const createRes = await fetch(`${baseUrl}/api/rooms`, { method: "POST" });
      const { roomId, token } = (await createRes.json()) as CreateRoomResponse;

      const peer1 = await SignalClient.connect(wsUrl);
      const peer2 = await SignalClient.connect(wsUrl);
      const peer3 = await SignalClient.connect(wsUrl);

      // NOT_IN_ROOM when signaling before joining
      peer1.sendJson({
        type: "webrtc:offer",
        sdp: { type: "offer", sdp: "v=0" },
      });
      const notInRoomErr = await peer1.nextMessage();
      assert.equal(notInRoomErr.type, "error");
      if (notInRoomErr.type === "error") {
        assert.equal(notInRoomErr.code, "NOT_IN_ROOM");
      }

      // Binary WS frame rejection
      peer1.sendRaw(Buffer.from([0x01, 0x02, 0x03]));
      const binaryErr = await peer1.nextMessage();
      assert.equal(binaryErr.type, "error");
      if (binaryErr.type === "error") {
        assert.equal(binaryErr.code, "INVALID_MESSAGE");
      }

      // Malformed JSON resilience: returns error and keeps socket alive
      peer1.sendRaw("{not-valid-json");
      const jsonErr = await peer1.nextMessage();
      assert.equal(jsonErr.type, "error");
      if (jsonErr.type === "error") {
        assert.equal(jsonErr.code, "INVALID_JSON");
      }

      // Invalid SDP & ICE payloads
      peer1.sendJson({ type: "webrtc:offer", sdp: { type: "answer", sdp: "v=0" } });
      const badOfferErr = await peer1.nextMessage();
      assert.equal(badOfferErr.type, "error");
      if (badOfferErr.type === "error") {
        assert.equal(badOfferErr.code, "INVALID_MESSAGE");
      }

      peer1.sendJson({
        type: "ice:candidate",
        candidate: { candidate: "cand", sdpMLineIndex: -1 },
      });
      const badIceErr = await peer1.nextMessage();
      assert.equal(badIceErr.type, "error");
      if (badIceErr.type === "error") {
        assert.equal(badIceErr.code, "INVALID_MESSAGE");
      }

      peer1.sendJson({
        type: "ice:candidate",
        candidate: { candidate: "cand", usernameFragment: 999 },
      });
      const badUfragErr = await peer1.nextMessage();
      assert.equal(badUfragErr.type, "error");
      if (badUfragErr.type === "error") {
        assert.equal(badUfragErr.code, "INVALID_MESSAGE");
      }

      // Invalid token rejection
      peer3.sendJson({ type: "room:join", roomId, token: "bad-token" });
      const tokenErr = await peer3.nextMessage();
      assert.equal(tokenErr.type, "error");
      if (tokenErr.type === "error") {
        assert.equal(tokenErr.code, "INVALID_TOKEN");
      }

      // Peer 1 & Peer 2 join
      peer1.sendJson({ type: "room:join", roomId, token });
      assert.equal((await peer1.nextMessage()).type, "room:joined");

      // ALREADY_IN_ROOM when joining twice
      peer1.sendJson({ type: "room:join", roomId, token });
      const alreadyInRoomErr = await peer1.nextMessage();
      assert.equal(alreadyInRoomErr.type, "error");
      if (alreadyInRoomErr.type === "error") {
        assert.equal(alreadyInRoomErr.code, "ALREADY_IN_ROOM");
      }

      peer2.sendJson({ type: "room:join", roomId, token });
      assert.equal((await peer2.nextMessage()).type, "room:joined");
      assert.equal((await peer1.nextMessage()).type, "peer:joined");

      // 3rd peer rejected with ROOM_FULL
      peer3.sendJson({ type: "room:join", roomId, token });
      const fullErr = await peer3.nextMessage();
      assert.equal(fullErr.type, "error");
      if (fullErr.type === "error") {
        assert.equal(fullErr.code, "ROOM_FULL");
      }

      // Oversized payload (> 64KB) closes connection with 1009
      const oversizedClose = new Promise<number>((resolve) => {
        peer3.ws.once("close", (code) => resolve(code));
      });
      peer3.sendRaw("x".repeat(70 * 1024));
      const closeCode = await oversizedClose;
      assert.equal(closeCode, 1009);

      await Promise.all([peer1.close(), peer2.close()]);
    } finally {
      await relay.close();
    }
  });

  test("terminates unresponsive clients via heartbeat, sweeps expired rooms, and relay.close() does not deadlock", async () => {
    let clock = 10_000;
    const relay = await createRelayServer({
      port: 0,
      host: "127.0.0.1",
      roomTtlMs: 200,
      heartbeatIntervalMs: 40,
      sweepIntervalMs: 40,
      closeGracePeriodMs: 60,
      now: () => clock,
    });
    const baseUrl = `http://127.0.0.1:${relay.port}`;
    const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;

    const createRes = await fetch(`${baseUrl}/api/rooms`, { method: "POST" });
    const { roomId, token } = (await createRes.json()) as CreateRoomResponse;

    const peer1 = await SignalClient.connect(wsUrl);
    peer1.sendJson({ type: "room:join", roomId, token });
    assert.equal((await peer1.nextMessage()).type, "room:joined");

    const closePromise = new Promise<number>((resolve) => {
      peer1.ws.once("close", (code) => resolve(code));
    });
    clock += 250;

    const expiredMsg = await peer1.nextMessage();
    assert.equal(expiredMsg.type, "error");
    if (expiredMsg.type === "error") {
      assert.equal(expiredMsg.code, "ROOM_EXPIRED");
    }
    const closeCode = await closePromise;
    assert.equal(closeCode, 1000);

    // Verify heartbeat terminates an unresponsive WebSocket client that never sends pong
    const silentSocket = await openSilentWebSocket(relay.port, "/ws");
    await new Promise<void>((resolve) => {
      silentSocket.on("data", () => {
        // Intentionally ignore server ping frames without sending pong
      });
      silentSocket.once("close", () => resolve());
    });

    // Verify relay.close() terminates a newly connected unresponsive client within grace period (no deadlock)
    const hangingSocket = await openSilentWebSocket(relay.port, "/ws");
    hangingSocket.on("data", () => {
      // Intentionally ignore server close frame so closeGracePeriodMs is exercised
    });
    // Wait briefly so upgrade completes and client is registered in wss.clients
    await new Promise((resolve) => setTimeout(resolve, 25));

    const startClose = Date.now();
    await relay.close();
    const elapsedMs = Date.now() - startClose;
    assert.ok(elapsedMs < 1000, `relay.close() took too long: ${elapsedMs}ms`);
    hangingSocket.destroy();
  });

  test("returns 204 for /favicon.ico and cleans up timers when listen fails", async () => {
    const relay1 = await createRelayServer({ port: 0, host: "127.0.0.1" });
    try {
      const favRes = await fetch(`http://127.0.0.1:${relay1.port}/favicon.ico`);
      assert.equal(favRes.status, 204);
      assert.equal(favRes.headers.get("x-content-type-options"), "nosniff");

      await assert.rejects(
        () => createRelayServer({ port: relay1.port, host: "127.0.0.1" }),
        (err: NodeJS.ErrnoException) => err.code === "EADDRINUSE",
      );
    } finally {
      await relay1.close();
    }
  });
});
