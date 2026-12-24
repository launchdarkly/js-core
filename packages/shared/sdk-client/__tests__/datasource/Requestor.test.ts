import { ServiceEndpoints } from '@launchdarkly/js-sdk-common';

import { LDRequestError, makeRequestor } from '../../src/datasource/Requestor';
import { makeHeaders } from './fdv2/testHelpers';

it('retains response headers on an HTTP request error', async () => {
  const responseHeaders = makeHeaders({ 'retry-after': '5' });
  const requests = {
    fetch: jest.fn().mockResolvedValue({
      status: 429,
      headers: responseHeaders,
      text: jest.fn(),
    }),
  };
  const endpoints = new ServiceEndpoints(
    'https://stream',
    'https://poll',
    'https://events',
    '/bulk',
    '/diagnostic',
    true,
    undefined,
  );
  const requestor = makeRequestor(
    '{}',
    endpoints,
    { pathGet: () => '/flags' } as any,
    requests as any,
    { btoa: (value: string) => value } as any,
  );

  const error = await requestor.requestPayload().catch((cause) => cause);

  expect(error).toBeInstanceOf(LDRequestError);
  expect(error).toMatchObject({ status: 429, responseHeaders });
});

it('exposes the response headers on a successful request', async () => {
  const responseHeaders = makeHeaders({
    'x-ld-fd-fallback': 'true',
    'x-ld-fd-fallback-ttl': '30',
  });
  const requests = {
    fetch: jest.fn().mockResolvedValue({
      status: 200,
      headers: responseHeaders,
      text: jest.fn().mockResolvedValue('{"flag":{}}'),
    }),
  };
  const endpoints = new ServiceEndpoints(
    'https://stream',
    'https://poll',
    'https://events',
    '/bulk',
    '/diagnostic',
    true,
    undefined,
  );
  const requestor = makeRequestor(
    '{}',
    endpoints,
    { pathGet: () => '/flags' } as any,
    requests as any,
    { btoa: (value: string) => value } as any,
  );

  const success = await requestor.requestPayloadWithHeaders!();

  expect(success.body).toBe('{"flag":{}}');
  expect(success.headers.get('x-ld-fd-fallback')).toBe('true');
  expect(success.headers.get('x-ld-fd-fallback-ttl')).toBe('30');
});

it('retains response headers without an HTTP status when the body read rejects', async () => {
  const responseHeaders = makeHeaders({
    'x-ld-fd-fallback': 'true',
    'retry-after': '5',
  });
  const requests = {
    fetch: jest.fn().mockResolvedValue({
      status: 200,
      headers: responseHeaders,
      text: jest.fn().mockRejectedValue(new Error('body read failed')),
    }),
  };
  const endpoints = new ServiceEndpoints(
    'https://stream',
    'https://poll',
    'https://events',
    '/bulk',
    '/diagnostic',
    true,
    undefined,
  );
  const requestor = makeRequestor(
    '{}',
    endpoints,
    { pathGet: () => '/flags' } as any,
    requests as any,
    { btoa: (value: string) => value } as any,
  );

  const error = await requestor.requestPayload().catch((cause) => cause);

  expect(error).toBeInstanceOf(LDRequestError);
  expect(error.message).toBe('body read failed');
  expect(error.status).toBeUndefined();
  expect(error.responseHeaders).toBe(responseHeaders);
});
