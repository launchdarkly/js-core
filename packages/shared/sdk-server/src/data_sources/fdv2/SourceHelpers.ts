/**
 * Helpers shared by the server FDv2 data sources.
 *
 * The sources turn transport and protocol errors into orchestrator results.
 * These helpers normalize errors without letting hostile accessors throw, and
 * classify failures and fallback directives for the result types.
 */

import {
  DataSourceErrorKind,
  HttpErrorResponse,
  internal,
  isHttpRecoverable,
  LDFlagDeliveryFallbackError,
  LDPollingError,
  LDStreamingError,
  readErrorServerDirectedDelayMs,
} from '@launchdarkly/js-sdk-common';

const { NO_FALLBACK } = internal;

type FailureClass = internal.FailureClass;
type FallbackDirective = internal.FallbackDirective;

/** Data carried by a pending change set result. */
export type ChangeSetData = {
  initMetadata?: internal.InitMetadata;
  payload: internal.Payload;
  fallbackToFDv1?: boolean;
  fdv1FallbackTtlMs?: number;
};

/** Captures transport error fields without propagating accessor failures. */
export function snapshotHttpError(err: unknown): HttpErrorResponse {
  const snapshot: HttpErrorResponse = { message: 'unknown error' };
  try {
    const message = (err as { message?: unknown } | null | undefined)?.message;
    if (typeof message === 'string') {
      snapshot.message = message;
    }
  } catch {
    // The default message remains available.
  }
  try {
    const status = (err as { status?: unknown } | null | undefined)?.status;
    if (typeof status === 'number') {
      snapshot.status = status;
    }
  } catch {
    // A missing status follows transport-failure classification.
  }
  if (snapshot.status === undefined) {
    try {
      // A typed streaming error carries its HTTP status in code.
      const code = (err as { code?: unknown } | null | undefined)?.code;
      if (typeof code === 'number') {
        snapshot.status = code;
      }
    } catch {
      // A missing code follows transport-failure classification.
    }
  }
  try {
    const headers = (err as { headers?: Record<string, string> } | null | undefined)?.headers;
    if (headers !== undefined) {
      snapshot.headers = headers;
    }
  } catch {
    // A missing header record carries no response metadata.
  }
  return snapshot;
}

/**
 * Reads the fallback TTL from a response's headers. The polling source receives
 * the headers as a plain record with lowercase names. Returns undefined when
 * the response carried no fallback directive.
 */
export function readFallbackTtlMs(headers: Record<string, string> | undefined): number | undefined {
  try {
    if (!headers) {
      return undefined;
    }
    return internal.readFallbackDirective({
      get: (name: string) => headers[name] ?? null,
    }).fdv1FallbackTtlMs;
  } catch {
    return undefined;
  }
}

/**
 * Reads the HTTP status from a transport error. Polling errors carry it in
 * `status`. Streaming errors and fallback errors carry it in `code`.
 */
export function httpStatusOf(error: unknown): number | undefined {
  try {
    const raw = error as { status?: number; code?: number } | undefined;
    return typeof raw?.status === 'number' ? raw.status : raw?.code;
  } catch {
    // A custom error can throw from its own accessors while it is read.
    return undefined;
  }
}

/**
 * A transport failure with an HTTP status is an error response. Any other
 * transport failure is a network error.
 */
function transportKind(error: { status?: number; code?: number } | undefined): DataSourceErrorKind {
  return typeof error?.status === 'number' || typeof error?.code === 'number'
    ? DataSourceErrorKind.ErrorResponse
    : DataSourceErrorKind.NetworkError;
}

/**
 * Normalizes a polling failure so the orchestrator result keeps its kind and
 * HTTP status. The raw value can be a plain object or an Error.
 */
export function asPollingError(
  err: unknown,
  serverDirectedDelay?: number,
  status?: number,
): LDPollingError {
  try {
    if (err instanceof LDPollingError) {
      const delay = serverDirectedDelay ?? readErrorServerDirectedDelayMs(err);
      return new LDPollingError(
        err.kind,
        err.message,
        status ?? err.status,
        err.recoverable,
        delay,
      );
    }
    const raw = err as { message?: string; status?: number; code?: number } | undefined;
    const resolvedStatus = status ?? httpStatusOf(raw);
    return new LDPollingError(
      resolvedStatus !== undefined ? DataSourceErrorKind.ErrorResponse : transportKind(raw),
      raw?.message ?? String(err),
      resolvedStatus,
      true,
      serverDirectedDelay,
    );
  } catch {
    // A custom platform can reject with a value whose accessors throw. That
    // must not throw while a failure is being reported.
    return new LDPollingError(DataSourceErrorKind.Unknown, 'Unrecognized polling failure.');
  }
}

/**
 * Normalizes a streaming failure so the orchestrator result keeps its kind and
 * HTTP status. The streaming error filter reports a plain HttpErrorResponse,
 * which is not an Error subclass.
 */
export function asStreamingError(err: unknown, serverDirectedDelay?: number): LDStreamingError {
  try {
    if (err instanceof LDStreamingError) {
      const delay = serverDirectedDelay ?? readErrorServerDirectedDelayMs(err);
      return new LDStreamingError(err.kind, err.message, err.code, err.recoverable, delay);
    }
    const raw = err as { message?: string; status?: number; code?: number } | undefined;
    return new LDStreamingError(
      transportKind(raw),
      raw?.message ?? String(err),
      httpStatusOf(raw),
      true,
      serverDirectedDelay,
    );
  } catch {
    // A custom platform can reject with a value whose accessors throw. That
    // must not throw while a failure is being reported.
    return new LDStreamingError(DataSourceErrorKind.Unknown, 'Unrecognized streaming failure.');
  }
}

/** Builds a fallback directive from a fallback flag and an optional TTL. */
export function normalizedFallback(
  requested: boolean | undefined,
  ttlMs: number | undefined,
): FallbackDirective {
  if (!requested) {
    return NO_FALLBACK;
  }
  return {
    fdv1Fallback: true,
    // A server-provided TTL is used as given. Only a directive without one
    // gets the jittered default.
    fdv1FallbackTtlMs: ttlMs ?? internal.resolveFallbackTtlMs(undefined),
  };
}

/** Builds the fallback directive carried by an error, if any. */
export function errorFallback(error: Error): FallbackDirective {
  if (error instanceof LDFlagDeliveryFallbackError) {
    return normalizedFallback(true, error.fdv1FallbackTtlMs);
  }
  return NO_FALLBACK;
}

/**
 * Classifies a failure for the orchestrator. A non-recoverable HTTP status is
 * an unexpected failure. A terminal result is also unexpected when its error
 * is unrecognized. An interrupted result stays normal, because the source
 * retries it itself.
 */
export function failureClassOf(error: Error | undefined, terminal = false): FailureClass {
  if (!error) {
    return 'normal';
  }
  const info = internal.errorInfoFromError(error);
  if (terminal && info.kind === DataSourceErrorKind.Unknown) {
    return 'unexpected';
  }
  if (info.statusCode !== undefined && !isHttpRecoverable(info.statusCode)) {
    return 'unexpected';
  }
  return 'normal';
}

/** Converts an unknown value to an Error without letting accessors throw. */
export function asError(value: unknown): Error {
  try {
    return value instanceof Error ? value : new Error(String(value));
  } catch {
    return new Error('Unknown error');
  }
}
