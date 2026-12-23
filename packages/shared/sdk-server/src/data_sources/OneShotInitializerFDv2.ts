import {
  DataSourceErrorKind,
  httpErrorMessage,
  internal,
  readServerDirectedDelayMs,
  LDFlagDeliveryFallbackError,
  LDLogger,
  LDPollingError,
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
    this._requestor.requestAllData(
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

        try {
          const parsed = JSON.parse(body) as internal.FDv2EventsCollection;
          // A result-producing event ends processing. Later events, including
          // errors, are ignored. An error before any result-producing event
          // makes the whole fetch a failure and suppresses payload delivery.
          let hadActionableError = false;
          const deliveredPayloads: { basis: boolean; data: any }[] = [];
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
                new LDPollingError(errorKind, message, undefined, true, serverDirectedDelay),
              );
            },
            this._logger,
          );

          payloadProcessor.addServerErrorListener((_id, reason) => {
            hadActionableError = true;
            if (fallbackToFDv1) {
              emitFallback();
              return;
            }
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

          // When the fallback directive rides along on a 200 response with a valid payload,
          // the directive must be delivered atomically with the data callback. The legacy
          // adapter resolves the initializer on the first data callback, so a separate
          // status callback emitted afterwards cannot carry the directive. Attach a
          // fallbackToFDv1 marker to the data object instead. A completed payload is
          // delivered before a later error; an error before any result-producing
          // event suppresses delivery.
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
            deliveredPayloads.push({ basis: payload.type === 'full' && !!payload.state, data });
          });

          for (const event of parsed.events) {
            const eventResult = payloadProcessor.processEvent(event);
            // A goodbye does not terminate a one-shot initializer. A goodbye-carried
            // directive applies to Synchronizers only.
            if (
              eventResult.type === 'payload' ||
              eventResult.type === 'error' ||
              eventResult.type === 'serverError'
            ) {
              break;
            }
          }

          if (hadActionableError) {
            // The error handler already routed the terminal status (an interruption or the
            // fallback signal); buffered payloads stay suppressed.
            return;
          }

          deliveredPayloads.forEach(({ basis, data }) => dataCallback(basis, data));

          if (fallbackToFDv1 && deliveredPayloads.length === 0) {
            // A zero-payload response has no data callback to carry the directive, so
            // surface it explicitly.
            emitFallback();
            return;
          }

          statusCallback(subsystemCommon.DataSourceState.Valid);

          // The fallback directive (if any) was already attached to the data callback above,
          // so the orchestrator engages the FDv1 fallback from that result. Just close out.
          statusCallback(subsystemCommon.DataSourceState.Closed);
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
        }
      },
    );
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
