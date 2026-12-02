import {
  DataSourceErrorKind,
  getPollingUri,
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
    body: string;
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
    const body = await res.text();
    if (res.status === 200) {
      // Each new payload replaces the stored ETag. If the response has no ETag, clear the
      // stored one. Otherwise the SDK sends the old ETag, and a 304 keeps this newer payload.
      const etag = res.headers.get('etag');
      if (etag) {
        this._eTagCache[requestUrl] = { etag, body };
      } else {
        delete this._eTagCache[requestUrl];
      }
    }
    return { res, body };
  }

  async requestAllData(
    cb: (
      err: any,
      body: any,
      headers: any,
      fallbackToFDv1: boolean,
      fallbackDirective: internal.FallbackDirective,
    ) => void,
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
      const { res, body } = await this._requestWithETagCache(uri, options);
      this._logger?.debug(`Requestor got (possibly cached) body: ${JSON.stringify(body)}`);

      // x-ld-fd-fallback signals that the SDK should switch to FDv1 for the
      // remainder of the lifetime. The signal can ride along on either a successful
      // response or an error response -- in both cases callers must apply any accompanying
      // payload before honoring the directive.
      // The shared parser requires a null-returning accessor, but some header
      // implementations (including Map-based test mocks) yield undefined for a
      // missing header.
      const fallbackDirective = internal.readFallbackDirective({
        get: (name) => res.headers.get(name) ?? null,
      });
      const fallbackToFDv1 = fallbackDirective.fdv1Fallback;
      const responseHeaders = Object.fromEntries(res.headers.entries());

      if (res.status !== 200 && res.status !== 304) {
        const err = fallbackToFDv1
          ? new LDFlagDeliveryFallbackError(
              DataSourceErrorKind.ErrorResponse,
              `Response header indicates to fallback to FDv1.`,
              res.status,
              fallbackDirective.fdv1FallbackTtlMs,
            )
          : new LDPollingError(
              DataSourceErrorKind.ErrorResponse,
              `Unexpected status code: ${res.status}`,
              res.status,
            );
        return cb(err, undefined, responseHeaders, fallbackToFDv1, fallbackDirective);
      }
      return cb(
        undefined,
        res.status === 304 ? null : body,
        responseHeaders,
        fallbackToFDv1,
        fallbackDirective,
      );
    } catch (err) {
      return cb(err, undefined, undefined, false, { fdv1Fallback: false });
    }
  }
}
