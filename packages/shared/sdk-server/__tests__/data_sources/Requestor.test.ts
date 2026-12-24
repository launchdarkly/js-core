import {
  EventSource,
  EventSourceInitDict,
  Headers,
  LDFlagDeliveryFallbackError,
  LDPollingError,
  Options,
  Requests,
  Response,
} from '@launchdarkly/js-sdk-common';
import type { internal } from '@launchdarkly/js-sdk-common';

import promisify from '../../src/async/promisify';
import Requestor from '../../src/data_sources/Requestor';
import Configuration from '../../src/options/Configuration';

describe('given a requestor', () => {
  let requestor: Requestor;

  let requestsMade: Array<{ url: string; options: Options }>;
  let requests: Requests;

  let testHeaders: Record<string, string>;
  let testStatus = 200;
  let testResponse: string | undefined;
  let testTextError: string | undefined;
  let testHeaderGetError: string | undefined;
  let throwThis: string | undefined;

  const baseHeaders = { authorization: 'sdkKey' };

  function resetRequestState() {
    requestsMade = [];
    testHeaders = {};
    testStatus = 200;
    testResponse = undefined;
    testTextError = undefined;
    testHeaderGetError = undefined;
    throwThis = undefined;
  }

  beforeEach(() => {
    resetRequestState();

    requests = {
      async fetch(url: string, options?: Options): Promise<Response> {
        return new Promise<Response>((a, r) => {
          if (throwThis) {
            r(new Error(throwThis));
          }
          const headers: Headers = {
            get(name: string): string | null {
              if (testHeaderGetError) {
                throw new Error(testHeaderGetError);
              }
              return testHeaders[name] || null;
            },
            keys(): Iterable<string> {
              throw new Error('Function not implemented.');
            },
            values(): Iterable<string> {
              throw new Error('Function not implemented.');
            },
            entries(): Iterable<[string, string]> {
              return testHeaders ? Object.entries(testHeaders) : [];
            },
            has(_name: string): boolean {
              throw new Error('Function not implemented.');
            },
          };

          const res: Response = {
            headers,
            status: testStatus,
            async text(): Promise<string> {
              if (testTextError) {
                throw new Error(testTextError);
              }
              return testResponse ?? '';
            },
            json(): Promise<any> {
              throw new Error('Function not implemented.');
            },
          };
          requestsMade.push({ url, options: options! });
          a(res);
        });
      },

      createEventSource(_url: string, _eventSourceInitDict: EventSourceInitDict): EventSource {
        throw new Error('Function not implemented.');
      },
      getEventSourceCapabilities() {
        throw new Error('Function not implemented.');
      },
    };

    requestor = new Requestor(new Configuration({}), requests, baseHeaders);
  });

  it('gets data', (done) => {
    testResponse = 'a response';
    requestor.requestAllData((err, body) => {
      expect(err).toBeUndefined();
      expect(body).toEqual(testResponse);

      expect(requestsMade.length).toBe(1);
      expect(requestsMade[0].url).toBe('https://sdk.launchdarkly.com/sdk/latest-all');
      expect(requestsMade[0].options.headers?.authorization).toBe('sdkKey');

      done();
    });
  });

  it('includes basis query param when provided', (done) => {
    testResponse = 'a response';
    requestor.requestAllData(
      (err, body) => {
        expect(err).toBeUndefined();
        expect(body).toEqual(testResponse);

        expect(requestsMade.length).toBe(1);
        expect(requestsMade[0].url).toBe(
          'https://sdk.launchdarkly.com/sdk/latest-all?basis=bogusSelector',
        );
        expect(requestsMade[0].options.headers?.authorization).toBe('sdkKey');

        done();
      },
      [{ key: 'basis', value: 'bogusSelector' }],
    );
  });

  it('returns an error result for an http error', (done) => {
    testStatus = 401;
    requestor.requestAllData((err, _body) => {
      expect(err).toBeDefined();
      done();
    });
  });

  it('returns an error result for a network error', (done) => {
    throwThis = 'SOMETHING BAD';
    requestor.requestAllData((err, _body) => {
      expect(err.message).toBe(throwThis);
      done();
    });
  });

  it('stores and sends etags', async () => {
    testHeaders = {
      etag: 'abc123',
    };
    testResponse = 'a response';
    const res1 = await promisify<{ err: any; body: any }>((cb) => {
      requestor.requestAllData((err, body) => cb({ err, body }));
    });
    testStatus = 304;
    const res2 = await promisify<{ err: any; body: any }>((cb) => {
      requestor.requestAllData((err, body) => cb({ err, body }));
    });
    expect(res1.err).toBeUndefined();
    expect(res1.body).toEqual(testResponse);
    expect(res2.err).toBeUndefined();
    expect(res2.body).toEqual(null);

    const req1 = requestsMade[0];
    const req2 = requestsMade[1];
    expect(req1.options.headers?.['if-none-match']).toBe(undefined);
    expect(req2.options.headers?.['if-none-match']).toBe((testHeaders.etag = 'abc123'));
  });

  it('clears the stored etag when a 200 response has no etag', async () => {
    const request = () =>
      promisify<{ err: any; body: any }>((cb) => {
        requestor.requestAllData((err, body) => cb({ err, body }));
      });

    testHeaders = { etag: 'abc123' };
    testResponse = 'first response';
    await request();

    testHeaders = {};
    testResponse = 'second response';
    const res2 = await request();

    testResponse = 'third response';
    const res3 = await request();

    expect(res2.err).toBeUndefined();
    expect(res2.body).toEqual('second response');
    expect(res3.err).toBeUndefined();
    expect(res3.body).toEqual('third response');

    expect(requestsMade[1].options.headers?.['if-none-match']).toBe('abc123');
    expect(requestsMade[2].options.headers?.['if-none-match']).toBe(undefined);
  });

  it('drops an older etag entry when the request URL changes', async () => {
    const request = (queryParams: { key: string; value: string }[]) =>
      promisify<{ err: any; body: any }>((cb) => {
        requestor.requestAllData((err, body) => cb({ err, body }), queryParams);
      });

    testHeaders = { etag: 'etag-1' };
    testResponse = 'first response';
    await request([{ key: 'basis', value: 'basis-1' }]);

    testHeaders = { etag: 'etag-2' };
    testResponse = 'second response';
    await request([{ key: 'basis', value: 'basis-2' }]);

    testResponse = 'third response';
    await request([{ key: 'basis', value: 'basis-1' }]);

    expect(requestsMade[2].options.headers?.['if-none-match']).toBe(undefined);
  });

  it('refetches the full body after the cache is invalidated', async () => {
    const request = () =>
      promisify<{ err: any; body: any }>((cb) => {
        requestor.requestAllData((err, body) => cb({ err, body }));
      });

    testHeaders = { etag: 'abc123' };
    testResponse = 'first response';
    await request();

    requestor.invalidateETagCache();

    testResponse = 'second response';
    const res2 = await request();

    expect(res2.err).toBeUndefined();
    expect(res2.body).toEqual('second response');
    // The invalidated request must be unconditional, so the server cannot
    // answer 304 and reuse the dropped body.
    expect(requestsMade[1].options.headers?.['if-none-match']).toBe(undefined);
  });

  it('keeps the stored etag when a request fails', async () => {
    const request = () =>
      promisify<{ err: any; body: any }>((cb) => {
        requestor.requestAllData((err, body) => cb({ err, body }));
      });

    testHeaders = { etag: 'abc123' };
    testResponse = 'first response';
    await request();

    testStatus = 500;
    testHeaders = { etag: 'error-etag' };
    const res2 = await request();

    testStatus = 304;
    const res3 = await request();

    expect(res2.err).toBeDefined();
    expect(res3.err).toBeUndefined();
    expect(res3.body).toEqual(null);
    expect(requestsMade[2].options.headers?.['if-none-match']).toBe('abc123');
  });

  it('passes response headers to callback', async () => {
    testHeaders = {
      header1: 'value1',
      header2: 'value2',
      header3: 'value3',
    };
    const res = await promisify<{ err: any; body: any; headers: any }>((cb) => {
      requestor.requestAllData((err, body, headers) => cb({ err, body, headers }));
    });

    expect(res.headers).toEqual(testHeaders);
  });

  // Per the FDv2 spec, the FDv1 Fallback Directive can ride along on a successful 200
  // response. The Requestor must surface both the body (so the consumer can apply the
  // accompanying payload) and the fallback signal.
  it('passes body and fallback signal to callback when a 200 carries the fallback header', async () => {
    testStatus = 200;
    testResponse = 'a response';
    testHeaders = {
      'x-ld-fd-fallback': 'true',
    };

    const res = await promisify<{
      err: any;
      body: any;
      headers: any;
      fallbackToFDv1: boolean | undefined;
    }>((cb) => {
      requestor.requestAllData((err, body, headers, fallbackToFDv1) =>
        cb({ err, body, headers, fallbackToFDv1 }),
      );
    });

    expect(res.err).toBeUndefined();
    expect(res.body).toEqual(testResponse);
    expect(res.fallbackToFDv1).toBe(true);
  });

  // When the directive arrives alongside an HTTP error, the Requestor should still surface
  // the fallback signal so the consumer can switch to FDv1 instead of retrying.
  it('returns an LDFlagDeliveryFallbackError and the fallback signal on an error response with the directive', async () => {
    testStatus = 500;
    testHeaders = {
      'x-ld-fd-fallback': 'true',
    };

    const res = await promisify<{ err: any; fallbackToFDv1: boolean | undefined }>((cb) => {
      requestor.requestAllData((err, _body, _headers, fallbackToFDv1) =>
        cb({ err, fallbackToFDv1 }),
      );
    });

    expect(res.err).toBeInstanceOf(LDFlagDeliveryFallbackError);
    expect(res.fallbackToFDv1).toBe(true);
  });

  it('reads Retry-After into the polling error on an error response', async () => {
    testStatus = 429;
    testHeaders = { 'retry-after': '12' };

    const res = await promisify<{ err: any }>((cb) => {
      requestor.requestAllData((err) => cb({ err }));
    });

    expect(res.err).toBeInstanceOf(LDPollingError);
    expect(res.err.serverDirectedDelay).toEqual(12000);
  });

  it('reads Retry-After into the fallback error on an error response with the directive', async () => {
    testStatus = 503;
    testHeaders = { 'x-ld-fd-fallback': 'true', 'retry-after': '30' };

    const res = await promisify<{ err: any }>((cb) => {
      requestor.requestAllData((err) => cb({ err }));
    });

    expect(res.err).toBeInstanceOf(LDFlagDeliveryFallbackError);
    expect(res.err.serverDirectedDelay).toEqual(30000);
  });

  it('preserves fallback and retry headers when reading the body fails', async () => {
    testStatus = 200;
    testTextError = 'body read failed';
    testHeaders = {
      'x-ld-fd-fallback': 'true',
      'x-ld-fd-fallback-ttl': '60',
      'retry-after': '12',
    };

    const res = await promisify<{
      err: any;
      headers: any;
      fallbackToFDv1: boolean | undefined;
      directive: internal.FallbackDirective;
      status: number | undefined;
    }>((cb) => {
      requestor.requestAllData((err, _body, headers, fallbackToFDv1, directive, status) =>
        cb({
          err,
          headers,
          fallbackToFDv1,
          directive: directive ?? { fdv1Fallback: false },
          status,
        }),
      );
    });

    expect(res.err).toBeInstanceOf(Error);
    expect(res.err.message).toBe('body read failed');
    expect(res.headers).toEqual(testHeaders);
    expect(res.fallbackToFDv1).toBe(true);
    expect(res.directive).toEqual({ fdv1Fallback: true, fdv1FallbackTtlMs: 60000 });
    expect(res.status).toBe(200);
  });

  it('preserves the original body-read error when header access fails', async () => {
    testStatus = 200;
    testTextError = 'body read failed';
    testHeaderGetError = 'header read failed';

    const res = await promisify<{
      err: any;
      headers: any;
      fallbackToFDv1: boolean | undefined;
      status: number | undefined;
    }>((cb) => {
      requestor.requestAllData((err, _body, headers, fallbackToFDv1, _directive, status) =>
        cb({ err, headers, fallbackToFDv1, status }),
      );
    });

    expect(res.err).toBeInstanceOf(Error);
    expect(res.err.message).toBe('body read failed');
    expect(res.headers).toBeUndefined();
    expect(res.fallbackToFDv1).toBe(false);
    expect(res.status).toBe(200);
  });

  it('passes the configured timeout (converted to milliseconds) in the request options', async () => {
    testResponse = 'a response';
    const localRequestor = new Requestor(new Configuration({ timeout: 10 }), requests, baseHeaders);
    const res = await promisify<{ err: any; body: any }>((cb) => {
      localRequestor.requestAllData((err, body) => cb({ err, body }));
    });
    expect(res.err).toBeUndefined();
    expect(requestsMade.length).toBe(1);
    // timeout: 10 (seconds) must be converted to milliseconds before being passed to fetch.
    expect(requestsMade[0].options.timeout).toBe(10000);
  });

  it('passes the parsed server TTL to the callback without adding jitter', async () => {
    testStatus = 200;
    testResponse = 'a response';
    testHeaders = {
      'x-ld-fd-fallback': 'true',
      'x-ld-fd-fallback-ttl': '60',
    };

    const res = await promisify<{ directive: internal.FallbackDirective }>((cb) => {
      requestor.requestAllData(
        (
          _err,
          _body,
          _headers,
          _fallback,
          directive: internal.FallbackDirective = { fdv1Fallback: false },
        ) => cb({ directive }),
      );
    });

    expect(res.directive).toEqual({ fdv1Fallback: true, fdv1FallbackTtlMs: 60000 });
  });

  it('attaches the TTL to a fallback error response', async () => {
    testStatus = 401;
    testHeaders = {
      'x-ld-fd-fallback': 'true',
      'x-ld-fd-fallback-ttl': '30',
    };

    const res = await promisify<{ err: any }>((cb) => {
      requestor.requestAllData((err) => cb({ err }));
    });

    expect(res.err).toBeInstanceOf(LDFlagDeliveryFallbackError);
    expect(res.err.fdv1FallbackTtlMs).toBe(30000);
  });
});
