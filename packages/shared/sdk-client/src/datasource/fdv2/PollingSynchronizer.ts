import { createAfterConsecutiveSuccesses, LDLogger } from '@launchdarkly/js-sdk-common';

import { createAsyncQueue } from './AsyncQueue';
import { FDv2Requestor } from './FDv2Requestor';
import { FDv2SourceResult, shutdown } from './FDv2SourceResult';
import { poll } from './PollingBase';
import { MAX_SERVER_DIRECTED_DELAY_MS } from './serverDirectedDelay';
import { Synchronizer } from './Synchronizer';

/**
 * Creates a continuous polling synchronizer that polls for FDv2 data and
 * yields results through `next()`.
 *
 * The first poll starts immediately. Each new poll starts only after the
 * previous poll finishes. This keeps requests sequential.
 *
 * The synchronizer parks after an unexpected or terminal result. A parked
 * synchronizer stops scheduling new polls.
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
  const resetPolicy = createAfterConsecutiveSuccesses(2);
  let resetEmitted = false;
  let shutdownResolve: ((result: FDv2SourceResult) => void) | undefined;
  const shutdownPromise = new Promise<FDv2SourceResult>((resolve) => {
    shutdownResolve = resolve;
  });
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function withRetryReset(result: FDv2SourceResult): FDv2SourceResult {
    const healthy = result.type === 'changeSet' || result.state === 'valid';
    if (!healthy) {
      resetPolicy.noteFailure();
      resetEmitted = false;
      return result;
    }

    resetPolicy.noteHealthy();
    const retryReset = result.retryReset || (resetPolicy.isSatisfied() && !resetEmitted);
    if (retryReset) {
      resetEmitted = true;
    }
    return { ...result, retryReset };
  }

  function scheduleNextPoll(startTime: number, serverDirectedDelay?: number): void {
    if (stopped) {
      return;
    }
    const elapsed = Date.now() - startTime;
    const cadenceDelay = Math.min(Math.max(pollIntervalMs - elapsed, 0), pollIntervalMs);
    const directedDelay =
      serverDirectedDelay === undefined
        ? 0
        : Math.min(serverDirectedDelay, MAX_SERVER_DIRECTED_DELAY_MS);
    const sleepFor = Math.max(cadenceDelay, directedDelay);
    // The timer callback enters the same sequential polling loop.
    // eslint-disable-next-line @typescript-eslint/no-use-before-define
    timeoutHandle = setTimeout(doPoll, sleepFor);
  }

  async function doPoll(): Promise<void> {
    if (stopped) {
      return;
    }
    const startTime = Date.now();
    try {
      const result = withRetryReset(await poll(requestor, selectorGetter(), logger));
      if (stopped) {
        return;
      }

      const shouldPark =
        result.type === 'status' &&
        (result.state === 'terminal_error' ||
          result.state === 'shutdown' ||
          result.failureClass === 'unexpected');
      if (shouldPark) {
        stopped = true;
        shutdownResolve?.(result);
        shutdownResolve = undefined;
        return;
      }

      resultQueue.put(result);
      scheduleNextPoll(
        startTime,
        result.type === 'status' ? result.serverDirectedDelay : undefined,
      );
    } catch (err) {
      logger?.debug(`Polling error: ${err}`);
      scheduleNextPoll(startTime);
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
