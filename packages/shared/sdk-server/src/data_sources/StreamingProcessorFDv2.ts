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
  MAX_SERVER_DIRECTED_DELAY_MS,
  MAX_TIMER_DELAY_MS,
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
  GoodbyeSignal,
  snapshotHttpError,
} from './fdv2/LegacySourceAdapter';

/** Reads an error message without letting a hostile value throw. */
function safeErrorMessage(error: unknown): string {
  try {
    return error instanceof Error ? String(error.message) : 'unknown error';
  } catch {
    return 'unknown error';
  }
}

// Streaming header records can carry mixed-case names, so the lookup ignores
// case. The shared parser requires a null-returning accessor.
function streamFallbackDirective(
  headers: { [key: string]: string } | undefined,
): internal.FallbackDirective {
  try {
    return internal.readFallbackDirective({
      get(name: string): string | null {
        const key = Object.keys(headers ?? {}).find(
          (candidate) => candidate.toLowerCase() === name,
        );
        return key ? (headers?.[key] ?? null) : null;
      },
    });
  } catch {
    return { fdv1Fallback: false };
  }
}

// The default the retry state substitutes for an invalid configured delay.
const DEFAULT_STREAM_INITIAL_RECONNECT_DELAY_S = 1;

// The configured delay is in seconds. It is validated before the conversion so
// a value that overflows the product still converts and caps rather than
// falling to the default.
function positiveFiniteSecondsOrDefault(value: number, logger?: LDLogger): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  logger?.warn(
    `streamInitialReconnectDelay must be a positive, finite number of seconds; using the default of ${DEFAULT_STREAM_INITIAL_RECONNECT_DELAY_S}`,
  );
  return DEFAULT_STREAM_INITIAL_RECONNECT_DELAY_S;
}

export default class StreamingProcessorFDv2
  implements subsystemCommon.DataSource, internal.Synchronizer
{
  private _orchestratorSynchronizer?: internal.Synchronizer;

  private readonly _serviceEndpoints: ServiceEndpoints;
  private readonly _headers: { [key: string]: string | string[] };
  private readonly _logger?: LDLogger;
  private _retryState: RetryState;

  // The latest SSE retry value applies to reconnect failures until a healthy
  // payload establishes the connection. A zero value applies once.
  private _sseRetryDelayMs?: number;

  // The configured reconnect delay in milliseconds, substituted with the
  // default when invalid. The retry state uses it as the normal initial delay.
  private readonly _streamInitialReconnectDelayMillis: number;

  private _eventSource?: EventSource;

  // Identifies the current stream attempt. A callback from an earlier attempt
  // is stale even while the current attempt has not assigned its event source
  // yet.
  private _streamGeneration = 0;

  private _isStale(generation: number): boolean {
    return this._stopped || generation !== this._streamGeneration;
  }

  // The status callback of the stream that is running. A start that replaces
  // the stream reports it closed through this callback.
  private _streamStatusCallback?: (status: subsystemCommon.DataSourceState, err?: any) => void;

  // Pending self-reconnect after a normal failure.
  private _reconnectTimer: ReturnType<typeof setTimeout> | undefined;

  // True after stop() until the next start(). A consumer stop during start()
  // cancels the rest of that start.
  private _stopped = false;

  // True while the source is started and not stopped. A repeated public start
  // has no effect.
  private _started = false;

  // Tracks whether the current connection has a basis for delta validation.
  // Seeded from the selector getter at stream start and replaced by each full payload.
  private _hasBasis = false;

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
    // Transport and parse failures share one retry state, so the next
    // reconnect delay continues the same sequence.
    const kind: FailureKind =
      error.status !== undefined ? classifyHttpStatus(error.status) : classifyTransportFailure();
    if (serverDirectedDelay !== undefined) {
      this._retryState.applyServerDirectedRetry(serverDirectedDelay);
    }
    this._retryState.recordFailure(kind);

    // This short-term error remains until FDv2 adoption is sufficient.
    const fallbackDirective = streamFallbackDirective(error.headers);
    if (fallbackDirective.fdv1Fallback) {
      const fallbackErr = new LDFlagDeliveryFallbackError(
        DataSourceErrorKind.ErrorResponse,
        `Response header indicates to fallback to FDv1`,
        error.status,
        fallbackDirective.fdv1FallbackTtlMs,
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
    // Report the error detail so the orchestrator can classify the failure.
    statusCallback(
      subsystemCommon.DataSourceState.Interrupted,
      asStreamingError(err, serverDirectedDelay),
    );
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
      this._retryState.reset();
      this._sseRetryDelayMs = undefined;
    }
    const generation = ++this._streamGeneration;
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
          (this._orchestratorSynchronizer && previousStatusCallback !== statusCallback))
      ) {
        previousStatusCallback(subsystemCommon.DataSourceState.Closed);
      }
    }
    // A callback that started a new stream, or stopped this one, owns the
    // processor now.
    if (this._isStale(generation)) {
      return;
    }

    this._logConnectionAttempt();
    statusCallback(subsystemCommon.DataSourceState.Initializing);
    if (this._isStale(generation)) {
      return;
    }

    // The event source calls this function again before each reconnection. Thus the basis is
    // the selector of the most recent payload, not the selector from the start of the stream.
    const buildStreamUri = () => {
      const selector = selectorGetter?.();
      this._hasBasis = !!selector;
      const params = selector
        ? [...this._parameters, { key: 'basis', value: selector }] // if selector exists add basis parameter
        : this._parameters; // otherwise use params as is
      return getStreamingUri(this._serviceEndpoints, this._streamUriPath, params);
    };

    const uri = buildStreamUri();
    this._logger?.debug(`Streaming processor opening event source to uri: ${uri}`);

    // Set when the most recent successful connection or goodbye carried an
    // FDv1 fallback directive. We finish applying the next payload before
    // emitting the fallback signal so evaluations can serve the server-provided
    // data while the FDv1 synchronizer takes over.
    let fallbackDirective: internal.FallbackDirective = { fdv1Fallback: false };
    // True once the current stream delivered a payload, which makes it healthy.
    let streamHealthy = false;

    // The retry state owns all reconnect timing, so the transport defers to it
    // and its built-in delay bookkeeping is not used.
    const retryDelayStrategy: EventSourceRetryDelayStrategy = {
      nextRetryDelay: () => Math.max(1, this._retryState.nextDelay),
      setGoodSince: () => this._retryState.recordSuccess(),
      setBaseDelay: (baseDelayMs: number) => {
        if (typeof baseDelayMs === 'number' && Number.isFinite(baseDelayMs) && baseDelayMs >= 0) {
          this._sseRetryDelayMs = Math.min(baseDelayMs, MAX_SERVER_DIRECTED_DELAY_MS);
        }
      },
    };

    // Declared before creation because the transport can call errorFilter
    // synchronously, before it returns the stream.
    let eventSource: EventSource | undefined = undefined;
    try {
      eventSource = this._requests.createEventSource(uri, {
        headers: this._headers,
        errorFilter: (error: HttpErrorResponse) => {
          // A stale transport must not report on its replacement or a stopped
          // source.
          if (this._isStale(generation)) {
            return false;
          }
          return this._retryAndHandleError(error, statusCallback);
        },
        readTimeoutMillis: 5 * 60 * 1000,
        retryDelayStrategy,
        urlBuilder: buildStreamUri,
      });
      // A synchronous error during creation can start a replacement or stop this
      // source. Do not overwrite the stream that replaced this one.
      if (this._isStale(generation)) {
        eventSource.close();
        return;
      }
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
        // A late open from a replaced stream must not change its replacement.
        if (this._isStale(generation)) {
          return;
        }
        this._logger?.info('Opened LaunchDarkly stream connection');
        this._initMetadata = internal.initMetadataFromHeaders(e.headers);
        // The stream is not healthy until the first payload arrives. Discard the
        // previous connection's healthy interval without recording a success.
        streamHealthy = false;
        this._retryState.restartHealthyInterval?.();
        // A new connection starts a new health window for the adapter.
        statusCallback(subsystemCommon.DataSourceState.Initializing);
        // The fallback directive is captured here from the connection-open
        // response headers and is honored by the result handler once the next
        // payload has been applied.
        const directive = streamFallbackDirective(e.headers);
        if (directive.fdv1Fallback) {
          fallbackDirective = directive;
        }
      };

      eventSource.onretrying = (e) => {
        this._logger?.info(`Will retry stream connection in ${e.delayMillis} milliseconds`);
      };

      internal.createPayloadStreamReader(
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
        (result) => {
          // Only the stream this handler belongs to may report or clean up. A
          // late event from a replaced stream must not affect its replacement.
          if (this._isStale(generation)) {
            return;
          }
          if (result.type === 'goodbye') {
            statusCallback(
              subsystemCommon.DataSourceState.Interrupted,
              new GoodbyeSignal(result.reason),
            );
            return;
          }
          if (result.type === 'error') {
            const serverDirectedDelay = this._sseRetryDelayMs;
            if (this._sseRetryDelayMs === 0) {
              this._sseRetryDelayMs = undefined;
            }
            if (serverDirectedDelay !== undefined) {
              this._retryState.applyServerDirectedRetry(serverDirectedDelay);
            }

            try {
              // A parse error can fire while the fallback directive is in flight. Report the
              // directive through the LDFlagDeliveryFallbackError path so the orchestrator still
              // engages FDv1. An ordinary failure result would let the orchestrator continue to
              // the next FDv2 source.
              if (fallbackDirective.fdv1Fallback) {
                const fallbackErr = new LDFlagDeliveryFallbackError(
                  DataSourceErrorKind.ErrorResponse,
                  `Response header indicates to fallback to FDv1`,
                  undefined,
                  fallbackDirective.fdv1FallbackTtlMs,
                  serverDirectedDelay,
                );
                this._logger?.warn(fallbackErr.message);
                // A re-entrant start must not report this terminal stream Closed again.
                this._streamStatusCallback = undefined;
                statusCallback(subsystemCommon.DataSourceState.Closed, fallbackErr);
              } else {
                statusCallback(
                  subsystemCommon.DataSourceState.Interrupted,
                  new LDStreamingError(
                    result.errorKind,
                    result.message,
                    undefined,
                    true,
                    serverDirectedDelay,
                  ),
                );
              }
            } finally {
              // A status callback can start a replacement stream synchronously or
              // stop this source. Only close the stream this handler belongs to.
              if (!this._isStale(generation)) {
                this.stop();
                if (!fallbackDirective.fdv1Fallback) {
                  this._scheduleReconnect(
                    dataCallback,
                    statusCallback,
                    selectorGetter,
                    serverDirectedDelay,
                  );
                }
              }
            }
            return;
          }
          if (result.type !== 'payload') {
            return;
          }

          const payload = result.payload;
          // A late payload from a replaced stream must not reach the consumer or
          // close the stream that replaced it.
          if (this._isStale(generation)) {
            return;
          }
          this._logConnectionResult(true);
          const pendingSseRetryDelayMs = this._sseRetryDelayMs;
          if (pendingSseRetryDelayMs === 0) {
            this._sseRetryDelayMs = undefined;
          }

          // The server may signal FDv1 fallback alongside a valid streaming payload via the
          // response headers on the initial connection. Attach a fallbackToFDv1 marker to the
          // data callback so the directive is delivered with the payload. The orchestrator
          // switches to FDv1 after it applies the payload.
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
          if (payload.type !== 'full' && !this._hasBasis) {
            // A delta without a basis is a protocol violation. Report the
            // interruption without delivering the delta, then reconnect to fetch
            // a full basis. A directive still rides on the interrupted result.
            const message = 'Received a delta or up-to-date response without a basis.';
            const error = fallbackDirective.fdv1Fallback
              ? new LDFlagDeliveryFallbackError(
                  DataSourceErrorKind.InvalidData,
                  message,
                  undefined,
                  fallbackDirective.fdv1FallbackTtlMs,
                  pendingSseRetryDelayMs,
                )
              : new LDStreamingError(
                  DataSourceErrorKind.InvalidData,
                  message,
                  undefined,
                  true,
                  pendingSseRetryDelayMs,
                );
            statusCallback(subsystemCommon.DataSourceState.Interrupted, error);
            if (fallbackDirective.fdv1Fallback) {
              if (!this._isStale(generation)) {
                this.stop();
              }
            } else if (!this._isStale(generation)) {
              this.stop();
              this._scheduleReconnect(
                dataCallback,
                statusCallback,
                selectorGetter,
                pendingSseRetryDelayMs,
              );
            }
            return;
          }

          dataCallback(payload.type === 'full' && !!payload.state, data);
          // A data callback can replace or stop this stream. Do not update shared
          // state for the payload that caused the replacement.
          if (this._isStale(generation)) {
            return;
          }
          if (payload.type === 'full') {
            this._hasBasis = !!payload.state;
          }

          this._sseRetryDelayMs = undefined;
          if (!streamHealthy) {
            // The first valid payload makes the stream healthy for the reset
            // timer. Later payloads on the same healthy stream do not start a new
            // health interval, so report Valid only once per established connection.
            streamHealthy = true;
            this._retryState.restartHealthyInterval?.();
            this._retryState.recordSuccess();
            statusCallback(subsystemCommon.DataSourceState.Valid);
          }

          if (fallbackDirective.fdv1Fallback && !this._isStale(generation)) {
            // Stop consuming the FDv2 stream now that the directive has been delivered.
            this.stop();
          }
        },
        this._logger,
      );

      eventSource.addEventListener('goodbye', (event) => {
        if (this._isStale(generation) || !event?.data) {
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
          DataSourceErrorKind.ErrorResponse,
          'Goodbye message indicates to fallback to FDv1',
          undefined,
          directive.fdv1FallbackTtlMs,
        );
        this._logger?.warn(fallbackError.message);
        this._streamStatusCallback = undefined;
        statusCallback(subsystemCommon.DataSourceState.Closed, fallbackError);
        // A status callback can start a replacement stream synchronously. Only
        // close the stream this handler belongs to.
        if (!this._isStale(generation)) {
          this.stop();
        }
      });
    } catch (setupError) {
      // A failed start must not leave the source started or a partial stream
      // open. Keep a replacement started by a callback.
      if (!this._isStale(generation)) {
        try {
          this.stop();
        } catch {
          // Preserve the setup error.
        }
      }
      throw setupError;
    }
  }

  // Schedules a fresh stream after a normal failure. The shared retry state
  // computes the delay from the configured initial delay up to the normal
  // ceiling, with jitter so a fleet does not reconnect in lockstep. A stream
  // that stayed healthy for the streaming reset threshold starts its backoff
  // over.
  private _scheduleReconnect(
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystemCommon.DataSourceState, err?: any) => void,
    selectorGetter?: () => string | undefined,
    serverDirectedDelay?: number,
  ): void {
    if (serverDirectedDelay !== undefined) {
      this._retryState.applyServerDirectedRetry(serverDirectedDelay);
    }
    this._retryState.recordFailure('normal');
    const waitMillis = this._retryState.nextDelay;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = undefined;
      try {
        this._startStream(dataCallback, statusCallback, selectorGetter, false);
      } catch (reconnectError) {
        // A failed restart must not escape the timer. Stop any stream that was
        // only partially created, then report a terminal result so the
        // orchestrator learns the source stopped. Neither cleanup, logging, nor
        // a hostile thrown value may suppress that result.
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
