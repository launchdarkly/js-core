/**
 * Translates legacy callback data sources to the orchestrator interfaces.
 *
 * The server FDv2 sources use the callback DataSource interface. They push
 * events at the moments those events occur. The orchestrator consumes
 * results one at a time through the orchestrator interfaces. This module bridges
 * the two shapes. A queue turns the pushed events into pulled results.
 *
 * The mapping is not one result per callback event:
 * - A data callback becomes a change set result.
 * - A change set that carries the FDv1 fallback directive is delivered like
 *   any other change set. The orchestrator closes the source when it switches
 *   to FDv1, and a directive that repeats while FDv1 is active leaves the
 *   source running.
 * - An Interrupted status becomes an interrupted result.
 * - A Closed status becomes a shutdown result. A failure carries the error
 *   info and its failure class. The result is sticky. Later reads return it
 *   again.
 * - A Valid status becomes a valid result on the first healthy signal, after
 *   an interruption, or when the retry reset threshold is met.
 * - An Initializing status produces no result.
 *
 * The adapter leaves the sources on the legacy callback interface. Rewriting
 * them as orchestrator-native sources is a larger change than this stack
 * needs.
 *
 * Remove this module when the server sources implement the orchestrator interfaces
 * directly.
 */

import {
  DataSourceErrorKind,
  HttpErrorResponse,
  internal,
  isHttpRecoverable,
  LDFlagDeliveryFallbackError,
  LDLogger,
  LDPollingError,
  LDStreamingError,
  readErrorServerDirectedDelayMs,
  subsystem,
} from '@launchdarkly/js-sdk-common';

const {
  changeSet,
  createAsyncQueue,
  errorInfoFromError,
  errorInfoFromInvalidData,
  goodbye,
  interrupted,
  monotonicNow,
  NO_FALLBACK,
  shutdown,
  valid,
} = internal;

type FDv2SourceResult = internal.FDv2SourceResult;
type Initializer = internal.Initializer;
type Synchronizer = internal.Synchronizer;

export type LegacySynchronizerKind = 'polling' | 'streaming' | 'testData';

/**
 * A server-initiated disconnect reported through the Interrupted status. The
 * legacy status contract has no goodbye state, so sources that can recognize
 * a goodbye use this error and the adapter maps it to a goodbye result
 * instead of an interruption. A goodbye is not a failure; the source
 * reconnects on its own.
 */
export class GoodbyeSignal extends Error {
  readonly reason: string;

  readonly fallback: internal.FallbackDirective;

  constructor(reason: string, fallback: internal.FallbackDirective = NO_FALLBACK) {
    super(reason);
    this.name = 'GoodbyeSignal';
    this.reason = reason;
    this.fallback = fallback;
  }
}

/** Milliseconds of healthy streaming before the source reports a retry reset. */
const STREAMING_RESET_THRESHOLD_MS = 60 * 1000;

/** Consecutive successful polls before a polling source reports a retry reset. */
const POLLING_RESET_THRESHOLD_SUCCESSES = 2;

type LegacyData = {
  initMetadata?: internal.InitMetadata;
  payload: internal.Payload;
  fallbackToFDv1?: boolean;
  fdv1FallbackTtlMs?: number;
  /**
   * Set by the polling source when a response carried the FDv1 fallback
   * directive. The source skips its own Valid report in that case, so the
   * adapter counts this poll toward the consecutive-success reset threshold.
   */
  countAsSuccessfulPoll?: boolean;
  acknowledge?: () => void;
};

/** Captures transport error fields without propagating accessor failures. */
export function snapshotHttpError(err: unknown): HttpErrorResponse {
  const snapshot: HttpErrorResponse = { message: 'unknown error' };
  try {
    const message = (err as { message?: unknown } | null | undefined)?.message;
    if (typeof message === 'string') {
      snapshot.message = message;
    }
  } catch {
    // The default message remains available.
  }
  try {
    const status = (err as { status?: unknown } | null | undefined)?.status;
    if (typeof status === 'number') {
      snapshot.status = status;
    }
  } catch {
    // A missing status follows transport-failure classification.
  }
  if (snapshot.status === undefined) {
    try {
      // A typed streaming error carries its HTTP status in code.
      const code = (err as { code?: unknown } | null | undefined)?.code;
      if (typeof code === 'number') {
        snapshot.status = code;
      }
    } catch {
      // A missing code follows transport-failure classification.
    }
  }
  try {
    const headers = (err as { headers?: Record<string, string> } | null | undefined)?.headers;
    if (headers !== undefined) {
      snapshot.headers = headers;
    }
  } catch {
    // A missing header record carries no response metadata.
  }
  return snapshot;
}

function normalizedFallback(
  requested: boolean | undefined,
  ttlMs: number | undefined,
): internal.FallbackDirective {
  if (!requested) {
    return NO_FALLBACK;
  }
  return {
    fdv1Fallback: true,
    // A server-provided TTL is used as given. Only a directive without one
    // gets the jittered default.
    fdv1FallbackTtlMs: ttlMs ?? internal.resolveFallbackTtlMs(undefined),
  };
}

function dataFallback(data: LegacyData): internal.FallbackDirective {
  return normalizedFallback(data.fallbackToFDv1, data.fdv1FallbackTtlMs);
}

function errorFallback(error: Error): internal.FallbackDirective {
  if (error instanceof LDFlagDeliveryFallbackError) {
    return normalizedFallback(true, error.fdv1FallbackTtlMs);
  }
  return NO_FALLBACK;
}

/**
 * Classifies a failure for the orchestrator. A non-recoverable HTTP status is
 * an unexpected failure. A terminal result is also unexpected when its error
 * is unrecognized. An interrupted result stays normal, because the source
 * retries it itself. The legacy sources omit the error only for failures they
 * retry themselves, so a missing error is a normal failure.
 */
function failureClassOf(error: Error | undefined, terminal = false): internal.FailureClass {
  if (!error) {
    return 'normal';
  }
  const info = errorInfoFromError(error);
  if (terminal && info.kind === DataSourceErrorKind.Unknown) {
    return 'unexpected';
  }
  if (info.statusCode !== undefined && !isHttpRecoverable(info.statusCode)) {
    return 'unexpected';
  }
  return 'normal';
}

function asError(value: unknown): Error {
  try {
    return value instanceof Error ? value : new Error(String(value));
  } catch {
    return new Error('Unknown error');
  }
}

/**
 * Reads the fallback TTL from a response's headers. The legacy sources receive
 * the headers as a plain record with lowercase names. Returns undefined when
 * the response carried no fallback directive.
 */
export function readFallbackTtlMs(headers: Record<string, string> | undefined): number | undefined {
  try {
    if (!headers) {
      return undefined;
    }
    return internal.readFallbackDirective({
      get: (name: string) => headers[name] ?? null,
    }).fdv1FallbackTtlMs;
  } catch {
    return undefined;
  }
}

/**
 * Reads the HTTP status from a transport error. Polling errors carry it in
 * `status`. Streaming errors and fallback errors carry it in `code`.
 */
export function httpStatusOf(error: unknown): number | undefined {
  try {
    const raw = error as { status?: number; code?: number } | undefined;
    return typeof raw?.status === 'number' ? raw.status : raw?.code;
  } catch {
    // A custom error can throw from its own accessors while it is read.
    return undefined;
  }
}

/**
 * A transport failure with an HTTP status is an error response. Any other
 * transport failure is a network error.
 */
function transportKind(error: { status?: number; code?: number } | undefined): DataSourceErrorKind {
  return typeof error?.status === 'number' || typeof error?.code === 'number'
    ? DataSourceErrorKind.ErrorResponse
    : DataSourceErrorKind.NetworkError;
}

/**
 * Normalizes a polling failure so the orchestrator result keeps its kind and
 * HTTP status. The raw value can be a plain object or an Error.
 */
export function asPollingError(
  err: unknown,
  serverDirectedDelay?: number,
  status?: number,
): LDPollingError {
  try {
    if (err instanceof LDPollingError) {
      const delay = serverDirectedDelay ?? readErrorServerDirectedDelayMs(err);
      return new LDPollingError(
        err.kind,
        err.message,
        status ?? err.status,
        err.recoverable,
        delay,
      );
    }
    const raw = err as { message?: string; status?: number; code?: number } | undefined;
    const resolvedStatus = status ?? httpStatusOf(raw);
    return new LDPollingError(
      resolvedStatus !== undefined ? DataSourceErrorKind.ErrorResponse : transportKind(raw),
      raw?.message ?? String(err),
      resolvedStatus,
      true,
      serverDirectedDelay,
    );
  } catch {
    // A custom platform can reject with a value whose accessors throw. That
    // must not throw while a failure is being reported.
    return new LDPollingError(DataSourceErrorKind.Unknown, 'Unrecognized polling failure.');
  }
}

/**
 * Normalizes a legacy streaming failure so the orchestrator result keeps its kind and
 * HTTP status. The streaming error filter reports a plain HttpErrorResponse,
 * which is not an Error subclass.
 */
export function asStreamingError(err: unknown, serverDirectedDelay?: number): LDStreamingError {
  try {
    if (err instanceof LDStreamingError) {
      const delay = serverDirectedDelay ?? readErrorServerDirectedDelayMs(err);
      return new LDStreamingError(err.kind, err.message, err.code, err.recoverable, delay);
    }
    const raw = err as { message?: string; status?: number; code?: number } | undefined;
    return new LDStreamingError(
      transportKind(raw),
      raw?.message ?? String(err),
      httpStatusOf(raw),
      true,
      serverDirectedDelay,
    );
  } catch {
    // A custom platform can reject with a value whose accessors throw. That
    // must not throw while a failure is being reported.
    return new LDStreamingError(DataSourceErrorKind.Unknown, 'Unrecognized streaming failure.');
  }
}

/**
 * Wraps a callback data source as a one-shot Initializer.
 *
 * The first result settles run(). A data callback, an Interrupted status, and
 * a Closed status each produce a result. An Initializing or Valid status does
 * not. A close settles any pending run with a shutdown result, so a cancelled
 * run never hangs. An initializer runs once. A second run rejects.
 *
 * @deprecated Temporary bridge over the callback DataSource interface.
 * Use a source that implements the Initializer interface directly when one
 * exists.
 */
export function createLegacyInitializer(
  source: subsystem.DataSource,
  logger?: LDLogger,
): Initializer {
  let closed = false;
  let started = false;
  let settle: ((result: FDv2SourceResult) => void) | undefined;

  return {
    run(): Promise<FDv2SourceResult> {
      if (closed) {
        return Promise.resolve(shutdown());
      }
      if (started) {
        return Promise.reject(new Error('An initializer can only run once.'));
      }
      started = true;
      return new Promise<FDv2SourceResult>((resolve) => {
        let settled = false;
        let gotData = false;
        settle = (result: FDv2SourceResult) => {
          if (!settled) {
            settled = true;
            resolve(result);
          }
        };
        try {
          source.start(
            (_basis, data: LegacyData) => {
              if (closed) {
                return;
              }
              gotData = true;
              settle?.(
                changeSet(
                  data.payload,
                  data.initMetadata,
                  dataFallback(data),
                  false,
                  {},
                  data.acknowledge,
                ),
              );
            },
            (state, error) => {
              if (closed) {
                return;
              }
              if (state === subsystem.DataSourceState.Interrupted) {
                settle?.(
                  interrupted(
                    error ? errorInfoFromError(error) : undefined,
                    error ? errorFallback(error) : NO_FALLBACK,
                    failureClassOf(error),
                    false,
                    readErrorServerDirectedDelayMs(error),
                  ),
                );
              } else if (state === subsystem.DataSourceState.Closed) {
                if (error) {
                  // An initializer does not retry. The failure class still
                  // comes from the error itself.
                  settle?.(
                    shutdown(
                      errorInfoFromError(error),
                      errorFallback(error),
                      failureClassOf(error, true),
                      readErrorServerDirectedDelayMs(error),
                    ),
                  );
                } else if (gotData) {
                  settle?.(shutdown());
                } else {
                  // A close with neither data nor an error is a failed fetch.
                  settle?.(
                    interrupted(
                      errorInfoFromInvalidData('The initializer returned no data.'),
                      NO_FALLBACK,
                      'normal',
                    ),
                  );
                }
              }
            },
          );
        } catch (startError) {
          settle?.(shutdown(errorInfoFromError(asError(startError)), NO_FALLBACK, 'unexpected'));
        }
      });
    },

    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      // Settle before stopping. A source can report Closed from stop(), and a
      // close must resolve as shutdown rather than as that failure.
      settle?.(shutdown());
      settle = undefined;
      try {
        source.stop();
      } catch {
        // The pending run is already resolved. A static message keeps a
        // hostile thrown value from throwing while it is logged.
        logger?.warn('Failed to stop the legacy data source.');
      }
    },
  };
}

/**
 * Wraps a callback data source as a continuous Synchronizer.
 *
 * The source starts on the first next() call. A closed source is never
 * restarted by this adapter. A terminal error or shutdown result is sticky.
 * Later next() calls return it again instead of waiting for more events.
 *
 * @deprecated Temporary bridge over the callback DataSource interface.
 * Use a source that implements the Synchronizer interface directly when one
 * exists.
 */
export function createLegacySynchronizer(
  source: subsystem.DataSource,
  kind: LegacySynchronizerKind,
  selectorGetter: () => string | undefined = () => undefined,
  logger?: LDLogger,
): Synchronizer {
  const queue = createAsyncQueue<FDv2SourceResult>();
  let started = false;
  let closed = false;
  let reportedValid = false;
  let wasInterrupted = false;
  let consecutiveSuccesses = 0;
  let streamHealthy = false;
  let resetTimer: ReturnType<typeof setTimeout> | undefined;
  let resetArmedAt: number | undefined;
  let resetReported = false;

  function clearResetTimer(): void {
    if (resetTimer !== undefined) {
      clearTimeout(resetTimer);
      resetTimer = undefined;
    }
    resetArmedAt = undefined;
  }

  function resetDue(now: number): boolean {
    return (
      !resetReported &&
      resetArmedAt !== undefined &&
      now - resetArmedAt >= STREAMING_RESET_THRESHOLD_MS
    );
  }

  function onValid(fallback: internal.FallbackDirective = NO_FALLBACK): void {
    // Test data has no transport failures, so it has no recovery or retry
    // state to report.
    if (kind === 'testData') {
      return;
    }
    let retryReset = false;
    if (kind === 'streaming') {
      // Healthy operation starts at the first Valid on a new stream and lasts
      // until that stream fails or stops. A later Valid on the same stream does
      // not move the start of the interval.
      const now = monotonicNow();
      const due = resetDue(now);
      if (!streamHealthy) {
        streamHealthy = true;
        if (!due && !resetReported) {
          clearResetTimer();
          resetArmedAt = now;
          const timer = setTimeout(() => {
            resetTimer = undefined;
            resetArmedAt = undefined;
            resetReported = true;
            queue.put(valid(true));
          }, STREAMING_RESET_THRESHOLD_MS);
          // A pending reset must not keep a Node process alive on its own.
          if (typeof timer === 'object' && 'unref' in timer) {
            timer.unref();
          }
          resetTimer = timer;
        }
      }
      if (due) {
        resetReported = true;
        retryReset = true;
        clearResetTimer();
      }
    } else {
      consecutiveSuccesses += 1;
      retryReset = consecutiveSuccesses === POLLING_RESET_THRESHOLD_SUCCESSES;
    }
    if (!reportedValid || wasInterrupted || retryReset || fallback.fdv1Fallback) {
      queue.put(valid(retryReset, fallback));
      reportedValid = true;
    }
    wasInterrupted = false;
  }

  function start(): void {
    if (started || closed) {
      return;
    }
    started = true;
    try {
      source.start(
        (_basis, data: LegacyData) => {
          if (closed) {
            return;
          }
          const fallback = dataFallback(data);
          let retryReset = false;
          if (kind === 'streaming') {
            retryReset = resetDue(monotonicNow());
            if (retryReset) {
              resetReported = true;
              clearResetTimer();
            }
          } else if (kind === 'polling' && data.countAsSuccessfulPoll) {
            consecutiveSuccesses += 1;
            retryReset = consecutiveSuccesses === POLLING_RESET_THRESHOLD_SUCCESSES;
          }
          queue.put(
            changeSet(data.payload, data.initMetadata, fallback, retryReset, {}, data.acknowledge),
          );
        },
        (state, error) => {
          if (closed) {
            return;
          }
          switch (state) {
            case subsystem.DataSourceState.Valid:
              onValid(
                error instanceof LDFlagDeliveryFallbackError ? errorFallback(error) : NO_FALLBACK,
              );
              break;
            case subsystem.DataSourceState.Interrupted:
              if (error instanceof GoodbyeSignal) {
                if (kind === 'streaming' && resetDue(monotonicNow())) {
                  queue.put(valid(true));
                }
                // A disconnect breaks a healthy streak. The next successful
                // poll or healthy stream starts a new one and reports it.
                reportedValid = false;
                consecutiveSuccesses = 0;
                streamHealthy = false;
                resetReported = false;
                clearResetTimer();
                queue.put(goodbye(error.reason, error.fallback));
                break;
              }
              wasInterrupted = true;
              consecutiveSuccesses = 0;
              streamHealthy = false;
              {
                const due = kind === 'streaming' && resetDue(monotonicNow());
                resetReported = false;
                clearResetTimer();
                queue.put(
                  interrupted(
                    error ? errorInfoFromError(error) : undefined,
                    error ? errorFallback(error) : NO_FALLBACK,
                    failureClassOf(error),
                    due,
                    readErrorServerDirectedDelayMs(error),
                  ),
                );
              }
              break;
            case subsystem.DataSourceState.Closed: {
              if (kind === 'streaming' && resetDue(monotonicNow())) {
                queue.put(valid(true));
              }
              clearResetTimer();
              // Closing the queue makes the terminal result sticky. A later
              // next() returns it instead of waiting for a stopped source.
              queue.close(
                error
                  ? shutdown(
                      errorInfoFromError(error),
                      errorFallback(error),
                      failureClassOf(error, true),
                      readErrorServerDirectedDelayMs(error),
                    )
                  : shutdown(),
              );
              break;
            }
            case subsystem.DataSourceState.Initializing:
              if (kind === 'streaming') {
                // A reset that fell due before the reopen is still reported.
                // The new connection then starts a new health window.
                if (resetDue(monotonicNow())) {
                  queue.put(valid(true));
                }
                streamHealthy = false;
                clearResetTimer();
                resetReported = false;
              }
              break;
            default:
              break;
          }
        },
        selectorGetter,
      );
    } catch (startError) {
      // A source that cannot start at all is an unexpected failure.
      queue.close(shutdown(errorInfoFromError(asError(startError)), NO_FALLBACK, 'unexpected'));
    }
  }

  return {
    next(): Promise<FDv2SourceResult> {
      if (closed) {
        return Promise.resolve(shutdown());
      }
      start();
      return queue.take();
    },

    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      clearResetTimer();
      try {
        source.stop();
      } catch {
        // A static message keeps a hostile thrown value from throwing here.
        logger?.warn('Failed to stop the legacy data source.');
      } finally {
        // Pending reads must resolve even when stopping or logging fails.
        queue.close(shutdown());
      }
    },
  };
}
