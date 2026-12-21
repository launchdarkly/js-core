import {
  createAfterConsecutiveSuccesses,
  createRetryState,
  internal,
  LDLogger,
  MAX_TIMER_DELAY_MS,
} from '@launchdarkly/js-sdk-common';

import { FDv2Requestor } from './FDv2Requestor';
import { poll } from './PollingBase';

const { createAsyncQueue, shutdown } = internal;
type FDv2SourceResult = internal.FDv2SourceResult;
type Synchronizer = internal.Synchronizer;

/**
 * Creates a continuous polling synchronizer that polls for FDv2 data and
 * yields results through `next()`.
 *
 * The first poll starts immediately. Each new poll starts only after the
 * previous poll finishes. This keeps requests sequential.
 *
 * The synchronizer stops after a shutdown result or an unexpected failure.
 * It does not schedule new polls after that result.
 *
 * The synchronizer sets `retryReset` after two consecutive healthy results.
 * It emits the reset signal only once, until the next failure.
 *
 * `close()` stops polling. The next `next()` call returns a shutdown result.
 *
 * @internal
 */
export function createPollingSynchronizer(
  requestor: FDv2Requestor,
  logger: LDLogger | undefined,
  selectorGetter: () => string | undefined,
  pollIntervalMs: number,
): Synchronizer {
  const resultQueue = createAsyncQueue<FDv2SourceResult>();
  const retryState = createRetryState({
    normalInitialDelayMs: 1000,
    normalCeilingMs: 30 * 1000,
    extendedInitialDelayMs: 5 * 60 * 1000,
    extendedCeilingMs: 60 * 60 * 1000,
    resetPolicy: createAfterConsecutiveSuccesses(2),
    operatingCadenceMs: pollIntervalMs,
  });
  let resetEmitted = false;
  let shutdownResolve: ((result: FDv2SourceResult) => void) | undefined;
  const shutdownPromise = new Promise<FDv2SourceResult>((resolve) => {
    shutdownResolve = resolve;
  });
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function recordOutcome(result: FDv2SourceResult): void {
    if (result.type === 'changeSet' || result.state === 'valid') {
      retryState.recordSuccess();
      return;
    }
    if (result.state === 'goodbye') {
      retryState.restartHealthyInterval?.();
      return;
    }
    if (result.serverDirectedDelay !== undefined) {
      retryState.applyServerDirectedRetry(result.serverDirectedDelay);
    }
    retryState.recordFailure(result.failureClass ?? 'normal');
  }

  function withRetryReset(result: FDv2SourceResult): FDv2SourceResult {
    const healthy = result.type === 'changeSet' || result.state === 'valid';
    if (!healthy) {
      resetEmitted = false;
      return result;
    }

    const retryReset = result.retryReset || (retryState.resetSatisfied && !resetEmitted);
    if (retryReset) {
      resetEmitted = true;
    }
    return { ...result, retryReset };
  }

  function scheduleNextPoll(startTime: number, failed: boolean): void {
    if (stopped) {
      return;
    }
    const elapsed = Date.now() - startTime;
    const cadenceDelay = Math.min(Math.max(pollIntervalMs - elapsed, 0), pollIntervalMs);
    const sleepFor = failed ? retryState.nextDelay : cadenceDelay;
    // The timer callback enters the same sequential polling loop.
    // eslint-disable-next-line @typescript-eslint/no-use-before-define
    timeoutHandle = setTimeout(doPoll, Math.min(sleepFor, MAX_TIMER_DELAY_MS));
  }

  async function doPoll(): Promise<void> {
    if (stopped) {
      return;
    }
    const startTime = Date.now();
    try {
      const result = await poll(requestor, selectorGetter(), logger);
      if (stopped) {
        return;
      }
      recordOutcome(result);

      const shouldPark =
        result.type === 'status' &&
        (result.state === 'shutdown' || result.failureClass === 'unexpected');
      if (shouldPark) {
        stopped = true;
        shutdownResolve?.(result);
        shutdownResolve = undefined;
        return;
      }

      resultQueue.put(withRetryReset(result));
      const failed =
        result.type === 'status' && (result.state === 'interrupted' || result.state === 'shutdown');
      scheduleNextPoll(startTime, failed);
    } catch (err) {
      logger?.debug(`Polling error: ${err}`);
      retryState.recordFailure('normal');
      scheduleNextPoll(startTime, true);
    }
  }

  doPoll();

  return {
    next(): Promise<FDv2SourceResult> {
      return Promise.race([shutdownPromise, resultQueue.take()]);
    },

    close(): void {
      stopped = true;
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
      shutdownResolve?.(shutdown());
      shutdownResolve = undefined;
    },
  };
}
