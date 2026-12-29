export interface ParsedRoomLink {
  roomId: string;
  token: string;
}

export interface CompatibilityEnv {
  isSecureContext?: boolean;
  protocol?: string;
  hostname?: string;
  hasRTCPeerConnection?: boolean;
  hasMediaDevicesGetUserMedia?: boolean;
  hasWebSocket?: boolean;
  hasMediaStream?: boolean;
}

export interface CompatibilityReport {
  supported: boolean;
  issues: string[];
}

export interface TrackEventLike {
  streams?: ArrayLike<MediaStream> | null;
  track: MediaStreamTrack;
}

const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const ROOM_PATH_PATTERN = /^\/r\/([A-Za-z0-9_-]+)\/?$/;

function pad2(value: number): string {
  return value < 10 ? "0" + String(value) : String(value);
}

function extractParam(rawParams: string, keys: string[]): string {
  const cleaned = rawParams.replace(/^[?#]/, "");
  if (!cleaned) {
    return "";
  }
  const pairs = cleaned.split("&");
  for (let i = 0; i < pairs.length; i += 1) {
    const part = pairs[i];
    if (!part) {
      continue;
    }
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) {
      continue;
    }
    const k = part.slice(0, eqIdx);
    const v = part.slice(eqIdx + 1);
    for (let j = 0; j < keys.length; j += 1) {
      if (k === keys[j] && v.length > 0) {
        try {
          return decodeURIComponent(v).trim();
        } catch (_err) {
          return v.trim();
        }
      }
    }
  }
  return "";
}

/**
 * Parses `/r/<roomId>#t=<token>` (or `#key=` / `#token=` / `?t=`) from a full URL or path.
 */
export function parseRoomFromUrl(urlOrPath: string): ParsedRoomLink | null {
  const trimmed = urlOrPath.trim();
  if (!trimmed) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, "https://shae-speaks.local");
  } catch (_err) {
    return null;
  }

  const pathMatch = ROOM_PATH_PATTERN.exec(parsed.pathname);
  if (!pathMatch || !pathMatch[1]) {
    return null;
  }
  const roomId = pathMatch[1];

  const tokenKeys = ["t", "token", "key"];
  const tokenFromHash = extractParam(parsed.hash, tokenKeys);
  const token = tokenFromHash || extractParam(parsed.search, tokenKeys);
  if (!token) {
    return null;
  }

  return { roomId, token };
}

/**
 * Parses manual join fields, accepting either a full invite URL or a room ID + token pair.
 */
export function parseManualJoin(roomOrUrl: string, tokenInput: string): ParsedRoomLink | null {
  const rawRoom = roomOrUrl.trim();
  const rawToken = tokenInput.trim();
  if (!rawRoom) {
    return null;
  }

  if (rawRoom.indexOf("/r/") !== -1) {
    const fromUrl = parseRoomFromUrl(rawRoom);
    if (fromUrl) {
      return fromUrl;
    }
  }

  if (!ROOM_ID_PATTERN.test(rawRoom) || !rawToken) {
    return null;
  }

  return {
    roomId: rawRoom,
    token: rawToken,
  };
}

/**
 * Formats elapsed call seconds as MM:SS.
 */
export function formatCallTimer(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) {
    return "00:00";
  }
  const whole = Math.floor(totalSeconds);
  const minutes = Math.floor(whole / 60);
  const seconds = whole % 60;
  return pad2(minutes) + ":" + pad2(seconds);
}

function detectBrowserEnv(): Required<CompatibilityEnv> {
  const hasWindow = typeof window !== "undefined";
  const protocol = hasWindow && window.location ? window.location.protocol : "";
  const hostname = hasWindow && window.location ? window.location.hostname : "";
  const secure =
    hasWindow && typeof window.isSecureContext === "boolean"
      ? window.isSecureContext
      : protocol === "https:" || hostname === "localhost" || hostname === "127.0.0.1";

  return {
    isSecureContext: secure,
    protocol,
    hostname,
    hasRTCPeerConnection: typeof RTCPeerConnection === "function",
    hasMediaDevicesGetUserMedia:
      typeof navigator !== "undefined" &&
      Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === "function"),
    hasWebSocket: typeof WebSocket === "function",
    hasMediaStream: typeof MediaStream === "function",
  };
}

/**
 * Checks whether the current browser runtime can participate in a WebRTC audio call.
 */
export function checkCompatibility(env?: CompatibilityEnv): CompatibilityReport {
  const resolved = env
    ? {
        isSecureContext:
          typeof env.isSecureContext === "boolean"
            ? env.isSecureContext
            : env.protocol === "https:" ||
              env.hostname === "localhost" ||
              env.hostname === "127.0.0.1",
        hasRTCPeerConnection: Boolean(env.hasRTCPeerConnection),
        hasMediaDevicesGetUserMedia: Boolean(env.hasMediaDevicesGetUserMedia),
        hasWebSocket: Boolean(env.hasWebSocket),
        hasMediaStream: env.hasMediaStream === undefined ? true : Boolean(env.hasMediaStream),
      }
    : detectBrowserEnv();

  const issues: string[] = [];
  if (!resolved.isSecureContext) {
    issues.push("HTTPS is required for microphone access on Safari and modern browsers.");
  }
  if (!resolved.hasMediaDevicesGetUserMedia) {
    issues.push("Microphone capture (navigator.mediaDevices.getUserMedia) is unavailable.");
  }
  if (!resolved.hasRTCPeerConnection) {
    issues.push("WebRTC (RTCPeerConnection) is unavailable in this browser.");
  }
  if (!resolved.hasWebSocket) {
    issues.push("WebSocket signaling is unavailable in this browser.");
  }
  if (!resolved.hasMediaStream) {
    issues.push("MediaStream constructor is unavailable in this browser.");
  }

  return {
    supported: issues.length === 0,
    issues,
  };
}

/**
 * Safari 12.5.8 / iOS 12.1 may emit `ontrack` with an empty `event.streams` array.
 * Falls back to wrapping `event.track` in a new `MediaStream`.
 */
export function resolveRemoteStream(event: TrackEventLike): MediaStream {
  if (event.streams && event.streams.length > 0 && event.streams[0]) {
    return event.streams[0];
  }
  return new MediaStream([event.track]);
}
