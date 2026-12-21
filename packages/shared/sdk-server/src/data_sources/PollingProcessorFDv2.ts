import {
  classifyHttpStatus,
  classifyTransportFailure,
  createAfterConsecutiveSuccesses,
  createRetryState,
  DataSourceErrorKind,
  httpErrorMessage,
  internal,
  isHttpRecoverable,
  LDFlagDeliveryFallbackError,
  LDLogger,
  LDPollingError,
  monotonicNow,
  once,
  readErrorServerDirectedDelayMs,
  readServerDirectedDelayMs,
  RetryState,
} from '@launchdarkly/js-sdk-common';

import { Flag } from '../evaluation/data/Flag';
import { Segment } from '../evaluation/data/Segment';
import { FlagsAndSegments, processFlag, processSegment } from '../store/serialization';
import {
  fdv1FullTransferEvents,
  processProtocolEvent,
  processProtocolEvents,
} from './fdv2/ProtocolEvents';
import { resolveRequestorResponse } from './fdv2/RequestorResponse';
import {
  asError,
  asPollingError,
  errorFallback,
  failureClassOf,
  httpStatusOf,
  normalizedFallback,
  snapshotHttpError,
} from './fdv2/SourceHelpers';
import Requestor from './Requestor';

export type PollingErrorHandler = (err: LDPollingError) => void;

const {
  changeSet,
  createAsyncQueue,
  errorInfoFromError,
  goodbye,
  interrupted,
  NO_FALLBACK,
  shutdown,
  valid,
} = internal;

type FDv2SourceResult = internal.FDv2SourceResult;
type FallbackDirective = internal.FallbackDirective;

/** Consecutive successful polls before the source reports a retry reset. */
const POLLING_RESET_THRESHOLD_SUCCESSES = 2;

function selectorAsQueryParams(selector: string | undefined): { key: string; value: string }[] {
  if (!selector) {
    return [];
  }

  return [
    {
      key: 'basis',
      value: selector,
    },
  ];
}

function isFallbackError(error: unknown): boolean {
  try {
    return error instanceof LDFlagDeliveryFallbackError;
  } catch {
    return false;
  }
}

function fallbackTtlOf(error: unknown): number | undefined {
  try {
    return (error as LDFlagDeliveryFallbackError).fdv1FallbackTtlMs;
  } catch {
    return undefined;
  }
}

type PollingOutcome =
  | { type: 'none' }
  | { type: 'payload'; payload: internal.Payload }
  | { type: 'error'; errorKind: DataSourceErrorKind; message: string }
  | { type: 'serverError'; reason: string }
  | { type: 'goodbye'; reason: string; fallback: internal.FallbackDirective };

/**
 * Polls for FDv2 data and produces orchestrator results through `next()`.
 *
 * @internal
 */
export default class PollingProcessorFDv2 implements internal.Synchronizer {
  private _stopped = false;

  private _started = false;

  private _closed = false;

  private _timeoutHandle: any;

  private _queue = createAsyncQueue<FDv2SourceResult>();

  private _reportedValid = false;

  private _wasInterrupted = false;

  private _consecutiveSuccesses = 0;

  private readonly _retryState: RetryState;

  // True when the last accepted response carried no selector. A later 304
  // revalidates that response, so it is a healthy poll.
  private _acceptedSelectorlessResponse = false;

  /**
   * @param _requestor to fetch flags
   * @param _pollInterval in seconds controlling how frequently polling request is made
   * @param _logger for logging
   * @param _processResponseAsFDv1 defaults to false, but if set to true, this data source will process
   * the response body as FDv1 and convert it into a FDv2 payload.
   */
  constructor(
    private readonly _requestor: Requestor,
    private readonly _pollInterval: number = 30,
    private readonly _logger?: LDLogger,
    private readonly _processResponseAsFDv1: boolean = false,
    private readonly _selectorGetter: () => string | undefined = () => undefined,
  ) {
    this._retryState = createRetryState({
      normalInitialDelayMs: 1000,
      normalCeilingMs: 30 * 1000,
      extendedInitialDelayMs: 5 * 60 * 1000,
      extendedCeilingMs: 60 * 60 * 1000,
      resetPolicy: createAfterConsecutiveSuccesses(2),
      operatingCadenceMs: 1000 * this._pollInterval,
    });
  }

  private _invalidateCache(): void {
    this._acceptedSelectorlessResponse = false;
    this._requestor.invalidateETagCache();
  }

  private _emitChangeSet(data: {
    initMetadata?: internal.InitMetadata;
    payload: internal.Payload;
    fallbackToFDv1?: boolean;
    fdv1FallbackTtlMs?: number;
    countAsSuccessfulPoll?: boolean;
  }): void {
    const fallback = normalizedFallback(data.fallbackToFDv1, data.fdv1FallbackTtlMs);
    let retryReset = false;
    if (data.countAsSuccessfulPoll) {
      this._consecutiveSuccesses += 1;
      retryReset = this._consecutiveSuccesses === POLLING_RESET_THRESHOLD_SUCCESSES;
    }
    this._queue.put(changeSet(data.payload, data.initMetadata, fallback, retryReset));
  }

  private _emitValid(fallback: FallbackDirective = NO_FALLBACK): void {
    this._consecutiveSuccesses += 1;
    const retryReset = this._consecutiveSuccesses === POLLING_RESET_THRESHOLD_SUCCESSES;
    if (!this._reportedValid || this._wasInterrupted || retryReset || fallback.fdv1Fallback) {
      this._queue.put(valid(retryReset, fallback));
      this._reportedValid = true;
    }
    this._wasInterrupted = false;
  }

  private _emitGoodbye(reason: string, fallback: FallbackDirective): void {
    this._reportedValid = false;
    this._consecutiveSuccesses = 0;
    this._queue.put(goodbye(reason, fallback));
  }

  private _emitInterrupted(error: Error | undefined): void {
    this._wasInterrupted = true;
    this._consecutiveSuccesses = 0;
    this._queue.put(
      interrupted(
        error ? errorInfoFromError(error) : undefined,
        error ? errorFallback(error) : NO_FALLBACK,
        failureClassOf(error),
        false,
        readErrorServerDirectedDelayMs(error),
      ),
    );
  }

  private _emitShutdown(error?: Error): void {
    this._stopped = true;
    if (error) {
      this._queue.close(
        shutdown(
          errorInfoFromError(error),
          errorFallback(error),
          failureClassOf(error, true),
          readErrorServerDirectedDelayMs(error),
        ),
      );
      return;
    }
    this._queue.close(shutdown());
  }

  private _scheduleNextPoll(delayMs: number): void {
    this._timeoutHandle = setTimeout(
      () => {
        this._poll();
      },
      Math.max(1, delayMs),
    );
  }

  private _poll() {
    if (this._stopped) {
      return;
    }

    const startTime = monotonicNow();
    const requestSelector = this._selectorGetter();
    this._logger?.debug('Polling LaunchDarkly for feature flag updates');
    const handleResponse = once(
      (
        err,
        body,
        headers,
        fallbackToFDv1,
        fallbackDirectiveOrStatus?: internal.FallbackDirective | number,
        statusArg?: number,
      ) => {
        if (this._stopped) {
          return;
        }

        const { fallbackDirective, status } = resolveRequestorResponse(
          headers,
          fallbackToFDv1,
          fallbackDirectiveOrStatus,
          statusArg,
        );
        const fallbackTtlMs = fallbackDirective.fdv1FallbackTtlMs;
        const headerDelay = readServerDirectedDelayMs(headers);
        const pollingError = err ? asPollingError(err, headerDelay, status) : undefined;
        const serverDirectedDelay = pollingError?.serverDirectedDelay ?? headerDelay;
        const error = err ? snapshotHttpError(err) : undefined;
        const fallbackError = isFallbackError(err);
        let pollFailed = false;
        // Tracks a basis for the response. The selector sent with the request is
        // replaced by any full payload in this response.
        let hasBasis = !!requestSelector;

        const elapsed = monotonicNow() - startTime;
        const sleepFor = Math.max(this._pollInterval * 1000 - elapsed, 0);
        const directedPollDelay =
          serverDirectedDelay !== undefined
            ? Math.max(serverDirectedDelay, this._pollInterval * 1000)
            : undefined;
        const recordPollFailure = once(() => {
          pollFailed = true;
          this._retryState.recordFailure('normal');
        });

        // Helper to emit the FDv1 fallback signal. Callers must `return` after
        // invoking this; no further poll is scheduled unless the source is the
        // FDv1 fallback synchronizer.
        const emitFallback = () => {
          const fallbackErr = fallbackError
            ? err
            : new LDFlagDeliveryFallbackError(
                DataSourceErrorKind.ErrorResponse,
                err
                  ? httpErrorMessage(error!, 'polling request', 'falling back to FDv1')
                  : `Response header indicates to fallback to FDv1`,
                error?.status ?? httpStatusOf(err) ?? status,
                fallbackTtlMs,
                serverDirectedDelay,
              );
          this._logger?.warn(fallbackErr.message);
          // The FDv1 fallback source keeps polling when the directive repeats.
          // An interruption refreshes the recovery deadline without stopping it.
          if (this._processResponseAsFDv1) {
            this._emitInterrupted(fallbackErr);
            return;
          }
          this._emitShutdown(fallbackErr);
        };

        // A repeated directive in FDv1 mode does not stop polling. The failure
        // keeps the directive metadata so a later layer can supersede the TTL.
        const bodyFailure = (kind: DataSourceErrorKind, message: string): Error =>
          this._processResponseAsFDv1 && fallbackToFDv1
            ? new LDFlagDeliveryFallbackError(
                kind,
                message,
                undefined,
                fallbackTtlMs,
                serverDirectedDelay,
              )
            : new LDPollingError(kind, message, undefined, true, serverDirectedDelay);

        // A repeated directive in FDv1 mode keeps its metadata on a valid poll.
        const reportValid = () => {
          // Every valid poll resets the processor backoff. The source's own
          // counter only governs result reporting.
          this._retryState.recordSuccess();
          this._emitValid(
            this._processResponseAsFDv1 && fallbackToFDv1
              ? normalizedFallback(true, fallbackTtlMs)
              : NO_FALLBACK,
          );
        };

        this._logger?.debug('Elapsed: %d ms, sleeping for %d ms', elapsed, sleepFor);
        if (err) {
          const errorStatus = error?.status ?? httpStatusOf(err) ?? status;
          if (serverDirectedDelay !== undefined) {
            this._retryState.applyServerDirectedRetry(serverDirectedDelay);
          }
          this._retryState.recordFailure(
            errorStatus !== undefined
              ? classifyHttpStatus(errorStatus)
              : classifyTransportFailure(),
          );
          // The fallback directive can ride along on either an error or a successful response.
          // Honor it before any other error handling so we always switch to FDv1 when asked.
          // The FDv1 fallback source ignores the directive so a repeat does not stop it.
          const directive = fallbackToFDv1 || fallbackError;
          if (!this._processResponseAsFDv1 && directive) {
            emitFallback();
            return;
          }

          const repeatedDirective = this._processResponseAsFDv1 && directive;
          const directiveTtlMs = fallbackTtlMs ?? (fallbackError ? fallbackTtlOf(err) : undefined);
          if (errorStatus && !isHttpRecoverable(errorStatus)) {
            const message = httpErrorMessage(error!, 'polling request');
            this._logger?.error(message);
            this._emitShutdown(
              repeatedDirective
                ? new LDFlagDeliveryFallbackError(
                    DataSourceErrorKind.ErrorResponse,
                    message,
                    errorStatus,
                    directiveTtlMs,
                    serverDirectedDelay,
                  )
                : new LDPollingError(
                    DataSourceErrorKind.ErrorResponse,
                    message,
                    errorStatus,
                    false,
                    serverDirectedDelay,
                  ),
            );
            // It is not recoverable, return and do not trigger another poll.
            return;
          }

          pollFailed = true;
          const message = httpErrorMessage(error!, 'polling request', 'will retry');
          // Report the interruption with the error detail so the orchestrator
          // can classify the failure. The processor polls again after the poll
          // interval.
          this._emitInterrupted(
            repeatedDirective
              ? new LDFlagDeliveryFallbackError(
                  DataSourceErrorKind.ErrorResponse,
                  message,
                  errorStatus,
                  directiveTtlMs,
                  serverDirectedDelay,
                )
              : pollingError!,
          );
          this._logger?.warn(message);
          this._scheduleNextPoll(directedPollDelay ?? this._retryState.nextDelay);
          return;
        }

        const initMetadata = internal.initMetadataFromHeaders(headers);

        if (body) {
          const bufferDirectivePayloads = fallbackToFDv1 && !this._processResponseAsFDv1;
          const protocolHandler = internal.createProtocolHandler(
            {
              flag: (flag: Flag) => {
                processFlag(flag);
                return flag;
              },
              segment: (segment: Segment) => {
                processSegment(segment);
                return segment;
              },
            },
            this._logger,
          );

          let outcome: PollingOutcome = { type: 'none' };
          let parseFailed = false;
          const protocolEventHandlers = {
            onPayload: (payload: internal.Payload) => {
              outcome = { type: 'payload', payload };
            },
            onGoodbye: (reason: string, fallback: internal.FallbackDirective) => {
              outcome = { type: 'goodbye', reason, fallback };
            },
            onServerError: (_id: string | undefined, reason: string) => {
              outcome = { type: 'serverError', reason };
            },
            onError: (errorKind: DataSourceErrorKind, message: string) => {
              outcome = { type: 'error', errorKind, message };
            },
          };
          const currentOutcome = (): PollingOutcome => outcome;
          try {
            if (!this._processResponseAsFDv1) {
              const parsed = JSON.parse(body) as internal.FDv2EventsCollection;
              for (const event of parsed.events) {
                const result = processProtocolEvent(
                  protocolHandler,
                  event,
                  protocolEventHandlers,
                  this._logger,
                );
                if (result !== 'none') {
                  break;
                }
              }
            } else {
              const parsed = JSON.parse(body) as FlagsAndSegments;
              processProtocolEvents(
                protocolHandler,
                fdv1FullTransferEvents(parsed),
                protocolEventHandlers,
                this._logger,
              );
            }
          } catch (parseError) {
            parseFailed = true;
            // The body could not be parsed, so it was never applied. Drop the
            // cached response so the next poll refetches it instead of
            // revalidating it.
            this._invalidateCache();
            this._logger?.error('Response contained invalid data');
            this._logger?.debug(`${parseError} - Body follows: ${body}`);
            // The fallback directive must be honored even when the body could not be parsed.
            if (fallbackToFDv1 && !this._processResponseAsFDv1) {
              emitFallback();
              return;
            }
            recordPollFailure();
            this._emitInterrupted(
              bodyFailure(DataSourceErrorKind.InvalidData, 'Malformed data in polling response'),
            );
          }

          if (!parseFailed) {
            const finalOutcome: PollingOutcome = currentOutcome();
            if (finalOutcome.type === 'payload') {
              const payload = finalOutcome.payload;
              if (payload.type === 'full') {
                hasBasis = !!payload.state;
              }
              const missingBasis = payload.type !== 'full' && !hasBasis;
              const data: {
                initMetadata: any;
                payload: any;
                fallbackToFDv1?: boolean;
                fdv1FallbackTtlMs?: number;
                countAsSuccessfulPoll?: boolean;
              } = { initMetadata, payload };

              if (bufferDirectivePayloads) {
                if (missingBasis) {
                  // A delta without a basis is a protocol violation. The orchestrator
                  // still needs the fallback directive to leave FDv2.
                  this._invalidateCache();
                  this._emitInterrupted(
                    new LDFlagDeliveryFallbackError(
                      DataSourceErrorKind.InvalidData,
                      'Received a delta or up-to-date response without a basis.',
                      undefined,
                      fallbackTtlMs,
                      serverDirectedDelay,
                    ),
                  );
                  return;
                }
                data.fallbackToFDv1 = true;
                data.fdv1FallbackTtlMs = fallbackTtlMs;
                data.countAsSuccessfulPoll = true;
                this._logger?.warn(`Response header indicates to fallback to FDv1`);
                this._emitChangeSet(data);
                return;
              }

              if (fallbackToFDv1) {
                data.fallbackToFDv1 = true;
                data.fdv1FallbackTtlMs = fallbackTtlMs;
                if (!this._processResponseAsFDv1) {
                  data.countAsSuccessfulPoll = true;
                }
                this._logger?.warn(`Response header indicates to fallback to FDv1`);
              }
              if (missingBasis) {
                // The rejected response is never applied. Drop the cached response
                // before emitting the rejected result.
                this._invalidateCache();
              }
              this._emitChangeSet(data);
              if (missingBasis) {
                recordPollFailure();
                this._emitInterrupted(
                  bodyFailure(
                    DataSourceErrorKind.InvalidData,
                    'Received a delta or up-to-date response without a basis.',
                  ),
                );
              } else {
                reportValid();
                if (!requestSelector && !this._selectorGetter()) {
                  this._acceptedSelectorlessResponse = true;
                }
              }
            } else if (finalOutcome.type === 'error' || finalOutcome.type === 'serverError') {
              if (bufferDirectivePayloads) {
                emitFallback();
                return;
              }
              this._invalidateCache();
              recordPollFailure();
              this._emitInterrupted(
                finalOutcome.type === 'error'
                  ? bodyFailure(finalOutcome.errorKind, finalOutcome.message)
                  : new LDPollingError(
                      DataSourceErrorKind.Unknown,
                      finalOutcome.reason,
                      undefined,
                      true,
                      serverDirectedDelay,
                    ),
              );
            } else if (finalOutcome.type === 'goodbye') {
              if (bufferDirectivePayloads) {
                emitFallback();
                return;
              }
              const fallbackGoodbye = finalOutcome.fallback.fdv1Fallback && !this._processResponseAsFDv1;
              this._invalidateCache();
              if (!fallbackGoodbye) {
                recordPollFailure();
              }
              this._emitGoodbye(finalOutcome.reason, finalOutcome.fallback);
              if (fallbackGoodbye) {
                // A fallback goodbye is the first result. Do not apply payloads
                // that follow it or schedule another poll.
                return;
              }
            } else {
              if (bufferDirectivePayloads) {
                emitFallback();
                return;
              }
              this._invalidateCache();
              recordPollFailure();
              this._emitInterrupted(
                bodyFailure(
                  DataSourceErrorKind.InvalidData,
                  'Polling response contained no payload.',
                ),
              );
            }
          }
        } else if (fallbackToFDv1 && !this._processResponseAsFDv1) {
          // Emit the directive directly when a 200 or 304 response has no body
          // and carries a fallback directive.
          emitFallback();
          return;
        } else if (status !== undefined && status !== 304) {
          // A successful response with no body is malformed. It is not a
          // successful poll and must not count toward a retry reset. Drop the
          // cached response so the next poll refetches it instead of
          // revalidating an empty body.
          this._invalidateCache();
          recordPollFailure();
          this._emitInterrupted(
            bodyFailure(DataSourceErrorKind.InvalidData, 'Polling response missing body.'),
          );
        } else if (this._processResponseAsFDv1 || requestSelector || this._selectorGetter()) {
          // An unchanged poll is still a successful poll when the request
          // carried a basis. The orchestrator reports it so an interrupted
          // source can recover and count toward its reset. A requestor that
          // does not supply a status takes the same path.
          reportValid();
        } else if (this._acceptedSelectorlessResponse) {
          // The 304 revalidates the last accepted response.
          reportValid();
        } else {
          // A no-change answer for a request that carried no basis cannot be
          // valid because the source holds no data to be up to date about.
          this._invalidateCache();
          recordPollFailure();
          this._emitInterrupted(
            bodyFailure(
              DataSourceErrorKind.InvalidData,
              'Up-to-date response received without a basis',
            ),
          );
        }

        this._scheduleNextPoll(
          pollFailed ? (directedPollDelay ?? this._retryState.nextDelay) : sleepFor,
        );
      },
    );
    this._requestor.requestAllData(handleResponse, selectorAsQueryParams(requestSelector));
  }

  next(): Promise<FDv2SourceResult> {
    if (this._closed) {
      return Promise.resolve(shutdown());
    }
    if (!this._started) {
      this._started = true;
      try {
        this._poll();
      } catch (startError) {
        // A source that cannot start at all is an unexpected failure. Buffered
        // results, such as a goodbye, drain before the terminal result.
        this._stopped = true;
        this._queue.close(
          shutdown(errorInfoFromError(asError(startError)), NO_FALLBACK, 'unexpected'),
        );
      }
    }
    return this._queue.take();
  }

  close(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._stopped = true;
    if (this._timeoutHandle) {
      clearTimeout(this._timeoutHandle);
      this._timeoutHandle = undefined;
    }
    this._queue.close(shutdown());
  }
}
