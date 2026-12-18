import {
  classifyHttpStatus,
  classifyTransportFailure,
  ClientContext,
  DataSourceErrorKind,
  EventSource,
  EventSourceRetryDelayStrategy,
  FailureKind,
  forStreaming,
  getStreamingUri,
  httpErrorMessage,
  HttpErrorResponse,
  internal,
  readErrorServerDirectedDelayMs,
  readServerDirectedDelayMs,
  LDFlagDeliveryFallbackError,
  LDHeaders,
  LDLogger,
  LDStreamingError,
  Requests,
  RetryState,
  ServiceEndpoints,
  shouldRetry,
  subsystem as subsystemCommon,
} from '@launchdarkly/js-sdk-common';

import { Flag } from '../evaluation/data/Flag';
import { Segment } from '../evaluation/data/Segment';
import { processFlag, processSegment } from '../store/serialization';
import {
  asStreamingError,
  createLegacySynchronizer,
  readFallbackTtlMs,
  snapshotHttpError,
} from './fdv2/LegacySourceAdapter';

/** Reads an error message without letting a hostile value throw. */
function safeErrorMessage(error: unknown): string {
  try {
    return error instanceof Error ? error.message : 'unknown error';
  } catch {
    return 'unknown error';
  }
}

function hasFallbackHeader(headers: Record<string, string> | undefined): boolean {
  try {
    return headers?.['x-ld-fd-fallback'] === 'true';
  } catch {
    return false;
  }
}

// The default the retry state substitutes for an invalid configured delay.
const DEFAULT_STREAM_INITIAL_RECONNECT_DELAY_S = 1;
const DEFAULT_STREAM_INITIAL_RECONNECT_DELAY_MS = DEFAULT_STREAM_INITIAL_RECONNECT_DELAY_S * 1000;

// A timer delay beyond 2 ** 31 - 1 milliseconds overflows Node's timer, which
// clamps it to 1. The cap keeps a large configured delay backing off instead
// of reconnecting immediately.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

// The configured delay is in seconds. It is validated before the conversion so
// a value that overflows the product still converts and caps rather than
// falling to the default.
function positiveFiniteSecondsOrDefault(value: number, logger?: LDLogger): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  logger?.warn(
    `initialReconnectDelayMs must be a positive, finite number of milliseconds; using the default of ${DEFAULT_STREAM_INITIAL_RECONNECT_DELAY_MS}`,
  );
  return DEFAULT_STREAM_INITIAL_RECONNECT_DELAY_S;
}

export default class StreamingProcessorFDv2
  implements subsystemCommon.DataSource, internal.Synchronizer
{
  private _orchestratorSynchronizer?: internal.Synchronizer;

  // True once the orchestrator interface drives this source. Some reports differ
  // between the two contracts; the callback path must stay unchanged.
  private _orchestratorMode = false;

  private readonly _serviceEndpoints: ServiceEndpoints;
  private readonly _headers: { [key: string]: string | string[] };
  private readonly _logger?: LDLogger;
  private _retryState: RetryState;

  // The latest SSE retry value applies to reconnect failures until a healthy
  // payload establishes the connection. A zero value applies once.
  private _sseRetryDelayMs?: number;

  // The configured reconnect delay in milliseconds, substituted with the
  // default when invalid. Both the retry state and the transport receive it.
  private readonly _streamInitialReconnectDelayMillis: number;

  private _eventSource?: EventSource;

  // The status callback of the stream that is running. A start that replaces
  // the stream reports it closed through this callback.
  private _streamStatusCallback?: (status: subsystemCommon.DataSourceState, err?: any) => void;

  // Pending self-reconnect after a parse failure on the orchestrator path.
  private _reconnectTimer: ReturnType<typeof setTimeout> | undefined;

  // True after stop() until the next start(). A consumer stop during start()
  // cancels the rest of that start.
  private _stopped = false;

  // True while the source is started and not stopped. A repeated public start
  // has no effect.
  private _started = false;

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
    private readonly _orchestratorSelectorGetter: () => string | undefined = () => undefined,
  ) {
    const { basicConfiguration, platform } = clientContext;
    const { logger, serviceEndpoints } = basicConfiguration;
    const { requests } = platform;

    this._headers = { ...baseHeaders };
    this._serviceEndpoints = serviceEndpointsOverride ?? serviceEndpoints;
    this._logger = logger;
    this._streamInitialReconnectDelayMillis = Math.min(
      positiveFiniteSecondsOrDefault(this._streamInitialReconnectDelay, this._logger) * 1000,
      MAX_TIMER_DELAY_MS,
    );
    this._retryState = forStreaming(this._streamInitialReconnectDelayMillis, this._logger);
    this._requests = requests;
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
    const error = snapshotHttpError(err);
    const serverDirectedDelay =
      readServerDirectedDelayMs(error.headers) ??
      readErrorServerDirectedDelayMs(err) ??
      this._sseRetryDelayMs;
    // A zero SSE base applies to one reconnect. Keeping it would disable
    // backoff for every later failure until a healthy payload arrives.
    if (serverDirectedDelay === 0 && this._sseRetryDelayMs === 0) {
      this._sseRetryDelayMs = undefined;
    }

    // This short-term error remains until FDv2 adoption is sufficient.
    if (hasFallbackHeader(error.headers)) {
      const fallbackErr = new LDFlagDeliveryFallbackError(
        DataSourceErrorKind.ErrorResponse,
        `Response header indicates to fallback to FDv1`,
        error.status,
        readFallbackTtlMs(error.headers),
        serverDirectedDelay,
      );
      // A re-entrant start must not report this terminal stream Closed again.
      if (this._streamStatusCallback === statusCallback) {
        this._streamStatusCallback = undefined;
      }
      statusCallback(subsystemCommon.DataSourceState.Closed, fallbackErr);
      return false;
    }

    if (!shouldRetry(error)) {
      this._logger?.error(httpErrorMessage(error, 'streaming request'));
      this._logConnectionResult(false);
      // A re-entrant start must not report this terminal stream Closed again.
      if (this._streamStatusCallback === statusCallback) {
        this._streamStatusCallback = undefined;
      }
      statusCallback(
        subsystemCommon.DataSourceState.Closed,
        new LDStreamingError(
          DataSourceErrorKind.ErrorResponse,
          error.message,
          error.status,
          false,
          serverDirectedDelay,
        ),
      );
      return false;
    }

    this._logger?.warn(httpErrorMessage(error, 'streaming request', 'will retry'));
    this._logConnectionResult(false);
    this._logConnectionAttempt();
    const kind: FailureKind =
      error.status !== undefined ? classifyHttpStatus(error.status) : classifyTransportFailure();
    if (serverDirectedDelay !== undefined) {
      this._retryState.applyServerDirectedRetry(serverDirectedDelay);
    }
    this._retryState.recordFailure(kind);
    // The orchestrator path needs the error detail to classify the failure. The
    // callback path must not receive it.
    if (this._orchestratorMode) {
      statusCallback(
        subsystemCommon.DataSourceState.Interrupted,
        asStreamingError(err, serverDirectedDelay),
      );
    } else {
      statusCallback(subsystemCommon.DataSourceState.Interrupted);
    }
    return true;
  }

  start(
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystemCommon.DataSourceState, err?: any) => void,
    selectorGetter?: () => string | undefined,
  ) {
    if (this._started && !this._stopped) {
      return;
    }
    this._startStream(dataCallback, statusCallback, selectorGetter, true);
  }

  private _startStream(
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystemCommon.DataSourceState, err?: any) => void,
    selectorGetter: (() => string | undefined) | undefined,
    freshRetryState: boolean,
  ) {
    if (freshRetryState) {
      this._retryState = forStreaming(this._streamInitialReconnectDelayMillis, this._logger);
      this._sseRetryDelayMs = undefined;
    }
    this._started = true;
    this._stopped = false;
    // A start during the reconnect wait supersedes the timer. The callback
    // clears it before calling start, so this only fires for an outside start.
    if (this._reconnectTimer !== undefined) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = undefined;
    }

    // A start supersedes any stream in flight, and any reader a previous stop
    // left attached. Detach both before any consumer code runs so a re-entrant
    // start or stop sees a consistent state.
    const previousEventSource = this._eventSource;
    const previousStatusCallback = this._streamStatusCallback;
    this._eventSource = undefined;
    this._streamStatusCallback = undefined;
    try {
      previousEventSource?.close();
    } finally {
      // Report a reader replaced by this start closed. After stop() there is
      // no transport; only the orchestrator path reports the old reader when a
      // different callback replaces it.
      if (
        previousStatusCallback &&
        (previousEventSource ||
          (this._orchestratorMode && previousStatusCallback !== statusCallback))
      ) {
        previousStatusCallback(subsystemCommon.DataSourceState.Closed);
      }
    }
    // A callback that started a new stream, or stopped this one, owns the
    // processor now.
    if (this._eventSource || this._stopped) {
      return;
    }

    this._logConnectionAttempt();
    statusCallback(subsystemCommon.DataSourceState.Initializing);
    if (this._eventSource || this._stopped) {
      return;
    }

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

    // Set when the most recent successful connection carried `x-ld-fd-fallback: true`. We
    // finish applying the next payload before emitting the fallback signal so evaluations
    // can serve the server-provided data while the FDv1 synchronizer takes over.
    let fallbackRequested = false;
    let fallbackTtlMs: number | undefined;

    // The retry state owns all reconnect timing, so the transport defers to it
    // and its built-in delay bookkeeping is not used.
    const retryDelayStrategy: EventSourceRetryDelayStrategy = {
      nextRetryDelay: () => Math.max(1, this._retryState.nextDelay),
      setGoodSince: () => this._retryState.recordSuccess(),
      setBaseDelay: (baseDelayMs: number) => {
        if (typeof baseDelayMs === 'number' && Number.isFinite(baseDelayMs) && baseDelayMs >= 0) {
          this._sseRetryDelayMs = baseDelayMs;
        }
      },
    };

    const eventSource = this._requests.createEventSource(uri, {
      headers: this._headers,
      errorFilter: (error: HttpErrorResponse) => this._retryAndHandleError(error, statusCallback),
      readTimeoutMillis: 5 * 60 * 1000,
      retryDelayStrategy,
      urlBuilder: buildStreamUri,
    });
    this._eventSource = eventSource;
    this._streamStatusCallback = statusCallback;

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
      // A transport reconnect opens a new stream, so its healthy interval
      // starts with this success rather than continuing the previous one.
      this._retryState.restartHealthyInterval?.();
      this._retryState.recordSuccess();
      // The fallback signal is captured here from the connection-open response headers and
      // is honored by the payload listener above once the next payload has been applied.
      if (e.headers?.[`x-ld-fd-fallback`] === `true`) {
        fallbackRequested = true;
        fallbackTtlMs = readFallbackTtlMs(e.headers);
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
        // Only the stream this handler belongs to may report or clean up. A
        // late event from a replaced stream must not affect its replacement.
        if (this._eventSource !== eventSource) {
          return;
        }

        const serverDirectedDelay = this._orchestratorMode ? this._sseRetryDelayMs : undefined;
        if (this._sseRetryDelayMs === 0) {
          this._sseRetryDelayMs = undefined;
        }
        if (serverDirectedDelay !== undefined) {
          this._retryState.applyServerDirectedRetry(serverDirectedDelay);
        }

        try {
          // If a parse error fires while the fallback directive is in flight, route it
          // through the LDFlagDeliveryFallbackError path so CompositeDataSource still engages
          // FDv1. Otherwise the directive would be lost. The composite's status handler would
          // treat the LDStreamingError as an ordinary failure and fall through to the next
          // FDv2 source.
          if (fallbackRequested) {
            const fallbackErr = new LDFlagDeliveryFallbackError(
              DataSourceErrorKind.ErrorResponse,
              `Response header indicates to fallback to FDv1`,
              undefined,
              fallbackTtlMs,
              serverDirectedDelay,
            );
            this._logger?.warn(fallbackErr.message);
            // A re-entrant start must not report this terminal stream Closed again.
            this._streamStatusCallback = undefined;
            statusCallback(subsystemCommon.DataSourceState.Closed, fallbackErr);
          } else {
            statusCallback(
              subsystemCommon.DataSourceState.Interrupted,
              new LDStreamingError(errorKind, message, undefined, true, serverDirectedDelay),
            );
          }
        } finally {
          // A status callback can start a replacement stream synchronously or
          // stop this source. Only close the stream this handler belongs to.
          if (this._eventSource === eventSource) {
            this.stop();

            if (!fallbackRequested && this._orchestratorMode) {
              // A parse failure is a normal failure. The orchestrator path retries
              // itself, while the callback path leaves restart to its composite.
              this._retryState.recordFailure('normal');
              const waitMillis = this._retryState.nextDelay;
              this._reconnectTimer = setTimeout(() => {
                this._reconnectTimer = undefined;
                try {
                  this._startStream(dataCallback, statusCallback, selectorGetter, false);
                } catch (reconnectError) {
                  // A failed restart must not escape the timer. Stop any stream
                  // that was only partially created, then report a terminal result
                  // so the orchestrator learns the source stopped. Neither cleanup,
                  // logging, nor a hostile thrown value may suppress that result.
                  try {
                    this.stop();
                  } catch {
                    // Ignore a cleanup failure. The terminal result follows.
                  }
                  const message = safeErrorMessage(reconnectError);
                  try {
                    this._logger?.error(`Failed to restart the stream: ${message}`);
                  } catch {
                    // A throwing logger must not suppress the terminal result.
                  }
                  statusCallback(
                    subsystemCommon.DataSourceState.Closed,
                    new LDStreamingError(
                      DataSourceErrorKind.Unknown,
                      `Failed to restart the stream: ${message}`,
                    ),
                  );
                }
              }, waitMillis);
            }
          }
        }
      },
      this._logger,
    );
    payloadReader.addPayloadListener((payload) => {
      // A late payload from a replaced stream must not reach the consumer or
      // close the stream that replaced it.
      if (this._eventSource !== eventSource) {
        return;
      }
      this._logConnectionResult(true);
      this._sseRetryDelayMs = undefined;

      // The server may signal FDv1 fallback alongside a valid streaming payload via the
      // response headers on the initial connection. Attach a fallbackToFDv1 marker to the
      // data callback so the directive is delivered atomically with the payload --
      // CompositeDataSource will swap its synchronizer list to FDv1 before resolving the
      // switchToSync transition. A separate status callback after the data callback would
      // be silently dropped because the basis-during-init auto-transition disables the
      // composite's callback handler.
      const data: {
        initMetadata: any;
        payload: any;
        fallbackToFDv1?: boolean;
        fdv1FallbackTtlMs?: number;
      } = {
        initMetadata: this._initMetadata,
        payload,
      };
      if (fallbackRequested) {
        data.fallbackToFDv1 = true;
        data.fdv1FallbackTtlMs = fallbackTtlMs;
        this._logger?.warn(`Response header indicates to fallback to FDv1`);
      }
      dataCallback(payload.type === 'full' && !!payload.state, data);

      // A data callback can start a replacement stream or stop this source.
      if (fallbackRequested && this._eventSource === eventSource) {
        // Stop consuming the FDv2 stream now that the directive has been delivered.
        this.stop();
      }
    });
  }

  stop() {
    this._started = false;
    this._stopped = true;
    if (this._reconnectTimer !== undefined) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = undefined;
    }
    this._eventSource?.close();
    this._eventSource = undefined;
  }

  next(): Promise<internal.FDv2SourceResult> {
    this._orchestratorMode = true;
    this._orchestratorSynchronizer ??= createLegacySynchronizer(
      this,
      'streaming',
      this._orchestratorSelectorGetter,
      this._logger,
    );
    return this._orchestratorSynchronizer.next();
  }

  close() {
    // Always close through the adapter so a close before the first next() is
    // remembered. A later next() then returns shutdown instead of starting.
    this._orchestratorSynchronizer ??= createLegacySynchronizer(
      this,
      'streaming',
      this._orchestratorSelectorGetter,
      this._logger,
    );
    this._orchestratorSynchronizer.close();
  }
}
