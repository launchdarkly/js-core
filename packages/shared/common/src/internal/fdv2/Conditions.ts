import type { FDv2SourceResult } from './FDv2SourceResult';

/** Interval between condition checks while a synchronizer runs. */
export const CONDITION_CHECK_INTERVAL_MS = 10 * 1000;
/** Default timeout for fallback while initialization is incomplete. */
export const INIT_FALLBACK_TIMEOUT_MS = 10 * 1000;
/** Default timeout for fallback after a synchronizer is interrupted. */
export const FALLBACK_TIMEOUT_MS = 2 * 60 * 1000;
/** Default timeout for recovery to a more-preferred synchronizer. */
export const RECOVERY_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Tracks health and elapsed time for fallback and recovery conditions.
 *
 * The caller supplies monotonic timestamps. The tracker does not own timers
 * or schedule checks.
 */
export interface ConditionTracker {
  /**
   * Records a synchronizer result.
   *
   * An interrupted status starts the interruption duration. A change set or
   * valid status clears it and starts the valid duration when needed. A
   * goodbye ends the valid duration without starting an interruption.
   */
  inform(result: FDv2SourceResult, nowMs: number): void;

  /**
   * Reports whether the fallback condition is satisfied.
   *
   * Fallback is satisfied when initialization times out or an interruption
   * lasts for the configured fallback timeout. At least two eligible sources
   * are required.
   */
  shouldFallback(nowMs: number, initialized: boolean, eligibleCount: number): boolean;

  /**
   * Reports whether the recovery condition is satisfied.
   *
   * Recovery requires a more-preferred eligible source and the configured
   * recovery duration. The duration starts from the first valid result, or
   * from tracker creation when valid-based recovery is disabled.
   */
  shouldRecover(nowMs: number, hasMorePreferredEligible: boolean): boolean;
}

/** Configuration for condition timeouts and recovery start behavior. */
export interface ConditionConfig {
  /** Initialization fallback timeout. Use `false` to disable it. */
  initFallbackTimeoutMs?: number | false;
  /** Fallback timeout after an interrupted status. */
  fallbackTimeoutMs?: number;
  /** Recovery timeout before returning to a more-preferred source. */
  recoveryTimeoutMs?: number;
  /** Start recovery from the first valid result instead of tracker creation. */
  recoveryRequiresValid?: boolean;
}

/**
 * Creates a tracker for fallback and recovery conditions.
 *
 * `startedAtMs` starts the initialization and source-lifetime durations.
 * Callers pass monotonic timestamps to `inform`, `shouldFallback`, and
 * `shouldRecover`, so wall-clock changes do not affect condition timing.
 */
export function createConditionTracker(
  startedAtMs: number,
  config: ConditionConfig = {},
): ConditionTracker {
  const initFallbackTimeoutMs =
    config.initFallbackTimeoutMs === false
      ? undefined
      : (config.initFallbackTimeoutMs ?? INIT_FALLBACK_TIMEOUT_MS);
  const fallbackTimeoutMs = config.fallbackTimeoutMs ?? FALLBACK_TIMEOUT_MS;
  const recoveryTimeoutMs = config.recoveryTimeoutMs ?? RECOVERY_TIMEOUT_MS;
  const recoveryRequiresValid = config.recoveryRequiresValid ?? true;
  let interruptedSinceMs: number | undefined;
  let validSinceMs: number | undefined;

  return {
    inform(result: FDv2SourceResult, nowMs: number): void {
      if (result.type === 'status' && result.state === 'goodbye') {
        // A disconnect ends the healthy interval. Recovery needs a new
        // uninterrupted valid interval after the source reconnects.
        validSinceMs = undefined;
        return;
      }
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
      const initializationTimedOut =
        initFallbackTimeoutMs !== undefined &&
        !initialized &&
        nowMs - startedAtMs >= initFallbackTimeoutMs;
      const interruptionTimedOut =
        interruptedSinceMs !== undefined && nowMs - interruptedSinceMs >= fallbackTimeoutMs;
      return initializationTimedOut || interruptionTimedOut;
    },

    shouldRecover(nowMs: number, hasMorePreferredEligible: boolean): boolean {
      const recoveryStartedMs = recoveryRequiresValid ? validSinceMs : startedAtMs;
      return (
        hasMorePreferredEligible &&
        recoveryStartedMs !== undefined &&
        nowMs - recoveryStartedMs >= recoveryTimeoutMs
      );
    },
  };
}

/** A delay promise that settles as elapsed or cancelled. */
export interface CancelableDelay {
  readonly promise: Promise<'elapsed' | 'cancelled'>;
  /** Settles the delay as cancelled and clears its timer. */
  cancel(): void;
}

/**
 * Creates a cancelable delay.
 *
 * The promise resolves with `elapsed` after the delay or `cancelled` when
 * `cancel` is called first. Cancel clears the timer so it cannot keep the
 * runtime alive.
 */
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
