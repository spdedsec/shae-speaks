/**
 * Shared REST and WebSocket signaling protocol types for Shae Speaks.
 */

export interface HealthResponse {
  ok: true;
  status: "ok";
  uptimeSeconds: number;
  activeRooms: number;
}

export interface CreateRoomResponse {
  roomId: string;
  token: string;
  joinPath: string;
  expiresAt: number;
}

export interface ApiErrorResponse {
  ok: false;
  code: "ROOM_CAPACITY_REACHED";
  message: string;
}

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface IceConfigResponse {
  iceServers: IceServer[];
  ttlSeconds?: number;
}

export interface SessionDescriptionPayload {
  type: "offer" | "answer";
  sdp: string;
}

export interface IceCandidatePayload {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export type ClientSignalMessage =
  | {
      type: "room:join";
      roomId: string;
      token: string;
    }
  | {
      type: "webrtc:offer";
      sdp: SessionDescriptionPayload;
    }
  | {
      type: "webrtc:answer";
      sdp: SessionDescriptionPayload;
    }
  | {
      type: "ice:candidate";
      candidate: IceCandidatePayload;
    };

export type SignalErrorCode =
  | "INVALID_JSON"
  | "INVALID_MESSAGE"
  | "NOT_IN_ROOM"
  | "ALREADY_IN_ROOM"
  | "ROOM_NOT_FOUND"
  | "INVALID_TOKEN"
  | "ROOM_FULL"
  | "ROOM_EXPIRED";

export type ServerSignalMessage =
  | {
      type: "room:joined";
      roomId: string;
      peerId: string;
      peerCount: number;
      shouldOffer: false;
    }
  | {
      type: "peer:joined";
      roomId: string;
      peerId: string;
      shouldOffer: true;
    }
  | {
      type: "webrtc:offer";
      from: string;
      sdp: SessionDescriptionPayload;
    }
  | {
      type: "webrtc:answer";
      from: string;
      sdp: SessionDescriptionPayload;
    }
  | {
      type: "ice:candidate";
      from: string;
      candidate: IceCandidatePayload;
    }
  | {
      type: "peer:left";
      roomId: string;
      peerId: string;
    }
  | {
      type: "error";
      code: SignalErrorCode;
      message: string;
    };
