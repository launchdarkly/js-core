import { DataSourceErrorKind } from '../../datasource/DataSourceErrorKinds';
import {
  LDFlagDeliveryFallbackError,
  LDPollingError,
  LDStreamingError,
} from '../../datasource/errors';
import type { InitMetadata } from '../metadata/InitMetadata';
import type { FallbackDirective } from './fallbackDirective';
import type { Payload } from './protocolHandler';

export type FailureClass = 'normal' | 'unexpected';

export interface DataSourceStatusErrorInfo {
  readonly kind: DataSourceErrorKind;
  readonly message: string;
  readonly time: number;
  readonly statusCode?: number;
}

export type SourceState = 'valid' | 'interrupted' | 'shutdown' | 'terminal_error' | 'goodbye';

export interface ChangeSetResult {
  type: 'changeSet';
  payload: Payload;
  initMetadata?: InitMetadata;
  fdv1Fallback: boolean;
  fdv1FallbackTtlMs?: number;
  retryReset: boolean;
}

export interface StatusResult {
  type: 'status';
  state: SourceState;
  errorInfo?: DataSourceStatusErrorInfo;
  reason?: string;
  fdv1Fallback: boolean;
  fdv1FallbackTtlMs?: number;
  failureClass?: FailureClass;
  retryReset: boolean;
}

export type FDv2SourceResult = ChangeSetResult | StatusResult;

export const NO_FALLBACK: FallbackDirective = { fdv1Fallback: false };

export function hasPayloadData(result: FDv2SourceResult): boolean {
  return result.type === 'changeSet' && result.payload.type !== 'none';
}

export function changeSet(
  payload: Payload,
  initMetadata: InitMetadata | undefined,
  fallback: FallbackDirective,
  retryReset = false,
): ChangeSetResult {
  return {
    type: 'changeSet',
    payload,
    initMetadata,
    fdv1Fallback: fallback.fdv1Fallback,
    fdv1FallbackTtlMs: fallback.fdv1FallbackTtlMs,
    retryReset,
  };
}

export function valid(retryReset = false, fallback: FallbackDirective = NO_FALLBACK): StatusResult {
  return {
    type: 'status',
    state: 'valid',
    fdv1Fallback: fallback.fdv1Fallback,
    fdv1FallbackTtlMs: fallback.fdv1FallbackTtlMs,
    retryReset,
  };
}

export function interrupted(
  errorInfo?: DataSourceStatusErrorInfo,
  fallback: FallbackDirective = NO_FALLBACK,
  failureClass?: FailureClass,
  retryReset = false,
): StatusResult {
  return {
    type: 'status',
    state: 'interrupted',
    errorInfo,
    fdv1Fallback: fallback.fdv1Fallback,
    fdv1FallbackTtlMs: fallback.fdv1FallbackTtlMs,
    failureClass,
    retryReset,
  };
}

export function terminalError(
  errorInfo: DataSourceStatusErrorInfo,
  fallback: FallbackDirective = NO_FALLBACK,
  failureClass: FailureClass = 'unexpected',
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
  };
}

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

export function shutdown(): StatusResult {
  return {
    type: 'status',
    state: 'shutdown',
    fdv1Fallback: false,
    retryReset: false,
  };
}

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

export function errorInfoFromNetworkError(message: string): DataSourceStatusErrorInfo {
  return {
    kind: DataSourceErrorKind.NetworkError,
    message,
    time: Date.now(),
  };
}

export function errorInfoFromInvalidData(message: string): DataSourceStatusErrorInfo {
  return {
    kind: DataSourceErrorKind.InvalidData,
    message,
    time: Date.now(),
  };
}

export function errorInfoFromUnknown(message: string): DataSourceStatusErrorInfo {
  return {
    kind: DataSourceErrorKind.Unknown,
    message,
    time: Date.now(),
  };
}

export function errorInfoFromError(error: Error): DataSourceStatusErrorInfo {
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
}
