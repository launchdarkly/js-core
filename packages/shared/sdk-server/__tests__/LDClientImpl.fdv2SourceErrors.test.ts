import LDClientImpl from '../src/LDClientImpl';
import { createBasicPlatform } from './createBasicPlatform';
import makeMockLogger from './mockLogger';
import { fdv2FullPayload, makeCallbacks, singleValueFlag } from './overrides/overridesTestSupport';
import waitFor from './waitFor';

describe('FDv2 source errors', () => {
  let client: LDClientImpl;
  const callbacks = makeCallbacks();

  afterEach(() => {
    client?.close();
    jest.clearAllMocks();
  });

  it('logs a per-source 401 warning and initializes from a healthy fallback', async () => {
    const logger = makeMockLogger();
    const platform = createBasicPlatform();
    const body = fdv2FullPayload({ flag: singleValueFlag('flag', true) });
    platform.requests.fetch = jest.fn((url: string) => {
      if (url.startsWith('http://primary')) {
        return Promise.resolve({ status: 401, headers: new Headers(), text: async () => '' });
      }
      if (url.startsWith('http://fallback')) {
        return Promise.resolve({ status: 200, headers: new Headers(), text: async () => body });
      }
      return new Promise(() => {});
    });
    client = new LDClientImpl(
      'sdk-key',
      platform,
      {
        logger,
        sendEvents: false,
        diagnosticOptOut: true,
        dataSystem: {
          dataSource: {
            dataSourceOptionsType: 'custom',
            initializers: [{ type: 'polling', baseUri: 'http://primary' }],
            synchronizers: [{ type: 'polling', baseUri: 'http://fallback', pollInterval: 1000 }],
          },
          fdv1Fallback: null,
        },
      },
      callbacks,
    );

    await waitFor(() => (callbacks.onReady as jest.Mock).mock.calls.length > 0);
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(callbacks.onFailed).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Data source error'));
    expect(await client.boolVariation('flag', { key: 'user' }, false)).toBe(true);
  });

  it('keeps synchronizing when a ready listener throws during initialization', async () => {
    const logger = makeMockLogger();
    const platform = createBasicPlatform();
    let syncPolls = 0;
    platform.requests.fetch = jest.fn((url: string) => {
      if (url.startsWith('http://init')) {
        return Promise.resolve({
          status: 200,
          headers: new Headers(),
          text: async () => fdv2FullPayload({ flag: singleValueFlag('flag', true) }),
        });
      }
      if (url.startsWith('http://sync')) {
        syncPolls += 1;
        return Promise.resolve({
          status: 200,
          headers: new Headers(),
          text: async () => fdv2FullPayload({ flag: singleValueFlag('flag', false, 2) }),
        });
      }
      return new Promise(() => {});
    });
    (callbacks.onReady as jest.Mock).mockImplementationOnce(() => {
      throw new Error('listener failed');
    });
    client = new LDClientImpl(
      'sdk-key',
      platform,
      {
        logger,
        sendEvents: false,
        diagnosticOptOut: true,
        dataSystem: {
          dataSource: {
            dataSourceOptionsType: 'custom',
            initializers: [{ type: 'polling', baseUri: 'http://init' }],
            synchronizers: [{ type: 'polling', baseUri: 'http://sync', pollInterval: 1000 }],
          },
          fdv1Fallback: null,
        },
      },
      callbacks,
    );

    await client.waitForInitialization({ timeout: 10 });
    await waitFor(() => syncPolls > 0);

    expect(await client.boolVariation('flag', { key: 'user' }, true)).toBe(false);
    expect(logger.error).toHaveBeenCalledWith('ready listener error: Error: listener failed');
    expect(callbacks.onFailed).not.toHaveBeenCalled();
  });

  it('keeps synchronizing when an update listener throws during initialization', async () => {
    const logger = makeMockLogger();
    const platform = createBasicPlatform();
    let syncPolls = 0;
    platform.requests.fetch = jest.fn((url: string) => {
      if (url.startsWith('http://init')) {
        return Promise.resolve({
          status: 200,
          headers: new Headers(),
          text: async () => fdv2FullPayload({ flag: singleValueFlag('flag', true) }),
        });
      }
      if (url.startsWith('http://sync')) {
        syncPolls += 1;
        return Promise.resolve({
          status: 200,
          headers: new Headers(),
          text: async () => fdv2FullPayload({ flag: singleValueFlag('flag', false, 2) }),
        });
      }
      return new Promise(() => {});
    });
    const updateCallbacks = makeCallbacks(
      jest.fn(() => {
        throw new Error('update listener failed');
      }),
      true,
    );
    client = new LDClientImpl(
      'sdk-key',
      platform,
      {
        logger,
        sendEvents: false,
        diagnosticOptOut: true,
        dataSystem: {
          dataSource: {
            dataSourceOptionsType: 'custom',
            initializers: [{ type: 'polling', baseUri: 'http://init' }],
            synchronizers: [{ type: 'polling', baseUri: 'http://sync', pollInterval: 1000 }],
          },
          fdv1Fallback: null,
        },
      },
      updateCallbacks,
    );

    await client.waitForInitialization({ timeout: 10 });
    await waitFor(() => syncPolls > 0);

    expect(await client.boolVariation('flag', { key: 'user' }, true)).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      'update listener error: Error: update listener failed',
    );
    expect(updateCallbacks.onFailed).not.toHaveBeenCalled();
  });

  it('reports one failure when an error listener throws during FDv2 exhaustion', async () => {
    const logger = makeMockLogger();
    const platform = createBasicPlatform();
    platform.requests.fetch = jest.fn((url: string) => {
      if (url.startsWith('http://sync')) {
        return Promise.resolve({ status: 401, headers: new Headers(), text: async () => '' });
      }
      return new Promise(() => {});
    });
    (callbacks.onError as jest.Mock).mockImplementationOnce(() => {
      throw new Error('listener failed');
    });
    client = new LDClientImpl(
      'sdk-key',
      platform,
      {
        logger,
        sendEvents: false,
        diagnosticOptOut: true,
        dataSystem: {
          dataSource: {
            dataSourceOptionsType: 'custom',
            initializers: [],
            synchronizers: [{ type: 'polling', baseUri: 'http://sync', pollInterval: 1000 }],
          },
          fdv1Fallback: null,
        },
      },
      callbacks,
    );

    await expect(client.waitForInitialization({ timeout: 10 })).rejects.toThrow(
      'All data sources exhausted without receiving data.',
    );

    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    expect(callbacks.onFailed).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith('error listener error: Error: listener failed');
    expect(client.initialized()).toBe(false);
  });

  it('preserves the original 401 error after readiness', async () => {
    jest.useFakeTimers();
    try {
      const logger = makeMockLogger();
      const platform = createBasicPlatform();
      let calls = 0;
      platform.requests.fetch = jest.fn(() => {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve({
            status: 200,
            headers: new Headers(),
            text: async () => fdv2FullPayload({ flag: singleValueFlag('flag', true) }),
          });
        }
        return Promise.resolve({
          status: 401,
          headers: new Headers({ 'x-ld-fd-fallback': 'true' }),
          text: async () => '',
        });
      });
      client = new LDClientImpl(
        'sdk-key',
        platform,
        {
          logger,
          sendEvents: false,
          diagnosticOptOut: true,
          dataSystem: {
            dataSource: {
              dataSourceOptionsType: 'custom',
              initializers: [],
              synchronizers: [{ type: 'polling', pollInterval: 30 }],
            },
            fdv1Fallback: null,
          },
        },
        callbacks,
      );

      await client.waitForInitialization({ timeout: 10 });
      await jest.advanceTimersByTimeAsync(30000);
      await waitFor(() => (callbacks.onError as jest.Mock).mock.calls.length > 0);

      expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ code: 401 }));
      expect(callbacks.onFailed).toHaveBeenCalledWith(expect.objectContaining({ code: 401 }));
      expect(client.initialized()).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps synchronizing when a ready listener throws during synchronization', async () => {
    jest.useFakeTimers();
    try {
      const logger = makeMockLogger();
      const platform = createBasicPlatform();
      let pollCount = 0;
      let flagValue = true;
      platform.requests.fetch = jest.fn((url: string) => {
        if (url.startsWith('http://sync')) {
          pollCount += 1;
          return Promise.resolve({
            status: 200,
            headers: new Headers(),
            text: async () =>
              fdv2FullPayload({ flag: singleValueFlag('flag', flagValue, pollCount) }),
          });
        }
        return new Promise(() => {});
      });
      (callbacks.onReady as jest.Mock).mockImplementationOnce(() => {
        throw new Error('listener failed');
      });
      client = new LDClientImpl(
        'sdk-key',
        platform,
        {
          logger,
          sendEvents: false,
          diagnosticOptOut: true,
          dataSystem: {
            dataSource: {
              dataSourceOptionsType: 'custom',
              initializers: [],
              synchronizers: [{ type: 'polling', baseUri: 'http://sync', pollInterval: 30 }],
            },
            fdv1Fallback: null,
          },
        },
        callbacks,
      );

      await jest.advanceTimersByTimeAsync(0);
      await client.waitForInitialization({ timeout: 10 });
      expect(await client.boolVariation('flag', { key: 'user' }, false)).toBe(true);

      flagValue = false;
      await jest.advanceTimersByTimeAsync(30_000);

      expect(pollCount).toBeGreaterThan(1);
      expect(await client.boolVariation('flag', { key: 'user' }, true)).toBe(false);
      expect(logger.error).toHaveBeenCalledWith('ready listener error: Error: listener failed');
      expect(callbacks.onFailed).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});
