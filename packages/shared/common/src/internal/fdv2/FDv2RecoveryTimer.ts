import { MAX_TIMER_DELAY_MS, monotonicNow } from '../../utils/time';

export interface FDv2RecoveryTimer {
  readonly promise: Promise<void> | undefined;
  schedule(ttlMs: number): void;
  clear(): void;
  close(): void;
}

export function createFDv2RecoveryTimer(): FDv2RecoveryTimer {
  let handle: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let closed = false;

  function cancel(): void {
    if (handle !== undefined) {
      clearTimeout(handle);
      handle = undefined;
    }
    pending = undefined;
  }

  return {
    get promise(): Promise<void> | undefined {
      return pending;
    },

    // Scheduling replaces any pending deadline. Each schedule creates a new
    // promise, so consumers can detect a replaced timer by identity. Long
    // deadlines re-arm in chunks so the platform timer limit cannot fire them
    // early.
    schedule(ttlMs: number): void {
      if (closed) {
        return;
      }
      cancel();
      const deadline = monotonicNow() + Math.max(ttlMs, 0);
      pending = new Promise<void>((resolve) => {
        const arm = () => {
          const remaining = deadline - monotonicNow();
          if (remaining <= 0) {
            handle = undefined;
            resolve();
            return;
          }
          handle = setTimeout(arm, Math.min(remaining, MAX_TIMER_DELAY_MS));
        };
        arm();
      });
    },

    clear(): void {
      cancel();
    },

    // close() is permanent; a closed timer ignores later schedule calls.
    close(): void {
      closed = true;
      cancel();
    },
  };
}
