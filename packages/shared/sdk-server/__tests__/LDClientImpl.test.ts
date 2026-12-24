import { LDClientContext, LDStreamingError } from '@launchdarkly/js-sdk-common';

import { LDOptions } from '../src/api/options/LDOptions';
import { LDFeatureStore } from '../src/api/subsystems/LDFeatureStore';
import LDClientImpl from '../src/LDClientImpl';
import { createBasicPlatform } from './createBasicPlatform';
import TestLogger, { LogLevel } from './Logger';

function getUpdateProcessorFactory(shouldError: boolean = false, initTimeoutMs: number = 0) {
  let initTimeoutHandle: any;
  let patchTimeoutHandle: any;
  let deleteTimeoutHandle: any;

  return (
    _clientContext: LDClientContext,
    featureStore: LDFeatureStore,
    initSuccessHandler: (...args: any[]) => void,
    errorHandler?: (e: Error) => void,
  ) => ({
    start: jest.fn(async () => {
      if (shouldError) {
        initTimeoutHandle = setTimeout(() => {
          const unauthorized = new Error('test-error') as LDStreamingError;
          // @ts-ignore
          unauthorized.code = 401;
          errorHandler?.(unauthorized);
        }, 0);
      } else {
        // execute put which will resolve the identify promise
        initTimeoutHandle = setTimeout(() => {
          featureStore.init({}, () => {});
          initSuccessHandler();
        }, initTimeoutMs);
      }
    }),
    close: jest.fn(() => {
      clearTimeout(initTimeoutHandle);
      clearTimeout(patchTimeoutHandle);
      clearTimeout(deleteTimeoutHandle);
    }),
    eventSource: {},
  });
}

describe('LDClientImpl', () => {
  let client: LDClientImpl;
  const callbacks = {
    onFailed: jest.fn().mockName('onFailed'),
    onError: jest.fn().mockName('onError'),
    onReady: jest.fn().mockName('onReady'),
    onUpdate: jest.fn().mockName('onUpdate'),
    hasEventListeners: jest.fn().mockName('hasEventListeners'),
  };
  const createClient = (options: LDOptions = {}) =>
    new LDClientImpl('sdk-key-ldclientimpl.test', createBasicPlatform(), options, callbacks);

  afterEach(() => {
    client.close();
    jest.resetAllMocks();
  });

  it('fires ready event in online mode', async () => {
    client = createClient({ updateProcessor: getUpdateProcessorFactory() });
    const initializedClient = await client.waitForInitialization({ timeout: 10 });

    expect(initializedClient).toEqual(client);
    expect(client.initialized()).toBeTruthy();
    expect(callbacks.onReady).toBeCalled();
    expect(callbacks.onFailed).not.toBeCalled();
    expect(callbacks.onError).not.toBeCalled();
  });

  it('wait for initialization completes even if initialization completes before it is called', (done) => {
    client = createClient({ updateProcessor: getUpdateProcessorFactory() });

    setTimeout(async () => {
      const initializedClient = await client.waitForInitialization({ timeout: 10 });
      expect(initializedClient).toEqual(client);
      done();
    }, 10);
  });

  it('waiting for initialization the second time produces the same result', async () => {
    client = createClient({ updateProcessor: getUpdateProcessorFactory() });
    await client.waitForInitialization({ timeout: 10 });

    const initializedClient = await client.waitForInitialization({ timeout: 10 });
    expect(initializedClient).toEqual(client);
  });

  it('fires ready event in offline mode', async () => {
    client = createClient({ offline: true });
    const initializedClient = await client.waitForInitialization({ timeout: 10 });

    expect(initializedClient).toEqual(client);
    expect(client.initialized()).toBeTruthy();
    expect(callbacks.onReady).toBeCalled();
    expect(callbacks.onFailed).not.toBeCalled();
    expect(callbacks.onError).not.toBeCalled();
  });

  it('initialization fails: failed event fires and initialization promise rejects', async () => {
    client = createClient({ updateProcessor: getUpdateProcessorFactory(true) });
    await expect(client.waitForInitialization({ timeout: 10 })).rejects.toThrow('failed');

    expect(client.initialized()).toBeFalsy();
    expect(callbacks.onReady).not.toBeCalled();
    expect(callbacks.onFailed).toBeCalled();
    expect(callbacks.onError).toBeCalled();
  });

  it('emits error and failed when a data source error occurs after initialization', async () => {
    client = createClient({
      updateProcessor: (_context, _store, initSuccess, errorHandler) => ({
        start: jest.fn(() => {
          initSuccess();
          errorHandler?.(new Error('late error'));
        }),
        close: jest.fn(),
        eventSource: {},
      }),
    });
    await client.waitForInitialization({ timeout: 10 });

    expect(callbacks.onReady).toHaveBeenCalled();
    expect(callbacks.onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'late error' }),
    );
    expect(callbacks.onFailed).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'late error' }),
    );
  });

  it('keeps readiness when an error listener completes initialization', async () => {
    let markReady: (() => void) | undefined;
    callbacks.onError.mockImplementationOnce(() => markReady?.());
    client = createClient({
      updateProcessor: (_context, _store, initSuccess, errorHandler) => {
        markReady = initSuccess;
        return {
          start: jest.fn(() => errorHandler?.(new Error('source failed'))),
          close: jest.fn(),
          eventSource: {},
        };
      },
    });

    await expect(client.waitForInitialization({ timeout: 10 })).resolves.toBe(client);
    expect(client.initialized()).toBe(true);
    expect(callbacks.onReady).toHaveBeenCalledTimes(1);
    expect(callbacks.onFailed).toHaveBeenCalledTimes(1);
  });

  it('keeps the failure state when error and failed listeners throw', async () => {
    callbacks.onError.mockImplementationOnce(() => {
      throw new Error('error listener failed');
    });
    callbacks.onFailed.mockImplementationOnce(() => {
      throw new Error('failed listener failed');
    });
    client = createClient({ updateProcessor: getUpdateProcessorFactory(true) });
    await expect(client.waitForInitialization({ timeout: 10 })).rejects.toThrow('failed');

    expect(client.initialized()).toBeFalsy();
    expect(callbacks.onError).toBeCalled();
    expect(callbacks.onFailed).toBeCalled();
  });

  it('keeps polling when an update listener throws during FDv1 polling', async () => {
    jest.useFakeTimers();
    try {
      const platform = createBasicPlatform();
      const logger = new TestLogger();
      let pollCount = 0;
      platform.requests.fetch = jest.fn(async () => {
        pollCount += 1;
        const value = pollCount === 1;
        return {
          status: 200,
          headers: new Headers(),
          text: async () =>
            JSON.stringify({
              flags: {
                flag: {
                  key: 'flag',
                  version: pollCount,
                  on: true,
                  variations: [value],
                  fallthrough: { variation: 0 },
                },
              },
              segments: {},
            }),
        };
      });
      const updateCallbacks = {
        onFailed: jest.fn(),
        onError: jest.fn(),
        onReady: jest.fn(),
        onUpdate: jest.fn(() => {
          throw new Error('update listener failed');
        }),
        hasEventListeners: jest.fn(() => true),
      };
      client = new LDClientImpl(
        'sdk-key-ldclientimpl.test',
        platform,
        { logger, sendEvents: false, diagnosticOptOut: true, stream: false, pollInterval: 30 },
        updateCallbacks,
      );

      await jest.advanceTimersByTimeAsync(0);
      await client.waitForInitialization({ timeout: 10 });
      expect(await client.boolVariation('flag', { key: 'user' }, true)).toBe(true);
      expect(updateCallbacks.onUpdate).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(30_000);
      expect(updateCallbacks.onUpdate).toHaveBeenCalledTimes(2);
      expect(await client.boolVariation('flag', { key: 'user' }, true)).toBe(false);
      expect(logger.getMessages(LogLevel.Error)).toContain(
        'update listener error: Error: update listener failed',
      );
      expect(updateCallbacks.onFailed).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('initialization promise is rejected even if the failure happens before wait is called', (done) => {
    client = createClient({ updateProcessor: getUpdateProcessorFactory(true) });

    setTimeout(async () => {
      await expect(client.waitForInitialization({ timeout: 10 })).rejects.toThrow('failed');

      expect(client.initialized()).toBeFalsy();
      expect(callbacks.onReady).not.toBeCalled();
      expect(callbacks.onFailed).toBeCalled();
      expect(callbacks.onError).toBeCalled();
      done();
    }, 10);
  });

  it('waiting a second time results in the same rejection', async () => {
    client = createClient({ updateProcessor: getUpdateProcessorFactory(true) });

    await expect(client.waitForInitialization({ timeout: 10 })).rejects.toThrow('failed');
    await expect(client.waitForInitialization({ timeout: 10 })).rejects.toThrow('failed');
  });

  it('isOffline returns true in offline mode', () => {
    client = createClient({ offline: true });
    expect(client.isOffline()).toEqual(true);
  });

  it('does not crash when closing an offline client', () => {
    client = createClient({ offline: true });
    expect(() => client.close()).not.toThrow();
  });

  it('resolves immediately if the client is already ready', async () => {
    client = createClient({ updateProcessor: getUpdateProcessorFactory() });
    await client.waitForInitialization({ timeout: 10 });
    await client.waitForInitialization({ timeout: 10 });
  });

  it('creates only one Promise when waiting for initialization - when not using a timeout', async () => {
    client = createClient({ updateProcessor: getUpdateProcessorFactory() });
    const p1 = client.waitForInitialization();
    const p2 = client.waitForInitialization();

    expect(p2).toBe(p1);
  });

  it('rejects the returned promise when initialization does not complete within the timeout', async () => {
    client = createClient({
      updateProcessor: getUpdateProcessorFactory(false, 10000),
    });
    await expect(async () => client.waitForInitialization({ timeout: 1 })).rejects.toThrow(
      'waitForInitialization timed out after 1 seconds.',
    );
  });

  it('logs an error when the initialization does not complete within the timeout', async () => {
    const logger = new TestLogger();
    client = createClient({
      logger,
      updateProcessor: getUpdateProcessorFactory(false, 10000),
    });
    try {
      await client.waitForInitialization({ timeout: 1 });
    } catch {
      // Not being tested in this test.
    }
    logger.expectMessages([
      {
        level: LogLevel.Error,
        matches: /waitForInitialization timed out after 1 seconds./,
      },
    ]);
  });

  it('does not reject the returned promise when initialization completes within the timeout', async () => {
    client = createClient({
      updateProcessor: getUpdateProcessorFactory(false, 100),
    });
    await expect(client.waitForInitialization({ timeout: 3 })).resolves.not.toThrow();
  });

  it('logs when no timeout is set', async () => {
    const logger = new TestLogger();
    client = createClient({
      logger,
      updateProcessor: getUpdateProcessorFactory(),
    });
    await client.waitForInitialization();
    logger.expectMessages([
      {
        level: LogLevel.Warn,
        matches:
          /The waitForInitialization function was called without a timeout specified. In a future version a default timeout will be applied./,
      },
    ]);
  });

  it('logs when the timeout is too high', async () => {
    const logger = new TestLogger();
    client = createClient({
      logger,
      updateProcessor: getUpdateProcessorFactory(),
    });
    await client.waitForInitialization({ timeout: Number.MAX_SAFE_INTEGER });

    logger.expectMessages([
      {
        level: LogLevel.Warn,
        matches:
          /The waitForInitialization function was called with a timeout greater than 60 seconds. We recommend a timeout of less than 60 seconds./,
      },
    ]);
  });

  it.each([1, 30, 59])(
    'does not log when timeout is under high timeout threshold',
    async (timeout) => {
      const logger = new TestLogger();
      client = createClient({ logger, updateProcessor: getUpdateProcessorFactory() });
      await client.waitForInitialization({ timeout });
      expect(logger.getCount(LogLevel.Warn)).toBe(0);
    },
  );

  it('does not log when offline and no timeout it set', async () => {
    const logger = new TestLogger();
    client = createClient({ logger, offline: true });
    await client.waitForInitialization({ timeout: 10 });
    expect(logger.getCount(LogLevel.Warn)).toBe(0);
  });

  it('does not log when the timeout is too high and client is offline', async () => {
    const logger = new TestLogger();
    client = createClient({ logger, offline: true });
    await client.waitForInitialization({ timeout: Number.MAX_SAFE_INTEGER });
    expect(logger.getCount(LogLevel.Warn)).toBe(0);
  });

  it('does not log when useLdd is true and no timeout it set', async () => {
    const logger = new TestLogger();
    client = createClient({ logger, offline: true });
    await client.waitForInitialization({ timeout: 10 });
    expect(logger.getCount(LogLevel.Warn)).toBe(0);
  });

  it('does not log when useLdd is true and the timeout is too long', async () => {
    const logger = new TestLogger();
    client = createClient({ logger, offline: true });
    await client.waitForInitialization({ timeout: Number.MAX_SAFE_INTEGER });
    expect(logger.getCount(LogLevel.Warn)).toBe(0);
  });

  it('provides access to the underlying logger', async () => {
    const logger = new TestLogger();
    client = createClient({ logger, offline: true });
    client.logger?.error('this is an error');
    expect(logger.getCount(LogLevel.Error)).toBe(1);
    logger.expectMessages([
      {
        level: LogLevel.Error,
        matches: /this is an error/,
      },
    ]);
  });
});
