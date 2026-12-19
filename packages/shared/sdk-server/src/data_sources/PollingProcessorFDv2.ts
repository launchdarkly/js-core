import {
  DataSourceErrorKind,
  httpErrorMessage,
  internal,
  isHttpRecoverable,
  LDFlagDeliveryFallbackError,
  LDLogger,
  LDPollingError,
  monotonicNow,
  subsystem as subsystemCommon,
} from '@launchdarkly/js-sdk-common';

import { Flag } from '../evaluation/data/Flag';
import { Segment } from '../evaluation/data/Segment';
import { FlagsAndSegments, processFlag, processSegment } from '../store/serialization';
import {
  asPollingError,
  createLegacySynchronizer,
  readFallbackTtlMs,
} from './fdv2/LegacySourceAdapter';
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

  // True once the orchestrator interface drives this source. Some reports differ
  // between the two contracts; the callback path must stay unchanged.
  private _orchestratorMode = false;

  private _orchestratorSynchronizer?: internal.Synchronizer;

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
    private readonly _orchestratorSelectorGetter: () => string | undefined = () => undefined,
  ) {}

  private _poll(
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystemCommon.DataSourceState, err?: any) => void,
    selectorGetter?: () => string | undefined,
  ) {
    if (this._stopped) {
      return;
    }

    const startTime = monotonicNow();
    this._logger?.debug('Polling LaunchDarkly for feature flag updates');
    this._requestor.requestAllData((err, body, headers, fallbackToFDv1, status) => {
      if (this._stopped) {
        return;
      }

      const fallbackTtlMs = fallbackToFDv1 ? readFallbackTtlMs(headers) : undefined;
      const serverDirectedDelay = internal.readServerDirectedDelayMs(headers);

      const elapsed = monotonicNow() - startTime;
      const sleepFor = Math.max(this._pollInterval * 1000 - elapsed, 0);
      const nextPollDelay =
        serverDirectedDelay !== undefined
          ? Math.max(serverDirectedDelay, this._pollInterval * 1000)
          : sleepFor;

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
                fallbackTtlMs,
                serverDirectedDelay,
              );
        this._logger?.warn(fallbackErr.message);
        statusCallback(subsystemCommon.DataSourceState.Closed, fallbackErr);
      };

      this._logger?.debug('Elapsed: %d ms, sleeping for %d ms', elapsed, sleepFor);
      if (err) {
        // The fallback directive can ride along on either an error or a successful response.
        // Honor it before any other error handling so we always switch to FDv1 when asked.
        if (fallbackToFDv1 || err instanceof LDFlagDeliveryFallbackError) {
          emitFallback();
          return;
        }

        const { status } = err;
        if (status && !isHttpRecoverable(status)) {
          const message = httpErrorMessage(err, 'polling request');
          this._logger?.error(message);
          statusCallback(
            subsystemCommon.DataSourceState.Closed,
            new LDPollingError(
              DataSourceErrorKind.ErrorResponse,
              message,
              status,
              false,
              serverDirectedDelay,
            ),
          );
          // It is not recoverable, return and do not trigger another poll.
          return;
        }

        const message = httpErrorMessage(err, 'polling request', 'will retry');
        // Report the interruption without an error, because this processor polls again after the
        // poll interval. If the status has an error, the composite data source stops this
        // processor and starts a new one after its backoff delay. That delay can be shorter than
        // the poll interval.
        // The orchestrator path needs the error detail to classify the failure. The
        // callback path must not receive it. The composite data source stops
        // this processor when an interruption carries an error.
        if (this._orchestratorMode) {
          const pollingError = asPollingError(err);
          const reportedError =
            serverDirectedDelay !== undefined && pollingError.serverDirectedDelay === undefined
              ? new LDPollingError(
                  pollingError.kind,
                  pollingError.message,
                  pollingError.status,
                  pollingError.recoverable,
                  serverDirectedDelay,
                )
              : pollingError;
          statusCallback(subsystemCommon.DataSourceState.Interrupted, reportedError);
        } else {
          statusCallback(subsystemCommon.DataSourceState.Interrupted);
        }
        this._logger?.warn(message);
        // schedule poll
        this._timeoutHandle = setTimeout(() => {
          this._poll(dataCallback, statusCallback, selectorGetter);
        }, nextPollDelay);
        return;
      }

      const initMetadata = internal.initMetadataFromHeaders(headers);

      if (body) {
        try {
          // Set when the payload processor reports an error for this response.
          let payloadFailed = false;
          // Set when the response delivers at least one payload.
          let producedPayload = false;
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
              // If a per-event error fires while the fallback directive is in flight, route
              // it through the LDFlagDeliveryFallbackError path so CompositeDataSource still
              // engages FDv1. Otherwise the directive would be lost: the composite's status
              // handler would treat the LDPollingError as an ordinary failure and fall
              // through to the next FDv2 source.
              if (fallbackToFDv1) {
                emitFallback();
                return;
              }
              statusCallback(
                subsystemCommon.DataSourceState.Interrupted,
                new LDPollingError(errorKind, message, undefined, true, serverDirectedDelay),
              );
            },
            this._logger,
          );

          // When the fallback directive rides along on a 200 response with a valid payload,
          // the directive must be applied atomically with the data callback. CompositeData-
          // Source disables its callback handler as soon as basis-during-init arrives or an
          // error status is reported, so a separate status callback emitted afterwards
          // would be silently dropped. Instead, attach a fallbackToFDv1 marker to the data
          // object: CompositeDataSource will swap its synchronizer list to FDv1 before
          // resolving the switchToSync transition.
          payloadProcessor.addPayloadListener((payload) => {
            producedPayload = true;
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
              data.fdv1FallbackTtlMs = fallbackTtlMs;
              this._logger?.warn(`Response header indicates to fallback to FDv1`);
            }
            dataCallback(payload.type === 'full' && !!payload.state, data);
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

          // The fallback directive (if any) was attached to the data callback above so
          // CompositeDataSource has already taken over the transition. Skip the Valid
          // status report and the next-poll scheduling in that case.
          if (fallbackToFDv1) {
            return;
          }

          // A payload that failed to process, or a response that produced no
          // payload at all, is not a successful poll. Do not report Valid, and
          // drop the cached response so the next poll refetches a body that
          // was never applied.
          if (payloadFailed || !producedPayload) {
            this._requestor.invalidateETagCache();
            if (!payloadFailed && this._orchestratorMode) {
              statusCallback(
                subsystemCommon.DataSourceState.Interrupted,
                new LDPollingError(
                  DataSourceErrorKind.InvalidData,
                  'Polling response contained no payload.',
                  undefined,
                  true,
                  serverDirectedDelay,
                ),
              );
            }
          } else {
            statusCallback(subsystemCommon.DataSourceState.Valid);
          }
        } catch {
          // The body could not be parsed, so it was never applied. Drop the
          // cached response so the next poll refetches it instead of
          // revalidating it.
          this._requestor.invalidateETagCache();
          // We could not parse this JSON. Report the problem and fallthrough to
          // start another poll.
          this._logger?.error('Response contained invalid data');
          this._logger?.debug(`${err} - Body follows: ${body}`);

          // The fallback directive must be honored even when the body could not be parsed.
          // Emit it BEFORE the generic Interrupted/LDPollingError status callback below --
          // CompositeDataSource disables its callback handler on the first error status,
          // so the LDFlagDeliveryFallbackError must be emitted first or the directive is
          // silently dropped and the SDK retries FDv2 sources.
          if (fallbackToFDv1) {
            emitFallback();
            return;
          }

          statusCallback(
            subsystemCommon.DataSourceState.Interrupted,
            new LDPollingError(
              DataSourceErrorKind.InvalidData,
              'Malformed data in polling response',
              undefined,
              true,
              serverDirectedDelay,
            ),
          );
        }
      } else if (fallbackToFDv1) {
        // 200/304 with no body but a fallback directive: emit the directive directly.
        emitFallback();
        return;
      } else if (status !== undefined && status !== 304) {
        // A successful response with no body is malformed. It is not a
        // successful poll and must not count toward a retry reset. Drop the
        // cached response so the next poll refetches it instead of
        // revalidating an empty body.
        this._requestor.invalidateETagCache();
        if (this._orchestratorMode) {
          statusCallback(
            subsystemCommon.DataSourceState.Interrupted,
            new LDPollingError(
              DataSourceErrorKind.InvalidData,
              'Polling response missing body.',
              undefined,
              true,
              serverDirectedDelay,
            ),
          );
        }
      } else if (this._orchestratorMode) {
        // An unchanged poll is still a successful poll. The orchestrator path
        // reports it so an interrupted source can recover and count toward
        // its reset. A requestor that does not supply a status takes the
        // same path, which preserves its previous behavior.
        statusCallback(subsystemCommon.DataSourceState.Valid);
      }

      // schedule poll
      this._timeoutHandle = setTimeout(() => {
        this._poll(dataCallback, statusCallback, selectorGetter);
      }, nextPollDelay);
    }, selectorAsQueryParams(selectorGetter?.()));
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
    this._orchestratorMode = true;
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
