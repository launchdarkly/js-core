import {
  DataSourceErrorKind,
  httpErrorMessage,
  internal,
  LDFlagDeliveryFallbackError,
  LDLogger,
  LDPollingError,
  subsystem as subsystemCommon,
} from '@launchdarkly/js-sdk-common';

import { Flag } from '../evaluation/data/Flag';
import { Segment } from '../evaluation/data/Segment';
import { processFlag, processSegment } from '../store/serialization';
import { createLegacyInitializer } from './fdv2/LegacySourceAdapter';
import Requestor from './Requestor';

/**
 * @internal
 */
export default class OneShotInitializerFDv2
  implements subsystemCommon.DataSource, internal.Initializer
{
  private _stopped = false;
  private _pullInitializer?: internal.Initializer;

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
        fallbackDirective: internal.FallbackDirective = { fdv1Fallback: false },
      ) => {
        if (this._stopped) {
          return;
        }

        // Helper used to emit the FDv1 fallback signal once any accompanying payload has been
        // applied. Callers should `return` immediately after invoking it.
        const emitFallback = () => {
          const status = err?.status;
          const message = err
            ? httpErrorMessage(err, 'initializer', 'falling back to FDv1')
            : `Response header indicates to fallback to FDv1`;
          this._logger?.warn(message);
          statusCallback(
            subsystemCommon.DataSourceState.Closed,
            new LDFlagDeliveryFallbackError(
              DataSourceErrorKind.ErrorResponse,
              message,
              status,
              fallbackDirective.fdv1FallbackTtlMs,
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

          const { status } = err;
          const message = httpErrorMessage(err, 'initializer', 'initializer does not retry');
          this._logger?.error(message);
          statusCallback(
            subsystemCommon.DataSourceState.Closed,
            new LDPollingError(DataSourceErrorKind.ErrorResponse, message, status),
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
            ),
          );
          return;
        }

        const initMetadata = internal.initMetadataFromHeaders(headers);

        try {
          const parsed = JSON.parse(body) as internal.FDv2EventsCollection;
          // One actionable protocol error anywhere in the response makes the
          // whole fetch a failure. Payload delivery and the Valid report are
          // suppressed for the entire response.
          // There is no per-event rollback, so a partially applied response
          // would leave the store with mixed data.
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
                new LDPollingError(errorKind, message),
              );
            },
            this._logger,
          );

          // When the fallback directive rides along on a 200 response with a valid payload,
          // the directive must be delivered atomically with the data callback. The legacy
          // adapter resolves the initializer on the first data callback, so a separate
          // status callback emitted afterwards cannot carry the directive. Attach a
          // fallbackToFDv1 marker to the data object instead; the adapter carries it into
          // the source result and the orchestrator engages the FDv1 fallback in the same
          // step as the payload. The payload is buffered behind the fetch's health
          // outcome, so a trailing actionable error suppresses it entirely.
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

          payloadProcessor.processEvents(parsed.events);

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
    this._pullInitializer ??= createLegacyInitializer(this);
    return this._pullInitializer.run();
  }

  close(): void {
    if (this._pullInitializer) {
      this._pullInitializer.close();
    } else {
      this.stop();
    }
  }
}
