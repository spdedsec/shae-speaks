import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { WebSocket } from "ws";
import type {
  CreateRoomResponse,
  HealthResponse,
  IceConfigResponse,
  ServerSignalMessage,
} from "../../../packages/shared/src/protocol.js";
import { createRelayServer } from "../src/app.js";
import { DEFAULT_STUN_URL, DEFAULT_TURN_TTL_SECONDS, getIceServers } from "../src/ice.js";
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

  sendRaw(payload: string): void {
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

describe("getIceServers", () => {
  test("returns Google STUN by default", () => {
    const servers = getIceServers({});
    assert.deepEqual(servers, [{ urls: DEFAULT_STUN_URL }]);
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
        TURN_TTL_SECONDS: "-10",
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

  test("expires rooms after TTL and sweeps them", () => {
    let clock = 1_000_000;
    const manager = new RoomManager<string>({
      roomTtlMs: 5_000,
      now: () => clock,
    });

    const roomA = manager.createRoom();
    const roomB = manager.createRoom();
    const joinA = manager.joinRoom(roomA.roomId, roomA.token, "peer-a");
    assert.equal(joinA.ok, true);

    clock += 4_999;
    assert.deepEqual(manager.sweepExpired(), []);
    assert.equal(manager.getRoomCount(), 2);

    clock += 1; // exactly at TTL
    const expiredJoin = manager.joinRoom(roomB.roomId, roomB.token, "peer-b");
    assert.equal(expiredJoin.ok, false);
    if (!expiredJoin.ok) {
      assert.equal(expiredJoin.code, "ROOM_EXPIRED");
    }

    const swept = manager.sweepExpired();
    assert.equal(swept.length, 1);
    assert.equal(swept[0]!.roomId, roomA.roomId);
    assert.equal(swept[0]!.peers.length, 1);
    assert.equal(manager.getRoomCount(), 0);
  });
});

describe("HTTP & WebSocket Relay Server", () => {
  test("serves /healthz, POST /api/rooms, GET /api/ice, and static SPA files with security headers", async () => {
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
    } finally {
      await relay.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("relays full two-peer signaling flow with glare-free offerer selection", async () => {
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

      peer1.sendJson({
        type: "webrtc:offer",
        sdp: { type: "offer", sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n" },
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

  test("handles malformed JSON, invalid tokens, 3rd peer rejection, and oversized payloads", async () => {
    const relay = await createRelayServer({ port: 0, host: "127.0.0.1" });
    const baseUrl = `http://127.0.0.1:${relay.port}`;
    const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;

    try {
      const createRes = await fetch(`${baseUrl}/api/rooms`, { method: "POST" });
      const { roomId, token } = (await createRes.json()) as CreateRoomResponse;

      const peer1 = await SignalClient.connect(wsUrl);
      const peer2 = await SignalClient.connect(wsUrl);
      const peer3 = await SignalClient.connect(wsUrl);

      // Malformed JSON resilience: returns error and keeps socket alive
      peer1.sendRaw("{not-valid-json");
      const jsonErr = await peer1.nextMessage();
      assert.equal(jsonErr.type, "error");
      if (jsonErr.type === "error") {
        assert.equal(jsonErr.code, "INVALID_JSON");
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

  test("terminates unresponsive clients via WebSocket heartbeat and sweeps expired rooms", async () => {
    let clock = 10_000;
    const relay = await createRelayServer({
      port: 0,
      host: "127.0.0.1",
      roomTtlMs: 200,
      heartbeatIntervalMs: 40,
      sweepIntervalMs: 40,
      now: () => clock,
    });
    const baseUrl = `http://127.0.0.1:${relay.port}`;
    const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;

    try {
      const createRes = await fetch(`${baseUrl}/api/rooms`, { method: "POST" });
      const { roomId, token } = (await createRes.json()) as CreateRoomResponse;

      // Connect a peer that suppresses pong replies by overriding ping handler?
      // Note: ws automatically replies to pings at protocol level unless disabled;
      // verify live client stays connected across heartbeats, and room sweep closes expired rooms.
      const peer1 = await SignalClient.connect(wsUrl);
      peer1.sendJson({ type: "room:join", roomId, token });
      assert.equal((await peer1.nextMessage()).type, "room:joined");

      // Advance clock past room TTL and verify sweep notifies and closes socket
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
      const silentSocket = net.connect(relay.port, "127.0.0.1");
      await new Promise<void>((resolve, reject) => {
        silentSocket.once("error", reject);
        silentSocket.once("connect", () => {
          const wsKey = crypto.randomBytes(16).toString("base64");
          silentSocket.write(
            [
              "GET /ws HTTP/1.1",
              `Host: 127.0.0.1:${relay.port}`,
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

      await new Promise<void>((resolve) => {
        silentSocket.on("data", () => {
          // Intentionally ignore server ping frames without sending pong
        });
        silentSocket.once("close", () => resolve());
      });
    } finally {
      await relay.close();
    }
  });
});
