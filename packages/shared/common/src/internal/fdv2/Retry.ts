import { jitteredDelayMs } from '../../utils/jitter';

export const PARK_INITIAL_DELAY_MS = 5 * 60 * 1000;
export const PARK_MAX_DELAY_MS = 60 * 60 * 1000;
export const FAILOVER_BASE_DELAY_MS = 1000;

export function parkDelayMs(
  parkCount: number,
  random: () => number = Math.random,
  initialDelayMs: number = PARK_INITIAL_DELAY_MS,
): number {
  if (!Number.isSafeInteger(parkCount) || parkCount < 1) {
    throw new Error('parkCount must be at least 1');
  }
  let target = initialDelayMs;
  for (let attempt = 1; attempt < parkCount && target < PARK_MAX_DELAY_MS; attempt += 1) {
    target = Math.min(target * 2, PARK_MAX_DELAY_MS);
  }
  return jitteredDelayMs(target, random);
}

export function failoverDelayMs(random: () => number = Math.random): number {
  return jitteredDelayMs(FAILOVER_BASE_DELAY_MS, random);
}
