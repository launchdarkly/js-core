import {
  DataSourceErrorKind,
  httpErrorMessage,
  internal,
  readServerDirectedDelayMs,
  LDFlagDeliveryFallbackError,
  LDLogger,
  LDPollingError,
  once,
  subsystem as subsystemCommon,
} from '@launchdarkly/js-sdk-common';

import { Flag } from '../evaluation/data/Flag';
import { Segment } from '../evaluation/data/Segment';
import { processFlag, processSegment } from '../store/serialization';
import { createLegacyInitializer } from './fdv2/LegacySourceAdapter';
import { resolveRequestorResponse } from './fdv2/RequestorResponse';
import Requestor from './Requestor';

/**
 * @internal
 */
export default class OneShotInitializerFDv2
  implements subsystemCommon.DataSource, internal.Initializer
{
  private _stopped = false;
  private _orchestratorInitializer?: internal.Initializer;

  constructor(
    private readonly _requestor: Requestor,
    private readonly _logger?: LDLogger,
  ) {}

  start(
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystemCommon.DataSourceState, err?: any) => void,
  ) {
    statusCallback(subsystemCommon.DataSourceState.Initializing);

    this._logger?.debug('Performing initialization request to LaunchDarkly for feature flag data.');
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

        const { fallbackDirective, status: resolvedStatus } = resolveRequestorResponse(
          headers,
          fallbackToFDv1,
          fallbackDirectiveOrStatus,
          statusArg,
        );

        const serverDirectedDelay = readServerDirectedDelayMs(headers);

        // Helper used to emit the FDv1 fallback signal once any accompanying payload has been
        // applied. Callers should `return` immediately after invoking it.
        let fallbackEmitted = false;
        const emitFallback = () => {
          if (fallbackEmitted) {
            return;
          }
          fallbackEmitted = true;
          if (err instanceof LDFlagDeliveryFallbackError) {
            // The requestor already built this error with its HTTP status and
            // fallback TTL. Reuse it so neither is lost or rephrased.
            this._logger?.warn(err.message);
            statusCallback(subsystemCommon.DataSourceState.Closed, err);
            return;
          }
          const message = err
            ? httpErrorMessage(err, 'initializer', 'falling back to FDv1')
            : `Response header indicates to fallback to FDv1`;
          this._logger?.warn(message);
          statusCallback(
            subsystemCommon.DataSourceState.Closed,
            new LDFlagDeliveryFallbackError(
              DataSourceErrorKind.ErrorResponse,
              message,
              err?.status ?? resolvedStatus,
              fallbackDirective.fdv1FallbackTtlMs,
              serverDirectedDelay,
            ),
          );
        };

        if (err) {
          // An error response can still carry the fallback directive. Emit the directive in
          // that case so the orchestrator can hand off to the FDv1 fallback synchronizer.
          if (fallbackToFDv1) {
            emitFallback();
            return;
          }

          const status = err.status ?? resolvedStatus;
          const message = httpErrorMessage(err, 'initializer', 'initializer does not retry');
          this._logger?.error(message);
          statusCallback(
            subsystemCommon.DataSourceState.Closed,
            new LDPollingError(
              // A failure with no HTTP status is a transport failure, not an
              // error response.
              status === undefined
                ? DataSourceErrorKind.NetworkError
                : DataSourceErrorKind.ErrorResponse,
              message,
              status,
              true,
              serverDirectedDelay,
            ),
          );
          return;
        }

        if (!body) {
          if (fallbackToFDv1) {
            emitFallback();
            return;
          }
          statusCallback(
            subsystemCommon.DataSourceState.Closed,
            new LDPollingError(
              DataSourceErrorKind.InvalidData,
              'One shot initializer response missing body.',
              undefined,
              true,
              serverDirectedDelay,
            ),
          );
          return;
        }

        const initMetadata = internal.initMetadataFromHeaders(headers);

        const payloadProcessor = internal.createPayloadProcessor(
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

        let outcome: internal.PayloadEventResult = { type: 'none' };
        try {
          const parsed = JSON.parse(body) as internal.FDv2EventsCollection;
          // A result-producing event ends processing. Later events, including
          // errors, are ignored. A goodbye does not terminate a one-shot
          // initializer. A goodbye-carried directive applies to Synchronizers only.
          for (const event of parsed.events) {
            outcome = payloadProcessor.processEvent(event);
            if (
              outcome.type === 'payload' ||
              outcome.type === 'error' ||
              outcome.type === 'serverError'
            ) {
              break;
            }
          }
        } catch (parseError: any) {
          // We could not parse this JSON. Report the problem.
          this._logger?.error('Response contained invalid data');
          this._logger?.debug(`${parseError} - Body follows: ${body}`);
          if (fallbackToFDv1) {
            // Even when the accompanying body could not be parsed, the directive must still
            // be honored so we don't get stuck retrying FDv2 indefinitely. No payload was
            // applied here, so the status callback path is safe.
            emitFallback();
            return;
          }
          statusCallback(
            subsystemCommon.DataSourceState.Closed,
            new LDPollingError(
              DataSourceErrorKind.InvalidData,
              'Malformed data in polling response',
              undefined,
              true,
              serverDirectedDelay,
            ),
          );
          return;
        }

        if (outcome.type === 'error' || outcome.type === 'serverError') {
          // If a per-event error fires while the fallback directive is in flight, route it
          // through the LDFlagDeliveryFallbackError path so the orchestrator still engages
          // FDv1. An ordinary LDPollingError reports a plain interruption, so the
          // orchestrator would move on to the next source and the directive would be lost.
          if (fallbackToFDv1) {
            emitFallback();
            return;
          }
          statusCallback(
            subsystemCommon.DataSourceState.Interrupted,
            outcome.type === 'error'
              ? new LDPollingError(
                  outcome.errorKind,
                  outcome.message,
                  undefined,
                  true,
                  serverDirectedDelay,
                )
              : new LDPollingError(
                  DataSourceErrorKind.Unknown,
                  outcome.reason,
                  undefined,
                  true,
                  serverDirectedDelay,
                ),
          );
          return;
        }

        if (outcome.type === 'payload') {
          const payload = outcome.payload;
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
          dataCallback(payload.type === 'full' && !!payload.state, data);
        } else if (fallbackToFDv1) {
          // A zero-payload response has no data callback to carry the directive, so
          // surface it explicitly.
          emitFallback();
          return;
        }

        statusCallback(subsystemCommon.DataSourceState.Valid);

        // The fallback directive (if any) was already attached to the data callback above,
        // so the orchestrator engages the FDv1 fallback from that result. Just close out.
        statusCallback(subsystemCommon.DataSourceState.Closed);
      },
    );
    this._requestor.requestAllData(handleResponse);
  }

  stop() {
    this._stopped = true;
  }

  run(): Promise<internal.FDv2SourceResult> {
    this._orchestratorInitializer ??= createLegacyInitializer(this, this._logger);
    return this._orchestratorInitializer.run();
  }

  close(): void {
    // Always close through the adapter so a close before the first run() is
    // remembered. A later run() then returns shutdown instead of starting.
    this._orchestratorInitializer ??= createLegacyInitializer(this, this._logger);
    this._orchestratorInitializer.close();
  }
}
