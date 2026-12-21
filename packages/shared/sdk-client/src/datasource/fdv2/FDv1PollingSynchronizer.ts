import {
  classifyHttpStatus,
  classifyTransportFailure,
  createAfterConsecutiveSuccesses,
  createRetryState,
  httpErrorMessage,
  HttpErrorResponse,
  internal,
  LDLogger,
  MAX_TIMER_DELAY_MS,
  readServerDirectedDelayMs,
} from '@launchdarkly/js-sdk-common';

import { Flags } from '../../types';
import { LDRequestError, Requestor } from '../Requestor';

const {
  changeSet,
  createAsyncQueue,
  errorInfoFromHttpError,
  errorInfoFromInvalidData,
  errorInfoFromNetworkError,
  interrupted,
  NO_FALLBACK,
  shutdown,
} = internal;
type FDv2SourceResult = internal.FDv2SourceResult;
type Synchronizer = internal.Synchronizer;

function flagsToPayload(flags: Flags): internal.Payload {
  const updates: internal.Update[] = Object.entries(flags).map(([key, flag]) => ({
    kind: 'flag-eval',
    key,
    // FDv1 responses can omit flag versions, but payload updates require
    // a numeric version.
    version: flag.version ?? 1,
    object: flag,
  }));
  return { version: 1, type: 'full', updates };
}

/**
 * Creates a polling synchronizer that polls an FDv1 endpoint and yields
 * results through `next()`.
 *
 * Polling starts lazily on the first `next()` call. Each new poll starts only
 * after the previous poll finishes. This keeps requests sequential.
 *
 * The synchronizer sets `retryReset` after two consecutive successful polls.
 * It emits the reset signal only once, until the next failure.
 *
 * The synchronizer stops after an unexpected failure. It does not schedule
 * new polls after that failure.
 *
 * `close()` stops polling. The next `next()` call returns a shutdown result.
 *
 * @param requestor FDv1 requestor configured with the appropriate endpoint.
 * @param pollIntervalMs Interval between polls in milliseconds.
 * @param logger Optional logger.
 * @internal
 */
export function createFDv1PollingSynchronizer(
  requestor: Requestor,
  pollIntervalMs: number,
  logger?: LDLogger,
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
  let started = false;

  function withRetryReset(result: FDv2SourceResult): FDv2SourceResult {
    if (result.type !== 'changeSet' && result.state !== 'valid') {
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
    // The timer callback enters the same sequential polling loop.
    const delay = failed ? retryState.nextDelay : cadenceDelay;
    // eslint-disable-next-line @typescript-eslint/no-use-before-define
    timeoutHandle = setTimeout(doPoll, Math.min(delay, MAX_TIMER_DELAY_MS));
  }

  async function fetchPoll(): Promise<{
    body: string;
    headers: { get(name: string): string | null };
  }> {
    if (requestor.requestPayloadWithHeaders) {
      return requestor.requestPayloadWithHeaders();
    }
    return { body: await requestor.requestPayload(), headers: { get: () => null } };
  }

  async function doPoll(): Promise<void> {
    if (stopped) {
      return;
    }
    logger?.debug('Polling FDv1 endpoint for feature flag updates');
    const startTime = Date.now();

    try {
      const { body, headers } = await fetchPoll();
      if (stopped) {
        return;
      }
      // The server may repeat the fallback directive on a successful poll; the
      // newest directive supersedes any earlier one without restarting FDv1.
      const directive = internal.readFallbackDirective(headers);
      try {
        const flags: Flags = JSON.parse(body);
        retryState.recordSuccess();
        resultQueue.put(withRetryReset(changeSet(flagsToPayload(flags), undefined, directive)));
        scheduleNextPoll(startTime, false);
      } catch {
        logger?.error('FDv1 polling received malformed data');
        retryState.recordFailure('normal');
        resultQueue.put(
          withRetryReset(
            interrupted(
              errorInfoFromInvalidData('Malformed data in FDv1 polling response'),
              directive,
            ),
          ),
        );
        scheduleNextPoll(startTime, true);
      }
    } catch (err) {
      if (stopped) {
        return;
      }
      const requestError = err as LDRequestError;
      const serverDirectedDelay = requestError.responseHeaders
        ? readServerDirectedDelayMs(requestError.responseHeaders)
        : undefined;
      const directive = requestError.responseHeaders
        ? internal.readFallbackDirective(requestError.responseHeaders)
        : NO_FALLBACK;
      const failureClass =
        requestError.status === undefined
          ? classifyTransportFailure()
          : classifyHttpStatus(requestError.status);
      const errorInfo = requestError.status
        ? errorInfoFromHttpError(requestError.status)
        : errorInfoFromNetworkError(requestError.message);

      if (serverDirectedDelay !== undefined) {
        retryState.applyServerDirectedRetry(serverDirectedDelay);
      }
      retryState.recordFailure(failureClass);

      if (failureClass === 'unexpected') {
        logger?.error(httpErrorMessage(err as HttpErrorResponse, 'FDv1 polling request'));
        stopped = true;
        shutdownResolve?.(shutdown(errorInfo, directive, 'unexpected', serverDirectedDelay));
        shutdownResolve = undefined;
        return;
      }

      logger?.warn(
        httpErrorMessage(err as HttpErrorResponse, 'FDv1 polling request', 'will retry'),
      );
      resultQueue.put(
        withRetryReset(interrupted(errorInfo, directive, 'normal', false, serverDirectedDelay)),
      );
      scheduleNextPoll(startTime, true);
    }
  }

  return {
    next(): Promise<FDv2SourceResult> {
      if (!started) {
        started = true;
        doPoll();
      }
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
