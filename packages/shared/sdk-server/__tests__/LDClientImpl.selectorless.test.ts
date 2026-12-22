import {
  CustomDataSourceOptions,
  FDv1FallbackConfiguration,
} from '../src/api/options/LDDataSystemOptions';
import { LDFeatureStore } from '../src/api/subsystems';
import LDClientImpl from '../src/LDClientImpl';
import InMemoryFeatureStore from '../src/store/InMemoryFeatureStore';
import MockFilesystem from './data_sources/filedata/MockFilesystem';
import makeMockLogger from './mockLogger';
import {
  fdv2FullPayload,
  makeCallbacks,
  makeFDv2Client,
  makeFDv2Platform,
  singleValueFlag,
} from './overrides/overridesTestSupport';
import waitFor from './waitFor';

function fullPayload(state: string, empty = false): string {
  const body = JSON.parse(fdv2FullPayload(empty ? {} : { flag: singleValueFlag('flag', true) }));
  body.events[0].data.payloads[0] = { id: state, target: 0, intentCode: 'xfer-full' };
  body.events[body.events.length - 1].data = { state, version: 0 };
  return JSON.stringify(body);
}

function response(body: string, status = 200) {
  return { status, headers: new Headers(), text: async () => body };
}

describe('FDv2 selectorless readiness', () => {
  let client: LDClientImpl;
  const callbacks = makeCallbacks();

  afterEach(() => {
    client?.close();
    jest.clearAllMocks();
  });

  const createClient = (
    platform: ReturnType<typeof makeFDv2Platform>,
    dataSource: CustomDataSourceOptions,
    persistentStore?: LDFeatureStore,
    fdv1Fallback: FDv1FallbackConfiguration | null = null,
  ) => {
    client = makeFDv2Client(
      platform,
      {
        logger: makeMockLogger(),
        dataSystem: { dataSource, fdv1Fallback, persistentStore },
      },
      callbacks,
    );
  };

  it.each(['polling', 'file'])(
    'applies selectorless %s initializer data, continues initialization, and becomes ready at exhaustion',
    async (firstType) => {
      const filesystem = new MockFilesystem();
      filesystem.set('/flags.json', JSON.stringify({ flagValues: { flag: true } }));
      const platform = { ...makeFDv2Platform(), fileSystem: filesystem };
      let finishSecond: (value: ReturnType<typeof response>) => void;
      platform.requests.fetch = jest.fn((url: string) => {
        if (url.startsWith('http://first')) return Promise.resolve(response(fullPayload('')));
        if (url.startsWith('http://second')) {
          return new Promise<ReturnType<typeof response>>((resolve) => {
            finishSecond = resolve;
          });
        }
        return new Promise(() => {});
      });
      createClient(platform, {
        dataSourceOptionsType: 'custom',
        initializers: [
          firstType === 'file'
            ? { type: 'file', paths: ['/flags.json'] }
            : { type: 'polling', baseUri: 'http://first' },
          { type: 'polling', baseUri: 'http://second' },
        ],
        synchronizers: [{ type: 'polling', baseUri: 'http://sync' }],
      });

      await waitFor(() =>
        platform.requests.fetch.mock.calls.some(([url]) => url.startsWith('http://second')),
      );
      expect(await client.boolVariation('flag', { key: 'user' }, false)).toBe(true);
      expect(callbacks.onReady).not.toHaveBeenCalled();

      finishSecond!(response('', 503));
      await client.waitForInitialization({ timeout: 1 });
      expect(callbacks.onReady).toHaveBeenCalledTimes(1);
      expect(
        platform.requests.fetch.mock.calls.some(([url]) => url.startsWith('http://sync')),
      ).toBe(true);
    },
  );

  it('ends initialization immediately when an initializer supplies a selector', async () => {
    const platform = makeFDv2Platform(fullPayload('basis'));
    createClient(platform, {
      dataSourceOptionsType: 'custom',
      initializers: [
        { type: 'polling', baseUri: 'http://first' },
        { type: 'polling', baseUri: 'http://second' },
      ],
      synchronizers: [],
    });
    await client.waitForInitialization({ timeout: 1 });
    expect(
      platform.requests.fetch.mock.calls.some(([url]) => url.startsWith('http://second')),
    ).toBe(false);
    expect(callbacks.onReady).toHaveBeenCalledTimes(1);
  });

  it.each(['', 'basis'])(
    'becomes ready from an empty full synchronizer payload with state %j',
    async (state) => {
      createClient(makeFDv2Platform(fullPayload(state, true)), {
        dataSourceOptionsType: 'custom',
        initializers: [],
        synchronizers: [{ type: 'polling' }],
      });
      await client.waitForInitialization({ timeout: 1 });
      expect(client.initialized()).toBe(true);
      expect(callbacks.onReady).toHaveBeenCalledTimes(1);
    },
  );

  it('uses the local selector for the next source when the store selector lags', async () => {
    const platform = makeFDv2Platform();
    const syncUrls: string[] = [];
    platform.requests.fetch = jest.fn((url: string) => {
      if (url.startsWith('http://init')) {
        return Promise.resolve(response(fullPayload('basis-1')));
      }
      if (url.startsWith('http://sync')) {
        syncUrls.push(url);
        return new Promise<ReturnType<typeof response>>(() => {});
      }
      return new Promise(() => {});
    });
    createClient(platform, {
      dataSourceOptionsType: 'custom',
      initializers: [{ type: 'polling', baseUri: 'http://init' }],
      synchronizers: [{ type: 'polling', baseUri: 'http://sync' }],
    });
    const store = (
      client as unknown as { _featureStore: { getSelector?: () => string | undefined } }
    )['_featureStore'];
    store.getSelector = () => 'stale-store';

    await waitFor(() => syncUrls.length > 0);
    expect(syncUrls[0]).toContain('basis=basis-1');
    expect(syncUrls[0]).not.toContain('stale-store');
  });

  it('uses a store selector that loads after start for the first synchronizer request', async () => {
    const platform = makeFDv2Platform();
    const syncUrls: string[] = [];
    platform.requests.fetch = jest.fn((url: string) => {
      if (url.startsWith('http://sync')) {
        syncUrls.push(url);
      }
      return new Promise<ReturnType<typeof response>>(() => {});
    });
    createClient(platform, {
      dataSourceOptionsType: 'custom',
      initializers: [],
      synchronizers: [{ type: 'polling', baseUri: 'http://sync' }],
    });
    const store = (
      client as unknown as { _featureStore: { getSelector?: () => string | undefined } }
    )['_featureStore'];
    store.getSelector = () => 'basis-1';

    await waitFor(() => syncUrls.length > 0);
    expect(syncUrls[0]).toContain('basis=basis-1');
  });

  it('becomes ready from selectorless synchronizer data and applies it', async () => {
    createClient(makeFDv2Platform(fullPayload('')), {
      dataSourceOptionsType: 'custom',
      initializers: [],
      synchronizers: [{ type: 'polling' }],
    });
    await client.waitForInitialization({ timeout: 1 });
    expect(await client.boolVariation('flag', { key: 'user' }, false)).toBe(true);
  });

  it.each([false, true])(
    'becomes ready with only a file initializer (empty: %s)',
    async (empty) => {
      const filesystem = new MockFilesystem();
      filesystem.set('/flags.json', JSON.stringify({ flagValues: empty ? {} : { flag: true } }));
      createClient(
        { ...makeFDv2Platform(), fileSystem: filesystem } as ReturnType<typeof makeFDv2Platform>,
        {
          dataSourceOptionsType: 'custom',
          initializers: [{ type: 'file', paths: ['/flags.json'] }],
          synchronizers: [],
        },
      );
      await client.waitForInitialization({ timeout: 1 });
      expect(client.initialized()).toBe(true);
      expect(callbacks.onReady).toHaveBeenCalledTimes(1);
      expect(await client.boolVariation('flag', { key: 'user' }, false)).toBe(!empty);
    },
  );

  it('does not become ready when initializers fail and the synchronizer has supplied no data', async () => {
    const platform = makeFDv2Platform();
    platform.requests.fetch = jest.fn((url: string) =>
      url.startsWith('http://failed') ? Promise.resolve(response('', 503)) : new Promise(() => {}),
    );
    createClient(platform, {
      dataSourceOptionsType: 'custom',
      initializers: [{ type: 'polling', baseUri: 'http://failed' }],
      synchronizers: [{ type: 'polling', baseUri: 'http://sync' }],
    });
    await waitFor(() =>
      platform.requests.fetch.mock.calls.some(([url]) => url.startsWith('http://sync')),
    );
    expect(client.initialized()).toBe(false);
    expect(callbacks.onReady).not.toHaveBeenCalled();
  });

  it('reports an error when a directed fallback has no FDv1 fallback', async () => {
    const platform = makeFDv2Platform();
    platform.requests.fetch = jest.fn(async (url: string) => {
      if (url.startsWith('http://directive')) {
        const body = JSON.parse(fdv2FullPayload());
        body.events[0].data.payloads[0] = { id: 'mockId', target: 0, intentCode: 'xfer-changes' };
        body.events[body.events.length - 1].data = { state: 'mockState', version: 0 };
        return {
          status: 200,
          headers: new Headers({ 'x-ld-fd-fallback': 'true' }),
          text: async () => JSON.stringify(body),
        };
      }
      return new Promise(() => {});
    });
    createClient(platform, {
      dataSourceOptionsType: 'custom',
      initializers: [{ type: 'polling', baseUri: 'http://directive' }],
      synchronizers: [{ type: 'polling', baseUri: 'http://sync' }],
    });

    await waitFor(() => (callbacks.onError as jest.Mock).mock.calls.length > 0);
    expect(callbacks.onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Initializer response was not a full basis.' }),
    );
    // Recovery is pending, so initialization does not fail.
    expect(callbacks.onFailed).not.toHaveBeenCalled();
    await expect(client.waitForInitialization({ timeout: 1 })).rejects.toThrow(
      'waitForInitialization timed out after 1 seconds.',
    );
  });

  it('keeps readiness from a basis when a directed fallback has no FDv1 fallback', async () => {
    const platform = makeFDv2Platform();
    platform.requests.fetch = jest.fn(async (url: string) => {
      if (url.startsWith('http://directive')) {
        return {
          status: 200,
          headers: new Headers({ 'x-ld-fd-fallback': 'true' }),
          text: async () => fullPayload('basis'),
        };
      }
      return new Promise(() => {});
    });
    createClient(platform, {
      dataSourceOptionsType: 'custom',
      initializers: [{ type: 'polling', baseUri: 'http://directive' }],
      synchronizers: [{ type: 'polling', baseUri: 'http://sync' }],
    });

    await waitFor(() => (callbacks.onReady as jest.Mock).mock.calls.length > 0);
    await waitFor(() => (callbacks.onError as jest.Mock).mock.calls.length > 0);
    expect(callbacks.onFailed).toHaveBeenCalledTimes(1);
    expect(client.initialized()).toBe(true);
  });

  it('becomes ready from a selectorless basis when a directed fallback has no FDv1 fallback', async () => {
    const platform = makeFDv2Platform();
    platform.requests.fetch = jest.fn(async (url: string) => {
      if (url.startsWith('http://directive')) {
        return {
          status: 200,
          headers: new Headers({ 'x-ld-fd-fallback': 'true' }),
          text: async () => fullPayload(''),
        };
      }
      return new Promise(() => {});
    });
    createClient(platform, {
      dataSourceOptionsType: 'custom',
      initializers: [{ type: 'polling', baseUri: 'http://directive' }],
      synchronizers: [{ type: 'polling', baseUri: 'http://sync' }],
    });

    await client.waitForInitialization({ timeout: 1 });
    expect(client.initialized()).toBe(true);
    expect(callbacks.onReady).toHaveBeenCalledTimes(1);
    expect(await client.boolVariation('flag', { key: 'user' }, false)).toBe(true);
    expect(callbacks.onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          'The server directed FDv1 fallback and no FDv1 fallback synchronizer is configured.',
      }),
    );
    expect(callbacks.onFailed).toHaveBeenCalledTimes(1);
  });

  it('reports an FDv1 failure after readiness from a selectorless basis', async () => {
    const platform = makeFDv2Platform();
    platform.requests.fetch = jest.fn(async (url: string) => {
      if (url.startsWith('http://directive')) {
        return {
          status: 200,
          headers: new Headers({ 'x-ld-fd-fallback': 'true' }),
          text: async () => fullPayload(''),
        };
      }
      if (url.startsWith('http://fdv1')) {
        return response('', 401);
      }
      return new Promise(() => {});
    });
    createClient(
      platform,
      {
        dataSourceOptionsType: 'custom',
        initializers: [{ type: 'polling', baseUri: 'http://directive' }],
        synchronizers: [{ type: 'polling', baseUri: 'http://sync' }],
      },
      undefined,
      { baseUri: 'http://fdv1' },
    );

    await client.waitForInitialization({ timeout: 1 });
    await waitFor(() => (callbacks.onError as jest.Mock).mock.calls.length > 0);

    expect(callbacks.onReady).toHaveBeenCalledTimes(1);
    expect(callbacks.onFailed).toHaveBeenCalledTimes(1);
    expect((callbacks.onReady as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (callbacks.onError as jest.Mock).mock.invocationCallOrder[0],
    );
    expect(client.initialized()).toBe(true);
  });

  it('defers an FDv1 failure until a selectorless basis finishes saving', async () => {
    const platform = makeFDv2Platform();
    platform.requests.fetch = jest.fn(async (url: string) => {
      if (url.startsWith('http://directive')) {
        return {
          status: 200,
          headers: new Headers({ 'x-ld-fd-fallback': 'true' }),
          text: async () => fullPayload(''),
        };
      }
      if (url.startsWith('http://fdv1')) {
        return response('', 401);
      }
      return new Promise(() => {});
    });
    const initCallbacks: Array<() => void> = [];
    const persistentStore: LDFeatureStore = {
      init: (_allData, callback) => {
        initCallbacks.push(callback);
      },
      get: (_kind, _key, callback) => callback(null),
      all: (_kind, callback) => callback({}),
      upsert: (_kind, _data, callback) => callback(),
      delete: (_kind, _key, _version, callback) => callback(),
      initialized: (callback) => callback(false),
      close: () => {},
    };
    createClient(
      platform,
      {
        dataSourceOptionsType: 'custom',
        initializers: [{ type: 'polling', baseUri: 'http://directive' }],
        synchronizers: [{ type: 'polling', baseUri: 'http://sync' }],
      },
      persistentStore,
      { baseUri: 'http://fdv1' },
    );

    const initialization = client.waitForInitialization({ timeout: 10 });
    await waitFor(() => initCallbacks.length > 0);
    await waitFor(() =>
      platform.requests.fetch.mock.calls.some(([url]) => url.startsWith('http://fdv1')),
    );
    expect(callbacks.onFailed).not.toHaveBeenCalled();

    initCallbacks[0]();
    await initialization;
    await waitFor(() => (callbacks.onError as jest.Mock).mock.calls.length > 0);

    expect(callbacks.onReady).toHaveBeenCalledTimes(1);
    expect(callbacks.onFailed).toHaveBeenCalledTimes(1);
    expect((callbacks.onReady as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (callbacks.onError as jest.Mock).mock.invocationCallOrder[0],
    );
    expect(client.initialized()).toBe(true);
  });

  it('keeps readiness when a basis is still saving during a directed fallback with no FDv1 fallback', async () => {
    const platform = makeFDv2Platform();
    platform.requests.fetch = jest.fn(async (url: string) => {
      if (url.startsWith('http://directive')) {
        return {
          status: 200,
          headers: new Headers({ 'x-ld-fd-fallback': 'true' }),
          text: async () => fullPayload('basis'),
        };
      }
      return new Promise(() => {});
    });
    const initCallbacks: Array<() => void> = [];
    const persistentStore: LDFeatureStore = {
      init: (_allData, callback) => {
        initCallbacks.push(callback);
      },
      get: (_kind, _key, callback) => callback(null),
      all: (_kind, callback) => callback({}),
      upsert: (_kind, _data, callback) => callback(),
      delete: (_kind, _key, _version, callback) => callback(),
      initialized: (callback) => callback(false),
      close: () => {},
    };
    createClient(
      platform,
      {
        dataSourceOptionsType: 'custom',
        initializers: [{ type: 'polling', baseUri: 'http://directive' }],
        synchronizers: [{ type: 'polling', baseUri: 'http://sync' }],
      },
      persistentStore,
    );

    const initialization = client.waitForInitialization({ timeout: 10 });
    await waitFor(() => initCallbacks.length > 0);

    // The basis is accepted while its store write is still pending, so the
    // fallback error is deferred and startup has not failed.
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(callbacks.onFailed).not.toHaveBeenCalled();

    initCallbacks[0]();
    await initialization;

    expect(callbacks.onReady).toHaveBeenCalledTimes(1);
    expect(callbacks.onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          'The server directed FDv1 fallback and no FDv1 fallback synchronizer is configured.',
      }),
    );
    expect((callbacks.onReady as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (callbacks.onError as jest.Mock).mock.invocationCallOrder[0],
    );
    expect(callbacks.onFailed).toHaveBeenCalledTimes(1);
    expect(client.initialized()).toBe(true);
  });

  it('keeps readiness when a deferred fallback error listener throws', async () => {
    const platform = makeFDv2Platform();
    platform.requests.fetch = jest.fn(async (url: string) => {
      if (url.startsWith('http://directive')) {
        return {
          status: 200,
          headers: new Headers({ 'x-ld-fd-fallback': 'true' }),
          text: async () => fullPayload('basis'),
        };
      }
      return new Promise(() => {});
    });
    const initCallbacks: Array<() => void> = [];
    const persistentStore: LDFeatureStore = {
      init: (_allData, callback) => {
        initCallbacks.push(callback);
      },
      get: (_kind, _key, callback) => callback(null),
      all: (_kind, callback) => callback({}),
      upsert: (_kind, _data, callback) => callback(),
      delete: (_kind, _key, _version, callback) => callback(),
      initialized: (callback) => callback(false),
      close: () => {},
    };
    (callbacks.onError as jest.Mock).mockImplementationOnce(() => {
      throw new Error('listener failed');
    });
    createClient(
      platform,
      {
        dataSourceOptionsType: 'custom',
        initializers: [{ type: 'polling', baseUri: 'http://directive' }],
        synchronizers: [{ type: 'polling', baseUri: 'http://sync' }],
      },
      persistentStore,
    );

    const initialization = client.waitForInitialization({ timeout: 10 });
    await waitFor(() => initCallbacks.length > 0);
    initCallbacks[0]();

    await initialization;
    expect(client.initialized()).toBe(true);
    expect(callbacks.onFailed).toHaveBeenCalledTimes(1);
  });

  it('does not become ready at initializer exhaustion from an initialized persistent store alone', async () => {
    const persistentStore = new InMemoryFeatureStore();
    persistentStore.init(
      { features: { flag: singleValueFlag('flag', true) }, segments: {} },
      () => {},
    );
    const platform = makeFDv2Platform();
    platform.requests.fetch = jest.fn((url: string) =>
      url.startsWith('http://failed') ? Promise.resolve(response('', 503)) : new Promise(() => {}),
    );
    createClient(
      platform,
      {
        dataSourceOptionsType: 'custom',
        initializers: [{ type: 'polling', baseUri: 'http://failed' }],
        synchronizers: [{ type: 'polling', baseUri: 'http://sync' }],
      },
      persistentStore,
    );
    await waitFor(() =>
      platform.requests.fetch.mock.calls.some(([url]) => url.startsWith('http://sync')),
    );
    expect(callbacks.onReady).not.toHaveBeenCalled();
  });
});
