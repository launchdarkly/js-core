export const MAX_SERVER_DIRECTED_DELAY_MS = 60 * 60 * 1000;

export function readServerDirectedDelayMs(
  headers: { get(name: string): string | null },
  now: () => number = Date.now,
): number | undefined {
  const raw = headers.get('retry-after')?.trim();
  if (!raw) {
    return undefined;
  }

  if (/^\d+$/.test(raw)) {
    return Math.min(Number(raw) * 1000, MAX_SERVER_DIRECTED_DELAY_MS);
  }

  // Every RFC 7231 HTTP-date contains letters, while Node's lenient parser
  // accepts bare numeric strings such as "-1" or "1.5".
  const dateMs = /[a-z]/i.test(raw) ? Date.parse(raw) : Number.NaN;
  if (Number.isNaN(dateMs)) {
    return undefined;
  }
  return Math.min(Math.max(dateMs - now(), 0), MAX_SERVER_DIRECTED_DELAY_MS);
}
