/**
 * Translates legacy callback data sources to the pull interfaces.
 *
 * The server FDv2 sources use the callback DataSource interface. They push
 * events at the moments those events occur. The orchestrator consumes
 * results one at a time through the pull interfaces. This module bridges
 * the two shapes. Each callback event becomes exactly one result. A queue
 * turns the pushed events into pulled results.
 *
 * The adapter keeps each source internals unchanged. The sources keep their
 * existing behavior and test coverage. Rewriting them as pull-native
 * sources is a larger change than this stack needs.
 *
 * Remove this module when the server sources implement the pull interfaces
 * directly.
 */

import {
  classifyHttpStatus,
  classifyTransportFailure,
  createAfterConsecutiveSuccesses,
  forStreaming,
  internal,
  LDFlagDeliveryFallbackError,
  subsystem,
} from '@launchdarkly/js-sdk-common';
import type { FailureKind, RetryState } from '@launchdarkly/js-sdk-common';

const {
  changeSet,
  createAsyncQueue,
  errorInfoFromError,
  errorInfoFromUnknown,
  interrupted,
  NO_FALLBACK,
  shutdown,
  valid,
} = internal;

type FDv2SourceResult = internal.FDv2SourceResult;
type Initializer = internal.Initializer;
type Synchronizer = internal.Synchronizer;

export type LegacySynchronizerKind = 'polling' | 'streaming' | 'testData';

type LegacyData = {
  initMetadata?: internal.InitMetadata;
  payload: internal.Payload;
  fallbackToFDv1?: boolean;
  fdv1FallbackTtlMs?: number;
};

function normalizedFallback(
  requested: boolean | undefined,
  ttlMs: number | undefined,
): internal.FallbackDirective {
  if (!requested) {
    return NO_FALLBACK;
  }
  return {
    fdv1Fallback: true,
    fdv1FallbackTtlMs: ttlMs ?? internal.resolveFallbackTtlMs(undefined),
  };
}

function dataFallback(data: LegacyData): internal.FallbackDirective {
  return normalizedFallback(data.fallbackToFDv1, data.fdv1FallbackTtlMs);
}

function errorFallback(error: Error): internal.FallbackDirective {
  const fallbackError = error as Error & { fdv1FallbackTtlMs?: number };
  return normalizedFallback(
    error instanceof LDFlagDeliveryFallbackError,
    fallbackError.fdv1FallbackTtlMs,
  );
}

function failureClassForError(error: Error): FailureKind {
  const withStatus = error as Error & { status?: number; code?: number };
  const status = withStatus.status ?? withStatus.code;
  return typeof status === 'number' ? classifyHttpStatus(status) : classifyTransportFailure();
}

/**
 * Wraps a callback data source as a one-shot Initializer.
 *
 * The first callback event settles run(). A close settles any pending run
 * with a shutdown result, so a cancelled run never hangs.
 *
 * @deprecated Temporary bridge over the callback DataSource interface.
 * Use a source that implements the Initializer interface directly when one
 * exists.
 */
export function createLegacyInitializer(source: subsystem.DataSource): Initializer {
  let closeResolve: ((result: FDv2SourceResult) => void) | undefined;
  let closed = false;
  let started = false;
  // Settled only by close(), so a run still waiting on the source settles at
  // once when the orchestrator closes the initializer.
  const closedResult = new Promise<FDv2SourceResult>((resolve) => {
    closeResolve = resolve;
  });

  return {
    run(): Promise<FDv2SourceResult> {
      if (closed) {
        return Promise.resolve(shutdown());
      }
      if (started) {
        return Promise.reject(new Error('An initializer can only run once.'));
      }
      started = true;
      const result = new Promise<FDv2SourceResult>((resolve) => {
        source.start(
          (_basis, data: LegacyData) => {
            resolve(changeSet(data.payload, data.initMetadata, dataFallback(data)));
          },
          (state, error) => {
            if (state === subsystem.DataSourceState.Interrupted) {
              resolve(
                interrupted(
                  error ? errorInfoFromError(error) : undefined,
                  error ? errorFallback(error) : NO_FALLBACK,
                ),
              );
            } else if (state === subsystem.DataSourceState.Closed) {
              resolve(
                error ? interrupted(errorInfoFromError(error), errorFallback(error)) : shutdown(),
              );
            }
          },
        );
      });
      return Promise.race([result, closedResult]);
    },

    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      source.stop();
      closeResolve?.(shutdown());
      closeResolve = undefined;
    },
  };
}

/**
 * Wraps a callback data source as a continuous Synchronizer.
 *
 * The source starts on the first next() call. A closed source is never
 * restarted by this adapter.
 *
 * @deprecated Temporary bridge over the callback DataSource interface.
 * Use a source that implements the Synchronizer interface directly when one
 * exists.
 */
export function createLegacySynchronizer(
  source: subsystem.DataSource,
  kind: LegacySynchronizerKind,
  selectorGetter: () => string | undefined = () => undefined,
  streamRetryState: RetryState = forStreaming(1000),
): Synchronizer {
  // The legacy source pushes results at will, but the synchronizer contract
  // is pull-based. Results are buffered here until next() asks for them.
  const queue = createAsyncQueue<FDv2SourceResult>();
  let closeResolve: ((result: FDv2SourceResult) => void) | undefined;
  // Settled only by close(), so a pending next() does not wait forever.
  const closedResult = new Promise<FDv2SourceResult>((resolve) => {
    closeResolve = resolve;
  });
  let started = false;
  let closed = false;
  let restartTimeout: ReturnType<typeof setTimeout> | undefined;
  const pollResetPolicy = createAfterConsecutiveSuccesses(2);
  let pollResetEmitted = false;
  let payloadSinceLastValid = false;
  let streamHealthy = false;
  let streamResetTimer: ReturnType<typeof setTimeout> | undefined;

  function noteFailure(): void {
    pollResetPolicy.noteFailure();
    pollResetEmitted = false;
    payloadSinceLastValid = false;
    streamHealthy = false;
    if (streamResetTimer !== undefined) {
      clearTimeout(streamResetTimer);
      streamResetTimer = undefined;
    }
  }

  function withPollReset(result: FDv2SourceResult): FDv2SourceResult {
    pollResetPolicy.noteHealthy();
    if (pollResetPolicy.isSatisfied() && !pollResetEmitted) {
      pollResetEmitted = true;
      return { ...result, retryReset: true };
    }
    return result;
  }

  function noteStreamValid(): void {
    if (streamHealthy) {
      return;
    }
    streamHealthy = true;
    streamRetryState.recordSuccess();
    // A healthy stream can run a minute without payloads. Record success and
    // emit a retry reset so the backoff does not grow during quiet periods.
    streamResetTimer = setTimeout(() => {
      streamResetTimer = undefined;
      if (!closed && streamHealthy) {
        streamRetryState.recordSuccess();
        queue.put(valid(true));
      }
    }, 60000);
  }

  function start(): void {
    if (started || closed) {
      return;
    }
    started = true;
    source.start(
      (_basis, data: LegacyData) => {
        if (!closed) {
          if (kind === 'polling') {
            payloadSinceLastValid = true;
            queue.put(
              withPollReset(changeSet(data.payload, data.initMetadata, dataFallback(data))),
            );
          } else {
            if (kind === 'streaming') {
              noteStreamValid();
            }
            queue.put(changeSet(data.payload, data.initMetadata, dataFallback(data)));
          }
        }
      },
      (state, error) => {
        if (closed) {
          return;
        }
        switch (state) {
          case subsystem.DataSourceState.Valid:
            if (kind === 'polling') {
              // A delivered payload already proves health through its
              // changeSet, so the matching Valid report is not queued.
              if (payloadSinceLastValid) {
                payloadSinceLastValid = false;
              } else {
                queue.put(withPollReset(valid()));
              }
            }
            break;
          case subsystem.DataSourceState.Interrupted:
            noteFailure();
            // A streaming source that stopped itself (such as after a parse
            // error) reports Interrupted with an error. Restart it after the
            // retry delay; the queued interruption informs the orchestrator in
            // the meantime.
            if (kind === 'streaming' && error && restartTimeout === undefined) {
              restartTimeout = setTimeout(() => {
                restartTimeout = undefined;
                started = false;
                start();
              }, streamRetryState.nextDelay);
            }
            queue.put(
              interrupted(
                error ? errorInfoFromError(error) : undefined,
                error ? errorFallback(error) : NO_FALLBACK,
                'normal',
              ),
            );
            break;
          case subsystem.DataSourceState.Closed:
            noteFailure();
            queue.put(
              interrupted(
                error
                  ? errorInfoFromError(error)
                  : errorInfoFromUnknown('Synchronizer closed without a shutdown request.'),
                error ? errorFallback(error) : NO_FALLBACK,
                error ? failureClassForError(error) : 'unexpected',
              ),
            );
            break;
          default:
            break;
        }
      },
      selectorGetter,
    );
  }

  return {
    next(): Promise<FDv2SourceResult> {
      if (closed) {
        return Promise.resolve(shutdown());
      }
      start();
      return Promise.race([queue.take(), closedResult]);
    },

    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      if (restartTimeout !== undefined) {
        clearTimeout(restartTimeout);
        restartTimeout = undefined;
      }
      if (streamResetTimer !== undefined) {
        clearTimeout(streamResetTimer);
        streamResetTimer = undefined;
      }
      source.stop();
      closeResolve?.(shutdown());
      closeResolve = undefined;
    },
  };
}
