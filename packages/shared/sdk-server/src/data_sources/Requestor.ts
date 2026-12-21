import {
  DataSourceErrorKind,
  getPollingUri,
  readServerDirectedDelayMs,
  LDFlagDeliveryFallbackError,
  LDHeaders,
  LDLogger,
  LDPollingError,
  Options,
  Requests,
  Response,
  ServiceEndpoints,
  internal,
} from '@launchdarkly/js-sdk-common';

import { LDFeatureRequestor } from '../api/subsystems';
import type { LDFeatureRequestorCallback } from '../api/subsystems/LDFeatureRequestor';
import Configuration from '../options/Configuration';

/**
 * @internal
 */
export default class Requestor implements LDFeatureRequestor {
  private readonly _headers: Record<string, string>;
  private readonly _serviceEndpoints: ServiceEndpoints;
  private readonly _timeoutMs: number;
  private readonly _eTagCache: Record<
    string,
    {
      etag: string;
      body: string;
    }
  > = {};

  constructor(
    config: Configuration,
    private readonly _requests: Requests,
    baseHeaders: LDHeaders,
    private readonly _path: string = '/sdk/latest-all',
    private readonly _logger?: LDLogger,
    serviceEndpointsOverride?: ServiceEndpoints,
  ) {
    this._headers = { ...baseHeaders };
    this._serviceEndpoints = serviceEndpointsOverride ?? config.serviceEndpoints;
    this._timeoutMs = config.timeout * 1000;
  }

  /**
   * Perform a request and utilize the ETag cache. The ETags are cached in the
   * requestor instance.
   */
  private async _requestWithETagCache(
    requestUrl: string,
    options: Options,
  ): Promise<{
    res: Response;
    body?: string;
    bodyError?: unknown;
  }> {
    const cacheEntry = this._eTagCache[requestUrl];
    const cachedETag = cacheEntry?.etag;

    const updatedOptions = cachedETag
      ? {
          ...options,
          headers: { ...options.headers, 'if-none-match': cachedETag },
        }
      : options;

    const res = await this._requests.fetch(requestUrl, updatedOptions);

    if (res.status === 304 && cacheEntry) {
      return { res, body: cacheEntry.body };
    }
    let body: string;
    try {
      body = await res.text();
    } catch (bodyError) {
      return { res, bodyError };
    }
    if (res.status === 200) {
      // Each new payload replaces the cached entry. The basis query parameter
      // changes with each accepted payload, so older entries are obsolete and
      // would grow the cache without bound. A response without an ETag leaves
      // the cache empty, so the next request fetches the full body.
      const etag = res.headers.get('etag');
      this.invalidateETagCache();
      if (etag) {
        this._eTagCache[requestUrl] = { etag, body };
      }
    }
    return { res, body };
  }

  /**
   * Drops every cached response, so the next request fetches the full body
   * instead of revalidating.
   *
   * The cache stores a body before the caller validates it. Call this after a
   * body fails validation. Otherwise the next conditional request gets a 304
   * and reuses the rejected body, so the data is never applied and is never
   * refetched.
   */
  invalidateETagCache(): void {
    Object.keys(this._eTagCache).forEach((url) => {
      delete this._eTagCache[url];
    });
  }

  async requestAllData(
    cb: LDFeatureRequestorCallback,
    queryParams: { key: string; value: string }[] = [],
  ) {
    const options: Options = {
      method: 'GET',
      headers: this._headers,
      timeout: this._timeoutMs,
    };

    const uri = getPollingUri(this._serviceEndpoints, this._path, queryParams);
    this._logger?.debug(`Requestor making request to uri: ${uri}`);

    try {
      const { res, body, bodyError } = await this._requestWithETagCache(uri, options);
      if (bodyError === undefined) {
        this._logger?.debug(`Requestor got (possibly cached) body: ${JSON.stringify(body)}`);
      }

      // x-ld-fd-fallback signals that the SDK should switch to FDv1 for a
      // bounded TTL. The signal can ride along on either a successful response
      // or an error response -- in both cases callers must apply any accompanying
      // payload before honoring the directive.
      // The shared parser requires a null-returning accessor, but some header
      // implementations (including Map-based test mocks) yield undefined for a
      // missing header.
      let fallbackDirective: internal.FallbackDirective = { fdv1Fallback: false };
      let responseHeaders: Record<string, string> | undefined;
      try {
        fallbackDirective = internal.readFallbackDirective({
          get: (name) => res.headers.get(name) ?? null,
        });
        responseHeaders = Object.fromEntries(res.headers.entries());
      } catch (headerError) {
        if (bodyError === undefined) {
          throw headerError;
        }
        // A body-read error takes precedence over an inaccessible header record.
        // Keep the original error and status even when metadata cannot be read.
      }
      const fallbackToFDv1 = fallbackDirective.fdv1Fallback;

      if (bodyError !== undefined) {
        return cb(
          bodyError,
          undefined,
          responseHeaders,
          fallbackToFDv1,
          fallbackDirective,
          res.status,
        );
      }

      if (bodyError !== undefined) {
        return cb(
          bodyError,
          undefined,
          responseHeaders,
          fallbackToFDv1,
          fallbackDirective,
          res.status,
        );
      }

      if (res.status !== 200 && res.status !== 304) {
        const serverDirectedDelay = readServerDirectedDelayMs(res.headers);
        const err = fallbackToFDv1
          ? new LDFlagDeliveryFallbackError(
              DataSourceErrorKind.ErrorResponse,
              `Response header indicates to fallback to FDv1.`,
              res.status,
              fallbackDirective.fdv1FallbackTtlMs,
              serverDirectedDelay,
            )
          : new LDPollingError(
              DataSourceErrorKind.ErrorResponse,
              `Unexpected status code: ${res.status}`,
              res.status,
              true,
              serverDirectedDelay,
            );
        return cb(err, undefined, responseHeaders, fallbackToFDv1, fallbackDirective, res.status);
      }
      return cb(
        undefined,
        res.status === 304 ? null : body,
        responseHeaders,
        fallbackToFDv1,
        fallbackDirective,
        res.status,
      );
    } catch (err) {
      return cb(err, undefined, undefined, false, { fdv1Fallback: false }, undefined);
    }
  }
}
