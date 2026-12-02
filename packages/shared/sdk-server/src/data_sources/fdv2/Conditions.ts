import type { internal } from '@launchdarkly/js-sdk-common';

type FDv2SourceResult = internal.FDv2SourceResult;

export const CONDITION_CHECK_INTERVAL_MS = 10 * 1000;
export const INIT_FALLBACK_TIMEOUT_MS = 10 * 1000;
export const FALLBACK_TIMEOUT_MS = 2 * 60 * 1000;
export const RECOVERY_TIMEOUT_MS = 5 * 60 * 1000;

export interface ConditionTracker {
  inform(result: FDv2SourceResult, nowMs: number): void;
  shouldFallback(nowMs: number, initialized: boolean, eligibleCount: number): boolean;
  shouldRecover(nowMs: number, hasMorePreferredEligible: boolean): boolean;
}

export interface ConditionConfig {
  initFallbackTimeoutMs?: number;
  fallbackTimeoutMs?: number;
  recoveryTimeoutMs?: number;
}

export function createConditionTracker(
  startedAtMs: number,
  config: ConditionConfig = {},
): ConditionTracker {
  const initFallbackTimeoutMs = config.initFallbackTimeoutMs ?? INIT_FALLBACK_TIMEOUT_MS;
  const fallbackTimeoutMs = config.fallbackTimeoutMs ?? FALLBACK_TIMEOUT_MS;
  const recoveryTimeoutMs = config.recoveryTimeoutMs ?? RECOVERY_TIMEOUT_MS;
  let interruptedSinceMs: number | undefined;
  let validSinceMs: number | undefined;

  return {
    inform(result: FDv2SourceResult, nowMs: number): void {
      if (result.type === 'status' && result.state === 'interrupted') {
        interruptedSinceMs ??= nowMs;
        validSinceMs = undefined;
        return;
      }
      if (result.type === 'changeSet' || (result.type === 'status' && result.state === 'valid')) {
        interruptedSinceMs = undefined;
        validSinceMs ??= nowMs;
      }
    },

    shouldFallback(nowMs: number, initialized: boolean, eligibleCount: number): boolean {
      if (eligibleCount <= 1) {
        return false;
      }
      const initializationTimedOut = !initialized && nowMs - startedAtMs >= initFallbackTimeoutMs;
      const interruptionTimedOut =
        interruptedSinceMs !== undefined && nowMs - interruptedSinceMs >= fallbackTimeoutMs;
      return initializationTimedOut || interruptionTimedOut;
    },

    shouldRecover(nowMs: number, hasMorePreferredEligible: boolean): boolean {
      return (
        hasMorePreferredEligible &&
        validSinceMs !== undefined &&
        nowMs - validSinceMs >= recoveryTimeoutMs
      );
    },
  };
}

export interface CancelableDelay {
  readonly promise: Promise<'elapsed' | 'cancelled'>;
  cancel(): void;
}

export function createCancelableDelay(delayMs: number): CancelableDelay {
  let handle: ReturnType<typeof setTimeout> | undefined;
  let resolvePromise: ((value: 'elapsed' | 'cancelled') => void) | undefined;
  const promise = new Promise<'elapsed' | 'cancelled'>((resolve) => {
    resolvePromise = resolve;
    handle = setTimeout(() => {
      handle = undefined;
      resolve('elapsed');
    }, delayMs);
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
