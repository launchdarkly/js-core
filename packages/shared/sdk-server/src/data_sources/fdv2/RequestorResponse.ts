import { internal } from '@launchdarkly/js-sdk-common';

import { readFallbackTtlMs } from './LegacySourceAdapter';

export interface RequestorResponse {
  fallbackDirective: internal.FallbackDirective;
  status?: number;
}

/**
 * Resolves requestor callback metadata across the current and legacy callback forms.
 * A numeric fifth argument is the HTTP status. Otherwise the fifth argument is the
 * parsed directive and the sixth argument is the HTTP status. Response headers supply
 * the directive when the callback does not provide a parsed directive.
 */
export function resolveRequestorResponse(
  headers: Record<string, string> | undefined,
  fallbackToFDv1: boolean | undefined,
  fallbackDirectiveOrStatus?: internal.FallbackDirective | number,
  statusArg?: number,
): RequestorResponse {
  const headerDirective: internal.FallbackDirective = {
    fdv1Fallback: !!fallbackToFDv1,
    fdv1FallbackTtlMs: fallbackToFDv1 ? readFallbackTtlMs(headers) : undefined,
  };

  return {
    fallbackDirective:
      typeof fallbackDirectiveOrStatus === 'number'
        ? headerDirective
        : (fallbackDirectiveOrStatus ?? headerDirective),
    status: typeof fallbackDirectiveOrStatus === 'number' ? fallbackDirectiveOrStatus : statusArg,
  };
}
