import {
  DataSourceOptions,
  isStandardOptions,
  LDFeatureStore,
  LDOptions,
  LDTransactionalFeatureStore,
} from '../../src';
import {
  CustomDataSourceOptions,
  LDOverrideSourceOptions,
  TestDataSourceConfiguration,
} from '../../src/api/options/LDDataSystemOptions';
import TestData from '../../src/integrations/test_data/TestData';
import Configuration from '../../src/options/Configuration';
import InMemoryFeatureStore from '../../src/store/InMemoryFeatureStore';
import TestLogger, { LogLevel } from '../Logger';

function withLogger(options: LDOptions): LDOptions {
  return { ...options, logger: new TestLogger() };
}

function logger(options: LDOptions): TestLogger {
  return options.logger as TestLogger;
}

describe.each([undefined, null, 'potat0', 17, [], {}])('constructed without options', (input) => {
  it('should have default options', () => {
    // JavaScript is not going to stop you from calling this with whatever
    // you want. So we need to tell TS to ignore our bad behavior.
    // @ts-ignore
    const config = new Configuration(input);

    expect(config.allAttributesPrivate).toBe(false);
    expect(config.contextKeysCapacity).toBe(1000);
    expect(config.contextKeysFlushInterval).toBe(300);
    expect(config.diagnosticOptOut).toBe(false);
    expect(config.eventsCapacity).toBe(10000);
    expect(config.flushInterval).toBe(5);
    expect(config.logger).toBeUndefined();
    expect(config.offline).toBe(false);
    expect(config.pollInterval).toBe(30);
    expect(config.privateAttributes).toStrictEqual([]);
    expect(config.proxyOptions).toBeUndefined();
    expect(config.sendEvents).toBe(true);
    expect(config.serviceEndpoints.streaming).toEqual('https://stream.launchdarkly.com');
    expect(config.serviceEndpoints.polling).toEqual('https://sdk.launchdarkly.com');
    expect(config.serviceEndpoints.events).toEqual('https://events.launchdarkly.com');
    expect(config.stream).toBe(true);
    expect(config.streamInitialReconnectDelay).toEqual(1);
    expect(config.tags.value).toBeUndefined();
    expect(config.timeout).toEqual(10);
    expect(config.tlsParams).toBeUndefined();
    expect(config.useLdd).toBe(false);
    expect(config.wrapperName).toBeUndefined();
    expect(config.wrapperVersion).toBeUndefined();
    expect(config.hooks).toBeUndefined();
    expect(config.payloadFilterKey).toBeUndefined();
    expect(config.dataSystem).toBeUndefined();
  });
});

describe('when setting different options', () => {
  it.each([
    [
      'http://cats.launchdarkly.com',
      'http://cats.launchdarkly.com',
      [
        { level: LogLevel.Warn, matches: /You have set custom uris without.* streamUri/ },
        { level: LogLevel.Warn, matches: /You have set custom uris without.* eventsUri/ },
      ],
    ],
    [
      'http://cats.launchdarkly.com/',
      'http://cats.launchdarkly.com',
      [
        { level: LogLevel.Warn, matches: /You have set custom uris without.* streamUri/ },
        { level: LogLevel.Warn, matches: /You have set custom uris without.* eventsUri/ },
      ],
    ],
    [
      0,
      'https://sdk.launchdarkly.com',
      [
        { level: LogLevel.Warn, matches: /Config option "baseUri" should be of type/ },
        { level: LogLevel.Warn, matches: /You have set custom uris without.* streamUri/ },
        { level: LogLevel.Warn, matches: /You have set custom uris without.* eventsUri/ },
      ],
    ],
  ])('allows setting the baseUri and validates the baseUri', (uri, expected, logs) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ baseUri: uri }));
    expect(config.serviceEndpoints.polling).toEqual(expected);
    expect(logger(config).getCount()).toEqual(logs.length);
    // There should not be any messages, so checking them for undefined is a workaround
    // for a lack of pure assert.
    logger(config).expectMessages(logs);
  });

  it.each([
    ['http://cats.launchdarkly.com', 'http://cats.launchdarkly.com', 2],
    ['http://cats.launchdarkly.com/', 'http://cats.launchdarkly.com', 2],
    [0, 'https://stream.launchdarkly.com', 3],
  ])('allows setting the streamUri and validates the streamUri', (uri, expected, warnings) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ streamUri: uri }));
    expect(config.serviceEndpoints.streaming).toEqual(expected);
    expect(logger(config).getCount()).toEqual(warnings);
  });

  it.each([
    ['http://cats.launchdarkly.com', 'http://cats.launchdarkly.com', 2],
    ['http://cats.launchdarkly.com/', 'http://cats.launchdarkly.com', 2],
    [0, 'https://events.launchdarkly.com', 3],
  ])('allows setting the eventsUri and validates the eventsUri', (uri, expected, warnings) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ eventsUri: uri }));
    expect(config.serviceEndpoints.events).toEqual(expected);
    expect(logger(config).getCount()).toEqual(warnings);
  });

  it('produces no logs when setting all URLs.', () => {
    // @ts-ignore
    const config = new Configuration(
      withLogger({ eventsUri: 'cats', baseUri: 'cats', streamUri: 'cats' }),
    );
    expect(config.serviceEndpoints.events).toEqual('cats');
    expect(config.serviceEndpoints.streaming).toEqual('cats');
    expect(config.serviceEndpoints.polling).toEqual('cats');
    expect(logger(config).getCount()).toEqual(0);
  });

  it('Does not log a warning for the events URI if sendEvents is false..', () => {
    // @ts-ignore
    const config = new Configuration(
      withLogger({ sendEvents: false, baseUri: 'cats', streamUri: 'cats' }),
    );
    expect(config.serviceEndpoints.streaming).toEqual('cats');
    expect(config.serviceEndpoints.polling).toEqual('cats');
    expect(logger(config).getCount()).toEqual(0);
  });

  it('Does log a warning for the events URI if sendEvents is true..', () => {
    // @ts-ignore
    const config = new Configuration(
      withLogger({ sendEvents: true, baseUri: 'cats', streamUri: 'cats' }),
    );
    expect(config.serviceEndpoints.streaming).toEqual('cats');
    expect(config.serviceEndpoints.polling).toEqual('cats');
    expect(logger(config).getCount()).toEqual(1);
  });

  it.each([
    [0, 1, [{ level: LogLevel.Warn, matches: /Config option "timeout" had invalid value/ }]],
    [6, 6, []],
    [
      'potato',
      10,
      [{ level: LogLevel.Warn, matches: /Config option "timeout" should be of type/ }],
    ],
  ])('allow setting timeout and validates timeout', (value, expected, logs) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ timeout: value }));
    expect(config.timeout).toEqual(expected);
    logger(config).expectMessages(logs);
  });

  it.each([
    [0, 0, []],
    [6, 6, []],
    [
      'potato',
      10000,
      [{ level: LogLevel.Warn, matches: /Config option "capacity" should be of type/ }],
    ],
  ])('allow setting and validates capacity', (value, expected, logs) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ capacity: value }));
    expect(config.eventsCapacity).toEqual(expected);
    logger(config).expectMessages(logs);
  });

  it.each([
    [0, 0, 0],
    [6, 6, 0],
    ['potato', 5, 1],
  ])('allow setting and validates flushInterval', (value, expected, warnings) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ flushInterval: value }));
    expect(config.flushInterval).toEqual(expected);
    expect(logger(config).getCount()).toEqual(warnings);
  });

  it.each([
    [0, 30, 1],
    [500, 500, 0],
    ['potato', 30, 1],
  ])('allow setting and validates pollInterval', (value, expected, warnings) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ pollInterval: value }));
    expect(config.pollInterval).toEqual(expected);
    expect(logger(config).getCount()).toEqual(warnings);
  });

  it.each([
    [false, false, 0],
    [true, true, 0],
    ['', false, 1],
    ['true', true, 1],
    [0, false, 1],
    [1, true, 1],
  ])('allows setting stream and validates offline', (value, expected, warnings) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ offline: value }));
    expect(config.offline).toEqual(expected);
    expect(logger(config).getCount()).toEqual(warnings);
  });

  it.each([
    [false, false, 0],
    [true, true, 0],
    ['', false, 1],
    ['true', true, 1],
    [0, false, 1],
    [1, true, 1],
  ])('allows setting stream and validates stream', (value, expected, warnings) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ stream: value }));
    expect(config.stream).toEqual(expected);
    expect(logger(config).getCount()).toEqual(warnings);
  });

  it.each([
    [false, false, 0],
    [true, true, 0],
    ['', false, 1],
    ['true', true, 1],
    [0, false, 1],
    [1, true, 1],
  ])('allows setting stream and validates useLdd', (value, expected, warnings) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ useLdd: value }));
    expect(config.useLdd).toEqual(expected);
    expect(logger(config).getCount()).toEqual(warnings);
  });

  it.each([
    [false, false, 0],
    [true, true, 0],
    ['', false, 1],
    ['true', true, 1],
    [0, false, 1],
    [1, true, 1],
  ])('allows setting stream and validates sendEvents', (value, expected, warnings) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ sendEvents: value }));
    expect(config.sendEvents).toEqual(expected);
    expect(logger(config).getCount()).toEqual(warnings);
  });

  it.each([
    [false, false, 0],
    [true, true, 0],
    ['', false, 1],
    ['true', true, 1],
    [0, false, 1],
    [1, true, 1],
  ])('allows setting stream and validates allAttributesPrivate', (value, expected, warnings) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ allAttributesPrivate: value }));
    expect(config.allAttributesPrivate).toEqual(expected);
    expect(logger(config).getCount()).toEqual(warnings);
  });

  it.each([
    [['a', 'b', 'c'], ['a', 'b', 'c'], 0],
    [[], [], 0],
    [[0], [], 1],
    ['potato', [], 1],
  ])('allows setting and validates privateAttributes', (value, expected, warnings) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ privateAttributes: value }));
    expect(config.privateAttributes).toStrictEqual(expected);
    expect(logger(config).getCount()).toEqual(warnings);
  });

  it.each([
    [0, 0, 0],
    [500, 500, 0],
    ['potato', 1000, 1],
  ])('allow setting and validates contextKeysCapacity', (value, expected, warnings) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ contextKeysCapacity: value }));
    expect(config.contextKeysCapacity).toEqual(expected);
    expect(logger(config).getCount()).toEqual(warnings);
  });

  it.each([
    [0, 0, 0],
    [500, 500, 0],
    ['potato', 300, 1],
  ])('allow setting and validates contextKeysFlushInterval', (value, expected, warnings) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ contextKeysFlushInterval: value }));
    expect(config.contextKeysFlushInterval).toEqual(expected);
    expect(logger(config).getCount()).toEqual(warnings);
  });

  it.each([
    [false, false, 0],
    [true, true, 0],
    ['', false, 1],
    ['true', true, 1],
    [0, false, 1],
    [1, true, 1],
  ])('allows setting stream and validates diagnosticOptOut', (value, expected, warnings) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ diagnosticOptOut: value }));
    expect(config.diagnosticOptOut).toEqual(expected);
    expect(logger(config).getCount()).toEqual(warnings);
  });

  it.each([
    [
      0,
      60,
      [
        {
          level: LogLevel.Warn,
          matches: /Config option "diagnosticRecordingInterval" had invalid/,
        },
      ],
    ],
    [500, 500, []],
    [
      'potato',
      900,
      [
        {
          level: LogLevel.Warn,
          matches: /Config option "diagnosticRecordingInterval" should be of type/,
        },
      ],
    ],
  ])('allow setting and validates diagnosticRecordingInterval', (value, expected, logs) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ diagnosticRecordingInterval: value }));
    expect(config.diagnosticRecordingInterval).toEqual(expected);
    logger(config).expectMessages(logs);
  });

  it.each([
    ['1', '1', []],
    ['camelCaseWorks', 'camelCaseWorks', []],
    ['PascalCaseWorks', 'PascalCaseWorks', []],
    ['kebab-case-works', 'kebab-case-works', []],
    ['snake_case_works', 'snake_case_works', []],
    [
      'invalid-@-filter',
      undefined,
      [{ level: LogLevel.Warn, matches: /Config option "payloadFilterKey" should be of type/ }],
    ],
    [
      '_invalid-filter',
      undefined,
      [{ level: LogLevel.Warn, matches: /Config option "payloadFilterKey" should be of type/ }],
    ],
    [
      '-invalid-filter',
      undefined,
      [{ level: LogLevel.Warn, matches: /Config option "payloadFilterKey" should be of type/ }],
    ],
  ])('allow setting and validates payloadFilterKey', (filter, expected, logs) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ payloadFilterKey: filter }));
    expect(config.payloadFilterKey).toEqual(expected);
    logger(config).expectMessages(logs);
  });

  it('omits the payload filter key and warns when the FDv2 data system is selected', () => {
    const options = withLogger({
      payloadFilterKey: 'microservice-1',
      dataSystem: {},
    });
    const config = new Configuration(options);

    expect(config.serviceEndpoints.payloadFilterKey).toBeUndefined();
    expect(config.payloadFilterKey).toBeUndefined();
    expect(logger(options).getCount(LogLevel.Warn)).toBe(1);
    logger(options).expectMessages([
      {
        level: LogLevel.Warn,
        matches:
          /^Payload filtering is not supported with the FDv2 data system; the configured payload filter has no effect on FDv2 requests$/,
      },
    ]);
  });

  it('keeps the payload filter key without warning when the FDv1 data system is selected', () => {
    const options = withLogger({ payloadFilterKey: 'microservice-1' });
    const config = new Configuration(options);

    expect(config.serviceEndpoints.payloadFilterKey).toBe('microservice-1');
    expect(config.payloadFilterKey).toBe('microservice-1');
    expect(logger(options).getCount()).toBe(0);
  });

  it('discards unrecognized options with a warning', () => {
    // @ts-ignore
    const config = new Configuration(withLogger({ yes: 'no', cat: 'yes' }));
    expect(logger(config).getCount()).toEqual(2);
    logger(config).expectMessages([
      {
        level: LogLevel.Warn,
        matches: /Ignoring unknown config option "yes"/,
      },
      {
        level: LogLevel.Warn,
        matches: /Ignoring unknown config option "cat"/,
      },
    ]);
  });

  // This is more thoroughly tested in the application tags test.
  it.each([
    [{ application: { id: 'valid-id', version: 'valid-version' } }, 0],
    [
      {
        application: {
          id: 'valid-id',
          version: 'valid-version',
          name: 'valid-name',
          versionName: 'valid-versionName',
        },
      },
      0,
    ],
    [{ application: 'tomato' }, 1],
  ])('handles application tag settings %j', (values, warnings) => {
    // @ts-ignore
    const config = new Configuration(withLogger({ ...values }));
    expect(logger(config).getCount()).toEqual(warnings);
  });

  // Valid usage is covered in LDClient.hooks.test.ts
  test('non-array hooks should use default', () => {
    // @ts-ignore
    const config = new Configuration(withLogger({ hooks: 'hook!' }));
    expect(config.hooks).toBeUndefined();
    logger(config).expectMessages([
      {
        level: LogLevel.Warn,
        matches:
          /Config option "hooks" should be of type Hook\[\], got string, using default value/,
      },
    ]);
  });

  it('drops invalid datasystem data source options and replaces with defaults', () => {
    const config = new Configuration(
      withLogger({
        dataSystem: { dataSource: { bogus: 'myBogusOptions' } as unknown as DataSourceOptions },
      }),
    );
    expect(isStandardOptions(config.dataSystem!.dataSource)).toEqual(true);
    logger(config).expectMessages([
      {
        level: LogLevel.Warn,
        matches: /Config option "dataSource" should be of type DataSourceOptions/,
      },
    ]);
  });

  it('treats a null override source option as no override source', () => {
    const config = new Configuration(
      withLogger({
        dataSystem: { overrides: null as unknown as LDOverrideSourceOptions },
      }),
    );
    expect(config.dataSystem!.overrides).toBeUndefined();
    expect(logger(config).getCount()).toEqual(0);
  });

  it('drops an override source option of the wrong type and warns', () => {
    const config = new Configuration(
      withLogger({
        dataSystem: { overrides: 'bogus type' as unknown as LDOverrideSourceOptions },
      }),
    );
    expect(config.dataSystem!.overrides).toBeUndefined();
    logger(config).expectMessages([
      {
        level: LogLevel.Warn,
        matches: /Config option "dataSystem.overrides" should be of type LDOverrideSourceOptions/,
      },
    ]);
  });

  it('validates the datasystem persistent store is a factory or object', () => {
    const config1 = new Configuration(
      withLogger({
        dataSystem: {
          persistentStore: () => new InMemoryFeatureStore(),
        },
      }),
    );
    expect(isStandardOptions(config1.dataSystem!.dataSource)).toEqual(true);
    expect(logger(config1).getCount()).toEqual(0);

    const config2 = new Configuration(
      withLogger({
        dataSystem: {
          persistentStore: 'bogus type' as unknown as LDFeatureStore,
        },
      }),
    );
    expect(isStandardOptions(config2.dataSystem!.dataSource)).toEqual(true);
    logger(config2).expectMessages([
      {
        level: LogLevel.Warn,
        matches: /Config option "persistentStore" should be of type LDFeatureStore/,
      },
    ]);
  });

  // A minimal object implementing only the FDv1 LDFeatureStore interface - no
  // applyChanges. Structurally identical to the shape of the Redis/DynamoDB
  // persistent store integrations.
  function makeFDv1OnlyStore(): LDFeatureStore {
    return {
      get: (_kind, _key, callback) => callback(null),
      all: (_kind, callback) => callback({}),
      init: (_allData, callback) => callback(),
      delete: (_kind, _key, _version, callback) => callback(),
      upsert: (_kind, _data, callback) => callback(),
      initialized: (callback) => callback(false),
      close: () => {},
    };
  }

  it('wraps an FDv1-only persistent store so applyChanges does not crash', () => {
    const config = new Configuration(
      withLogger({
        dataSystem: {
          persistentStore: makeFDv1OnlyStore(),
        },
      }),
    );

    // @ts-ignore - the test only needs an object here; the object-form persistent
    // store path does not read clientContext.
    const store = config.dataSystem!.featureStoreFactory({});

    // Before the fix, the raw FDv1 store is returned and this throws
    // "TypeError: store.applyChanges is not a function".
    expect(() =>
      (store as LDTransactionalFeatureStore).applyChanges(true, {}, () => {}),
    ).not.toThrow();
    expect(logger(config).getCount()).toEqual(0);
  });

  it('passes a native transactional persistent store through without wrapping', () => {
    const applyChanges = jest.fn(
      (_basis: boolean, _data: Record<string, unknown>, callback: () => void) => {
        callback();
      },
    );

    // A store that already implements LDTransactionalFeatureStore (has a native
    // applyChanges). It must be returned as the same object reference - not
    // decorated - so its native transactional path is preserved.
    const nativeStore: LDTransactionalFeatureStore = {
      get: (_kind, _key, callback) => callback(null),
      all: (_kind, callback) => callback({}),
      init: (_allData, callback) => callback(),
      delete: (_kind, _key, _version, callback) => callback(),
      upsert: (_kind, _data, callback) => callback(),
      initialized: (callback) => callback(false),
      close: () => {},
      applyChanges,
    };

    const config = new Configuration(
      withLogger({
        dataSystem: {
          persistentStore: nativeStore,
        },
      }),
    );

    // @ts-ignore - object-form persistent store path does not read clientContext.
    const store = config.dataSystem!.featureStoreFactory({});

    // Same object reference: the store was not wrapped in a decorator.
    expect(store).toBe(nativeStore);

    // Its native applyChanges runs directly, not decomposed into init/upsert
    // calls by a decorator.
    (store as LDTransactionalFeatureStore).applyChanges(true, {}, () => {});
    expect(applyChanges).toHaveBeenCalledTimes(1);
    expect(logger(config).getCount()).toEqual(0);
  });

  it('wraps an FDv1-only persistent store supplied as a factory', () => {
    const config = new Configuration(
      withLogger({
        dataSystem: {
          persistentStore: () => makeFDv1OnlyStore(),
        },
      }),
    );

    // @ts-ignore - factory receives clientContext; an empty object is sufficient
    // because makeFDv1OnlyStore ignores it.
    const store = config.dataSystem!.featureStoreFactory({});

    expect(() =>
      (store as LDTransactionalFeatureStore).applyChanges(true, {}, () => {}),
    ).not.toThrow();
    expect(logger(config).getCount()).toEqual(0);
  });

  it('provides reasonable defaults when datasystem is provided, but some options are missing', () => {
    const config = new Configuration(
      withLogger({
        dataSystem: {},
      }),
    );
    expect(isStandardOptions(config.dataSystem!.dataSource)).toEqual(true);
    expect(logger(config).getCount()).toEqual(0);
  });

  it('provides reasonable defaults within the dataSystem.dataSource options when they are missing', () => {
    const config = new Configuration(
      withLogger({
        dataSystem: { dataSource: { dataSourceOptionsType: 'standard' } },
      }),
    );
    expect(isStandardOptions(config.dataSystem!.dataSource)).toEqual(true);
    expect(logger(config).getCount()).toEqual(0);
  });

  // The FDv1 Fallback Synchronizer is server-directed: callers configure it via
  // `dataSystem.fdv1Fallback`, and the Configuration must surface the value unchanged so
  // LDClientImpl can wire it up.
  it('passes through the fdv1Fallback configuration', () => {
    const config = new Configuration(
      withLogger({
        dataSystem: {
          dataSource: { dataSourceOptionsType: 'standard' },
          fdv1Fallback: { baseUri: 'https://fallback.example', pollInterval: 60 },
        },
      }),
    );
    expect(config.dataSystem!.fdv1Fallback).toEqual({
      baseUri: 'https://fallback.example',
      pollInterval: 60,
    });
  });

  // Setting fdv1Fallback to null is the documented way to disable the FDv1 fallback. The
  // Configuration must preserve the null so LDClientImpl can skip wiring the synchronizer.
  it('preserves a null fdv1Fallback so the FDv1 fallback synchronizer can be opted out', () => {
    const config = new Configuration(
      withLogger({
        dataSystem: {
          dataSource: { dataSourceOptionsType: 'standard' },
          fdv1Fallback: null as any,
        },
      }),
    );
    expect(config.dataSystem!.fdv1Fallback).toBeNull();
  });

  // Misconfiguration: fdv1Fallback is not an object. The validator must drop the value
  // (so the SDK falls back to defaults) and warn so the misconfiguration is visible.
  it('drops fdv1Fallback and warns when it is not an object', () => {
    const opts = withLogger({
      dataSystem: {
        dataSource: { dataSourceOptionsType: 'standard' },
        fdv1Fallback: 'not an object' as any,
      },
    });
    const config = new Configuration(opts);
    expect(config.dataSystem!.fdv1Fallback).toBeUndefined();
    logger(opts).expectMessages([
      {
        level: LogLevel.Warn,
        matches:
          /Config option "dataSystem.fdv1Fallback" should be of type FDv1FallbackConfiguration/,
      },
    ]);
  });

  // Misconfiguration: a field on fdv1Fallback has the wrong type. The validator must drop
  // that field and warn, while preserving any valid sibling fields.
  it('drops fdv1Fallback fields with the wrong type and preserves valid siblings', () => {
    const opts = withLogger({
      dataSystem: {
        dataSource: { dataSourceOptionsType: 'standard' },
        fdv1Fallback: { baseUri: 42 as any, pollInterval: 60 },
      },
    });
    const config = new Configuration(opts);
    expect(config.dataSystem!.fdv1Fallback).toEqual({ pollInterval: 60 });
    logger(opts).expectMessages([
      {
        level: LogLevel.Warn,
        matches: /Config option "dataSystem.fdv1Fallback.baseUri" should be of type string/,
      },
    ]);
  });

  // Misconfiguration: fdv1Fallback.pollInterval below the minimum. The validator must
  // clamp it to the minimum and warn.
  it('clamps fdv1Fallback.pollInterval to the minimum and warns when below it', () => {
    const opts = withLogger({
      dataSystem: {
        dataSource: { dataSourceOptionsType: 'standard' },
        fdv1Fallback: { pollInterval: 5 },
      },
    });
    const config = new Configuration(opts);
    expect(config.dataSystem!.fdv1Fallback).toEqual({ pollInterval: 30 });
    logger(opts).expectMessages([
      {
        level: LogLevel.Warn,
        matches: /Config option "dataSystem.fdv1Fallback.pollInterval".*minimum/,
      },
    ]);
  });

  // Misconfiguration: an unknown field on fdv1Fallback. The validator must warn so typos
  // surface during development.
  it('warns about unknown fdv1Fallback fields', () => {
    const opts = withLogger({
      dataSystem: {
        dataSource: { dataSourceOptionsType: 'standard' },
        fdv1Fallback: { baseUri: 'https://fallback.example', bogus: 'value' } as any,
      },
    });
    const config = new Configuration(opts);
    expect(config.dataSystem!.fdv1Fallback).toEqual({ baseUri: 'https://fallback.example' });
    logger(opts).expectMessages([
      {
        level: LogLevel.Warn,
        matches: /Ignoring unknown config option "dataSystem.fdv1Fallback.bogus"/,
      },
    ]);
  });
});

// baseUri is a valid top-level LDOptions field, but standard/streamingOnly/pollingOnly
// dataSource shapes never read it -- each already gets its endpoint from
// Configuration.serviceEndpoints. The validator drops it and warns, mirroring how fdv1Fallback
// rejects fields outside its own table; custom mode and the top-level baseUri/streamUri/eventsUri
// options are unaffected.
it.each([
  ['standard', { dataSourceOptionsType: 'standard', baseUri: 'https://example.com' }],
  ['streamingOnly', { dataSourceOptionsType: 'streamingOnly', baseUri: 'https://example.com' }],
  ['pollingOnly', { dataSourceOptionsType: 'pollingOnly', baseUri: 'https://example.com' }],
])('drops baseUri and warns on the %s dataSource shape', (_mode, dataSource) => {
  const opts = withLogger({
    dataSystem: { dataSource: dataSource as unknown as DataSourceOptions },
  });
  const config = new Configuration(opts);
  expect((config.dataSystem!.dataSource as any).baseUri).toBeUndefined();
  expect(logger(opts).getCount()).toEqual(1);
  logger(opts).expectMessages([
    {
      level: LogLevel.Warn,
      matches: /Ignoring unknown config option "dataSystem.dataSource.baseUri"/,
    },
  ]);
});

it.each([
  [
    'standard',
    { dataSourceOptionsType: 'standard', pollInterval: 60, streamInitialReconnectDelay: 5 },
  ],
  ['streamingOnly', { dataSourceOptionsType: 'streamingOnly', streamInitialReconnectDelay: 5 }],
  ['pollingOnly', { dataSourceOptionsType: 'pollingOnly', pollInterval: 60 }],
])(
  'still validates pollInterval/streamInitialReconnectDelay on the %s dataSource shape',
  (_mode, dataSource) => {
    const opts = withLogger({
      dataSystem: { dataSource: dataSource as unknown as DataSourceOptions },
    });
    const config = new Configuration(opts);
    const validated = config.dataSystem!.dataSource as any;
    if ('pollInterval' in dataSource) {
      expect(validated.pollInterval).toEqual((dataSource as any).pollInterval);
    }
    if ('streamInitialReconnectDelay' in dataSource) {
      expect(validated.streamInitialReconnectDelay).toEqual(
        (dataSource as any).streamInitialReconnectDelay,
      );
    }
    expect(logger(opts).getCount()).toEqual(0);
  },
);

it('does not affect baseUri inside a custom mode data source entry', () => {
  const opts = withLogger({
    dataSystem: {
      dataSource: {
        dataSourceOptionsType: 'custom',
        initializers: [{ type: 'polling', baseUri: 'https://custom-init.example.com' }],
        synchronizers: [{ type: 'streaming', baseUri: 'https://custom-sync.example.com' }],
      } as unknown as DataSourceOptions,
    },
  });
  const config = new Configuration(opts);
  expect(config.dataSystem!.dataSource).toEqual({
    dataSourceOptionsType: 'custom',
    initializers: [{ type: 'polling', baseUri: 'https://custom-init.example.com' }],
    synchronizers: [{ type: 'streaming', baseUri: 'https://custom-sync.example.com' }],
  });
  expect(logger(opts).getCount()).toEqual(0);
});

type CustomList = 'initializers' | 'synchronizers';

function customPollingEntry(list: CustomList, pollInterval?: unknown): LDOptions {
  const polling =
    pollInterval === undefined ? { type: 'polling' } : { type: 'polling', pollInterval };
  const other = list === 'initializers' ? { type: 'file', paths: [] } : { type: 'streaming' };
  return withLogger({
    dataSystem: {
      dataSource: {
        dataSourceOptionsType: 'custom',
        initializers: list === 'initializers' ? [other, polling] : [],
        synchronizers: list === 'synchronizers' ? [other, polling] : [],
      } as unknown as DataSourceOptions,
    },
  });
}

function customEntries(config: Configuration, list: CustomList) {
  return (config.dataSystem!.dataSource as CustomDataSourceOptions)[list] as unknown[];
}

// Custom mode skips the per-field validation the other dataSource shapes get. A polling
// entry below the minimum must still be clamped, as the pollingOnly form is.
it.each<CustomList>(['initializers', 'synchronizers'])(
  'clamps a custom polling %s entry pollInterval below the minimum and warns',
  (list) => {
    const opts = customPollingEntry(list, 15);
    const config = new Configuration(opts);
    expect(customEntries(config, list)[1]).toEqual({ type: 'polling', pollInterval: 30 });
    expect(logger(opts).getCount()).toEqual(1);
    logger(opts).expectMessages([
      {
        level: LogLevel.Warn,
        matches: new RegExp(
          `Config option "dataSystem\\.dataSource\\.${list}\\[1\\]\\.pollInterval" had invalid value of 15, using minimum of 30 instead`,
        ),
      },
    ]);
  },
);

it.each<CustomList>(['initializers', 'synchronizers'])(
  'keeps a custom polling %s entry pollInterval at or above the minimum',
  (list) => {
    const opts = customPollingEntry(list, 45);
    const config = new Configuration(opts);
    expect(customEntries(config, list)[1]).toEqual({ type: 'polling', pollInterval: 45 });
    expect(logger(opts).getCount()).toEqual(0);
  },
);

it.each<CustomList>(['initializers', 'synchronizers'])(
  'leaves a custom polling %s entry without a pollInterval unchanged',
  (list) => {
    const opts = customPollingEntry(list);
    const config = new Configuration(opts);
    expect(customEntries(config, list)[1]).toEqual({ type: 'polling' });
    expect(logger(opts).getCount()).toEqual(0);
  },
);

it.each<CustomList>(['initializers', 'synchronizers'])(
  'drops a custom polling %s entry pollInterval of the wrong type and warns',
  (list) => {
    const opts = customPollingEntry(list, '60');
    const config = new Configuration(opts);
    expect(customEntries(config, list)[1]).toEqual({ type: 'polling' });
    logger(opts).expectMessages([
      {
        level: LogLevel.Warn,
        matches: new RegExp(
          `Config option "dataSystem\\.dataSource\\.${list}\\[1\\]\\.pollInterval" should be`,
        ),
      },
    ]);
  },
);

it('does not affect the top-level baseUri option', () => {
  const opts = withLogger({
    baseUri: 'https://example.com',
    streamUri: 'https://stream.example.com',
    eventsUri: 'https://events.example.com',
  });
  const config = new Configuration(opts);
  expect(config.serviceEndpoints.polling).toEqual('https://example.com');
  expect(logger(opts).getCount()).toEqual(0);
});

it('keeps a TestData entry in a custom mode data source', () => {
  const td = new TestData();
  const opts = withLogger({
    dataSystem: {
      dataSource: {
        dataSourceOptionsType: 'custom',
        initializers: [{ type: 'testData', testData: td }],
        synchronizers: [{ type: 'testData', testData: td }],
      },
    },
  });

  // Validate the options.
  const config = new Configuration(opts);

  // The entries keep the same TestData instance and validation logs nothing.
  const dataSource = config.dataSystem!.dataSource as CustomDataSourceOptions;
  expect(dataSource.initializers).toHaveLength(1);
  expect(dataSource.synchronizers).toHaveLength(1);
  expect((dataSource.initializers[0] as TestDataSourceConfiguration).testData).toBe(td);
  expect((dataSource.synchronizers[0] as TestDataSourceConfiguration).testData).toBe(td);
  expect(logger(opts).getCount()).toEqual(0);
});
