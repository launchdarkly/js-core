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
  readServerDirectedDelayMs,
  RetryState,
  subsystem as subsystemCommon,
} from '@launchdarkly/js-sdk-common';

import { Flag } from '../evaluation/data/Flag';
import { Segment } from '../evaluation/data/Segment';
import { FlagsAndSegments, processFlag, processSegment } from '../store/serialization';
import {
  asPollingError,
  createLegacySynchronizer,
  GoodbyeSignal,
  httpStatusOf,
  snapshotHttpError,
} from './fdv2/LegacySourceAdapter';
import { resolveRequestorResponse } from './fdv2/RequestorResponse';
import Requestor from './Requestor';

export type PollingErrorHandler = (err: LDPollingError) => void;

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

// helper function to transform FDv1 response data into events the PayloadProcessor can parse
function processFDv1FlagsAndSegments(
  payloadProcessor: internal.PayloadProcessor,
  data: FlagsAndSegments,
) {
  const adaptor = internal.FDv1PayloadAdaptor(payloadProcessor);

  // FDv1 has no payload selector. An empty selector keeps a later FDv2 recovery
  // from resuming against a basis the FDv2 service never issued.
  adaptor.processFullTransfer(data);
}

/**
 * @internal
 */
export default class PollingProcessorFDv2
  implements subsystemCommon.DataSource, internal.Synchronizer
{
  private _stopped = false;
  private _timeoutHandle: any;

  private _orchestratorSynchronizer?: internal.Synchronizer;

  private readonly _retryState: RetryState;

  private _statusCallback?: (status: subsystemCommon.DataSourceState, err?: any) => void;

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
    private readonly _orchestratorSelectorGetter: () => string | undefined = () => undefined,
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

  private _scheduleNextPoll(
    delayMs: number,
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystemCommon.DataSourceState, err?: any) => void,
    selectorGetter?: () => string | undefined,
  ): void {
    this._timeoutHandle = setTimeout(
      () => {
        this._poll(dataCallback, statusCallback, selectorGetter);
      },
      Math.max(1, delayMs),
    );
  }

  private _poll(
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystemCommon.DataSourceState, err?: any) => void,
    selectorGetter?: () => string | undefined,
  ) {
    if (this._stopped) {
      return;
    }

    const startTime = monotonicNow();
    const requestSelector = selectorGetter?.();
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
            statusCallback(subsystemCommon.DataSourceState.Interrupted, fallbackErr);
            return;
          }
          statusCallback(subsystemCommon.DataSourceState.Closed, fallbackErr);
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
          // Every valid poll resets the processor backoff. The adapter's own
          // counter only governs result reporting.
          this._retryState.recordSuccess();
          statusCallback(
            subsystemCommon.DataSourceState.Valid,
            this._processResponseAsFDv1 && fallbackToFDv1
              ? new LDFlagDeliveryFallbackError(
                  DataSourceErrorKind.ErrorResponse,
                  'Response header indicates to fallback to FDv1',
                  undefined,
                  fallbackTtlMs,
                )
              : undefined,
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
            statusCallback(
              subsystemCommon.DataSourceState.Closed,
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
          statusCallback(
            subsystemCommon.DataSourceState.Interrupted,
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
          this._scheduleNextPoll(
            directedPollDelay ?? this._retryState.nextDelay,
            dataCallback,
            statusCallback,
            selectorGetter,
          );
          return;
        }

        const initMetadata = internal.initMetadataFromHeaders(headers);

        if (body) {
          // A response can both deliver a payload and fail, and each outcome
          // controls a different status report.
          let hadActionableError = false;
          let producedPayload = false;
          let payloadFailed = false;
          let missingBasis = false;
          let deferredFallback = false;
          let deferredGoodbye: { reason: string; fallback: internal.FallbackDirective } | undefined;
          // A goodbye without a directive still lets the poll continue. Its
          // buffered payloads are delivered first, and the next poll backs off.
          let deferredOrdinaryGoodbye:
            | { reason: string; fallback: internal.FallbackDirective }
            | undefined;
          const bufferDirectivePayloads = fallbackToFDv1 && !this._processResponseAsFDv1;
          const bufferedPayloads: Array<{ basis: boolean; data: any; missingBasis: boolean }> = [];
          let deliveringPayloads = false;
          let deliveredPayloads = false;
          const deliverBufferedPayloads = () => {
            deliveringPayloads = true;
            bufferedPayloads.forEach((entry) => dataCallback(entry.basis, entry.data));
            deliveringPayloads = false;
            deliveredPayloads = true;
          };
          try {
            const payloadProcessor = new internal.PayloadProcessor(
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
              (errorKind: DataSourceErrorKind, message: string) => {
                payloadFailed = true;
                // A per-event error can fire while the fallback directive is in flight.
                // Report the directive through the LDFlagDeliveryFallbackError path so the
                // orchestrator still engages FDv1. An ordinary failure result would let the
                // orchestrator continue to the next FDv2 source.
                if (bufferDirectivePayloads) {
                  deferredFallback = true;
                  return;
                }
                hadActionableError = true;
                recordPollFailure();
                statusCallback(
                  subsystemCommon.DataSourceState.Interrupted,
                  bodyFailure(errorKind, message),
                );
              },
              this._logger,
            );

            // Processing stops at the first result-producing event. Later
            // events are ignored.
            payloadProcessor.addGoodbyeListener((reason, fallback) => {
              payloadFailed = true;
              // A fallback-carrying goodbye defers its signal so a valid payload
              // in the same response is delivered first.
              if (bufferDirectivePayloads) {
                deferredFallback = true;
                return;
              }
              if (fallback.fdv1Fallback && !this._processResponseAsFDv1) {
                deferredGoodbye = { reason, fallback };
                return;
              }
              // Without a directive, a goodbye is an ordinary interruption.
              // Deliver any completed payloads first.
              deferredOrdinaryGoodbye = { reason, fallback };
            });
            payloadProcessor.addServerErrorListener((_id, reason) => {
              payloadFailed = true;
              if (bufferDirectivePayloads) {
                deferredFallback = true;
                return;
              }
              hadActionableError = true;
              recordPollFailure();
              statusCallback(
                subsystemCommon.DataSourceState.Interrupted,
                new LDPollingError(
                  DataSourceErrorKind.Unknown,
                  reason,
                  undefined,
                  true,
                  serverDirectedDelay,
                ),
              );
            });

            // A 200 response can carry a valid payload and the fallback directive together.
            // The directive must be delivered with the payload. Attach a fallbackToFDv1
            // marker to the data object so the orchestrator switches to FDv1 after it applies
            // the payload. Payloads are buffered until the response outcome is known.
            payloadProcessor.addPayloadListener((payload) => {
              producedPayload = true;
              if (payload.type === 'full') {
                hasBasis = !!payload.state;
              } else if (!hasBasis) {
                // A delta or up-to-date response without a basis is rejected by
                // the orchestrator. Do not count it as a successful poll.
                missingBasis = true;
              }
              const data: {
                initMetadata: any;
                payload: any;
                fallbackToFDv1?: boolean;
                fdv1FallbackTtlMs?: number;
                countAsSuccessfulPoll?: boolean;
              } = {
                initMetadata,
                payload,
              };
              bufferedPayloads.push({
                basis: payload.type === 'full' && !!payload.state,
                data,
                missingBasis: payload.type !== 'full' && !hasBasis,
              });
            });

            this._logger?.debug(`Got body: ${body}`);

            if (!this._processResponseAsFDv1) {
              const parsed = JSON.parse(body) as internal.FDv2EventsCollection;
              for (const event of parsed.events) {
                const eventResult = payloadProcessor.processEvent(event);
                if (eventResult.type !== 'none') {
                  break;
                }
              }
            } else {
              const parsed = JSON.parse(body) as FlagsAndSegments;
              processFDv1FlagsAndSegments(payloadProcessor, parsed);
            }

            if (bufferDirectivePayloads) {
              // Deliver every valid payload first, then expose the directive on the last one.
              const validEntries = bufferedPayloads.filter((entry) => !entry.missingBasis);
              const valid = producedPayload && !payloadFailed && !missingBasis;
              validEntries.forEach((entry, index) => {
                if (index === validEntries.length - 1) {
                  entry.data.fallbackToFDv1 = true;
                  entry.data.fdv1FallbackTtlMs = fallbackTtlMs;
                  if (valid) {
                    entry.data.countAsSuccessfulPoll = true;
                  }
                  this._logger?.warn(`Response header indicates to fallback to FDv1`);
                }
                dataCallback(entry.basis, entry.data);
              });
              if (missingBasis) {
                // A delta without a basis is a protocol violation. The orchestrator
                // still needs the fallback directive to leave FDv2.
                this._invalidateCache();
                statusCallback(
                  subsystemCommon.DataSourceState.Interrupted,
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
              if (deferredFallback || !producedPayload) {
                emitFallback();
              }
              return;
            }
            if (deferredGoodbye) {
              // A fallback goodbye is the first result. Do not apply payloads
              // that follow it or schedule another poll.
              statusCallback(
                subsystemCommon.DataSourceState.Interrupted,
                new GoodbyeSignal(deferredGoodbye.reason, deferredGoodbye.fallback),
              );
              return;
            }
            if (hadActionableError) {
              // The error handler already routed the interruption; buffered
              // payloads stay suppressed. The body was never applied, so drop
              // the cached response and refetch.
              this._invalidateCache();
            } else if (deferredOrdinaryGoodbye) {
              // Deliver every valid payload, then report the goodbye. The
              // processor polls again with the failure backoff.
              deliverBufferedPayloads();
              if (
                producedPayload &&
                !requestSelector &&
                !this._orchestratorSelectorGetter() &&
                !missingBasis
              ) {
                this._acceptedSelectorlessResponse = true;
              }
              recordPollFailure();
              statusCallback(
                subsystemCommon.DataSourceState.Interrupted,
                new GoodbyeSignal(deferredOrdinaryGoodbye.reason, deferredOrdinaryGoodbye.fallback),
              );
            } else if (bufferedPayloads.length === 0) {
              this._invalidateCache();
              recordPollFailure();
              statusCallback(
                subsystemCommon.DataSourceState.Interrupted,
                bodyFailure(
                  DataSourceErrorKind.InvalidData,
                  'Polling response contained no payload.',
                ),
              );
            } else {
              deliveringPayloads = true;
              bufferedPayloads.forEach((entry) => {
                if (fallbackToFDv1) {
                  entry.data.fallbackToFDv1 = true;
                  entry.data.fdv1FallbackTtlMs = fallbackTtlMs;
                  if (!this._processResponseAsFDv1) {
                    entry.data.countAsSuccessfulPoll = true;
                  }
                  this._logger?.warn(`Response header indicates to fallback to FDv1`);
                }
                dataCallback(entry.basis, entry.data);
              });
              deliveringPayloads = false;
              deliveredPayloads = true;
              if (missingBasis) {
                this._invalidateCache();
                recordPollFailure();
                statusCallback(
                  subsystemCommon.DataSourceState.Interrupted,
                  bodyFailure(
                    DataSourceErrorKind.InvalidData,
                    'Received a delta or up-to-date response without a basis.',
                  ),
                );
              } else {
                reportValid();
                if (!requestSelector && !this._orchestratorSelectorGetter()) {
                  this._acceptedSelectorlessResponse = true;
                }
              }
            }
          } catch (parseError) {
            if (deliveringPayloads || deliveredPayloads) {
              // A callback threw after delivery started. Do not treat it as a
              // parse failure or replay payloads that were already delivered.
              // The once wrapper ignores any re-invocation from the requestor.
              throw parseError;
            }
            // The body could not be parsed, so it was never applied. Drop the
            // cached response so the next poll refetches it instead of
            // revalidating it.
            this._invalidateCache();
            // We could not parse this JSON. Report the problem and fall through to
            // start another poll.
            this._logger?.error('Response contained invalid data');
            this._logger?.debug(`${err} - Body follows: ${body}`);

            // The fallback directive must be honored even when the body could not be parsed.
            // Emit it before the generic Interrupted status callback below so the directive
            // is not lost.
            if (fallbackToFDv1 && !this._processResponseAsFDv1) {
              emitFallback();
              return;
            }

            recordPollFailure();
            statusCallback(
              subsystemCommon.DataSourceState.Interrupted,
              bodyFailure(DataSourceErrorKind.InvalidData, 'Malformed data in polling response'),
            );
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
          statusCallback(
            subsystemCommon.DataSourceState.Interrupted,
            bodyFailure(DataSourceErrorKind.InvalidData, 'Polling response missing body.'),
          );
        } else if (
          this._processResponseAsFDv1 ||
          requestSelector ||
          this._orchestratorSelectorGetter()
        ) {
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
          statusCallback(
            subsystemCommon.DataSourceState.Interrupted,
            bodyFailure(
              DataSourceErrorKind.InvalidData,
              'Up-to-date response received without a basis',
            ),
          );
        }

        this._scheduleNextPoll(
          pollFailed ? (directedPollDelay ?? this._retryState.nextDelay) : sleepFor,
          dataCallback,
          statusCallback,
          selectorGetter,
        );
      },
    );
    this._requestor.requestAllData(handleResponse, selectorAsQueryParams(requestSelector));
  }

  start(
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystemCommon.DataSourceState, err?: any) => void,
    selectorGetter?: () => string | undefined,
  ) {
    this._statusCallback = statusCallback; // hold reference for usage in stop()
    this._acceptedSelectorlessResponse = false;
    statusCallback(subsystemCommon.DataSourceState.Initializing);
    this._poll(dataCallback, statusCallback, selectorGetter);
  }

  stop() {
    if (this._timeoutHandle) {
      clearTimeout(this._timeoutHandle);
      this._timeoutHandle = undefined;
    }
    this._statusCallback?.(subsystemCommon.DataSourceState.Closed);
    this._stopped = true;
    this._statusCallback = undefined;
  }

  next(): Promise<internal.FDv2SourceResult> {
    this._orchestratorSynchronizer ??= createLegacySynchronizer(
      this,
      'polling',
      this._orchestratorSelectorGetter,
      this._logger,
    );
    return this._orchestratorSynchronizer.next();
  }

  close(): void {
    // Always close through the adapter so a close before the first next() is
    // remembered. A later next() then returns shutdown instead of starting.
    this._orchestratorSynchronizer ??= createLegacySynchronizer(
      this,
      'polling',
      this._orchestratorSelectorGetter,
      this._logger,
    );
    this._orchestratorSynchronizer.close();
  }
}
