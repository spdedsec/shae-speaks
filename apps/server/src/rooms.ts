import crypto from "node:crypto";
import type { SignalErrorCode } from "../../../packages/shared/src/protocol.js";

export const ROOM_TTL_MS = 60 * 60 * 1000; // 1 hour
export const MAX_PEERS_PER_ROOM = 2;

export interface RoomManagerOptions {
  roomTtlMs?: number;
  maxPeersPerRoom?: number;
  now?: () => number;
}

export interface PeerEntry<TMeta> {
  peerId: string;
  meta: TMeta;
}

interface RoomRecord<TMeta> {
  roomId: string;
  tokenHash: Buffer;
  createdAt: number;
  expiresAt: number;
  peers: Map<string, TMeta>;
}

export interface CreatedRoom {
  roomId: string;
  token: string;
  expiresAt: number;
}

export type JoinRoomResult<TMeta> =
  | {
      ok: true;
      roomId: string;
      peerId: string;
      peerCount: number;
      otherPeers: Array<PeerEntry<TMeta>>;
    }
  | {
      ok: false;
      code: Extract<SignalErrorCode, "ROOM_NOT_FOUND" | "ROOM_EXPIRED" | "INVALID_TOKEN" | "ROOM_FULL">;
      message: string;
    };

export interface LeaveRoomResult<TMeta> {
  roomId: string;
  peerId: string;
  remainingPeers: Array<PeerEntry<TMeta>>;
}

export interface SweptRoom<TMeta> {
  roomId: string;
  peers: Array<PeerEntry<TMeta>>;
}

export function parseRoomTtlMs(raw: string | undefined, fallback = ROOM_TTL_MS): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function hashToken(token: string): Buffer {
  return crypto.createHash("sha256").update(token, "utf8").digest();
}

/**
 * Manages ephemeral two-peer rooms with SHA-256 hashed tokens and TTL expiration.
 */
export class RoomManager<TMeta = undefined> {
  private readonly rooms = new Map<string, RoomRecord<TMeta>>();
  private readonly roomTtlMs: number;
  private readonly maxPeersPerRoom: number;
  private readonly now: () => number;

  constructor(options: RoomManagerOptions = {}) {
    this.roomTtlMs = options.roomTtlMs ?? ROOM_TTL_MS;
    this.maxPeersPerRoom = options.maxPeersPerRoom ?? MAX_PEERS_PER_ROOM;
    this.now = options.now ?? (() => Date.now());
  }

  createRoom(): CreatedRoom {
    const roomId = crypto.randomBytes(9).toString("base64url");
    const token = crypto.randomBytes(24).toString("base64url");
    const createdAt = this.now();
    const expiresAt = createdAt + this.roomTtlMs;

    this.rooms.set(roomId, {
      roomId,
      tokenHash: hashToken(token),
      createdAt,
      expiresAt,
      peers: new Map<string, TMeta>(),
    });

    return { roomId, token, expiresAt };
  }

  joinRoom(roomId: string, token: string, meta: TMeta): JoinRoomResult<TMeta> {
    if (!roomId || !token) {
      return {
        ok: false,
        code: "INVALID_TOKEN",
        message: "Room ID and token are required",
      };
    }

    const room = this.rooms.get(roomId);
    if (!room) {
      return {
        ok: false,
        code: "ROOM_NOT_FOUND",
        message: "Room not found",
      };
    }

    const currentNow = this.now();
    if (this.isExpired(room, currentNow)) {
      this.rooms.delete(roomId);
      return {
        ok: false,
        code: "ROOM_EXPIRED",
        message: "Room has expired",
      };
    }

    const candidateHash = hashToken(token);
    if (!crypto.timingSafeEqual(candidateHash, room.tokenHash)) {
      return {
        ok: false,
        code: "INVALID_TOKEN",
        message: "Invalid room token",
      };
    }

    if (room.peers.size >= this.maxPeersPerRoom) {
      return {
        ok: false,
        code: "ROOM_FULL",
        message: "Room already has the maximum number of peers",
      };
    }

    const otherPeers = this.collectPeers(room);
    const peerId = crypto.randomBytes(8).toString("base64url");
    room.peers.set(peerId, meta);

    return {
      ok: true,
      roomId,
      peerId,
      peerCount: room.peers.size,
      otherPeers,
    };
  }

  leaveRoom(roomId: string, peerId: string): LeaveRoomResult<TMeta> | null {
    const room = this.rooms.get(roomId);
    if (!room || !room.peers.has(peerId)) {
      return null;
    }

    room.peers.delete(peerId);
    return {
      roomId,
      peerId,
      remainingPeers: this.collectPeers(room),
    };
  }

  getOtherPeers(roomId: string, peerId: string): Array<PeerEntry<TMeta>> {
    const room = this.rooms.get(roomId);
    if (!room || this.isExpired(room, this.now())) {
      return [];
    }
    return this.collectPeers(room, peerId);
  }

  getRoomCount(): number {
    return this.rooms.size;
  }

  hasRoom(roomId: string): boolean {
    const room = this.rooms.get(roomId);
    return Boolean(room && !this.isExpired(room, this.now()));
  }

  sweepExpired(): Array<SweptRoom<TMeta>> {
    const currentNow = this.now();
    const swept: Array<SweptRoom<TMeta>> = [];

    for (const [roomId, room] of this.rooms.entries()) {
      if (this.isExpired(room, currentNow)) {
        const peers = this.collectPeers(room);
        this.rooms.delete(roomId);
        swept.push({ roomId, peers });
      }
    }

    return swept;
  }

  private isExpired(room: RoomRecord<TMeta>, currentNow: number): boolean {
    return currentNow >= room.expiresAt;
  }

  private collectPeers(room: RoomRecord<TMeta>, excludePeerId?: string): Array<PeerEntry<TMeta>> {
    const result: Array<PeerEntry<TMeta>> = [];
    for (const [peerId, meta] of room.peers.entries()) {
      if (peerId !== excludePeerId) {
        result.push({ peerId, meta });
      }
    }
    return result;
  }
}
