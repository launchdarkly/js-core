/** Returns a jitter value drawn uniformly from `[0, half the delay]`. */
export function jitterAmountMs(durationMs: number, random: () => number = Math.random): number {
  return (random() * durationMs) / 2;
}

/** Subtracts integer jitter from a delay, so the result never exceeds it. */
export function jitteredDelayMs(durationMs: number, random: () => number = Math.random): number {
  return durationMs - Math.floor(jitterAmountMs(durationMs, random));
}
