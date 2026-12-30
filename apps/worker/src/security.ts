import type {
  ClientSignalMessage,
  IceCandidatePayload,
  SessionDescriptionPayload,
} from "../../../packages/shared/src/protocol.ts";

const ALPHANUMERIC_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export const MAX_WS_PAYLOAD_BYTES = 64 * 1024;
export const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
export const ROOM_PAGE_PATTERN = /^\/r\/[A-Za-z0-9_-]+$/;

const CSP_VALUE =
  "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws: wss:; media-src 'self' blob: mediastream:; frame-ancestors 'none'";

export function buildSecurityHeaders(isApi: boolean): Headers {
  const headers = new Headers();
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Content-Security-Policy", CSP_VALUE);
  if (isApi) {
    headers.set("Cache-Control", "no-store");
  }
  return headers;
}

export function withSecurityHeaders(response: Response, isApi: boolean): Response {
  const headers = new Headers(response.headers);
  const security = buildSecurityHeaders(isApi);
  security.forEach((value, key) => {
    headers.set(key, value);
  });
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function jsonResponse(body: unknown, status = 200): Response {
  const headers = buildSecurityHeaders(true);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers });
}

export function textResponse(body: string, status: number): Response {
  const headers = buildSecurityHeaders(false);
  headers.set("Content-Type", "text/plain; charset=utf-8");
  return new Response(body, { status, headers });
}

export function randomId(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += ALPHANUMERIC_CHARS[bytes[i] % ALPHANUMERIC_CHARS.length];
  }
  return out;
}

export async function sha256Bytes(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await sha256Bytes(value);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function verifyTokenHash(providedToken: string, expectedHashHex: string): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/i.test(expectedHashHex)) {
    return false;
  }
  const providedDigest = await sha256Bytes(providedToken);
  const expectedBytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    expectedBytes[i] = Number.parseInt(expectedHashHex.slice(i * 2, i * 2 + 2), 16);
  }
  return crypto.subtle.timingSafeEqual(providedDigest, expectedBytes.buffer);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeSdpPayload(value: unknown): SessionDescriptionPayload | null {
  if (!isPlainObject(value)) {
    return null;
  }
  if ((value.type !== "offer" && value.type !== "answer") || typeof value.sdp !== "string" || !value.sdp) {
    return null;
  }
  return {
    type: value.type,
    sdp: value.sdp,
  };
}

function sanitizeIceCandidatePayload(value: unknown): IceCandidatePayload | null {
  if (!isPlainObject(value) || typeof value.candidate !== "string") {
    return null;
  }

  const sanitized: IceCandidatePayload = {
    candidate: value.candidate,
  };

  if (value.sdpMid !== undefined) {
    if (value.sdpMid !== null && typeof value.sdpMid !== "string") {
      return null;
    }
    sanitized.sdpMid = value.sdpMid;
  }

  if (value.sdpMLineIndex !== undefined) {
    if (
      value.sdpMLineIndex !== null &&
      (typeof value.sdpMLineIndex !== "number" ||
        !Number.isInteger(value.sdpMLineIndex) ||
        value.sdpMLineIndex < 0)
    ) {
      return null;
    }
    sanitized.sdpMLineIndex = value.sdpMLineIndex;
  }

  if (value.usernameFragment !== undefined) {
    if (value.usernameFragment !== null && typeof value.usernameFragment !== "string") {
      return null;
    }
    sanitized.usernameFragment = value.usernameFragment;
  }

  return sanitized;
}

export function parseClientSignalMessage(
  raw: string,
): { ok: true; message: ClientSignalMessage } | { ok: false; code: "INVALID_JSON" | "INVALID_MESSAGE"; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      code: "INVALID_JSON",
      message: "Signaling payload must be valid JSON.",
    };
  }

  if (!isPlainObject(parsed) || typeof parsed.type !== "string") {
    return {
      ok: false,
      code: "INVALID_MESSAGE",
      message: "Signaling message must include a string type.",
    };
  }

  if (parsed.type === "room:join") {
    if (typeof parsed.roomId !== "string" || typeof parsed.token !== "string" || !parsed.roomId || !parsed.token) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "room:join requires non-empty roomId and token strings.",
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
  }

  if (parsed.type === "webrtc:offer" || parsed.type === "webrtc:answer") {
    const sdp = sanitizeSdpPayload(parsed.sdp);
    if (!sdp || (parsed.type === "webrtc:offer" && sdp.type !== "offer") || (parsed.type === "webrtc:answer" && sdp.type !== "answer")) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: `${parsed.type} requires a valid matching SDP payload.`,
      };
    }
    return {
      ok: true,
      message: {
        type: parsed.type,
        sdp,
      },
    };
  }

  if (parsed.type === "ice:candidate") {
    const candidate = sanitizeIceCandidatePayload(parsed.candidate);
    if (!candidate) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "ice:candidate requires a valid candidate payload.",
      };
    }
    return {
      ok: true,
      message: {
        type: "ice:candidate",
        candidate,
      },
    };
  }

  return {
    ok: false,
    code: "INVALID_MESSAGE",
    message: `Unsupported signaling message type: ${parsed.type}`,
  };
}
