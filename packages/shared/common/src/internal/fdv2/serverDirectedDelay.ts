/** Maximum server-directed retry delay, one hour. */
export const MAX_SERVER_DIRECTED_DELAY_MS = 60 * 60 * 1000;

type HeaderReader = { get(name: string): string | null };
type HeaderRecord = Record<string, string | undefined>;

function headerValue(
  headers: HeaderReader | HeaderRecord | undefined,
  name: string,
): string | undefined {
  try {
    if (!headers) {
      return undefined;
    }
    const get = (headers as HeaderReader).get;
    if (typeof get === 'function') {
      return get.call(headers, name) ?? undefined;
    }
    const record = headers as HeaderRecord;
    const key = Object.keys(record).find((candidate) => candidate.toLowerCase() === name);
    return key === undefined ? undefined : record[key];
  } catch {
    return undefined;
  }
}

/**
 * Reads an HTTP Retry-After header as milliseconds, capped at one hour.
 * Supports delay-seconds and HTTP-date values.
 */
export function readServerDirectedDelayMs(
  headers: HeaderReader | HeaderRecord | undefined,
  now: () => number = Date.now,
): number | undefined {
  let raw: string | undefined;
  try {
    raw = headerValue(headers, 'retry-after')?.trim();
  } catch {
    return undefined;
  }
  if (!raw) {
    return undefined;
  }
  if (/^\d+$/.test(raw)) {
    return Math.min(Number(raw) * 1000, MAX_SERVER_DIRECTED_DELAY_MS);
  }
  const dateMs = /[a-z]/i.test(raw) ? Date.parse(raw) : Number.NaN;
  if (Number.isNaN(dateMs)) {
    return undefined;
  }
  return Math.min(Math.max(dateMs - now(), 0), MAX_SERVER_DIRECTED_DELAY_MS);
}
