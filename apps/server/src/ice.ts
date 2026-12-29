import crypto from "node:crypto";
import type { IceConfigResponse, IceServer } from "../../../packages/shared/src/protocol.js";

export const DEFAULT_STUN_URL = "stun:stun.l.google.com:19302";
export const DEFAULT_TURN_TTL_SECONDS = 3600;

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function parseTurnTtlSeconds(raw: string | undefined): number {
  if (!raw) {
    return DEFAULT_TURN_TTL_SECONDS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_TURN_TTL_SECONDS;
  }
  return parsed;
}

/**
 * Generates Coturn `use-auth-secret` time-limited credentials using HMAC-SHA1.
 */
export function createCoturnCredentials(
  secret: string,
  ttlSeconds: number,
  nowMs = Date.now(),
  userTag = "shae",
): { username: string; credential: string } {
  const expiryUnixSeconds = Math.floor(nowMs / 1000) + ttlSeconds;
  const username = `${expiryUnixSeconds}:${userTag}`;
  const credential = crypto.createHmac("sha1", secret).update(username).digest("base64");
  return { username, credential };
}

/**
 * Builds the ICE server list from environment variables:
 * 1. Google STUN (or `STUN_URL` override)
 * 2. Coturn ephemeral HMAC-SHA1 TURN (`TURN_HOST` + `TURN_SECRET` + optional `TURN_TTL_SECONDS`)
 * 3. Static dev TURN (`TURN_URL` + `TURN_USER` + `TURN_PASS`)
 */
export function getIceServers(
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): IceServer[] {
  const stunUrl = nonEmpty(env.STUN_URL) ?? DEFAULT_STUN_URL;
  const iceServers: IceServer[] = [{ urls: stunUrl }];

  const turnHost = nonEmpty(env.TURN_HOST);
  const turnSecret = nonEmpty(env.TURN_SECRET);
  if (turnHost && turnSecret) {
    const ttlSeconds = parseTurnTtlSeconds(env.TURN_TTL_SECONDS);
    const { username, credential } = createCoturnCredentials(turnSecret, ttlSeconds, nowMs);
    iceServers.push({
      urls: [
        `turn:${turnHost}:3478?transport=udp`,
        `turn:${turnHost}:3478?transport=tcp`,
        `turns:${turnHost}:5349?transport=tcp`,
      ],
      username,
      credential,
    });
  }

  const devTurnUrl = nonEmpty(env.TURN_URL);
  const devTurnUser = nonEmpty(env.TURN_USER);
  const devTurnPass = nonEmpty(env.TURN_PASS);
  if (devTurnUrl && devTurnUser && devTurnPass) {
    iceServers.push({
      urls: devTurnUrl,
      username: devTurnUser,
      credential: devTurnPass,
    });
  }

  return iceServers;
}

export function getIceConfig(
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): IceConfigResponse {
  const iceServers = getIceServers(env, nowMs);
  const hasCoturn = Boolean(nonEmpty(env.TURN_HOST) && nonEmpty(env.TURN_SECRET));
  if (hasCoturn) {
    return {
      iceServers,
      ttlSeconds: parseTurnTtlSeconds(env.TURN_TTL_SECONDS),
    };
  }
  return { iceServers };
}
