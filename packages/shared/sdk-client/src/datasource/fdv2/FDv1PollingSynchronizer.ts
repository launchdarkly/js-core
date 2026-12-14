import {
  classifyHttpStatus,
  classifyTransportFailure,
  createAfterConsecutiveSuccesses,
  httpErrorMessage,
  HttpErrorResponse,
  internal,
  LDLogger,
} from '@launchdarkly/js-sdk-common';

import { Flags } from '../../types';
import { LDRequestError, Requestor } from '../Requestor';
import { MAX_SERVER_DIRECTED_DELAY_MS, readServerDirectedDelayMs } from './serverDirectedDelay';

const {
  changeSet,
  createAsyncQueue,
  errorInfoFromHttpError,
  errorInfoFromInvalidData,
  errorInfoFromNetworkError,
  interrupted,
  NO_FALLBACK,
  shutdown,
  terminalError,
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
 * The synchronizer parks after an unexpected failure. A parked synchronizer
 * stops scheduling new polls.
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
  const resetPolicy = createAfterConsecutiveSuccesses(2);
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
    // The timer callback enters the same sequential polling loop.
    // eslint-disable-next-line @typescript-eslint/no-use-before-define
    timeoutHandle = setTimeout(doPoll, Math.max(cadenceDelay, directedDelay));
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
        resultQueue.put(withRetryReset(changeSet(flagsToPayload(flags), undefined, directive)));
      } catch {
        logger?.error('FDv1 polling received malformed data');
        resultQueue.put(
          withRetryReset(
            interrupted(
              errorInfoFromInvalidData('Malformed data in FDv1 polling response'),
              directive,
            ),
          ),
        );
      }
      scheduleNextPoll(startTime);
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

      if (failureClass === 'unexpected') {
        logger?.error(httpErrorMessage(err as HttpErrorResponse, 'FDv1 polling request'));
        stopped = true;
        shutdownResolve?.(terminalError(errorInfo, directive, 'unexpected', serverDirectedDelay));
        shutdownResolve = undefined;
        return;
      }

      logger?.warn(
        httpErrorMessage(err as HttpErrorResponse, 'FDv1 polling request', 'will retry'),
      );
      resultQueue.put(
        withRetryReset(interrupted(errorInfo, directive, 'normal', false, serverDirectedDelay)),
      );
      scheduleNextPoll(startTime, serverDirectedDelay);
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
