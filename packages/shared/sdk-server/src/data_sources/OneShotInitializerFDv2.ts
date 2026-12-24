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
import { createLegacyInitializer, readFallbackTtlMs } from './fdv2/LegacySourceAdapter';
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
    this._requestor.requestAllData((err, body, headers, fallbackToFDv1) => {
      if (this._stopped) {
        return;
      }

      const fallbackTtlMs = fallbackToFDv1 ? readFallbackTtlMs(headers) : undefined;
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
            err?.status,
            fallbackTtlMs,
            serverDirectedDelay,
          ),
        );
      };

      if (err) {
        // An error response can still carry the fallback directive. Emit the directive in
        // that case so the FDv2DataSource can hand off to the FDv1 synchronizer.
        if (fallbackToFDv1) {
          emitFallback();
          return;
        }

        const { status } = err;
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
            // If a per-event error fires while the fallback directive is in flight, route it
            // through the LDFlagDeliveryFallbackError path so the FDv2DataSource still
            // engages FDv1. Otherwise the directive would be lost. The orchestrator's status
            // handler would treat the LDPollingError as an ordinary failure and fall through
            // to the next FDv2 source.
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

        statusCallback(subsystemCommon.DataSourceState.Valid);

        // When the fallback directive rides along on a 200 response with a valid payload,
        // the directive must be applied with the data callback. Attach a fallbackToFDv1
        // marker to the data object so the orchestrator switches to FDv1 after it applies
        // the payload.
        let producedPayload = false;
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

        payloadProcessor.processEvents(parsed.events);

        // A response with no payload carries no directive on the data callback, so
        // report the directive directly.
        if (fallbackToFDv1 && !producedPayload) {
          emitFallback();
          return;
        }

        statusCallback(subsystemCommon.DataSourceState.Closed);
      } catch (parseError: any) {
        // We could not parse this JSON. Report the problem.
        this._logger?.error('Response contained invalid data');
        this._logger?.debug(`${parseError} - Body follows: ${body}`);
        if (fallbackToFDv1) {
          // Even when the accompanying body could not be parsed, the directive must still
          // be honored so we don't get stuck retrying FDv2 indefinitely. No payload was
          // applied here so we can use the status callback path safely.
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
    });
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
