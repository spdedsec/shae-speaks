import { DurableObject } from "cloudflare:workers";
import type { ServerSignalMessage } from "../../../packages/shared/src/protocol.ts";
import {
  MAX_WS_PAYLOAD_BYTES,
  parseClientSignalMessage,
  randomId,
  verifyTokenHash,
} from "./security.ts";

interface StoredRoom {
  roomId: string;
  tokenHash: string;
  expiresAt: number;
}

interface PeerAttachment {
  peerId: string | null;
  joined: boolean;
}

const ROOM_STORAGE_KEY = "room";

function sendSignal(ws: WebSocket, payload: ServerSignalMessage): void {
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Socket already closed or closing.
  }
}

export class VoiceRoom extends DurableObject<Env> {
  async initRoom(room: StoredRoom): Promise<void> {
    await this.ctx.storage.put(ROOM_STORAGE_KEY, room);
    await this.ctx.storage.setAlarm(room.expiresAt);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    const initialAttachment: PeerAttachment = { peerId: null, joined: false };
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(initialAttachment);

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  private getJoinedSockets(): Array<{ ws: WebSocket; peerId: string }> {
    const joined: Array<{ ws: WebSocket; peerId: string }> = [];
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as PeerAttachment | null;
      if (attachment && attachment.joined && attachment.peerId) {
        joined.push({ ws: socket, peerId: attachment.peerId });
      }
    }
    return joined;
  }

  private async closeRoomExpired(): Promise<void> {
    for (const socket of this.ctx.getWebSockets()) {
      sendSignal(socket, {
        type: "error",
        code: "ROOM_EXPIRED",
        message: "Room has expired.",
      });
      try {
        socket.close(1000, "Room expired");
      } catch {
        // Ignore already-closed sockets.
      }
    }
    await this.ctx.storage.deleteAll();
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") {
      sendSignal(ws, {
        type: "error",
        code: "INVALID_MESSAGE",
        message: "Binary WebSocket frames are not supported.",
      });
      return;
    }

    if (new TextEncoder().encode(message).byteLength > MAX_WS_PAYLOAD_BYTES) {
      sendSignal(ws, {
        type: "error",
        code: "INVALID_MESSAGE",
        message: "Signaling payload exceeds maximum size.",
      });
      return;
    }

    const parsed = parseClientSignalMessage(message);
    if (!parsed.ok) {
      sendSignal(ws, {
        type: "error",
        code: parsed.code,
        message: parsed.message,
      });
      return;
    }

    const attachment = (ws.deserializeAttachment() as PeerAttachment | null) ?? {
      peerId: null,
      joined: false,
    };

    const msg = parsed.message;

    if (msg.type === "room:join") {
      if (attachment.joined) {
        sendSignal(ws, {
          type: "error",
          code: "ALREADY_IN_ROOM",
          message: "Peer is already in a room.",
        });
        return;
      }

      const room = await this.ctx.storage.get<StoredRoom>(ROOM_STORAGE_KEY);
      if (!room || room.roomId !== msg.roomId) {
        sendSignal(ws, {
          type: "error",
          code: "ROOM_NOT_FOUND",
          message: "Room not found or expired.",
        });
        return;
      }

      // Verify token via SHA-256 + timingSafeEqual before checking expiry so
      // invalid callers cannot probe whether an expired roomId previously existed.
      const tokenValid = await verifyTokenHash(msg.token, room.tokenHash);
      if (!tokenValid) {
        sendSignal(ws, {
          type: "error",
          code: "INVALID_TOKEN",
          message: "Invalid room link.",
        });
        return;
      }

      if (Date.now() > room.expiresAt) {
        await this.closeRoomExpired();
        return;
      }

      const existingPeers = this.getJoinedSockets();
      if (existingPeers.length >= 2) {
        sendSignal(ws, {
          type: "error",
          code: "ROOM_FULL",
          message: "Room is full (2 people max).",
        });
        return;
      }

      const peerId = randomId(12);
      const nextAttachment: PeerAttachment = { peerId, joined: true };
      ws.serializeAttachment(nextAttachment);

      const peerCount = existingPeers.length + 1;
      sendSignal(ws, {
        type: "room:joined",
        roomId: room.roomId,
        peerId,
        peerCount,
        shouldOffer: false,
      });

      for (const existing of existingPeers) {
        sendSignal(existing.ws, {
          type: "peer:joined",
          roomId: room.roomId,
          peerId,
          shouldOffer: true,
        });
      }
      return;
    }

    if (!attachment.joined || !attachment.peerId) {
      sendSignal(ws, {
        type: "error",
        code: "NOT_IN_ROOM",
        message: "Join a room before sending signaling messages.",
      });
      return;
    }

    const room = await this.ctx.storage.get<StoredRoom>(ROOM_STORAGE_KEY);
    if (!room) {
      sendSignal(ws, {
        type: "error",
        code: "ROOM_EXPIRED",
        message: "Room not found or expired.",
      });
      return;
    }

    if (Date.now() > room.expiresAt) {
      await this.closeRoomExpired();
      return;
    }

    const peers = this.getJoinedSockets();
    for (const peer of peers) {
      if (peer.peerId === attachment.peerId) {
        continue;
      }
      if (msg.type === "webrtc:offer") {
        sendSignal(peer.ws, {
          type: "webrtc:offer",
          from: attachment.peerId,
          sdp: msg.sdp,
        });
      } else if (msg.type === "webrtc:answer") {
        sendSignal(peer.ws, {
          type: "webrtc:answer",
          from: attachment.peerId,
          sdp: msg.sdp,
        });
      } else if (msg.type === "ice:candidate") {
        sendSignal(peer.ws, {
          type: "ice:candidate",
          from: attachment.peerId,
          candidate: msg.candidate,
        });
      }
    }
  }

  private async handleLeave(ws: WebSocket): Promise<void> {
    const attachment = ws.deserializeAttachment() as PeerAttachment | null;
    if (!attachment || !attachment.joined || !attachment.peerId) {
      return;
    }

    const leftPeerId = attachment.peerId;
    ws.serializeAttachment({ peerId: null, joined: false } satisfies PeerAttachment);

    const room = await this.ctx.storage.get<StoredRoom>(ROOM_STORAGE_KEY);
    if (!room) {
      return;
    }

    for (const peer of this.getJoinedSockets()) {
      if (peer.peerId !== leftPeerId) {
        sendSignal(peer.ws, {
          type: "peer:left",
          roomId: room.roomId,
          peerId: leftPeerId,
        });
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    await this.handleLeave(ws);
    try {
      if (code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015) {
        ws.close(code, reason);
      } else {
        ws.close(1000, "Normal closure");
      }
    } catch {
      // Ignore already-closed sockets.
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.handleLeave(ws);
  }

  async alarm(): Promise<void> {
    await this.closeRoomExpired();
  }
}
