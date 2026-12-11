import { jest } from '@jest/globals';

import { LDLogger, LDStorage } from '@launchdarkly/js-client-sdk-common';

import validateBrowserOptions, { filterToBaseOptionsWithDefaults } from '../src/options';

let logger: LDLogger;

beforeEach(() => {
  logger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
});

it('logs no warnings when all configuration is valid', () => {
  const storage: LDStorage = {
    get(_key: string): Promise<string | null> {
      throw new Error('Function not implemented.');
    },
    set(_key: string, _value: string): Promise<void> {
      throw new Error('Function not implemented.');
    },
    clear(_key: string): Promise<void> {
      throw new Error('Function not implemented.');
    },
  };

  const eventSource = { createEventSource: jest.fn() } as unknown as NonNullable<
    Parameters<typeof validateBrowserOptions>[0]['eventSource']
  >;

  validateBrowserOptions(
    {
      fetchGoals: true,
      eventUrlTransformer: (url: string) => url,
      storage,
      eventSource,
      enableEventCompression: true,
    },
    logger,
  );

  expect(logger.debug).not.toHaveBeenCalled();
  expect(logger.info).not.toHaveBeenCalled();
  expect(logger.warn).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
});

it('warns for invalid configuration', () => {
  validateBrowserOptions(
    {
      // @ts-ignore
      fetchGoals: 'yes',
      // @ts-ignore
      eventUrlTransformer: 'not a function',
    },
    logger,
  );

  expect(logger.warn).toHaveBeenCalledTimes(2);
  expect(logger.warn).toHaveBeenCalledWith(
    'Config option "fetchGoals" should be of type boolean, got string, using default value',
  );
  expect(logger.warn).toHaveBeenCalledWith(
    'Config option "eventUrlTransformer" should be of type function, got string, using default value',
  );
});

it('applies default browser-specific options', () => {
  const opts = validateBrowserOptions({}, logger);

  expect(opts.fetchGoals).toBe(true);
  expect(opts.automaticBackgroundHandling).toBe(true);
  expect(opts.eventUrlTransformer).toBeDefined();

  expect(logger.debug).not.toHaveBeenCalled();
  expect(logger.info).not.toHaveBeenCalled();
  expect(logger.warn).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
});

it('accepts automaticBackgroundHandling false', () => {
  const opts = validateBrowserOptions({ automaticBackgroundHandling: false }, logger);

  expect(opts.automaticBackgroundHandling).toBe(false);
  expect(logger.warn).not.toHaveBeenCalled();
});

it('warns and uses the default for an automaticBackgroundHandling of the wrong type', () => {
  const opts = validateBrowserOptions(
    {
      // @ts-ignore
      automaticBackgroundHandling: 'yes',
    },
    logger,
  );

  expect(opts.automaticBackgroundHandling).toBe(true);
  expect(logger.warn).toHaveBeenCalledWith(
    'Config option "automaticBackgroundHandling" should be of type boolean, got string, using default value',
  );
});

it('strips automaticBackgroundHandling from base options', () => {
  const baseOpts = filterToBaseOptionsWithDefaults({ automaticBackgroundHandling: false });
  expect(baseOpts).not.toHaveProperty('automaticBackgroundHandling');
});

it('filters to base options', () => {
  const opts = {
    debug: false,
    fetchGoals: true,
    eventUrlTransformer: (url: string) => url,
  };

  const baseOpts = filterToBaseOptionsWithDefaults(opts);
  expect(baseOpts.debug).toBe(false);
  expect(Object.keys(baseOpts).length).toEqual(2);
  expect(baseOpts).not.toHaveProperty('fetchGoals');
  expect(baseOpts).not.toHaveProperty('eventUrlTransformer');
  expect(baseOpts.flushInterval).toEqual(2);
});

it('applies default overrides to common config flushInterval', () => {
  const opts = {};
  const result = filterToBaseOptionsWithDefaults(opts);
  expect(result.flushInterval).toEqual(2);
});

it('does not override common config flushInterval if it is set', () => {
  const opts = {
    flushInterval: 15,
  };
  const result = filterToBaseOptionsWithDefaults(opts);
  expect(result.flushInterval).toEqual(15);
});

it('passes dataSystem through to base options without stripping', () => {
  const opts = {
    dataSystem: { initialConnectionMode: 'polling' },
  } as any;
  const result = filterToBaseOptionsWithDefaults(opts);
  expect((result as any).dataSystem).toEqual({ initialConnectionMode: 'polling' });
});

it('passes an empty dataSystem through to base options', () => {
  const opts = {
    dataSystem: {},
  } as any;
  const result = filterToBaseOptionsWithDefaults(opts);
  expect((result as any).dataSystem).toEqual({});
});

it('accepts an event source factory', () => {
  const eventSource = { createEventSource: jest.fn() } as unknown as NonNullable<
    Parameters<typeof validateBrowserOptions>[0]['eventSource']
  >;

  const opts = validateBrowserOptions({ eventSource }, logger);

  expect(opts.eventSource).toBe(eventSource);
  expect(logger.warn).not.toHaveBeenCalled();
});

it('warns and drops an event source that is not an object', () => {
  const opts = validateBrowserOptions(
    {
      // @ts-ignore
      eventSource: 'not an object',
    },
    logger,
  );

  expect(opts.eventSource).toBeUndefined();
  expect(logger.warn).toHaveBeenCalledWith(
    'Config option "eventSource" should be of type LDEventSourceFactory, got string, using default value',
  );
});

it('warns and drops an event source factory without a createEventSource function', () => {
  const opts = validateBrowserOptions(
    {
      // @ts-ignore
      eventSource: {},
    },
    logger,
  );

  expect(opts.eventSource).toBeUndefined();
  expect(logger.warn).toHaveBeenCalledWith(
    'Config option "eventSource" should be of type LDEventSourceFactory, got object, using default value',
  );
});

it('defaults the event source factory to undefined', () => {
  const opts = validateBrowserOptions({}, logger);
  expect(opts.eventSource).toBeUndefined();
});

it('strips the event source factory from base options', () => {
  const eventSource = { createEventSource: jest.fn() } as unknown as NonNullable<
    Parameters<typeof validateBrowserOptions>[0]['eventSource']
  >;
  const baseOpts = filterToBaseOptionsWithDefaults({ eventSource });
  expect(baseOpts).not.toHaveProperty('eventSource');
});

it('defaults enableEventCompression to false', () => {
  const opts = validateBrowserOptions({}, logger);

  expect(opts.enableEventCompression).toBe(false);
});

it('accepts enableEventCompression true', () => {
  const opts = validateBrowserOptions({ enableEventCompression: true }, logger);

  expect(opts.enableEventCompression).toBe(true);
  expect(logger.warn).not.toHaveBeenCalled();
});

it('warns and uses the default for an enableEventCompression of the wrong type', () => {
  const opts = validateBrowserOptions(
    {
      // @ts-ignore
      enableEventCompression: 'yes',
    },
    logger,
  );

  expect(opts.enableEventCompression).toBe(false);
  expect(logger.warn).toHaveBeenCalledWith(
    'Config option "enableEventCompression" should be of type boolean, got string, using default value',
  );
});

it('strips enableEventCompression from base options', () => {
  const baseOpts = filterToBaseOptionsWithDefaults({ enableEventCompression: true });
  expect(baseOpts).not.toHaveProperty('enableEventCompression');
});
