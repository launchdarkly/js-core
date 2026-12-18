import { AutoEnvAttributes, LDLogger } from '@launchdarkly/js-client-sdk-common';

import { makeClient } from '../src/BrowserClient';
import { makeBasicPlatform } from './BrowserClient.mocks';

const logger: LDLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

beforeEach(() => {
  jest.useFakeTimers().setSystemTime(new Date('2024-09-19'));
});

afterEach(() => jest.useRealTimers());

it('compresses a real client event post through the internal option handoff', async () => {
  const platform = makeBasicPlatform();
  const gzip = jest.fn().mockImplementation(async (body: string) => new TextEncoder().encode(body));
  platform.compression = { gzip };
  const client = makeClient(
    'client-side-id',
    { key: 'user-key', kind: 'user' },
    AutoEnvAttributes.Disabled,
    { streaming: false, logger, diagnosticOptOut: true, enableEventCompression: true },
    platform,
  );

  await client.start();
  await client.flush();
  client.track('metric');
  await client.flush();

  const fetchMock = platform.requests.fetch as jest.Mock;
  const posts = fetchMock.mock.calls.filter(([url]) => url.includes('/events/bulk/'));
  expect(posts.length).toBeGreaterThan(0);
  expect(gzip).toHaveBeenCalled();
  for (const [, init] of posts) {
    expect(typeof init.body).not.toBe('string');
    expect(init.body.byteLength).toBeGreaterThan(0);
    expect(init.headers['content-encoding']).toBe('gzip');
    expect(init.compressBodyIfPossible).toBe(false);
  }

  await client.close();
});

it('does not compress a real client event post when the public option is absent', async () => {
  const platform = makeBasicPlatform();
  const gzip = jest.fn().mockImplementation(async (body: string) => new TextEncoder().encode(body));
  platform.compression = { gzip };
  const client = makeClient(
    'client-side-id',
    { key: 'user-key', kind: 'user' },
    AutoEnvAttributes.Disabled,
    { streaming: false, logger, diagnosticOptOut: true },
    platform,
  );

  await client.start();
  await client.flush();
  client.track('metric');
  await client.flush();

  const fetchMock = platform.requests.fetch as jest.Mock;
  const posts = fetchMock.mock.calls.filter(([url]) => url.includes('/events/bulk/'));
  expect(posts.length).toBeGreaterThan(0);
  expect(gzip).not.toHaveBeenCalled();
  for (const [, init] of posts) {
    expect(typeof init.body).toBe('string');
    expect(init.headers).not.toHaveProperty('content-encoding');
  }

  await client.close();
});

it('retries a real browser event post without compression after a transport failure', async () => {
  const platform = makeBasicPlatform();
  const gzip = jest.fn().mockResolvedValue(new Uint8Array([1, 2, 3]));
  platform.compression = { gzip };
  const originalFetch = platform.requests.fetch;
  let rejectFirstPost = true;
  const fetchMock = jest.fn((url: string, options: any) => {
    if (url.includes('/events/bulk/') && rejectFirstPost) {
      rejectFirstPost = false;
      return Promise.reject(new TypeError('Failed to fetch'));
    }
    return originalFetch(url, options);
  });
  platform.requests.fetch = fetchMock;
  const client = makeClient(
    'client-side-id',
    { key: 'user-key', kind: 'user' },
    AutoEnvAttributes.Disabled,
    { streaming: false, logger, diagnosticOptOut: true, enableEventCompression: true },
    platform,
  );

  await client.start();
  client.track('metric');
  const flushing = client.flush();
  await jest.advanceTimersByTimeAsync(1000);
  await flushing;

  const posts = fetchMock.mock.calls.filter(([url]) => url.includes('/events/bulk/'));
  expect(posts).toHaveLength(2);
  expect(posts[0][1].body).toEqual(new Uint8Array([1, 2, 3]));
  expect(posts[0][1].headers['content-encoding']).toBe('gzip');
  expect(typeof posts[1][1].body).toBe('string');
  expect(posts[1][1].headers).not.toHaveProperty('content-encoding');
  expect(posts[1][1].headers['x-launchdarkly-payload-id']).toBe(
    posts[0][1].headers['x-launchdarkly-payload-id'],
  );
  expect(gzip).toHaveBeenCalledTimes(1);

  await client.close();
});
