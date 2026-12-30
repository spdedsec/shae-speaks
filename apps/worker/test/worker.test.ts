import { describe, expect, it } from "vitest";
import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm } from "cloudflare:test";
import type {
  CreateRoomResponse,
  IceConfigResponse,
  ServerSignalMessage,
} from "../../../packages/shared/src/protocol.ts";

function openWebSocketClient(ws: WebSocket) {
  ws.accept();
  const queue: ServerSignalMessage[] = [];
  let waiter: ((msg: ServerSignalMessage) => void) | null = null;
  let closed = false;

  ws.addEventListener("message", (event) => {
    const parsed = JSON.parse(String(event.data)) as ServerSignalMessage;
    if (waiter) {
      const fn = waiter;
      waiter = null;
      fn(parsed);
    } else {
      queue.push(parsed);
    }
  });

  ws.addEventListener("close", () => {
    closed = true;
  });

  return {
    ws,
    isClosed: () => closed,
    sendJson: (payload: unknown) => {
      ws.send(JSON.stringify(payload));
    },
    nextMessage: (): Promise<ServerSignalMessage> => {
      if (queue.length > 0) {
        return Promise.resolve(queue.shift()!);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiter = null;
          reject(new Error("Timed out waiting for WebSocket message"));
        }, 3000);
        waiter = (msg) => {
          clearTimeout(timer);
          resolve(msg);
        };
      });
    },
  };
}

describe("Shae Speaks Cloudflare Worker", () => {
  it("serves /healthz, /favicon.ico, /api/ice, static assets, SPA fallback, and security headers", async () => {
    const healthRes = await exports.default.fetch("https://example.com/healthz");
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("cache-control")).toBe("no-store");
    expect(healthRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(healthRes.headers.get("x-frame-options")).toBe("DENY");
    expect(healthRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(healthRes.headers.get("content-security-policy")).toContain("default-src 'self'");
    const healthJson = (await healthRes.json()) as { ok: boolean; runtime: string };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.runtime).toBe("cloudflare-workers");

    const favRes = await exports.default.fetch("https://example.com/favicon.ico");
    expect(favRes.status).toBe(204);

    const iceRes = await exports.default.fetch("https://example.com/api/ice");
    expect(iceRes.status).toBe(200);
    const iceJson = (await iceRes.json()) as IceConfigResponse;
    expect(iceJson.iceServers[0].urls).toBe("stun:stun.cloudflare.com:3478");

    const homeRes = await exports.default.fetch("https://example.com/");
    expect(homeRes.status).toBe(200);
    expect(await homeRes.text()).toContain("SHAE SPEAKS");

    const inviteRes = await exports.default.fetch("https://example.com/r/AbCdEf123456");
    expect(inviteRes.status).toBe(200);
    expect(inviteRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await inviteRes.text()).toContain("SHAE SPEAKS");

    const appJsRes = await exports.default.fetch("https://example.com/app.js");
    expect(appJsRes.status).toBe(200);
    expect(await appJsRes.text()).toContain("execCommand");

    const methodRes = await exports.default.fetch("https://example.com/api/rooms", { method: "GET" });
    expect(methodRes.status).toBe(405);

    const notFoundRes = await exports.default.fetch("https://example.com/does-not-exist");
    expect(notFoundRes.status).toBe(404);
  });

  it("rejects /ws upgrades without a valid roomId query parameter", async () => {
    const res = await exports.default.fetch("https://example.com/ws", {
      headers: { Upgrade: "websocket" },
    });
    expect(res.status).toBe(400);
  });

  it("relays glare-free signaling inside VoiceRoom DO and enforces token, 2-peer cap, and payload sanitization", async () => {
    const createRes = await exports.default.fetch("https://example.com/api/rooms", { method: "POST" });
    expect(createRes.status).toBe(201);
    const { roomId, token, joinPath } = (await createRes.json()) as CreateRoomResponse;
    expect(joinPath).toBe(`/r/${roomId}#t=${token}`);

    const wsUrl = `https://example.com/ws?roomId=${encodeURIComponent(roomId)}`;
    const r1 = await exports.default.fetch(wsUrl, { headers: { Upgrade: "websocket" } });
    expect(r1.status).toBe(101);
    const peer1 = openWebSocketClient(r1.webSocket!);

    // Invalid token rejected
    peer1.sendJson({ type: "room:join", roomId, token: "wrong-token" });
    const badTok = await peer1.nextMessage();
    expect(badTok).toMatchObject({ type: "error", code: "INVALID_TOKEN" });

    // Peer 1 joins
    peer1.sendJson({ type: "room:join", roomId, token });
    const j1 = await peer1.nextMessage();
    expect(j1).toMatchObject({ type: "room:joined", roomId, peerCount: 1, shouldOffer: false });

    // Double join rejected
    peer1.sendJson({ type: "room:join", roomId, token });
    const dup = await peer1.nextMessage();
    expect(dup).toMatchObject({ type: "error", code: "ALREADY_IN_ROOM" });

    // Peer 2 joins -> Peer 1 gets peer:joined
    const r2 = await exports.default.fetch(wsUrl, { headers: { Upgrade: "websocket" } });
    expect(r2.status).toBe(101);
    const peer2 = openWebSocketClient(r2.webSocket!);
    peer2.sendJson({ type: "room:join", roomId, token });

    const j2 = await peer2.nextMessage();
    expect(j2).toMatchObject({ type: "room:joined", roomId, peerCount: 2, shouldOffer: false });
    const pj = await peer1.nextMessage();
    expect(pj).toMatchObject({ type: "peer:joined", roomId, shouldOffer: true });

    // 3rd peer rejected
    const r3 = await exports.default.fetch(wsUrl, { headers: { Upgrade: "websocket" } });
    expect(r3.status).toBe(101);
    const peer3 = openWebSocketClient(r3.webSocket!);
    peer3.sendJson({ type: "room:join", roomId, token });
    const fullErr = await peer3.nextMessage();
    expect(fullErr).toMatchObject({ type: "error", code: "ROOM_FULL" });
    peer3.ws.close(1000, "done");

    // Sanitized offer, answer, and ICE candidate relay
    peer1.sendJson({
      type: "webrtc:offer",
      sdp: { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n", extraEvil: "strip-me" },
    });
    const offerMsg = await peer2.nextMessage();
    expect(offerMsg.type).toBe("webrtc:offer");
    if (offerMsg.type === "webrtc:offer") {
      expect("extraEvil" in offerMsg.sdp).toBe(false);
    }

    peer2.sendJson({
      type: "webrtc:answer",
      sdp: { type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n" },
    });
    const answerMsg = await peer1.nextMessage();
    expect(answerMsg.type).toBe("webrtc:answer");

    peer1.sendJson({
      type: "ice:candidate",
      candidate: { candidate: "candidate:1 1 UDP 123 127.0.0.1 5000 typ host", sdpMLineIndex: 0 },
    });
    const iceMsg = await peer2.nextMessage();
    expect(iceMsg.type).toBe("ice:candidate");

    // Disconnect notifies remaining peer
    peer2.ws.close(1000, "bye");
    const leftMsg = await peer1.nextMessage();
    expect(leftMsg).toMatchObject({ type: "peer:left", roomId });
    peer1.ws.close(1000, "bye");
  });

  it("expires rooms via Durable Object alarm", async () => {
    const createRes = await exports.default.fetch("https://example.com/api/rooms", { method: "POST" });
    const { roomId, token } = (await createRes.json()) as CreateRoomResponse;

    const wsUrl = `https://example.com/ws?roomId=${encodeURIComponent(roomId)}`;
    const r1 = await exports.default.fetch(wsUrl, { headers: { Upgrade: "websocket" } });
    const peer1 = openWebSocketClient(r1.webSocket!);
    peer1.sendJson({ type: "room:join", roomId, token });
    expect((await peer1.nextMessage()).type).toBe("room:joined");

    const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    const expired = await peer1.nextMessage();
    expect(expired).toMatchObject({ type: "error", code: "ROOM_EXPIRED" });

    // New join after alarm should report ROOM_NOT_FOUND since storage was cleared
    const r2 = await exports.default.fetch(wsUrl, { headers: { Upgrade: "websocket" } });
    const peer2 = openWebSocketClient(r2.webSocket!);
    peer2.sendJson({ type: "room:join", roomId, token });
    expect(await peer2.nextMessage()).toMatchObject({ type: "error", code: "ROOM_NOT_FOUND" });
    peer2.ws.close(1000, "done");
  });
});
