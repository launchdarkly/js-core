import {
  classifyHttpStatus,
  createAfterConsecutiveSuccesses,
  createRetryState,
  DataSourceErrorKind,
  httpErrorMessage,
  internal,
  isHttpRecoverable,
  LDFlagDeliveryFallbackError,
  LDLogger,
  LDPollingError,
  subsystem as subsystemCommon,
} from '@launchdarkly/js-sdk-common';
import type { RetryState } from '@launchdarkly/js-sdk-common';

import { Flag } from '../evaluation/data/Flag';
import { Segment } from '../evaluation/data/Segment';
import { FlagsAndSegments, processFlag, processSegment } from '../store/serialization';
import { createLegacySynchronizer } from './fdv2/LegacySourceAdapter';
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

// helper function to transform FDv1 response data into events the PayloadProcessor can parse
function processFDv1FlagsAndSegments(
  payloadProcessor: internal.PayloadProcessor,
  data: FlagsAndSegments,
) {
  const adaptor = internal.FDv1PayloadAdaptor(payloadProcessor);

  adaptor.useSelector('FDv1Fallback').processFullTransfer(data);
}

/**
 * @internal
 */
export default class PollingProcessorFDv2
  implements subsystemCommon.DataSource, internal.Synchronizer
{
  private _stopped = false;
  private _timeoutHandle: any;

  private _pullSynchronizer?: internal.Synchronizer;

  private _pullMode = false;
  private readonly _retryState: RetryState;

  private _statusCallback?: (status: subsystemCommon.DataSourceState, err?: any) => void;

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
    private readonly _pullSelectorGetter: () => string | undefined = () => undefined,
  ) {
    this._retryState = createRetryState({
      normalInitialDelayMs: 1000,
      normalCeilingMs: 30000,
      extendedInitialDelayMs: 300000,
      extendedCeilingMs: 3600000,
      resetPolicy: createAfterConsecutiveSuccesses(2),
      operatingCadenceMs: 1000 * this._pollInterval,
    });
  }

  private _scheduleNextPoll(
    cadenceDelayMs: number,
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystemCommon.DataSourceState, err?: any) => void,
    selectorGetter?: () => string | undefined,
  ): void {
    const delayMs = this._pullMode ? this._retryState.nextDelay : cadenceDelayMs;
    this._timeoutHandle = setTimeout(() => {
      this._poll(dataCallback, statusCallback, selectorGetter);
    }, delayMs);
  }

  private _poll(
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystemCommon.DataSourceState, err?: any) => void,
    selectorGetter?: () => string | undefined,
  ) {
    if (this._stopped) {
      return;
    }

    const startTime = Date.now();
    this._logger?.debug('Polling LaunchDarkly for feature flag updates');
    this._requestor.requestAllData(
      (
        err,
        body,
        headers,
        fallbackToFDv1,
        fallbackDirective: internal.FallbackDirective = { fdv1Fallback: false },
      ) => {
        if (this._stopped) {
          return;
        }

        const elapsed = Date.now() - startTime;
        const sleepFor = Math.max(this._pollInterval * 1000 - elapsed, 0);

        // Helper to emit the terminal FDv1 fallback signal. Callers must `return` after
        // invoking this; no further poll is scheduled.
        const emitFallback = () => {
          const fallbackErr =
            err instanceof LDFlagDeliveryFallbackError
              ? err
              : new LDFlagDeliveryFallbackError(
                  DataSourceErrorKind.ErrorResponse,
                  err
                    ? httpErrorMessage(err, 'polling request', 'falling back to FDv1')
                    : `Response header indicates to fallback to FDv1`,
                  err?.status,
                  fallbackDirective.fdv1FallbackTtlMs,
                );
          this._logger?.warn(fallbackErr.message);
          statusCallback(subsystemCommon.DataSourceState.Closed, fallbackErr);
        };

        this._logger?.debug('Elapsed: %d ms, sleeping for %d ms', elapsed, sleepFor);
        if (err) {
          if (this._pullMode) {
            this._retryState.recordFailure(
              typeof err.status === 'number' ? classifyHttpStatus(err.status) : 'normal',
            );
          }
          // The fallback directive can ride along on either an error or a successful response.
          // Honor it before any other error handling so we always switch to FDv1 when asked.
          if (fallbackToFDv1 || err instanceof LDFlagDeliveryFallbackError) {
            emitFallback();
            // The orchestrator never restarts a running synchronizer, so the
            // FDv1 fallback source must keep its own polling cadence.
            // A repeated directive must not stop the FDv1 fallback source from
            // polling. Non-recoverable errors still park through the orchestrator.
            if (this._processResponseAsFDv1 && !(err.status && !isHttpRecoverable(err.status))) {
              this._scheduleNextPoll(sleepFor, dataCallback, statusCallback, selectorGetter);
            }
            return;
          }

          const { status } = err;
          if (status && !isHttpRecoverable(status)) {
            const message = httpErrorMessage(err, 'polling request');
            this._logger?.error(message);
            statusCallback(
              subsystemCommon.DataSourceState.Closed,
              new LDPollingError(DataSourceErrorKind.ErrorResponse, message, status, false),
            );
            // It is not recoverable, return and do not trigger another poll.
            return;
          }

          const message = httpErrorMessage(err, 'polling request', 'will retry');
          // Report the interruption without an error, because this processor polls again after the
          // poll interval. If the status has an error, the consumer may stop this processor and
          // start a new one after a backoff delay. That delay can be shorter than the poll
          // interval.
          statusCallback(subsystemCommon.DataSourceState.Interrupted);
          this._logger?.warn(message);
          // schedule poll
          this._scheduleNextPoll(sleepFor, dataCallback, statusCallback, selectorGetter);
          return;
        }

        const initMetadata = internal.initMetadataFromHeaders(headers);

        if (body) {
          // One actionable protocol error anywhere in the response makes the
          // whole poll a failure. Payload delivery and the Valid report are
          // suppressed for the entire response.
          // There is no per-event rollback, so a partially applied response
          // would leave the store with mixed data.
          let hadActionableError = false;
          const deliveredPayloads: { basis: boolean; data: any }[] = [];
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
                hadActionableError = true;
                // If the per-event error fires while the fallback directive is in flight, route
                // it through the LDFlagDeliveryFallbackError path so the orchestrator still
                // engages FDv1. An ordinary LDPollingError reports a plain interruption, so
                // the directive would be lost.
                if (fallbackToFDv1) {
                  emitFallback();
                  return;
                }
                statusCallback(
                  subsystemCommon.DataSourceState.Interrupted,
                  new LDPollingError(errorKind, message),
                );
              },
              this._logger,
            );

            // When the fallback directive rides along on a 200 response with a valid payload,
            // attach a fallbackToFDv1 marker to the data object so the directive is
            // delivered atomically with the payload. The legacy adapter carries the marker
            // into the source result, and the orchestrator engages the FDv1 fallback in the
            // same step as the payload.
            payloadProcessor.addPayloadListener((payload) => {
              const data: {
                initMetadata: any;
                payload: any;
                fallbackToFDv1?: boolean;
                fdv1FallbackTtlMs?: number;
              } = {
                initMetadata,
                payload,
              };
              if (fallbackToFDv1) {
                data.fallbackToFDv1 = true;
                data.fdv1FallbackTtlMs = fallbackDirective.fdv1FallbackTtlMs;
                this._logger?.warn(`Response header indicates to fallback to FDv1`);
              }
              // The payload is buffered behind the poll's health outcome, so a
              // trailing actionable error suppresses it entirely.
              deliveredPayloads.push({ basis: payload.type === 'full' && !!payload.state, data });
            });

            this._logger?.debug(`Got body: ${body}`);

            if (!this._processResponseAsFDv1) {
              // FDv2 case
              const parsed = JSON.parse(body) as internal.FDv2EventsCollection;
              payloadProcessor.processEvents(parsed.events);
            } else {
              // FDv1 case
              const parsed = JSON.parse(body) as FlagsAndSegments;
              processFDv1FlagsAndSegments(payloadProcessor, parsed);
            }

            if (hadActionableError) {
              if (this._pullMode) {
                this._retryState.recordFailure('normal');
              }
            } else {
              deliveredPayloads.forEach(({ basis, data }) => dataCallback(basis, data));
              if (fallbackToFDv1 && deliveredPayloads.length === 0) {
                // A zero-payload response has no data callback to carry the directive, so
                // surface it explicitly.
                emitFallback();
                if (this._processResponseAsFDv1) {
                  this._scheduleNextPoll(sleepFor, dataCallback, statusCallback, selectorGetter);
                }
                return;
              }
              // The fallback directive (if any) was attached to the data callback above, so
              // the orchestrator takes over the transition from that result. Skip the Valid
              // status report. The FDv1 fallback source instead keeps its own polling
              // cadence and reports Valid on a repeated directive.
              if (fallbackToFDv1 && !this._processResponseAsFDv1) {
                return;
              }

              if (this._pullMode) {
                this._retryState.recordSuccess();
              }
              statusCallback(subsystemCommon.DataSourceState.Valid);
            }
          } catch {
            // We could not parse this JSON. Report the problem and fall through to
            // scheduling another poll.
            this._logger?.error('Response contained invalid data');
            this._logger?.debug(`${err} - Body follows: ${body}`);

            // The fallback directive must be honored even when the body could not be
            // parsed, or the SDK retries FDv2 indefinitely. Emit the fallback signal
            // instead of the generic parse-error status below.
            if (fallbackToFDv1) {
              emitFallback();
              // A repeated directive must not stop the FDv1 fallback source
              // from polling; there is no HTTP error to park on here.
              if (this._processResponseAsFDv1) {
                this._scheduleNextPoll(sleepFor, dataCallback, statusCallback, selectorGetter);
              }
              return;
            }

            if (this._pullMode) {
              this._retryState.recordFailure('normal');
            }
            statusCallback(
              subsystemCommon.DataSourceState.Interrupted,
              new LDPollingError(
                DataSourceErrorKind.InvalidData,
                'Malformed data in polling response',
              ),
            );
          }
        } else if (fallbackToFDv1) {
          emitFallback();
          // A repeated directive must not stop the FDv1 fallback source from
          // polling; there is no HTTP error to park on here.
          if (this._processResponseAsFDv1) {
            this._scheduleNextPoll(sleepFor, dataCallback, statusCallback, selectorGetter);
          }
          return;
        } else if (body === null) {
          if (selectorGetter?.()) {
            if (this._pullMode) {
              this._retryState.recordSuccess();
            }
            statusCallback(subsystemCommon.DataSourceState.Valid);
          } else {
            if (this._pullMode) {
              this._retryState.recordFailure('normal');
            }
            statusCallback(
              subsystemCommon.DataSourceState.Interrupted,
              new LDPollingError(
                DataSourceErrorKind.InvalidData,
                'Up-to-date response received without a basis',
              ),
            );
          }
        }

        // schedule poll
        this._scheduleNextPoll(sleepFor, dataCallback, statusCallback, selectorGetter);
      },
      selectorAsQueryParams(selectorGetter?.()),
    );
  }

  start(
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystemCommon.DataSourceState, err?: any) => void,
    selectorGetter?: () => string | undefined,
  ) {
    this._statusCallback = statusCallback; // hold reference for usage in stop()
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
    this._pullMode = true;
    this._pullSynchronizer ??= createLegacySynchronizer(this, 'polling', this._pullSelectorGetter);
    return this._pullSynchronizer.next();
  }

  close(): void {
    if (this._pullSynchronizer) {
      this._pullSynchronizer.close();
    } else {
      this.stop();
    }
  }
}
