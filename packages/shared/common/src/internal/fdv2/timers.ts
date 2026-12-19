import { MAX_TIMER_DELAY_MS } from '../../utils/time';

/** A delay promise that settles as elapsed or cancelled. */
export interface CancelableDelay {
  readonly promise: Promise<'elapsed' | 'cancelled'>;
  cancel(): void;
}

export function createCancelableDelay(delayMs: number): CancelableDelay {
  let handle: ReturnType<typeof setTimeout> | undefined;
  let resolvePromise: ((value: 'elapsed' | 'cancelled') => void) | undefined;
  const cappedDelayMs = Math.min(Math.max(delayMs, 0), MAX_TIMER_DELAY_MS);
  const promise = new Promise<'elapsed' | 'cancelled'>((resolve) => {
    resolvePromise = resolve;
    handle = setTimeout(() => {
      handle = undefined;
      resolve('elapsed');
    }, cappedDelayMs);
  });
  return {
    promise,
    cancel(): void {
      if (handle !== undefined) {
        clearTimeout(handle);
        handle = undefined;
      }
      resolvePromise?.('cancelled');
      resolvePromise = undefined;
    },
  };
}
