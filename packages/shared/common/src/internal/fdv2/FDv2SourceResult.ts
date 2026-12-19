import { DataSourceErrorKind } from '../../datasource/DataSourceErrorKinds';
import {
  LDFlagDeliveryFallbackError,
  LDPollingError,
  LDStreamingError,
} from '../../datasource/errors';
import type { InitMetadata } from '../metadata/InitMetadata';
import type { FallbackDirective } from './fallbackDirective';
import type { Payload } from './protocolHandler';

/** The RETRY classification of a failure. A synchronizer retries a `normal`
 * failure itself. The orchestrator parks the source on an `unexpected`
 * failure. An initializer is single-shot under either class.
 */
export type FailureClass = 'normal' | 'unexpected';

/** Structured error information carried by a status result. */
export interface DataSourceStatusErrorInfo {
  readonly kind: DataSourceErrorKind;
  readonly message: string;
  readonly time: number;
  readonly statusCode?: number;
}

/** Possible states for a status result from an FDv2 data source.
 *
 * - `valid`: Successful operation. Reported on recovery from an interruption
 *   and when the retry reset threshold is met.
 * - `interrupted`: Transient error. A normal failure is retried by the
 *   synchronizer; an unexpected one is parked by the orchestrator.
 * - `shutdown`: The source stopped and will produce no further results. A
 *   graceful local close carries no error. A failed source carries the error
 *   info and its failure class.
 * - `terminal_error`: Unrecoverable error; no further results will be produced.
 *   The server sources use `shutdown` with `failureClass: 'unexpected'`
 *   instead. The state stays until the client sources migrate.
 * - `goodbye`: Server-initiated disconnect. Synchronizers reconnect internally
 *   and may still produce results. Initializers are single-shot, so the
 *   orchestrator moves on to the next one.
 */
export type SourceState = 'valid' | 'interrupted' | 'shutdown' | 'terminal_error' | 'goodbye';

export interface ChangeSetMetadata {
  /**
   * Environment identifier from the `x-ld-envid` response header. It is
   * present only when the transport reports the header for the response that
   * produced the payload.
   */
  environmentId?: string;

  /**
   * Time in milliseconds since the Unix epoch when the payload data was last
   * received. Cache initializers read it from persistent storage. Consumers
   * use it to schedule the first poll after cached data.
   */
  freshness?: number;
}

/** A successfully processed FDv2 payload ready for delivery to the flag store. */
export interface ChangeSetResult {
  type: 'changeSet';
  payload: Payload;
  initMetadata?: InitMetadata;
  fdv1Fallback: boolean;
  fdv1FallbackTtlMs?: number;
  retryReset: boolean;
  environmentId?: string;
  freshness?: number;
  /**
   * Optional acknowledgment the consumer invokes after it finishes applying
   * the payload to its store. Sources whose delivery promise depends on store
   * completion use it.
   */
  acknowledge?: () => void;
}

/** A state-transition result (valid, interrupted, shutdown, terminal error, or
 * goodbye) with no payload.
 */
export interface StatusResult {
  type: 'status';
  state: SourceState;
  errorInfo?: DataSourceStatusErrorInfo;
  reason?: string;
  fdv1Fallback: boolean;
  /**
   * When `fdv1Fallback` is true, how long (ms) to remain on FDv1 before
   * attempting FDv2 recovery. `undefined` means no TTL was provided, so the
   * caller uses a default.
   */
  fdv1FallbackTtlMs?: number;
  /** The RETRY classification. Set only on a result that reports a failure. */
  failureClass?: FailureClass;
  /** True when this result met the source's retry reset threshold. */
  retryReset: boolean;
  /** A one-shot server-directed retry delay from Retry-After or SSE retry, in milliseconds, capped at one hour. */
  serverDirectedDelay?: number;
}

/**
 * The result type for FDv2 initializers and synchronizers.
 *
 * Initializers produce a single result; synchronizers produce a stream.
 */
export type FDv2SourceResult = ChangeSetResult | StatusResult;

/** The absence of an FDv1 fallback directive. */
export const NO_FALLBACK: FallbackDirective = { fdv1Fallback: false };

/** Reports whether a result carries initialization data. An unchanged payload
 * is not initialization data.
 */
export function hasPayloadData(result: FDv2SourceResult): boolean {
  return result.type === 'changeSet' && result.payload.type !== 'none';
}

/** Wraps a processed FDv2 payload in a {@link ChangeSetResult}. */
export function changeSet(
  payload: Payload,
  initMetadata: InitMetadata | undefined,
  fallback: FallbackDirective,
  retryReset = false,
  metadata: ChangeSetMetadata = {},
  acknowledge?: () => void,
): ChangeSetResult {
  return {
    type: 'changeSet',
    payload,
    initMetadata,
    fdv1Fallback: fallback.fdv1Fallback,
    fdv1FallbackTtlMs: fallback.fdv1FallbackTtlMs,
    retryReset,
    ...(metadata.environmentId !== undefined && { environmentId: metadata.environmentId }),
    ...(metadata.freshness !== undefined && { freshness: metadata.freshness }),
    ...(acknowledge !== undefined && { acknowledge }),
  };
}

/** Signals a successful operation. Emitted on recovery from an interruption
 * and when the retry reset threshold is met.
 */
export function valid(retryReset = false, fallback: FallbackDirective = NO_FALLBACK): StatusResult {
  return {
    type: 'status',
    state: 'valid',
    fdv1Fallback: fallback.fdv1Fallback,
    fdv1FallbackTtlMs: fallback.fdv1FallbackTtlMs,
    retryReset,
  };
}

/**
 * Signals a transient error. A synchronizer retries a normal failure itself;
 * the orchestrator parks it on an unexpected one. For an initializer this is
 * terminal since there is no retry loop.
 */
export function interrupted(
  errorInfo?: DataSourceStatusErrorInfo,
  fallback: FallbackDirective = NO_FALLBACK,
  failureClass?: FailureClass,
  retryReset = false,
  serverDirectedDelay?: number,
): StatusResult {
  return {
    type: 'status',
    state: 'interrupted',
    errorInfo,
    fdv1Fallback: fallback.fdv1Fallback,
    fdv1FallbackTtlMs: fallback.fdv1FallbackTtlMs,
    failureClass,
    retryReset,
    ...(serverDirectedDelay !== undefined && { serverDirectedDelay }),
  };
}

/**
 * Signals an unrecoverable error. The orchestrator parks this source for a
 * bounded backoff only when the failure class is unexpected; a normal class
 * fails over without parking.
 *
 * The server sources use `shutdown` with `failureClass: 'unexpected'` instead.
 * This helper stays for the client sources, which still consume the state.
 */
export function terminalError(
  errorInfo: DataSourceStatusErrorInfo,
  fallback: FallbackDirective = NO_FALLBACK,
  failureClass: FailureClass = 'unexpected',
  serverDirectedDelay?: number,
): StatusResult {
  return {
    type: 'status',
    state: 'terminal_error',
    errorInfo,
    fdv1Fallback: fallback.fdv1Fallback,
    fdv1FallbackTtlMs: fallback.fdv1FallbackTtlMs,
    // The caller classifies the failure. A terminal error is unexpected unless
    // the underlying failure was a normal one, such as a malformed body or a
    // recoverable status that carried a fallback directive.
    failureClass,
    retryReset: false,
    ...(serverDirectedDelay !== undefined && { serverDirectedDelay }),
  };
}

/** Signals a server-initiated disconnect. Unlike `terminal_error`, the
 * synchronizer will reconnect; the orchestrator does not block this source.
 *
 * @param reason Human-readable description of why the server closed the stream.
 * @param fallback The FDv1 fallback directive, if one was observed.
 */
export function goodbye(reason: string, fallback: FallbackDirective = NO_FALLBACK): StatusResult {
  return {
    type: 'status',
    state: 'goodbye',
    reason,
    fdv1Fallback: fallback.fdv1Fallback,
    fdv1FallbackTtlMs: fallback.fdv1FallbackTtlMs,
    retryReset: false,
  };
}

/**
 * Signals that the source stopped and will produce no further results.
 *
 * A graceful close has no error info and no failure class. A failed source
 * carries the error info and its failure class; an unexpected failure tells
 * the orchestrator to park the source.
 */
export function shutdown(
  errorInfo?: DataSourceStatusErrorInfo,
  fallback: FallbackDirective = NO_FALLBACK,
  failureClass?: FailureClass,
  serverDirectedDelay?: number,
): StatusResult {
  return {
    type: 'status',
    state: 'shutdown',
    ...(errorInfo !== undefined && { errorInfo }),
    fdv1Fallback: fallback.fdv1Fallback,
    ...(fallback.fdv1FallbackTtlMs !== undefined && {
      fdv1FallbackTtlMs: fallback.fdv1FallbackTtlMs,
    }),
    ...(failureClass !== undefined && { failureClass }),
    retryReset: false,
    ...(serverDirectedDelay !== undefined && { serverDirectedDelay }),
  };
}

/** Builds {@link DataSourceStatusErrorInfo} for an unexpected HTTP status. */
export function errorInfoFromHttpError(
  statusCode: number,
  message?: string,
): DataSourceStatusErrorInfo {
  return {
    kind: DataSourceErrorKind.ErrorResponse,
    message: message ?? `Unexpected status code: ${statusCode}`,
    statusCode,
    time: Date.now(),
  };
}

/** Builds {@link DataSourceStatusErrorInfo} for a network-level failure. */
export function errorInfoFromNetworkError(message: string): DataSourceStatusErrorInfo {
  return {
    kind: DataSourceErrorKind.NetworkError,
    message,
    time: Date.now(),
  };
}

/** Builds {@link DataSourceStatusErrorInfo} for a malformed or unexpected payload. */
export function errorInfoFromInvalidData(message: string): DataSourceStatusErrorInfo {
  return {
    kind: DataSourceErrorKind.InvalidData,
    message,
    time: Date.now(),
  };
}

/** Builds {@link DataSourceStatusErrorInfo} when the error kind is not otherwise classifiable. */
export function errorInfoFromUnknown(message: string): DataSourceStatusErrorInfo {
  return {
    kind: DataSourceErrorKind.Unknown,
    message,
    time: Date.now(),
  };
}

/** Builds {@link DataSourceStatusErrorInfo} from an SDK or transport error. */
export function errorInfoFromError(error: Error): DataSourceStatusErrorInfo {
  try {
    if (error instanceof LDPollingError) {
      return {
        kind: error.kind,
        message: error.message,
        ...(error.status !== undefined && { statusCode: error.status }),
        time: Date.now(),
      };
    }
    if (error instanceof LDStreamingError || error instanceof LDFlagDeliveryFallbackError) {
      return {
        kind: error.kind,
        message: error.message,
        ...(error.code !== undefined && { statusCode: error.code }),
        time: Date.now(),
      };
    }
    return errorInfoFromUnknown(error.message);
  } catch {
    // A custom error can throw from its own accessors while it is reported.
    return errorInfoFromUnknown('Unknown error');
  }
}
