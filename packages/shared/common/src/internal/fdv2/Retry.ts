export const PARK_INITIAL_DELAY_MS = 5 * 60 * 1000;
export const PARK_MAX_DELAY_MS = 60 * 60 * 1000;
export const FAILOVER_BASE_DELAY_MS = 1000;
export { MAX_SERVER_DIRECTED_DELAY_MS } from './serverDirectedDelay';

// Jitter only shortens a delay, so a delay never exceeds its configured
// bound. Randomized wake times also spread simultaneous retries.
function jittered(durationMs: number, random: () => number): number {
  return durationMs - Math.floor((random() * durationMs) / 2);
}

export function parkDelayMs(parkCount: number, random: () => number = Math.random): number {
  if (!Number.isSafeInteger(parkCount) || parkCount < 1) {
    throw new Error('parkCount must be at least 1');
  }
  let target = PARK_INITIAL_DELAY_MS;
  for (let attempt = 1; attempt < parkCount && target < PARK_MAX_DELAY_MS; attempt += 1) {
    target = Math.min(target * 2, PARK_MAX_DELAY_MS);
  }
  return jittered(target, random);
}

export function failoverDelayMs(random: () => number = Math.random): number {
  return jittered(FAILOVER_BASE_DELAY_MS, random);
}
