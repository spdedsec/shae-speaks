// Runtime secrets configured via `wrangler secret put` (optional in local/test runs).
interface Env {
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  TURN_URL?: string;
  TURN_USER?: string;
  TURN_PASS?: string;
}
