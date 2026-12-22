import { LDLogger } from '../../api/logging/LDLogger';
import { FailureKind } from '../../errors';
import { MAX_SERVER_DIRECTED_DELAY_MS } from '../../internal/fdv2/serverDirectedDelay';
import { jitterAmountMs } from '../../utils/jitter';
import { createAfterConsecutiveSuccesses, createAfterHealthyFor, ResetPolicy } from './ResetPolicy';

// The delay bounds of the extended regime, in milliseconds. A component enters
// the extended regime after an unexpected failure and leaves it when its reset
// policy is satisfied.
const EXTENDED_INITIAL_DELAY_MS = 5 * 60 * 1000;
const EXTENDED_CEILING_MS = 60 * 60 * 1000;

// The bounds, reset window, and default initial delay of streaming's normal regime.
const STREAMING_NORMAL_CEILING_MS = 30 * 1000;

/** Healthy streaming time, in milliseconds, that satisfies the reset policy. */
export const STREAMING_RESET_INTERVAL_MS = 60 * 1000;
const DEFAULT_STREAMING_INITIAL_DELAY_MS = 1000;

// Polling's reset condition and default cadence.
const POLLING_RESET_SUCCESSES = 2;
const DEFAULT_POLL_INTERVAL_MS = 30 * 1000;

function positiveFiniteOrDefault(
  value: number,
  defaultValueMs: number,
  name: string,
  logger?: LDLogger,
): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  logger?.warn(
    `${name} must be a positive, finite number of milliseconds; using the default of ${defaultValueMs}`,
  );
  return defaultValueMs;
}

/**
 * Configuration for a {@link RetryState}.
 *
 * Values are trusted, not validated: each delay bound must be a positive,
 * finite number of milliseconds, and the operating cadence a non-negative,
 * finite one. The factories ({@link forStreaming}, {@link forPolling}) are the
 * validated entry points for anything user-configurable; a caller constructing
 * directly is expected to supply known-good values.
 */
export interface RetryStateConfig {
  /** The delay before the first retry in the normal regime, in milliseconds. */
  normalInitialDelayMs: number;

  /** The longest normal-regime delay, in milliseconds. */
  normalCeilingMs: number;

  /** The delay before the first retry in the extended regime, in milliseconds. */
  extendedInitialDelayMs: number;

  /**
   * The longest extended-regime delay, in milliseconds; never less than the
   * extended initial delay.
   */
  extendedCeilingMs: number;

  /** Decides when the retry state resets. */
  resetPolicy: ResetPolicy;

  /**
   * The wait between healthy operations, in milliseconds. No wait is ever
   * shorter than this. Zero (the default) for a component that operates
   * continuously.
   */
  operatingCadenceMs?: number;

  /** The random source used for jitter. */
  random?: () => number;
}

/**
 * Tracks how long a data source, or another long-running component, should
 * wait before its next attempt.
 *
 * Recording a failure advances the state and decides the next wait, which
 * {@link RetryState.nextDelay} reports: the delay doubles with each
 * consecutive failure, from the current regime's initial delay up to its
 * ceiling, less a random jitter of up to half of it, and never less than the
 * operating cadence. An unexpected failure moves the state to the extended
 * regime, which raises both bounds; a normal failure that follows cannot lower
 * them. The bounds stay raised until the reset policy is satisfied. A
 * server-directed retry time overlays only the next failure delay and leaves the retry sequence unchanged.
 *
 * Recording a success sets the next wait back to the operating cadence, even
 * while the retry state is raised, because a backoff wait applies to a retry
 * and not to every operation.
 *
 * A retry state never starts timers, performs I/O, or logs; callers schedule
 * the waits it computes. Use one instance per component; instances are never
 * shared between components.
 */
export interface RetryState {
  /**
   * Restores the initial state: no failures, normal bounds, no healthy
   * progress, and no pending one-shot server-directed delay. A persistent
   * server-directed base is retained.
   */
  reset(): void;

  /**
   * The wait, in milliseconds, before the next operation, as the last
   * recorded outcome decided it. Reading it has no side effects.
   */
  readonly nextDelay: number;

  /**
   * Reports whether the current healthy streak meets the reset policy's
   * condition. It stays true until a failure or a healthy-interval restart
   * clears the streak. Reading it has no side effects.
   */
  readonly resetSatisfied: boolean;

  /**
   * Records a failed attempt and decides the wait before the next one.
   *
   * The state advances before the wait is computed, so {@link RetryState.nextDelay}
   * always reflects the failure just recorded. Callers should read it in the
   * same turn, before any other outcome is recorded.
   */
  recordFailure(kind: FailureKind): void;

  /**
   * Records a successful operation and resets the retry state if that is now
   * enough to satisfy the reset policy.
   */
  recordSuccess(): void;

  /**
   * Restarts the healthy interval the reset policy measures, without recording
   * a failure. A reset that is already due is applied before the interval is
   * restarted. The next success begins a new interval, so healthy time already
   * elapsed does not satisfy the reset condition. It is optional. An
   * implementation without it treats a restart as a no-op.
   */
  restartHealthyInterval?(): void;

  /**
   * Applies a server-directed retry time to the next recorded failure.
   *
   * The next failure uses the greater of this value and the operating cadence,
   * without jitter or a regime ceiling. Applying the value does not change
   * attempts, failure classification, regime bounds, or reset progress. The
   * value clears once a failure consumes it. Non-finite or negative values are
   * ignored; callers validate and cap accepted values at their point of entry.
   */
  applyServerDirectedRetry(delayMs: number): void;

  /**
   * Sets a persistent server-directed base delay for later failures.
   *
   * Later failures compute their backoff from this base instead of the normal
   * initial delay. The delay still uses the active regime ceiling, jitter, and
   * the operating cadence floor. A new base restarts the attempt sequence, so
   * the next failure uses the base itself. The value stays in effect across
   * resets until it is replaced. Setting the base does not change failure
   * classification or regime bounds. Non-finite or negative values are ignored;
   * callers validate and cap accepted values at their point of entry.
   *
   * @returns Whether the value was accepted.
   */
  setServerDirectedBase(delayMs: number): boolean;
}

/**
 * Builds a retry state from explicit bounds. See {@link RetryStateConfig} for
 * the contract on the values.
 */
export function createRetryState(config: RetryStateConfig): RetryState {
  const normalInitialDelayMs = config.normalInitialDelayMs;
  const normalCeilingMs = config.normalCeilingMs;
  const extendedInitialDelayMs = config.extendedInitialDelayMs;
  const extendedCeilingMs = config.extendedCeilingMs;
  const operatingCadenceMs = config.operatingCadenceMs ?? 0;
  const { resetPolicy } = config;
  const random = config.random ?? Math.random;

  let attempts = 0;
  let extended = false;
  let minDelayMs = normalInitialDelayMs;
  let maxDelayMs = normalCeilingMs;
  let pendingServerDirectedDelayMs: number | undefined;
  let serverDirectedBaseMs: number | undefined;
  // Before any outcome is recorded, the next wait is the ordinary interval.
  let nextDelayMs = operatingCadenceMs;

  function resetIfDue(): void {
    if (!resetPolicy.isSatisfied()) {
      return;
    }
    attempts = 0;
    extended = false;
    minDelayMs = normalInitialDelayMs;
    maxDelayMs = normalCeilingMs;
  }

  return {
    reset(): void {
      attempts = 0;
      extended = false;
      minDelayMs = normalInitialDelayMs;
      maxDelayMs = normalCeilingMs;
      pendingServerDirectedDelayMs = undefined;
      resetPolicy.noteFailure();
      nextDelayMs = operatingCadenceMs;
    },

    get nextDelay(): number {
      return nextDelayMs;
    },

    get resetSatisfied(): boolean {
      return resetPolicy.isSatisfied();
    },

    recordFailure(kind: FailureKind): void {
      // A due reset applies before the failure advances the retry sequence.
      resetIfDue();
      resetPolicy.noteFailure();

      if (kind === 'unexpected' && !extended) {
        extended = true;
        minDelayMs = extendedInitialDelayMs;
        maxDelayMs = Math.max(extendedCeilingMs, extendedInitialDelayMs);
        attempts = 1;
      } else {
        attempts += 1;
      }

      const directedDelayMs = pendingServerDirectedDelayMs;
      pendingServerDirectedDelayMs = undefined;

      const exponent = attempts - 1;
      const base = serverDirectedBaseMs ?? minDelayMs;
      const ceiling =
        serverDirectedBaseMs === undefined ? maxDelayMs : MAX_SERVER_DIRECTED_DELAY_MS;
      let target = 0;
      if (base > 0) {
        // Compare before multiplying so an overflowing exponent selects the ceiling.
        target = base >= ceiling / 2 ** exponent ? ceiling : base * 2 ** exponent;
      }
      nextDelayMs = Math.max(target - jitterAmountMs(target, random), operatingCadenceMs);

      if (directedDelayMs !== undefined) {
        nextDelayMs = Math.max(directedDelayMs, operatingCadenceMs);
      }
    },

    recordSuccess(): void {
      resetPolicy.noteHealthy();
      resetIfDue();
      // A backoff wait applies to a retry, not to every operation.
      nextDelayMs = operatingCadenceMs;
    },

    restartHealthyInterval(): void {
      resetIfDue();
      resetPolicy.restartHealthyInterval?.();
    },

    applyServerDirectedRetry(delayMs: number): void {
      if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0) {
        return;
      }
      pendingServerDirectedDelayMs = delayMs;
    },

    setServerDirectedBase(delayMs: number): boolean {
      if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0) {
        return false;
      }
      serverDirectedBaseMs = Math.min(delayMs, MAX_SERVER_DIRECTED_DELAY_MS);
      return true;
    },
  };
}

/**
 * Builds the retry state for a streaming data source: no wait during healthy
 * operation, a normal regime running from the configured initial delay up to
 * a 30 second ceiling, an extended regime of 5 minutes up to 1 hour, and a
 * reset once a connection has been healthy for 60 seconds.
 *
 * The initial delay is validated here; the documented default of 1 second
 * stands in for anything that is not a positive, finite number. A configured
 * delay above the normal ceiling is clamped to it, while the extended regime
 * never starts below the configured delay.
 */
export function forStreaming(initialReconnectDelayMs: number, logger?: LDLogger): RetryState {
  const validated = positiveFiniteOrDefault(
    initialReconnectDelayMs,
    DEFAULT_STREAMING_INITIAL_DELAY_MS,
    'initialReconnectDelayMs',
    logger,
  );
  return createRetryState({
    normalInitialDelayMs: validated,
    normalCeilingMs: STREAMING_NORMAL_CEILING_MS,
    extendedInitialDelayMs: Math.max(EXTENDED_INITIAL_DELAY_MS, validated),
    extendedCeilingMs: EXTENDED_CEILING_MS,
    resetPolicy: createAfterHealthyFor(STREAMING_RESET_INTERVAL_MS),
    operatingCadenceMs: 0,
  });
}

/**
 * Builds the retry state for a polling data source: the poll interval is the
 * operating cadence, so no wait is ever shorter than it; in the normal regime
 * both bounds are the interval itself, so a normal failure simply polls again
 * on schedule; the extended regime runs from 5 minutes (or the interval, if
 * longer) up to 1 hour (or the interval, if longer); and the state resets
 * after two successful polls in a row.
 *
 * The poll interval is validated here; the documented default of 30 seconds
 * stands in for anything that is not a positive, finite number.
 */
export function forPolling(pollIntervalMs: number, logger?: LDLogger): RetryState {
  const validated = positiveFiniteOrDefault(
    pollIntervalMs,
    DEFAULT_POLL_INTERVAL_MS,
    'pollIntervalMs',
    logger,
  );
  return createRetryState({
    normalInitialDelayMs: validated,
    normalCeilingMs: validated,
    extendedInitialDelayMs: Math.max(EXTENDED_INITIAL_DELAY_MS, validated),
    extendedCeilingMs: EXTENDED_CEILING_MS,
    resetPolicy: createAfterConsecutiveSuccesses(POLLING_RESET_SUCCESSES),
    operatingCadenceMs: validated,
  });
}
