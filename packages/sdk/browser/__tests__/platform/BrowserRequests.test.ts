import { CompressionStream as NodeCompressionStream } from 'node:stream/web';
import { gunzipSync } from 'node:zlib';

import { EventSourceInitDict, LDEventSourceFactory } from '@launchdarkly/js-client-sdk-common';

import BrowserRequests from '../../src/platform/BrowserRequests';
import DefaultBrowserEventSource from '../../src/platform/DefaultBrowserEventSource';

const initDict: EventSourceInitDict = {
  headers: { authorization: 'sdk-key' },
  errorFilter: () => true,
  initialRetryDelayMillis: 1000,
  readTimeoutMillis: 300000,
  retryResetIntervalMillis: 60000,
};

const eventsUrl = 'https://events.example.com/bulk';
const eventsBody = JSON.stringify([{ kind: 'custom', key: 'metric', creationDate: 1 }]);

// jsdom does not provide fetch or CompressionStream. The restore deletes a global that was
// not there before the test.
function restoreGlobal(name: string, value: unknown) {
  if (value === undefined) {
    delete (globalThis as any)[name];
  } else {
    (globalThis as any)[name] = value;
  }
}

function postOptions(body: string, keepalive?: boolean) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    compressBodyIfPossible: true,
    ...(keepalive !== undefined && { keepalive }),
  };
}

function sentInit(mockFetch: jest.Mock): any {
  return mockFetch.mock.calls[0][1];
}

beforeEach(() => {
  // jsdom does not implement EventSource, and DefaultBrowserEventSource constructs one as soon as
  // it is created.
  // @ts-ignore
  globalThis.EventSource = jest.fn(() => ({
    addEventListener: jest.fn(),
    close: jest.fn(),
  }));
});

it('reports no optional capabilities by default', () => {
  const requests = new BrowserRequests();

  expect(requests.getEventSourceCapabilities()).toEqual({
    customMethod: false,
    readTimeout: false,
    headers: false,
  });
});

it('creates a native browser event source by default', () => {
  const requests = new BrowserRequests();

  const es = requests.createEventSource('http://example.com/stream', initDict);

  expect(es).toBeInstanceOf(DefaultBrowserEventSource);
  es.close();
});

it('uses an injected factory and its declared capabilities', () => {
  const created = { close: jest.fn() };
  const factory: LDEventSourceFactory = {
    createEventSource: jest.fn().mockReturnValue(created),
    capabilities: { customMethod: true, readTimeout: true, headers: true },
  };
  const requests = new BrowserRequests(factory);

  expect(requests.createEventSource('http://example.com/stream', initDict)).toBe(created);
  expect(factory.createEventSource).toHaveBeenCalledWith('http://example.com/stream', initDict);
  expect(requests.getEventSourceCapabilities()).toEqual({
    customMethod: true,
    readTimeout: true,
    headers: true,
  });
});

it('reports no optional capabilities for a factory that declares none', () => {
  const factory: LDEventSourceFactory = { createEventSource: jest.fn() };
  const requests = new BrowserRequests(factory);

  expect(requests.getEventSourceCapabilities()).toEqual({
    customMethod: false,
    readTimeout: false,
    headers: false,
  });
});

it('coerces non-boolean capability values to false', () => {
  const factory = {
    createEventSource: jest.fn(),
    capabilities: { customMethod: 'no', readTimeout: 1, headers: undefined },
  } as unknown as LDEventSourceFactory;
  const requests = new BrowserRequests(factory);

  expect(requests.getEventSourceCapabilities()).toEqual({
    customMethod: false,
    readTimeout: false,
    headers: false,
  });
});

describe('given a mock fetch', () => {
  const originalFetch = (globalThis as any).fetch;
  let mockFetch: jest.Mock;

  beforeEach(() => {
    mockFetch = jest.fn().mockResolvedValue({ status: 202 });
    (globalThis as any).fetch = mockFetch;
  });

  afterEach(() => {
    restoreGlobal('fetch', originalFetch);
  });

  it('returns the response of the native fetch', async () => {
    const requests = new BrowserRequests();

    const response = await requests.fetch(eventsUrl, postOptions(eventsBody));

    expect(response).toEqual({ status: 202 });
  });

  it('does not pass compressBodyIfPossible to the native fetch', async () => {
    const requests = new BrowserRequests();

    await requests.fetch(eventsUrl, postOptions(eventsBody));

    const init = sentInit(mockFetch);
    expect(init).not.toHaveProperty('compressBodyIfPossible');
    expect(init.body).toBe(eventsBody);
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('passes a GET request through to the native fetch unchanged', async () => {
    const requests = new BrowserRequests();
    const options = { method: 'GET', headers: { authorization: 'sdk-key' } };

    await requests.fetch('https://clientsdk.example.com/sdk/evalx', options);

    expect(mockFetch).toHaveBeenCalledWith('https://clientsdk.example.com/sdk/evalx', options);
  });

  it('keeps keepalive for a body over the browser limit', async () => {
    const requests = new BrowserRequests();

    await requests.fetch(eventsUrl, postOptions('x'.repeat(64 * 1024 + 1), true));

    expect(sentInit(mockFetch).keepalive).toBe(true);
  });

  it('passes keepalive false through unchanged', async () => {
    const requests = new BrowserRequests();

    await requests.fetch(eventsUrl, postOptions(eventsBody, false));

    expect(sentInit(mockFetch).keepalive).toBe(false);
  });

  it('does not add keepalive when the caller does not request it', async () => {
    const requests = new BrowserRequests();

    await requests.fetch(eventsUrl, postOptions(eventsBody));

    expect(sentInit(mockFetch)).not.toHaveProperty('keepalive');
  });
});

describe('given a mock fetch and a gzip CompressionStream', () => {
  const originalFetch = (globalThis as any).fetch;
  const originalCompressionStream = (globalThis as any).CompressionStream;
  let mockFetch: jest.Mock;

  beforeEach(() => {
    mockFetch = jest.fn().mockResolvedValue({ status: 202 });
    (globalThis as any).fetch = mockFetch;
    (globalThis as any).CompressionStream = NodeCompressionStream;
  });

  afterEach(() => {
    restoreGlobal('fetch', originalFetch);
    restoreGlobal('CompressionStream', originalCompressionStream);
  });

  it('gzips a marked POST body and sets the content-encoding header', async () => {
    const requests = new BrowserRequests(undefined, true);

    await requests.fetch(eventsUrl, postOptions(eventsBody));

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe(eventsUrl);
    const init = sentInit(mockFetch);
    expect(init.headers).toEqual({
      'content-type': 'application/json',
      'content-encoding': 'gzip',
    });
    expect(init.body).toBeInstanceOf(Uint8Array);
    expect(gunzipSync(init.body).toString('utf8')).toBe(eventsBody);
    expect(init).not.toHaveProperty('compressBodyIfPossible');
  });

  it('gzips non-ASCII text as UTF-8', async () => {
    const requests = new BrowserRequests(undefined, true);
    const body = JSON.stringify([{ kind: 'custom', key: 'caf\u00e9-\u65e5\u672c' }]);

    await requests.fetch(eventsUrl, postOptions(body));

    expect(gunzipSync(sentInit(mockFetch).body).toString('utf8')).toBe(body);
  });

  it('does not change the headers object of the caller', async () => {
    const requests = new BrowserRequests(undefined, true);
    const options = postOptions(eventsBody);

    await requests.fetch(eventsUrl, options);

    expect(options.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('sends the body uncompressed when compression is not enabled', async () => {
    const requests = new BrowserRequests();

    await requests.fetch(eventsUrl, postOptions(eventsBody));

    const init = sentInit(mockFetch);
    expect(init.body).toBe(eventsBody);
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('sends the body uncompressed when CompressionStream is not available', async () => {
    delete (globalThis as any).CompressionStream;
    const requests = new BrowserRequests(undefined, true);

    await requests.fetch(eventsUrl, postOptions(eventsBody));

    const init = sentInit(mockFetch);
    expect(init.body).toBe(eventsBody);
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('sends the body uncompressed when the CompressionStream constructor throws', async () => {
    (globalThis as any).CompressionStream = jest.fn(() => {
      throw new Error('gzip is not supported');
    });
    const requests = new BrowserRequests(undefined, true);

    await requests.fetch(eventsUrl, postOptions(eventsBody));

    const init = sentInit(mockFetch);
    expect(init.body).toBe(eventsBody);
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('sends the body uncompressed when the compression stream fails', async () => {
    (globalThis as any).CompressionStream = jest.fn(() => ({
      writable: {
        getWriter: () => ({
          write: () => Promise.reject(new Error('write failed')),
          close: () => Promise.resolve(),
        }),
      },
      readable: {
        getReader: () => ({ read: () => Promise.reject(new Error('read failed')) }),
      },
    }));
    const requests = new BrowserRequests(undefined, true);

    await requests.fetch(eventsUrl, postOptions(eventsBody));

    const init = sentInit(mockFetch);
    expect(init.body).toBe(eventsBody);
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('does not compress a request that is not a POST', async () => {
    const requests = new BrowserRequests(undefined, true);

    await requests.fetch(eventsUrl, { ...postOptions(eventsBody), method: 'REPORT' });

    expect(sentInit(mockFetch).body).toBe(eventsBody);
    expect(sentInit(mockFetch).headers).toEqual({ 'content-type': 'application/json' });
  });

  it('does not compress a body that the caller does not mark', async () => {
    const requests = new BrowserRequests(undefined, true);

    await requests.fetch(eventsUrl, { ...postOptions(eventsBody), compressBodyIfPossible: false });

    expect(sentInit(mockFetch).body).toBe(eventsBody);
    expect(sentInit(mockFetch).headers).toEqual({ 'content-type': 'application/json' });
    expect(sentInit(mockFetch)).not.toHaveProperty('compressBodyIfPossible');
  });

  it('does not compress an empty body', async () => {
    const requests = new BrowserRequests(undefined, true);

    await requests.fetch(eventsUrl, postOptions(''));

    expect(sentInit(mockFetch).body).toBe('');
    expect(sentInit(mockFetch).headers).toEqual({ 'content-type': 'application/json' });
  });
});
