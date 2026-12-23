/* eslint-disable no-console */
import { ClientContext, createSafeLogger } from '@launchdarkly/js-sdk-common';

import ConfigurationImpl from '../../src/configuration/Configuration';
import { createBasicPlatform } from '../createBasicPlatform';

describe('Configuration', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    console.error = jest.fn();
  });

  it('has valid default values', () => {
    const config = new ConfigurationImpl();

    expect(config).toMatchObject({
      allAttributesPrivate: false,
      baseUri: 'https://clientsdk.launchdarkly.com',
      capacity: 100,
      debug: false,
      diagnosticOptOut: false,
      diagnosticRecordingInterval: 900,
      withReasons: false,
      eventsUri: 'https://events.launchdarkly.com',
      flushInterval: 30,
      logger: expect.anything(),
      maxCachedContexts: 5,
      privateAttributes: [],
      sendEvents: true,
      sendLDHeaders: true,
      streamInitialReconnectDelay: 1,
      streamUri: 'https://clientstream.launchdarkly.com',
      useReport: false,
    });
    expect(console.error).not.toHaveBeenCalled();
  });

  it('allows specifying valid wrapperName', () => {
    const config = new ConfigurationImpl({ wrapperName: 'test' });
    expect(config).toMatchObject({ wrapperName: 'test' });
  });

  it('warns and ignored invalid keys', () => {
    // @ts-ignore
    const config = new ConfigurationImpl({ baseballUri: 1 });

    expect(config.baseballUri).toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('unknown config option'));
  });

  it('converts boolean types', () => {
    // @ts-ignore
    const config = new ConfigurationImpl({ sendEvents: 0 });

    expect(config.sendEvents).toBeFalsy();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('should be a boolean, got number, converting'),
    );
  });

  it('preserves default when a boolean option is null', () => {
    // @ts-ignore
    const config = new ConfigurationImpl({ sendEvents: null });

    expect(config.sendEvents).toBe(true);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('preserves default when a boolean option is undefined', () => {
    const config = new ConfigurationImpl({ sendEvents: undefined });

    expect(config.sendEvents).toBe(true);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('ignores wrong type for number and logs appropriately', () => {
    // @ts-ignore
    const config = new ConfigurationImpl({ capacity: true });

    expect(config.capacity).toEqual(100);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('should be of type number with minimum value of 1, got boolean'),
    );
  });

  it('enforces minimum flushInterval', () => {
    const config = new ConfigurationImpl({ flushInterval: 1 });

    expect(config.flushInterval).toEqual(2);
    expect(console.error).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('"flushInterval" had invalid value of 1, using minimum of 2 instead'),
    );
  });

  it('allows setting a valid maxCachedContexts', () => {
    const config = new ConfigurationImpl({ maxCachedContexts: 3 });

    expect(config.maxCachedContexts).toBeDefined();
    expect(console.error).not.toHaveBeenCalled();
  });

  it('enforces minimum maxCachedContext', () => {
    const config = new ConfigurationImpl({ maxCachedContexts: -1 });

    expect(config.maxCachedContexts).toBeDefined();
    expect(console.error).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('had invalid value of -1'),
    );
  });

  it.each([
    ['1'],
    ['camelCaseWorks'],
    ['PascalCaseWorks'],
    ['kebab-case-works'],
    ['snake_case_works'],
  ])('allow setting valid payload filter keys', (filter) => {
    const config = new ConfigurationImpl({ payloadFilterKey: filter });
    expect(config.payloadFilterKey).toEqual(filter);
    expect(console.error).toHaveBeenCalledTimes(0);
  });

  it.each([['invalid-@-filter'], ['_invalid-filter'], ['-invalid-filter']])(
    'ignores invalid filters and logs a warning',
    (filter) => {
      const config = new ConfigurationImpl({ payloadFilterKey: filter });
      expect(config.payloadFilterKey).toBeUndefined();
      expect(console.error).toHaveBeenNthCalledWith(
        1,
        expect.stringMatching(/should be of type string matching/i),
      );
    },
  );
});

it('makes a safe logger', () => {
  const badLogger = {
    debug: () => {
      throw new Error('bad');
    },
    info: () => {
      throw new Error('bad');
    },
    warn: () => {
      throw new Error('bad');
    },
    error: () => {
      throw new Error('bad');
    },
  };
  const config = new ConfigurationImpl({
    logger: badLogger,
  });

  expect(() => config.logger.debug('debug')).not.toThrow();
  expect(() => config.logger.info('info')).not.toThrow();
  expect(() => config.logger.warn('warn')).not.toThrow();
  expect(() => config.logger.error('error')).not.toThrow();
  expect(config.logger).not.toBe(badLogger);
});

it('does not wrap already safe loggers', () => {
  const logger = createSafeLogger({
    debug: () => {
      throw new Error('bad');
    },
    info: () => {
      throw new Error('bad');
    },
    warn: () => {
      throw new Error('bad');
    },
    error: () => {
      throw new Error('bad');
    },
  });
  const config = new ConfigurationImpl({ logger });
  expect(config.logger).toBe(logger);
});

describe('dataSystem validation', () => {
  it('does not set dataSystem when not provided', () => {
    const config = new ConfigurationImpl(
      {},
      {
        getImplementationHooks: () => [],
        credentialType: 'clientSideId',
        dataSystemDefaults: {
          foregroundConnectionMode: 'one-shot',
          automaticModeSwitching: false,
        },
      },
    );
    expect(config.dataSystem).toBeUndefined();
  });

  it('validates dataSystem with platform defaults when provided as empty object', () => {
    const config = new ConfigurationImpl(
      // @ts-ignore dataSystem is @internal
      { dataSystem: {} },
      {
        getImplementationHooks: () => [],
        credentialType: 'clientSideId',
        dataSystemDefaults: {
          foregroundConnectionMode: 'one-shot',
          automaticModeSwitching: false,
        },
      },
    );
    expect(config.dataSystem).toBeDefined();
    expect(config.dataSystem!.automaticModeSwitching).toBe(false);
  });

  it('omits the payload filter key and warns when the FDv2 data system is selected', () => {
    const logger = {
      error: jest.fn(),
      warn: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
    };
    const config = new ConfigurationImpl(
      // @ts-ignore dataSystem is @internal
      { payloadFilterKey: 'microservice-1', dataSystem: {}, logger },
      {
        getImplementationHooks: () => [],
        credentialType: 'clientSideId',
      },
    );

    expect(config.serviceEndpoints.payloadFilterKey).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      '[FDv2DataManagerBase] Payload filtering is not supported with the FDv2 data system; the configured payload filter has no effect on FDv2 requests',
    );
  });

  it('does not warn when the FDv2 data system has no payload filter key', () => {
    const logger = {
      error: jest.fn(),
      warn: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
    };
    const config = new ConfigurationImpl(
      // @ts-ignore dataSystem is @internal
      { dataSystem: {}, logger },
      {
        getImplementationHooks: () => [],
        credentialType: 'clientSideId',
      },
    );

    expect(config.serviceEndpoints.payloadFilterKey).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('keeps the payload filter key without warning when the FDv1 data system is selected', () => {
    const logger = {
      error: jest.fn(),
      warn: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
    };
    const config = new ConfigurationImpl({ payloadFilterKey: 'microservice-1', logger });

    expect(config.serviceEndpoints.payloadFilterKey).toBe('microservice-1');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('forces useReport to false and warns when dataSystem is also set', () => {
    const logger = {
      error: jest.fn(),
      warn: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
    };
    const config = new ConfigurationImpl(
      // @ts-ignore dataSystem is @internal
      { useReport: true, dataSystem: {}, logger },
      {
        getImplementationHooks: () => [],
        credentialType: 'clientSideId',
        dataSystemDefaults: {
          foregroundConnectionMode: 'one-shot',
          automaticModeSwitching: false,
        },
      },
    );
    expect(config.useReport).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('useReport'));
  });

  it('validates dataSystem with user overrides applied over platform defaults', () => {
    const config = new ConfigurationImpl(
      // @ts-ignore dataSystem is @internal
      {
        dataSystem: {
          automaticModeSwitching: { type: 'manual', initialConnectionMode: 'polling' },
        },
      },
      {
        getImplementationHooks: () => [],
        credentialType: 'mobileKey',
        dataSystemDefaults: {
          foregroundConnectionMode: 'streaming',
          backgroundConnectionMode: 'background',
          automaticModeSwitching: true,
        },
      },
    );
    expect(config.dataSystem).toBeDefined();
    expect(config.dataSystem!.automaticModeSwitching).toEqual({
      type: 'manual',
      initialConnectionMode: 'polling',
    });
    // backgroundConnectionMode is internal — flows from platform defaults
    expect(config.dataSystem!.backgroundConnectionMode).toBe('background');
    // foregroundConnectionMode is internal — flows from platform defaults
    expect(config.dataSystem!.foregroundConnectionMode).toBe('streaming');
  });

  it('warns and falls back to default for invalid dataSystem sub-fields', () => {
    console.error = jest.fn();
    const config = new ConfigurationImpl(
      // @ts-ignore dataSystem is @internal
      { dataSystem: { backgroundConnectionMode: 'turbo' } },
      {
        getImplementationHooks: () => [],
        credentialType: 'clientSideId',
        dataSystemDefaults: {
          foregroundConnectionMode: 'one-shot',
          automaticModeSwitching: false,
        },
      },
    );
    expect(config.dataSystem).toBeDefined();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('dataSystem.backgroundConnectionMode'),
    );
  });

  it('does not deep-validate dataSystem when dataSystemDefaults is not provided', () => {
    const config = new ConfigurationImpl(
      // @ts-ignore dataSystem is @internal
      {
        dataSystem: {
          automaticModeSwitching: { type: 'manual', initialConnectionMode: 'polling' },
        },
      },
      {
        getImplementationHooks: () => [],
        credentialType: 'clientSideId',
      },
    );
    // Without defaults, deep validation is skipped — raw object from basic validator
    expect(config.dataSystem).toBeDefined();
  });

  it('warns and ignores dataSystem when set to a non-object value', () => {
    console.error = jest.fn();
    const config = new ConfigurationImpl(
      // @ts-ignore dataSystem is @internal
      { dataSystem: 'streaming' },
      {
        getImplementationHooks: () => [],
        credentialType: 'clientSideId',
        dataSystemDefaults: {
          foregroundConnectionMode: 'one-shot',
          automaticModeSwitching: false,
        },
      },
    );
    expect(config.dataSystem).toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('dataSystem'));
  });

  it('validates automaticModeSwitching as a granular config object', () => {
    const config = new ConfigurationImpl(
      // @ts-ignore dataSystem is @internal
      {
        dataSystem: {
          automaticModeSwitching: { type: 'automatic', lifecycle: true, network: false },
        },
      },
      {
        getImplementationHooks: () => [],
        credentialType: 'mobileKey',
        dataSystemDefaults: {
          foregroundConnectionMode: 'streaming',
          automaticModeSwitching: true,
        },
      },
    );
    expect(config.dataSystem).toBeDefined();
    expect(config.dataSystem!.automaticModeSwitching).toEqual({
      type: 'automatic',
      lifecycle: true,
      network: false,
    });
  });

  it('does not set other config fields when dataSystem defaults are provided', () => {
    const config = new ConfigurationImpl(
      {},
      {
        getImplementationHooks: () => [],
        credentialType: 'clientSideId',
        dataSystemDefaults: {
          foregroundConnectionMode: 'one-shot',
          automaticModeSwitching: false,
        },
      },
    );
    // dataSystem defaults should not leak into the config when dataSystem is not provided
    expect(config.dataSystem).toBeUndefined();
    // Other fields should retain their normal defaults
    expect(config.sendEvents).toBe(true);
    expect(config.capacity).toBe(100);
  });

  it('passes the internal compression options through to the client context', () => {
    const config = new ConfigurationImpl(
      {},
      {
        getImplementationHooks: () => [],
        credentialType: 'clientSideId',
        eventCompressionV2: true,
        retryWithoutCompression: true,
      },
    );

    const context = new ClientContext('sdk-key', config, createBasicPlatform());

    expect(context.basicConfiguration.eventCompressionV2).toBe(true);
    expect(context.basicConfiguration.retryWithoutCompression).toBe(true);
  });
});
