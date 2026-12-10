import { internal } from '@launchdarkly/js-sdk-common';

export type SourceState = internal.SourceState;
export type FailureClass = internal.FailureClass;

export type ChangeSetResult = internal.ChangeSetResult & {
  environmentId?: string;
  freshness?: number;
};

export type StatusResult = internal.StatusResult & {
  serverDirectedDelay?: number;
};

export type FDv2SourceResult = ChangeSetResult | StatusResult;

export const NO_FALLBACK = internal.NO_FALLBACK;
export const hasPayloadData = internal.hasPayloadData;
export const errorInfoFromError = internal.errorInfoFromError;
export const errorInfoFromHttpError = internal.errorInfoFromHttpError;
export const errorInfoFromInvalidData = internal.errorInfoFromInvalidData;
export const errorInfoFromNetworkError = internal.errorInfoFromNetworkError;
export const errorInfoFromUnknown = internal.errorInfoFromUnknown;

export function changeSet(
  payload: internal.Payload,
  fallback: internal.FallbackDirective,
  environmentId?: string,
  freshness?: number,
  retryReset = false,
): ChangeSetResult {
  return {
    ...internal.changeSet(
      payload,
      environmentId === undefined ? undefined : { environmentId },
      fallback,
      retryReset,
    ),
    ...(environmentId !== undefined && { environmentId }),
    ...(freshness !== undefined && { freshness }),
  };
}

export function valid(
  retryReset = false,
  fallback: internal.FallbackDirective = NO_FALLBACK,
): StatusResult {
  return internal.valid(retryReset, fallback);
}

export function interrupted(
  errorInfo?: internal.DataSourceStatusErrorInfo,
  fallback: internal.FallbackDirective = NO_FALLBACK,
  failureClass: FailureClass = 'normal',
  retryReset = false,
  serverDirectedDelay?: number,
): StatusResult {
  return {
    ...internal.interrupted(errorInfo, fallback, failureClass, retryReset),
    ...(serverDirectedDelay !== undefined && { serverDirectedDelay }),
  };
}

export function terminalError(
  errorInfo: internal.DataSourceStatusErrorInfo,
  fallback: internal.FallbackDirective = NO_FALLBACK,
  serverDirectedDelay?: number,
): StatusResult {
  return {
    ...internal.terminalError(errorInfo, fallback),
    failureClass: 'unexpected',
    ...(serverDirectedDelay !== undefined && { serverDirectedDelay }),
  };
}

export function goodbye(
  reason: string,
  fallback: internal.FallbackDirective = NO_FALLBACK,
): StatusResult {
  return internal.goodbye(reason, fallback);
}

export function shutdown(): StatusResult {
  return internal.shutdown();
}
