import {
  DataSourceErrorKind,
  httpErrorMessage,
  internal,
  readErrorServerDirectedDelayMs,
  readServerDirectedDelayMs,
  LDFlagDeliveryFallbackError,
  LDLogger,
  LDPollingError,
  once,
} from '@launchdarkly/js-sdk-common';

import { Flag } from '../evaluation/data/Flag';
import { Segment } from '../evaluation/data/Segment';
import { processFlag, processSegment } from '../store/serialization';
import { processProtocolEvent } from './fdv2/ProtocolEvents';
import type { ProtocolEventResult } from './fdv2/ProtocolEvents';
import { resolveRequestorResponse } from './fdv2/RequestorResponse';
import { asError, errorFallback, failureClassOf, normalizedFallback } from './fdv2/SourceHelpers';
import Requestor from './Requestor';

const {
  changeSet,
  errorInfoFromError,
  errorInfoFromInvalidData,
  interrupted,
  NO_FALLBACK,
  shutdown,
} = internal;

/**
 * Fetches one FDv2 payload set. It implements the orchestrator initializer
 * interface directly. `run()` settles once with a change set, an interruption,
 * or a shutdown result.
 *
 * @internal
 */
export default class OneShotInitializerFDv2 implements internal.Initializer {
  private _started = false;

  private _closed = false;

  private _settle?: (result: internal.FDv2SourceResult) => void;

  constructor(
    private readonly _requestor: Requestor,
    private readonly _logger?: LDLogger,
  ) {}

  private _settleWith(result: internal.FDv2SourceResult): void {
    this._settle?.(result);
  }

  private _shutdownWith(error: Error): void {
    this._settleWith(
      shutdown(
        errorInfoFromError(error),
        errorFallback(error),
        failureClassOf(error, true),
        readErrorServerDirectedDelayMs(error),
      ),
    );
  }

  private _interruptedWith(error: Error): void {
    this._settleWith(
      interrupted(
        errorInfoFromError(error),
        errorFallback(error),
        failureClassOf(error),
        false,
        readErrorServerDirectedDelayMs(error),
      ),
    );
  }

  private _performRequest(): void {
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
        if (this._closed) {
          return;
        }

        const { fallbackDirective, status: resolvedStatus } = resolveRequestorResponse(
          headers,
          fallbackToFDv1,
          fallbackDirectiveOrStatus,
          statusArg,
        );

        const serverDirectedDelay = readServerDirectedDelayMs(headers);

        // Helper used to settle with the FDv1 fallback signal once any
        // accompanying payload has been applied. Callers must `return`
        // immediately after invoking it.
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
            this._shutdownWith(err);
            return;
          }
          const message = err
            ? httpErrorMessage(err, 'initializer', 'falling back to FDv1')
            : `Response header indicates to fallback to FDv1`;
          this._logger?.warn(message);
          this._shutdownWith(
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
          // An error response can still carry the fallback directive. Emit the
          // directive in that case so the orchestrator can hand off to the FDv1
          // fallback synchronizer.
          if (fallbackToFDv1) {
            emitFallback();
            return;
          }

          const status = err.status ?? resolvedStatus;
          const message = httpErrorMessage(err, 'initializer', 'initializer does not retry');
          this._logger?.error(message);
          this._shutdownWith(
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
          this._shutdownWith(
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

        let outcome: ProtocolEventResult = 'none';
        let payload: internal.Payload | undefined;
        let protocolError: LDPollingError | undefined;
        const currentOutcome = (): ProtocolEventResult => outcome;
        const currentPayload = (): internal.Payload | undefined => payload;
        const currentError = (): LDPollingError | undefined => protocolError;
        try {
          const parsed = JSON.parse(body) as internal.FDv2EventsCollection;
          // A result-producing event ends processing. Later events, including
          // errors, are ignored. A goodbye does not terminate a one-shot
          // initializer. A goodbye-carried directive applies to Synchronizers only.
          for (const event of parsed.events) {
            outcome = processProtocolEvent(
              protocolHandler,
              event,
              {
                onPayload: (resultPayload) => {
                  payload = resultPayload;
                },
                onError: (errorKind, message) => {
                  protocolError = new LDPollingError(
                    errorKind,
                    message,
                    undefined,
                    true,
                    serverDirectedDelay,
                  );
                },
                onServerError: (_id, reason) => {
                  protocolError = new LDPollingError(
                    DataSourceErrorKind.Unknown,
                    reason,
                    undefined,
                    true,
                    serverDirectedDelay,
                  );
                },
              },
              this._logger,
            );
            if (outcome === 'payload' || outcome === 'error' || outcome === 'serverError') {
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
            // applied here, so the fallback path is safe.
            emitFallback();
            return;
          }
          this._shutdownWith(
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

        const finalOutcome: ProtocolEventResult = currentOutcome();
        if (finalOutcome === 'error' || finalOutcome === 'serverError') {
          // If a per-event error fires while the fallback directive is in flight, route it
          // through the LDFlagDeliveryFallbackError path so the orchestrator still engages
          // FDv1. An ordinary LDPollingError reports a plain interruption, so the
          // orchestrator would move on to the next source and the directive would be lost.
          if (fallbackToFDv1) {
            emitFallback();
            return;
          }
          const protocolErrorResult = currentError();
          if (protocolErrorResult) {
            this._interruptedWith(protocolErrorResult);
          } else {
            this._settleWith(
              interrupted(
                errorInfoFromInvalidData('The initializer returned no data.'),
                NO_FALLBACK,
                'normal',
              ),
            );
          }
          return;
        }

        const confirmedPayload = currentPayload();
        if (finalOutcome === 'payload' && confirmedPayload) {
          const fallback = normalizedFallback(fallbackToFDv1, fallbackDirective.fdv1FallbackTtlMs);
          if (fallback.fdv1Fallback) {
            this._logger?.warn(`Response header indicates to fallback to FDv1`);
          }
          this._settleWith(changeSet(confirmedPayload, initMetadata, fallback));
          return;
        }

        if (fallbackToFDv1) {
          // A zero-payload response has no payload to carry the directive, so
          // surface it explicitly.
          emitFallback();
          return;
        }

        this._settleWith(
          interrupted(
            errorInfoFromInvalidData('The initializer returned no data.'),
            NO_FALLBACK,
            'normal',
          ),
        );
      },
    );
    this._requestor.requestAllData(handleResponse);
  }

  run(): Promise<internal.FDv2SourceResult> {
    if (this._closed) {
      return Promise.resolve(shutdown());
    }
    if (this._started) {
      return Promise.reject(new Error('An initializer can only run once.'));
    }
    this._started = true;
    return new Promise<internal.FDv2SourceResult>((resolve) => {
      let settled = false;
      this._settle = (result) => {
        if (!settled) {
          settled = true;
          resolve(result);
        }
      };
      try {
        this._performRequest();
      } catch (err) {
        // A source that cannot start is an unexpected failure.
        this._settleWith(shutdown(errorInfoFromError(asError(err)), NO_FALLBACK, 'unexpected'));
      }
    });
  }

  close(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    // Settle a pending run as a graceful shutdown.
    this._settleWith(shutdown());
    this._settle = undefined;
  }
}
