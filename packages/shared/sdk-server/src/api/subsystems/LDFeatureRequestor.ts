import { internal } from '@launchdarkly/js-sdk-common';

/**
 * The callback invoked with the result of a feature data request.
 *
 * @param err The error, if the request failed.
 * @param body The response body. Null when the response was unchanged (304).
 * @param headers The response headers, when a response was received.
 * @param fallbackToFDv1 `true` when the response carried the `x-ld-fd-fallback: true`
 *   header, regardless of whether the response was otherwise successful. Callers must
 *   apply any accompanying body/headers before honoring the fallback signal.
 * @param fallbackDirective The parsed FDv1 fallback directive from the response, when
 *   one was received. It carries the fallback signal and, when fallback was requested,
 *   the TTL after which FDv2 should be retried.
 * @param status The HTTP status of the response, when one was received. It lets a
 *   caller distinguish an unchanged (304) response from a successful response with an
 *   empty body.
 */
export type LDFeatureRequestorCallback = (
  err: any,
  body: any,
  headers: any,
  fallbackToFDv1?: boolean,
  fallbackDirective?: internal.FallbackDirective,
  status?: number,
) => void;

/**
 * The LaunchDarkly client feature flag requestor
 *
 * The client uses this internally to retrieve feature flags from LaunchDarkly.
 *
 * @param cb The callback invoked with the result of the request.
 * @param queryParams Additional query params that will be included with the request. Values passed into this
 * function should already be encoded as this function will not perform encoding.
 * @ignore
 */
export interface LDFeatureRequestor {
  requestAllData: (
    cb: LDFeatureRequestorCallback,
    queryParams?: { key: string; value: string }[],
  ) => void;
}
