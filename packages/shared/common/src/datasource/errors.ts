import { DataSourceErrorKind } from './DataSourceErrorKinds';

export class LDFileDataSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LaunchDarklyFileDataSourceError';
  }
}

export class LDPollingError extends Error {
  public readonly kind: DataSourceErrorKind;
  public readonly status?: number;
  public readonly recoverable: boolean;
  public readonly serverDirectedDelay?: number;

  constructor(
    kind: DataSourceErrorKind,
    message: string,
    status?: number,
    recoverable = true,
    serverDirectedDelay?: number,
  ) {
    super(message);
    this.kind = kind;
    this.status = status;
    this.name = 'LaunchDarklyPollingError';
    this.recoverable = recoverable;
    this.serverDirectedDelay = serverDirectedDelay;
  }
}

export class LDStreamingError extends Error {
  public readonly kind: DataSourceErrorKind;
  public readonly code?: number;
  public readonly recoverable: boolean;
  public readonly serverDirectedDelay?: number;

  constructor(
    kind: DataSourceErrorKind,
    message: string,
    code?: number,
    recoverable = true,
    serverDirectedDelay?: number,
  ) {
    super(message);
    this.kind = kind;
    this.code = code;
    this.name = 'LaunchDarklyStreamingError';
    this.recoverable = recoverable;
    this.serverDirectedDelay = serverDirectedDelay;
  }
}

/**
 * This is a short term error and will be removed once FDv2 adoption is sufficient.
 */
export class LDFlagDeliveryFallbackError extends Error {
  public readonly kind: DataSourceErrorKind;
  public readonly code?: number;
  public readonly recoverable: boolean;
  /**
   * How long to remain on FDv1, in milliseconds. Undefined only when there is
   * no FDv1 fallback directive. A directive without a TTL resolves to the
   * jittered default before this error is constructed.
   */
  public readonly fdv1FallbackTtlMs?: number;
  public readonly serverDirectedDelay?: number;

  constructor(
    kind: DataSourceErrorKind,
    message: string,
    code?: number,
    fdv1FallbackTtlMs?: number,
    serverDirectedDelay?: number,
  ) {
    super(message);
    this.kind = kind;
    this.code = code;
    this.name = 'LDFlagDeliveryFallbackError';
    this.recoverable = false;
    this.fdv1FallbackTtlMs = fdv1FallbackTtlMs;
    this.serverDirectedDelay = serverDirectedDelay;
  }
}

export type StreamingErrorHandler = (err: LDStreamingError) => void;
