import type { IceConfigResponse, IceServer } from "../../../packages/shared/src/protocol.ts";

const DEFAULT_STUN_URL = "stun:stun.cloudflare.com:3478";
const DEFAULT_TURN_TTL_SECONDS = 3600;

export async function resolveIceConfig(env: Env): Promise<IceConfigResponse> {
  const stunUrl = env.STUN_URL?.trim() || DEFAULT_STUN_URL;

  if (env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN) {
    try {
      const response = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ttl: DEFAULT_TURN_TTL_SECONDS }),
          signal: AbortSignal.timeout(5000),
        },
      );

      if (response.ok) {
        const data = (await response.json()) as { iceServers?: IceServer[] };
        if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
          return {
            iceServers: data.iceServers,
            ttlSeconds: DEFAULT_TURN_TTL_SECONDS,
          };
        }
      } else {
        console.error(
          JSON.stringify({
            message: "Cloudflare TURN API returned non-OK status",
            status: response.status,
          }),
        );
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "Failed to fetch Cloudflare TURN credentials",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  const iceServers: IceServer[] = [{ urls: stunUrl }];

  if (env.TURN_URL && env.TURN_USER && env.TURN_PASS) {
    iceServers.push({
      urls: env.TURN_URL,
      username: env.TURN_USER,
      credential: env.TURN_PASS,
    });
  }

  return { iceServers };
}
