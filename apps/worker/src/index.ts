import type { CreateRoomResponse } from "../../../packages/shared/src/protocol.ts";
import { resolveIceConfig } from "./ice.ts";
import { VoiceRoom } from "./room.ts";
import {
  ROOM_ID_PATTERN,
  ROOM_PAGE_PATTERN,
  buildSecurityHeaders,
  jsonResponse,
  randomId,
  sha256Hex,
  textResponse,
  withSecurityHeaders,
} from "./security.ts";

export { VoiceRoom };

const DEFAULT_ROOM_TTL_MS = 1000 * 60 * 60 * 2;

function parseRoomTtlMs(raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw.trim())) {
    return DEFAULT_ROOM_TTL_MS;
  }
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_ROOM_TTL_MS;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    try {
      if (pathname === "/healthz") {
        if (method !== "GET" && method !== "HEAD") {
          return textResponse("Method Not Allowed", 405);
        }
        return jsonResponse({
          ok: true,
          status: "ok",
          runtime: "cloudflare-workers",
        });
      }

      if (pathname === "/api/rooms") {
        if (method !== "POST") {
          return textResponse("Method Not Allowed", 405);
        }
        const roomId = randomId(12);
        const token = randomId(32);
        const tokenHash = await sha256Hex(token);
        const expiresAt = Date.now() + parseRoomTtlMs(env.ROOM_TTL_MS);

        const id = env.ROOMS.idFromName(roomId);
        const stub = env.ROOMS.get(id);
        await stub.initRoom({ roomId, tokenHash, expiresAt });

        const body: CreateRoomResponse = {
          roomId,
          token,
          joinPath: `/r/${roomId}#t=${token}`,
          expiresAt,
        };
        return jsonResponse(body, 201);
      }

      if (pathname === "/api/ice") {
        if (method !== "GET") {
          return textResponse("Method Not Allowed", 405);
        }
        const iceConfig = await resolveIceConfig(env);
        return jsonResponse(iceConfig, 200);
      }

      if (pathname === "/ws") {
        if (method !== "GET") {
          return textResponse("Method Not Allowed", 405);
        }
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          return textResponse("Expected WebSocket upgrade", 426);
        }
        const roomId = url.searchParams.get("roomId") ?? "";
        if (!ROOM_ID_PATTERN.test(roomId)) {
          return textResponse("Invalid or missing roomId query parameter", 400);
        }
        const id = env.ROOMS.idFromName(roomId);
        const stub = env.ROOMS.get(id);
        return stub.fetch(request);
      }

      if (method !== "GET" && method !== "HEAD") {
        return textResponse("Method Not Allowed", 405);
      }

      if (pathname === "/favicon.ico") {
        return new Response(null, {
          status: 204,
          headers: buildSecurityHeaders(false),
        });
      }

      if (pathname === "/app.js" || pathname === "/styles.css") {
        const assetRes = await env.ASSETS.fetch(request);
        return withSecurityHeaders(assetRes, false);
      }

      if (pathname === "/" || ROOM_PAGE_PATTERN.test(pathname)) {
        const indexUrl = new URL("/", request.url);
        const indexReq = new Request(indexUrl.toString(), {
          method,
          headers: request.headers,
        });
        const assetRes = await env.ASSETS.fetch(indexReq);
        return withSecurityHeaders(assetRes, false);
      }

      return textResponse("Not Found", 404);
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "Unhandled Worker error",
          pathname,
          method,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return jsonResponse({ ok: false, message: "Internal Server Error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
