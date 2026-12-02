import {
  classifyHttpStatus,
  classifyTransportFailure,
  ClientContext,
  DataSourceErrorKind,
  EventSource,
  forStreaming,
  getStreamingUri,
  httpErrorMessage,
  HttpErrorResponse,
  internal,
  LDFlagDeliveryFallbackError,
  LDHeaders,
  LDLogger,
  LDStreamingError,
  Requests,
  ServiceEndpoints,
  shouldRetry,
  subsystem as subsystemCommon,
} from '@launchdarkly/js-sdk-common';
import type { EventSourceRetryDelayStrategy, RetryState } from '@launchdarkly/js-sdk-common';

import { Flag } from '../evaluation/data/Flag';
import { Segment } from '../evaluation/data/Segment';
import { processFlag, processSegment } from '../store/serialization';
import { createLegacySynchronizer } from './fdv2/LegacySourceAdapter';

function streamFallbackDirective(
  headers: { [key: string]: string } | undefined,
): internal.FallbackDirective {
  return internal.readFallbackDirective({
    get(name: string): string | null {
      const key = Object.keys(headers ?? {}).find((candidate) => candidate.toLowerCase() === name);
      return key ? (headers?.[key] ?? null) : null;
    },
  });
}

export default class StreamingProcessorFDv2
  implements subsystemCommon.DataSource, internal.Synchronizer
{
  private _pullSynchronizer?: internal.Synchronizer;

  private _pullMode = false;
  private readonly _retryState: RetryState;

  private readonly _serviceEndpoints: ServiceEndpoints;
  private readonly _headers: { [key: string]: string | string[] };
  private readonly _logger?: LDLogger;

  private _eventSource?: EventSource;
  private _requests: Requests;
  private _connectionAttemptStartTime?: number;

  // init metadata from start of connection will be held and then
  // included with each payload update so consumers have access to it
  private _initMetadata?: internal.InitMetadata;

  constructor(
    clientContext: ClientContext,
    private readonly _streamUriPath: string,
    private readonly _parameters: { key: string; value: string }[],
    baseHeaders: LDHeaders,
    private readonly _diagnosticsManager?: internal.DiagnosticsManager,
    private readonly _streamInitialReconnectDelay = 1,
    // set when this source needs its own endpoint in a composite chain; leave undefined
    // to fall back to the shared config.serviceEndpoints
    serviceEndpointsOverride?: ServiceEndpoints,
    private readonly _pullSelectorGetter: () => string | undefined = () => undefined,
  ) {
    const { basicConfiguration, platform } = clientContext;
    const { logger, serviceEndpoints } = basicConfiguration;
    const { requests } = platform;

    this._headers = { ...baseHeaders };
    this._serviceEndpoints = serviceEndpointsOverride ?? serviceEndpoints;
    this._logger = logger;
    this._requests = requests;
    this._retryState = forStreaming(1000 * this._streamInitialReconnectDelay);
  }

  private _logConnectionAttempt() {
    this._connectionAttemptStartTime = Date.now();
  }

  private _logConnectionResult(success: boolean) {
    if (this._connectionAttemptStartTime && this._diagnosticsManager) {
      this._diagnosticsManager.recordStreamInit(
        this._connectionAttemptStartTime,
        !success,
        Date.now() - this._connectionAttemptStartTime,
      );
    }

    this._connectionAttemptStartTime = undefined;
  }

  /**
   * This is a wrapper around the passed errorHandler which adds additional
   * diagnostics and logging logic.
   *
   * @param err The error to be logged and handled.
   * @return boolean whether to retry the connection.
   *
   * @private
   */
  private _retryAndHandleError(
    err: HttpErrorResponse,
    statusCallback: (status: subsystemCommon.DataSourceState, err?: any) => void,
  ) {
    if (this._pullMode) {
      this._retryState.recordFailure(
        typeof err.status === 'number'
          ? classifyHttpStatus(err.status)
          : classifyTransportFailure(),
      );
    }

    // this is a short term error and will be removed once FDv2 adoption is sufficient.
    const fallbackDirective = streamFallbackDirective(err.headers);
    if (fallbackDirective.fdv1Fallback) {
      const fallbackErr = new LDFlagDeliveryFallbackError(
        DataSourceErrorKind.ErrorResponse,
        `Response header indicates to fallback to FDv1`,
        err.status,
        fallbackDirective.fdv1FallbackTtlMs,
      );
      statusCallback(subsystemCommon.DataSourceState.Closed, fallbackErr);
      return false;
    }

    if (!shouldRetry(err)) {
      this._logger?.error(httpErrorMessage(err, 'streaming request'));
      this._logConnectionResult(false);
      statusCallback(
        subsystemCommon.DataSourceState.Closed,
        new LDStreamingError(DataSourceErrorKind.ErrorResponse, err.message, err.status, false),
      );
      return false;
    }

    this._logger?.warn(httpErrorMessage(err, 'streaming request', 'will retry'));
    this._logConnectionResult(false);
    this._logConnectionAttempt();
    statusCallback(subsystemCommon.DataSourceState.Interrupted);
    return true;
  }

  start(
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystemCommon.DataSourceState, err?: any) => void,
    selectorGetter?: () => string | undefined,
  ) {
    this._logConnectionAttempt();
    statusCallback(subsystemCommon.DataSourceState.Initializing);

    // The event source calls this function again before each reconnection. Thus the basis is
    // the selector of the most recent payload, not the selector from the start of the stream.
    const buildStreamUri = () => {
      const selector = selectorGetter?.();
      const params = selector
        ? [...this._parameters, { key: 'basis', value: selector }] // if selector exists add basis parameter
        : this._parameters; // otherwise use params as is
      return getStreamingUri(this._serviceEndpoints, this._streamUriPath, params);
    };

    const uri = buildStreamUri();
    this._logger?.debug(`Streaming processor opening event source to uri: ${uri}`);

    // Pull mode drives reconnection delays from the retry state, so the event
    // source's own delay bookkeeping is disabled.
    const retryDelayStrategy: EventSourceRetryDelayStrategy = {
      nextRetryDelay: () => this._retryState.nextDelay,
      setGoodSince: () => {},
      setBaseDelay: () => {},
    };

    // Set when the most recent successful connection carried `x-ld-fd-fallback: true`. We
    // finish applying the next payload before emitting the fallback signal so evaluations
    // can serve the server-provided data while the FDv1 synchronizer takes over.
    let fallbackDirective: internal.FallbackDirective = { fdv1Fallback: false };

    const eventSource = this._requests.createEventSource(uri, {
      headers: this._headers,
      errorFilter: (error: HttpErrorResponse) => this._retryAndHandleError(error, statusCallback),
      ...(this._pullMode
        ? { retryDelayStrategy }
        : {
            initialRetryDelayMillis: 1000 * this._streamInitialReconnectDelay,
            retryResetIntervalMillis: 60 * 1000,
          }),
      readTimeoutMillis: 5 * 60 * 1000,
      urlBuilder: buildStreamUri,
    });
    this._eventSource = eventSource;

    // Assign every on* handler before the PayloadStreamReader below registers its listeners.
    // An EventSource implementation may implement on* assignment by replacing the registered
    // listeners of that type; this order keeps the reader's registrations intact either way.

    // Log-only, like the FDv1 processors. onclose signals a deliberate close(); errorFilter
    // already reports terminal errors. A Closed report from here would surface as a spurious
    // Interrupted from the composite data source during shutdown.
    eventSource.onclose = () => {
      this._logger?.info('Closed LaunchDarkly stream connection');
    };

    eventSource.onerror = () => {
      // The work is done by `errorFilter`.
    };

    eventSource.onopen = (e) => {
      this._logger?.info('Opened LaunchDarkly stream connection');
      this._initMetadata = internal.initMetadataFromHeaders(e.headers);
      // The fallback signal is captured here from the connection-open response headers and
      // is honored by the payload listener once the next payload has been applied.
      const directive = streamFallbackDirective(e.headers);
      if (directive.fdv1Fallback) {
        fallbackDirective = directive;
      }
      statusCallback(subsystemCommon.DataSourceState.Valid);
    };

    eventSource.onretrying = (e) => {
      this._logger?.info(`Will retry stream connection in ${e.delayMillis} milliseconds`);
    };

    const payloadReader = new internal.PayloadStreamReader(
      eventSource,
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
        // If a parse error fires while the fallback directive is in flight, route it
        // through the LDFlagDeliveryFallbackError path so the orchestrator still engages
        // FDv1. An ordinary LDStreamingError reports a plain interruption, so the
        // directive would be lost.
        if (fallbackDirective.fdv1Fallback) {
          const fallbackErr = new LDFlagDeliveryFallbackError(
            DataSourceErrorKind.ErrorResponse,
            `Response header indicates to fallback to FDv1`,
            undefined,
            fallbackDirective.fdv1FallbackTtlMs,
          );
          this._logger?.warn(fallbackErr.message);
          statusCallback(subsystemCommon.DataSourceState.Closed, fallbackErr);
        } else {
          if (this._pullMode) {
            this._retryState.recordFailure('normal');
          }
          statusCallback(
            subsystemCommon.DataSourceState.Interrupted,
            new LDStreamingError(errorKind, message),
          );
        }

        // parsing error was encountered, defensively close the data source
        this.stop();
      },
      this._logger,
    );
    payloadReader.addPayloadListener((payload) => {
      this._logConnectionResult(true);

      // The server may signal FDv1 fallback alongside a valid streaming payload via the
      // response headers on the initial connection. Attach a fallbackToFDv1 marker to the
      // data callback so the directive is delivered atomically with the payload. The
      // legacy adapter carries the marker into the source result, and the orchestrator
      // engages the FDv1 fallback in the same step as the payload.
      const data: {
        initMetadata: any;
        payload: any;
        fallbackToFDv1?: boolean;
        fdv1FallbackTtlMs?: number;
      } = {
        initMetadata: this._initMetadata,
        payload,
      };
      if (fallbackDirective.fdv1Fallback) {
        data.fallbackToFDv1 = true;
        data.fdv1FallbackTtlMs = fallbackDirective.fdv1FallbackTtlMs;
        this._logger?.warn(`Response header indicates to fallback to FDv1`);
      }
      dataCallback(payload.type === 'full' && !!payload.state, data);

      if (fallbackDirective.fdv1Fallback) {
        // Stop consuming the FDv2 stream now that the directive has been delivered.
        this.stop();
      }
    });

    eventSource.addEventListener('goodbye', (event) => {
      if (!event?.data) {
        return;
      }
      let data: unknown;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      const directive = internal.readGoodbyeFallbackDirective(data);
      if (!directive.fdv1Fallback) {
        return;
      }
      fallbackDirective = directive;
      const fallbackError = new LDFlagDeliveryFallbackError(
        DataSourceErrorKind.Unknown,
        'Goodbye message indicates to fallback to FDv1',
        undefined,
        directive.fdv1FallbackTtlMs,
      );
      this._logger?.warn(fallbackError.message);
      statusCallback(subsystemCommon.DataSourceState.Closed, fallbackError);
      this.stop();
    });
  }

  stop() {
    this._eventSource?.close();
    this._eventSource = undefined;
  }

  next(): Promise<internal.FDv2SourceResult> {
    this._pullMode = true;
    this._pullSynchronizer ??= createLegacySynchronizer(
      this,
      'streaming',
      this._pullSelectorGetter,
      this._retryState,
    );
    return this._pullSynchronizer.next();
  }

  close() {
    if (this._pullSynchronizer) {
      this._pullSynchronizer.close();
    } else {
      this.stop();
    }
  }
}
