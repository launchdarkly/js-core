import { ErrorCode, ProviderEvents, StandardResolutionReasons } from '@openfeature/server-sdk';

import { BaseOpenFeatureProvider, type BaseProviderConfig } from '../src/BaseOpenFeatureProvider';
import type { OpenFeatureLDClientContract } from '../src/OpenFeatureLDClientContract';
import TestLogger from './TestLogger';

class MockLDClient implements OpenFeatureLDClientContract {
  variationDetail = jest.fn();
  waitForInitialization = jest.fn().mockResolvedValue(undefined);
  flush = jest.fn().mockResolvedValue(undefined);
  close = jest.fn();
  track = jest.fn();
}

class TestProvider extends BaseOpenFeatureProvider {
  constructor(config: BaseProviderConfig, client?: OpenFeatureLDClientContract, error?: unknown) {
    super(config);
    if (error !== undefined) {
      this.setClientError(error);
    } else if (client) {
      this.setClient(client);
    }
  }

  emitChange(flagKey: string) {
    this.emitConfigurationChanged(flagKey);
  }
}

const baseConfig = (logger: TestLogger): BaseProviderConfig => ({
  logger,
  providerName: 'test-provider',
});

it('exposes provider metadata and runsOn', () => {
  const provider = new TestProvider(baseConfig(new TestLogger()), new MockLDClient());
  expect(provider.metadata).toEqual({ name: 'test-provider' });
  expect(provider.runsOn).toEqual('server');
  expect(provider.hooks).toEqual([]);
});

it('initialize forwards the configured timeout to waitForInitialization', async () => {
  const client = new MockLDClient();
  const provider = new TestProvider(
    { logger: new TestLogger(), providerName: 'p', initTimeoutSeconds: 5 },
    client,
  );
  await provider.initialize();
  expect(client.waitForInitialization).toHaveBeenCalledWith({ timeout: 5 });
});

it('initialize defaults the timeout to 10 seconds', async () => {
  const client = new MockLDClient();
  const provider = new TestProvider(baseConfig(new TestLogger()), client);
  await provider.initialize();
  expect(client.waitForInitialization).toHaveBeenCalledWith({ timeout: 10 });
});

it("initialize waits indefinitely when the timeout is 'forever'", async () => {
  const client = new MockLDClient();
  const provider = new TestProvider(
    { logger: new TestLogger(), providerName: 'p', initTimeoutSeconds: 'forever' },
    client,
  );
  await provider.initialize();
  expect(client.waitForInitialization).toHaveBeenCalledWith();
});

it('initialize fails without waiting when the timeout is zero and the client is not ready', async () => {
  const client = new MockLDClient();
  client.waitForInitialization.mockReturnValue(new Promise(() => {}));
  const provider = new TestProvider(
    { logger: new TestLogger(), providerName: 'p', initTimeoutSeconds: 0 },
    client,
  );
  await expect(provider.initialize()).rejects.toThrow(
    'The LaunchDarkly client was not ready and the initialization timeout was zero',
  );
});

it('initialize succeeds when the timeout is zero and the client is already ready', async () => {
  const client = new MockLDClient();
  const provider = new TestProvider(
    { logger: new TestLogger(), providerName: 'p', initTimeoutSeconds: 0 },
    client,
  );
  await expect(provider.initialize()).resolves.toBeUndefined();
});

it('initialize rethrows the construction error when setClientError was called', async () => {
  const error = new Error('boom');
  const provider = new TestProvider(baseConfig(new TestLogger()), undefined, error);
  await expect(provider.initialize()).rejects.toBe(error);
});

it('initialize throws a generic error when no client and no error were registered', async () => {
  const provider = new TestProvider(baseConfig(new TestLogger()));
  await expect(provider.initialize()).rejects.toThrow(
    'Unknown problem encountered during initialization',
  );
});

it('resolveBooleanEvaluation returns the translated result for boolean flags', async () => {
  const client = new MockLDClient();
  client.variationDetail.mockResolvedValue({
    value: true,
    variationIndex: 1,
    reason: { kind: 'OFF' },
  });
  const provider = new TestProvider(baseConfig(new TestLogger()), client);

  const result = await provider.resolveBooleanEvaluation('flag', false, { targetingKey: 'u' });

  expect(client.variationDetail).toHaveBeenCalledWith('flag', { kind: 'user', key: 'u' }, false);
  expect(result).toEqual({
    value: true,
    variant: '1',
    reason: 'DISABLED',
    flagMetadata: { variationIndex: 1 },
  });
});

it('resolveStringEvaluation returns the translated result for string flags', async () => {
  const client = new MockLDClient();
  client.variationDetail.mockResolvedValue({
    value: 'green',
    variationIndex: 0,
    reason: { kind: 'FALLTHROUGH' },
  });
  const provider = new TestProvider(baseConfig(new TestLogger()), client);

  const result = await provider.resolveStringEvaluation('flag', 'red', { targetingKey: 'u' });

  expect(result).toEqual({
    value: 'green',
    variant: '0',
    reason: 'FALLTHROUGH',
    flagMetadata: { variationIndex: 0 },
  });
});

it('resolveNumberEvaluation returns the translated result for number flags', async () => {
  const client = new MockLDClient();
  client.variationDetail.mockResolvedValue({
    value: 42,
    variationIndex: 2,
    reason: { kind: 'TARGET_MATCH' },
  });
  const provider = new TestProvider(baseConfig(new TestLogger()), client);

  const result = await provider.resolveNumberEvaluation('flag', 0, { targetingKey: 'u' });

  expect(result).toEqual({
    value: 42,
    variant: '2',
    reason: 'TARGETING_MATCH',
    flagMetadata: { variationIndex: 2 },
  });
});

it('resolveObjectEvaluation returns the translated result for object flags', async () => {
  const client = new MockLDClient();
  client.variationDetail.mockResolvedValue({
    value: { a: 1 },
    variationIndex: 3,
    reason: { kind: 'RULE_MATCH' },
  });
  const provider = new TestProvider(baseConfig(new TestLogger()), client);

  const result = await provider.resolveObjectEvaluation<{ a: number }>(
    'flag',
    { a: 0 },
    { targetingKey: 'u' },
  );

  expect(result).toEqual({
    value: { a: 1 },
    variant: '3',
    reason: 'RULE_MATCH',
    flagMetadata: { variationIndex: 3 },
  });
});

it.each([
  ['boolean', 'resolveBooleanEvaluation', 'not-a-bool', false],
  ['string', 'resolveStringEvaluation', 7, 'fallback'],
  ['number', 'resolveNumberEvaluation', 'not-a-number', 0],
  ['object', 'resolveObjectEvaluation', 'not-an-object', { a: 1 }],
] as const)(
  'returns wrong-type fallback when %s flag has wrong type',
  async (_label, method, returnedValue, defaultValue) => {
    const client = new MockLDClient();
    client.variationDetail.mockResolvedValue({
      value: returnedValue,
      variationIndex: 0,
      reason: { kind: 'RULE_MATCH', ruleIndex: 0, ruleId: 'rule', overrideAffected: true },
    });
    const provider = new TestProvider(baseConfig(new TestLogger()), client);

    const result = await (provider as any)[method]('flag', defaultValue, { targetingKey: 'u' });

    expect(result).toEqual({
      value: defaultValue,
      variant: '0',
      flagMetadata: { variationIndex: 0, ruleIndex: 0, ruleId: 'rule', overrideAffected: true },
      reason: StandardResolutionReasons.ERROR,
      errorCode: ErrorCode.TYPE_MISMATCH,
    });
  },
);

it('resolveObjectEvaluation returns wrong-type fallback when the SDK value is null', async () => {
  const client = new MockLDClient();
  client.variationDetail.mockResolvedValue({
    value: null,
    variationIndex: 0,
    reason: { kind: 'OFF' },
  });
  const provider = new TestProvider(baseConfig(new TestLogger()), client);

  const result = await provider.resolveObjectEvaluation('flag', { a: 1 }, { targetingKey: 'u' });

  expect(result).toEqual({
    value: { a: 1 },
    variant: '0',
    flagMetadata: { variationIndex: 0 },
    reason: StandardResolutionReasons.ERROR,
    errorCode: ErrorCode.TYPE_MISMATCH,
  });
});

it.each([
  ['resolveBooleanEvaluation', false],
  ['resolveStringEvaluation', 'fallback'],
  ['resolveNumberEvaluation', 0],
  ['resolveObjectEvaluation', null],
] as const)('preserves SDK errors before checking types in %s', async (method, defaultValue) => {
  await Promise.all(
    [null, 2].map(async (variationIndex) => {
      const client = new MockLDClient();
      const provider = new TestProvider(baseConfig(new TestLogger()), client);
      client.variationDetail.mockResolvedValue({
        value: null,
        variationIndex,
        reason: { kind: 'ERROR', errorKind: 'FLAG_NOT_FOUND', overrideAffected: true },
      });

      const result = await (provider as any)[method]('flag', defaultValue, { targetingKey: 'u' });

      expect(result).toEqual({
        value: null,
        variant: variationIndex === null ? undefined : '2',
        flagMetadata:
          variationIndex === null
            ? { overrideAffected: true }
            : { variationIndex: 2, overrideAffected: true },
        reason: StandardResolutionReasons.ERROR,
        errorCode: ErrorCode.FLAG_NOT_FOUND,
      });
    }),
  );
});

it('omits unavailable details from a wrong-type result', async () => {
  const client = new MockLDClient();
  client.variationDetail.mockResolvedValue({
    value: 'wrong-type',
    variationIndex: null,
    reason: { kind: 'OFF' },
  });
  const provider = new TestProvider(baseConfig(new TestLogger()), client);

  expect(await provider.resolveNumberEvaluation('flag', 0, { targetingKey: 'u' })).toEqual({
    value: 0,
    variant: undefined,
    flagMetadata: {},
    reason: StandardResolutionReasons.ERROR,
    errorCode: ErrorCode.TYPE_MISMATCH,
  });
});

it.each([
  ['CLIENT_NOT_READY', ErrorCode.PROVIDER_NOT_READY],
  ['MALFORMED_FLAG', ErrorCode.PARSE_ERROR],
  ['FLAG_NOT_FOUND', ErrorCode.FLAG_NOT_FOUND],
  ['USER_NOT_SPECIFIED', ErrorCode.TARGETING_KEY_MISSING],
  ['UNSPECIFIED', ErrorCode.GENERAL],
  [undefined, ErrorCode.GENERAL],
] as const)(
  'translates ERROR-reason errorKind %s into OpenFeature error code',
  async (errorKind, expectedCode) => {
    const client = new MockLDClient();
    client.variationDetail.mockResolvedValue({
      value: { yes: 'no' },
      reason: { kind: 'ERROR', errorKind },
    });
    const provider = new TestProvider(baseConfig(new TestLogger()), client);

    const result = await provider.resolveObjectEvaluation(
      'flag',
      { yes: 'no' },
      { targetingKey: 'u' },
    );

    expect(result).toMatchObject({
      value: { yes: 'no' },
      reason: 'ERROR',
      errorCode: expectedCode,
    });
  },
);

it('track forwards the translated context, event details, and metric value', () => {
  const client = new MockLDClient();
  const provider = new TestProvider(baseConfig(new TestLogger()), client);

  provider.track('event', { targetingKey: 'u', kind: 'user' }, { value: 1.5, foo: 'bar' });

  expect(client.track).toHaveBeenCalledWith(
    'event',
    { kind: 'user', key: 'u' },
    { foo: 'bar' },
    1.5,
  );
});

it('track passes undefined data when only the value is provided', () => {
  const client = new MockLDClient();
  const provider = new TestProvider(baseConfig(new TestLogger()), client);

  provider.track('event', { targetingKey: 'u' }, { value: 7 });

  expect(client.track).toHaveBeenCalledWith('event', { kind: 'user', key: 'u' }, undefined, 7);
});

it('track with no event details passes undefined data and undefined metricValue', () => {
  const client = new MockLDClient();
  const provider = new TestProvider(baseConfig(new TestLogger()), client);

  provider.track('event', { targetingKey: 'u' });

  expect(client.track).toHaveBeenCalledWith(
    'event',
    { kind: 'user', key: 'u' },
    undefined,
    undefined,
  );
});

it('track with empty event details passes undefined data and undefined metricValue', () => {
  const client = new MockLDClient();
  const provider = new TestProvider(baseConfig(new TestLogger()), client);

  provider.track('event', { targetingKey: 'u' }, {});

  expect(client.track).toHaveBeenCalledWith(
    'event',
    { kind: 'user', key: 'u' },
    undefined,
    undefined,
  );
});

it('track with data but no metricValue forwards data and undefined metricValue', () => {
  const client = new MockLDClient();
  const provider = new TestProvider(baseConfig(new TestLogger()), client);

  provider.track('event', { targetingKey: 'u' }, { key1: 'val1' });

  expect(client.track).toHaveBeenCalledWith(
    'event',
    { kind: 'user', key: 'u' },
    { key1: 'val1' },
    undefined,
  );
});

it('emits ConfigurationChanged events with the affected flag key', () => {
  const provider = new TestProvider(baseConfig(new TestLogger()), new MockLDClient());
  const handler = jest.fn();
  provider.events.addHandler(ProviderEvents.ConfigurationChanged, handler);

  provider.emitChange('my-flag');

  expect(handler).toHaveBeenCalledWith({ flagsChanged: ['my-flag'] });
});

it('onClose flushes and closes the client', async () => {
  const client = new MockLDClient();
  const provider = new TestProvider(baseConfig(new TestLogger()), client);

  await provider.onClose();

  expect(client.flush).toHaveBeenCalled();
  expect(client.close).toHaveBeenCalled();
});

it('logs the construction error when setClientError is called', () => {
  const logger = new TestLogger();
  // eslint-disable-next-line no-new
  new TestProvider(baseConfig(logger), undefined, new Error('init fail'));
  expect(logger.logs.some((line) => line.includes('init fail'))).toEqual(true);
});

it('wraps a host logger that throws so flag evaluation does not crash', async () => {
  const throwingLogger = {
    error: () => {
      throw new Error('logger error path threw');
    },
    warn: () => {
      throw new Error('logger warn path threw');
    },
    info: () => {},
    debug: () => {},
  };
  const client = new MockLDClient();
  client.variationDetail.mockResolvedValue({
    value: true,
    variationIndex: 0,
    reason: { kind: 'OFF' },
  });
  const provider = new TestProvider({ logger: throwingLogger, providerName: 'p' }, client);

  await expect(
    provider.resolveBooleanEvaluation('flag', false, {
      targetingKey: 'u',
      kind: 42 as unknown as string,
    }),
  ).resolves.toEqual({
    value: true,
    variant: '0',
    reason: 'DISABLED',
    flagMetadata: { variationIndex: 0 },
  });
});
