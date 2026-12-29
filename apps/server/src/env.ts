const DIGITS_ONLY = /^\d+$/;

/**
 * Strictly parses a positive base-10 integer string, returning `fallback` on invalid input.
 */
export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!DIGITS_ONLY.test(trimmed)) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Strictly parses a TCP port number (0–65535), returning `fallback` on invalid input.
 */
export function parsePort(raw: string | undefined, fallback = 3000): number {
  if (!raw) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!DIGITS_ONLY.test(trimmed)) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : fallback;
}
