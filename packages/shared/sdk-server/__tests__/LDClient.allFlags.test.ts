import { internal } from '@launchdarkly/js-sdk-common';

import { LDClientImpl, LDFeatureStore } from '../src';
import EvalResult from '../src/evaluation/EvalResult';
import Evaluator from '../src/evaluation/Evaluator';
import FlagsStateBuilder from '../src/FlagsStateBuilder';
import TestData from '../src/integrations/test_data/TestData';
import type { ReadStore } from '../src/overrides';
import { createBasicPlatform } from './createBasicPlatform';
import TestLogger, { LogLevel } from './Logger';
import makeCallbacks from './makeCallbacks';

interface ClientWithEvaluator {
  _evaluator: Evaluator;
}

interface ClientWithReadStore {
  _readStore: ReadStore;
}

interface ClientWithFeatureStore {
  _featureStore: LDFeatureStore;
}

type EvaluateCb = Evaluator['evaluateCb'];

const { ErrorKinds } = internal;

const defaultUser = { key: 'user' };

// Returns a revoked proxy. String conversion of the proxy throws, and so does
// Object.prototype.toString.
function revokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

// Lets the pending promise reactions run.
function flushReactions(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

describe('given an LDClient with test data', () => {
  let client: LDClientImpl;
  let td: TestData;
  let logger: TestLogger;

  beforeEach(async () => {
    logger = new TestLogger();
    td = new TestData();
    client = new LDClientImpl(
      'sdk-key-all-flags-test-data',
      createBasicPlatform(),
      {
        updateProcessor: td.getFactory(),
        sendEvents: false,
        logger,
      },
      makeCallbacks(true),
    );

    await client.waitForInitialization({ timeout: 10 });
  });

  afterEach(() => {
    client.close();
  });

  it('captures flag state', async () => {
    const value1 = 'value1';
    const value2 = 'value2';
    const value3 = 'value3';
    const flag1 = {
      key: 'key1',
      version: 100,
      on: false,
      offVariation: 0,
      variations: [value1],
    };
    const flag2 = {
      key: 'key2',
      version: 200,
      on: false,
      offVariation: 1,
      variations: ['x', value2],
      trackEvents: true,
      debugEventsUntilDate: 1000,
    };
    // flag3 has an experiment (evaluation is a fallthrough and TrackEventsFallthrough is on)
    const flag3 = {
      key: 'key3',
      version: 300,
      on: true,
      fallthrough: { variation: 1 },
      variations: ['x', value3],
      trackEvents: false,
      trackEventsFallthrough: true,
    };
    td.usePreconfiguredFlag(flag1);
    td.usePreconfiguredFlag(flag2);
    td.usePreconfiguredFlag(flag3);

    const state = await client.allFlagsState(defaultUser);
    expect(state.valid).toEqual(true);
    expect(state.allValues()).toEqual({
      [flag1.key]: value1,
      [flag2.key]: value2,
      [flag3.key]: value3,
    });
    expect(state.getFlagValue(flag1.key)).toEqual(value1);
    expect(state.getFlagReason('feature')).toEqual(null);
    expect(state.toJSON()).toEqual({
      [flag1.key]: value1,
      [flag2.key]: value2,
      [flag3.key]: value3,
      $flagsState: {
        [flag1.key]: {
          version: flag1.version,
          variation: 0,
        },
        [flag2.key]: {
          version: flag2.version,
          variation: 1,
          trackEvents: true,
          debugEventsUntilDate: 1000,
        },
        [flag3.key]: {
          version: flag3.version,
          variation: 1,
          reason: { kind: 'FALLTHROUGH' },
          trackEvents: true,
          trackReason: true,
        },
      },
      $valid: true,
    });
  });

  it('can filter for only client-side flags', async () => {
    td.usePreconfiguredFlag({
      key: 'server-side-1',
      on: false,
      offVariation: 0,
      variations: ['a'],
    });
    td.usePreconfiguredFlag({
      key: 'server-side-2',
      on: false,
      offVariation: 0,
      variations: ['b'],
      // Absence and false should be equivalent, so we add a false one here.
      clientSideAvailability: { usingEnvironmentId: false },
    });
    td.usePreconfiguredFlag({
      key: 'client-side-1',
      on: false,
      offVariation: 0,
      variations: ['value1'],
      clientSideAvailability: { usingEnvironmentId: true },
    });
    td.usePreconfiguredFlag({
      key: 'client-side-2',
      on: false,
      offVariation: 0,
      variations: ['value2'],
      clientSideAvailability: { usingEnvironmentId: true },
    });
    const state = await client.allFlagsState(defaultUser, { clientSideOnly: true });
    expect(state.valid).toEqual(true);
    expect(state.allValues()).toEqual({ 'client-side-1': 'value1', 'client-side-2': 'value2' });
  });

  it('can include reasons', async () => {
    td.usePreconfiguredFlag({
      key: 'feature',
      version: 100,
      offVariation: 1,
      variations: ['a', 'b'],
      trackEvents: true,
      debugEventsUntilDate: 1000,
    });
    const state = await client.allFlagsState(defaultUser, { withReasons: true });
    expect(state.valid).toEqual(true);
    expect(state.allValues()).toEqual({ feature: 'b' });
    expect(state.getFlagValue('feature')).toEqual('b');
    expect(state.getFlagReason('feature')).toEqual({ kind: 'OFF' });
    expect(state.toJSON()).toEqual({
      feature: 'b',
      $flagsState: {
        feature: {
          version: 100,
          variation: 1,
          reason: { kind: 'OFF' },
          trackEvents: true,
          debugEventsUntilDate: 1000,
        },
      },
      $valid: true,
    });
  });

  it('can omit details for untracked flags', async () => {
    const flag1 = {
      key: 'flag1',
      version: 100,
      offVariation: 0,
      variations: ['value1'],
    };
    const flag2 = {
      key: 'flag2',
      version: 200,
      offVariation: 0,
      variations: ['value2'],
      trackEvents: true,
    };
    const flag3 = {
      key: 'flag3',
      version: 300,
      offVariation: 0,
      variations: ['value3'],
      debugEventsUntilDate: 1000,
    };
    td.usePreconfiguredFlag(flag1);
    td.usePreconfiguredFlag(flag2);
    td.usePreconfiguredFlag(flag3);

    const state = await client.allFlagsState(defaultUser, {
      withReasons: true,
      detailsOnlyForTrackedFlags: true,
    });
    expect(state.valid).toEqual(true);
    expect(state.allValues()).toEqual({ flag1: 'value1', flag2: 'value2', flag3: 'value3' });
    expect(state.getFlagValue('flag1')).toEqual('value1');
    expect(state.toJSON()).toEqual({
      flag1: 'value1',
      flag2: 'value2',
      flag3: 'value3',
      $flagsState: {
        flag1: {
          variation: 0,
        },
        flag2: {
          version: 200,
          variation: 0,
          reason: { kind: 'OFF' },
          trackEvents: true,
        },
        flag3: {
          version: 300,
          variation: 0,
          reason: { kind: 'OFF' },
          debugEventsUntilDate: 1000,
        },
      },
      $valid: true,
    });
  });

  it('does not overflow the call stack when evaluating a huge number of flags', async () => {
    const flagCount = 5000;
    for (let i = 0; i < flagCount; i += 1) {
      td.usePreconfiguredFlag({
        key: `feature${i}`,
        version: 1,
        on: false,
      });
    }
    const state = await client.allFlagsState(defaultUser);
    expect(Object.keys(state.allValues()).length).toEqual(flagCount);
  });

  it('evaluates every flag of a deep chain of prerequisites', async () => {
    // Each flag has the next flag as its only prerequisite. Every flag is on and falls through to
    // the value true, so every prerequisite is met.
    const depth = 3000;
    // Loading the flags through the data source runs one update per flag, and the dependency
    // tracking of an update recurses once per level. On a smaller stack that overflows the
    // setup before the evaluation starts, so the store is seeded in one call instead.
    const flags = Object.fromEntries(
      Array.from({ length: depth }, (_, level) => [
        `prereq${level}`,
        {
          key: `prereq${level}`,
          version: 1,
          on: true,
          variations: [true, false],
          fallthrough: { variation: 0 },
          offVariation: 1,
          prerequisites: level === depth - 1 ? [] : [{ key: `prereq${level + 1}`, variation: 0 }],
        },
      ]),
    );
    (client as unknown as ClientWithFeatureStore)['_featureStore'].init(
      { features: flags, segments: {} },
      () => {},
    );

    // Evaluate all flags. Each flag evaluates its whole chain again, so the test needs more time
    // than the default timeout gives.
    const state = await client.allFlagsState(defaultUser);

    const expected = Object.fromEntries(
      Array.from({ length: depth }, (_, level) => [`prereq${level}`, true]),
    );
    expect(state.valid).toBe(true);
    expect(state.allValues()).toEqual(expected);
  }, 30000);

  it('can use callback instead of promise', (done) => {
    td.usePreconfiguredFlag({
      key: 'server-side-1',
      on: false,
      offVariation: 0,
      variations: ['a'],
    });
    td.usePreconfiguredFlag({
      key: 'server-side-2',
      on: false,
      offVariation: 0,
      variations: ['b'],
    });
    td.usePreconfiguredFlag({
      key: 'client-side-1',
      on: false,
      offVariation: 0,
      variations: ['value1'],
      clientSideAvailability: { usingEnvironmentId: true },
    });
    td.usePreconfiguredFlag({
      key: 'client-side-2',
      on: false,
      offVariation: 0,
      variations: ['value2'],
      clientSideAvailability: { usingEnvironmentId: true },
    });
    client.allFlagsState(defaultUser, { clientSideOnly: true }, (err, state) => {
      expect(state.valid).toEqual(true);
      expect(state.allValues()).toEqual({ 'client-side-1': 'value1', 'client-side-2': 'value2' });
      done();
    });
  });

  it('includes prerequisites in flag meta', async () => {
    await td.update(td.flag('is-prereq').valueForAll(true));
    await td.usePreconfiguredFlag({
      key: 'has-prereq-depth-1',
      on: true,
      prerequisites: [
        {
          key: 'is-prereq',
          variation: 0,
        },
      ],
      fallthrough: {
        variation: 0,
      },
      offVariation: 1,
      variations: [true, false],
      clientSideAvailability: {
        usingMobileKey: true,
        usingEnvironmentId: true,
      },
      clientSide: true,
      version: 4,
    });

    const state = await client.allFlagsState(defaultUser, {
      withReasons: true,
      detailsOnlyForTrackedFlags: false,
    });
    expect(state.valid).toEqual(true);
    expect(state.allValues()).toEqual({ 'is-prereq': true, 'has-prereq-depth-1': true });
    expect(state.toJSON()).toEqual({
      'is-prereq': true,
      'has-prereq-depth-1': true,
      $flagsState: {
        'is-prereq': {
          variation: 0,
          reason: {
            kind: 'FALLTHROUGH',
          },
          version: 1,
        },
        'has-prereq-depth-1': {
          variation: 0,
          prerequisites: ['is-prereq'],
          reason: {
            kind: 'FALLTHROUGH',
          },
          version: 4,
        },
      },
      $valid: true,
    });
  });
});

describe('given an offline client', () => {
  let logger: TestLogger;
  let client: LDClientImpl;
  let td: TestData;

  beforeEach(() => {
    logger = new TestLogger();
    td = new TestData();
    client = new LDClientImpl(
      'sdk-key-all-flags-offline',
      createBasicPlatform(),
      {
        offline: true,
        updateProcessor: td.getFactory(),
        sendEvents: false,
        logger,
      },
      makeCallbacks(true),
    );
  });

  afterEach(() => {
    client.close();
  });

  it('returns empty state in offline mode and logs a message', async () => {
    const flag = {
      key: 'flagkey',
      on: false,
      offVariation: null,
    };
    td.usePreconfiguredFlag(flag);
    const state = await client.allFlagsState(defaultUser);
    expect(state.valid).toEqual(false);
    expect(state.allValues()).toEqual({});
    expect(logger.getCount(LogLevel.Info)).toEqual(1);
  });

  it('can use a callback instead of a Promise', (done) => {
    client.allFlagsState(defaultUser, {}, (err, state) => {
      expect(state.valid).toEqual(false);
      done();
    });
  });

  it('resolves the empty state and logs an error when the callback throws', async () => {
    // Request the state with a callback that throws.
    const statePromise = client.allFlagsState(defaultUser, {}, () => {
      throw new Error('callback failed');
    });

    const state = await statePromise;
    expect(state.valid).toBe(false);
    expect(logger.getMessages(LogLevel.Error)).toEqual([
      'allFlagsState callback threw: Error: callback failed',
    ]);
  });
});

describe('given an LDClient with a flag the evaluator cannot read', () => {
  let client: LDClientImpl;
  let td: TestData;
  let onError: jest.Mock;

  beforeEach(async () => {
    td = new TestData();
    onError = jest.fn();
    client = new LDClientImpl(
      'sdk-key-all-flags-malformed',
      createBasicPlatform(),
      {
        updateProcessor: td.getFactory(),
        sendEvents: false,
      },
      { ...makeCallbacks(true), onError },
    );

    await client.waitForInitialization({ timeout: 10 });
    // LaunchDarkly never sends a flag without variations, but a custom store or a data file
    // can. A healthy flag sits next to it to show the rest of the state is still built.
    await td.usePreconfiguredFlag({
      key: 'malformed',
      version: 1,
      on: true,
      fallthrough: { variation: 0 },
    });
    await td.usePreconfiguredFlag({
      key: 'healthy',
      version: 1,
      on: false,
      offVariation: 0,
      variations: ['a'],
    });
  });

  afterEach(() => {
    client.close();
  });

  it('resolves allFlagsState, reports the flag through the error callback, and keeps the rest', async () => {
    const state = await client.allFlagsState(defaultUser, { withReasons: true });

    expect(state.valid).toBe(true);
    expect(state.getFlagValue('healthy')).toBe('a');
    expect(state.getFlagValue('malformed')).toBeNull();
    expect(state.getFlagReason('malformed')).toEqual({
      kind: 'ERROR',
      errorKind: 'MALFORMED_FLAG',
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].message).toMatch(
      /^Error for feature flag "malformed" while evaluating all flags: /,
    );
  });
});

describe('given an LDClient whose evaluator throws for some flags', () => {
  let client: LDClientImpl;
  let td: TestData;
  let logger: TestLogger;
  let onError: jest.Mock;

  // Replaces the evaluation of the flags with the given keys. The other flags use the evaluator.
  function overrideEvaluateCb(overrides: Record<string, EvaluateCb>) {
    const evaluator = (client as unknown as ClientWithEvaluator)['_evaluator'];
    const evaluateCb = evaluator.evaluateCb.bind(evaluator);
    jest.spyOn(evaluator, 'evaluateCb').mockImplementation((flag, context, cb, eventFactory) => {
      (overrides[flag.key] ?? evaluateCb)(flag, context, cb, eventFactory);
    });
  }

  // Makes the flag state builder throw for the flag with the key 'throws'.
  function failBuilderForThrows() {
    const original = FlagsStateBuilder.prototype.addFlag;
    jest.spyOn(FlagsStateBuilder.prototype, 'addFlag').mockImplementation(function (
      this: FlagsStateBuilder,
      flag,
      ...rest
    ) {
      if (flag.key === 'throws') {
        throw new Error('builder failed');
      }
      return original.apply(this, [flag, ...rest] as Parameters<typeof original>);
    });
  }

  // Returns an evaluation that holds its result until the test calls deliver. deliver throws
  // when the evaluation has not started.
  function holdEvaluation(result: EvalResult): { evaluateCb: EvaluateCb; deliver: () => void } {
    let held: (() => void) | undefined;
    return {
      evaluateCb: (_flag, _context, cb) => {
        held = () => cb(result);
      },
      deliver: () => {
        if (!held) {
          throw new Error('The evaluation has not started.');
        }
        held();
      },
    };
  }

  // Holds the result of the flag with the key 'slow' until the test calls deliver. The other
  // overrides replace the evaluation of the flags with their keys.
  function holdSlow(overrides: Record<string, EvaluateCb> = {}): { deliver: () => void } {
    const slow = holdEvaluation(EvalResult.forSuccess('c', { kind: 'OFF' }, 0));
    overrideEvaluateCb({ ...overrides, slow: slow.evaluateCb });
    return slow;
  }

  // Adds the given items to every read of all flags from the store.
  function addStoreItems(extra: Record<string, unknown>) {
    const readStore = (client as unknown as ClientWithReadStore)['_readStore'];
    const readAll = readStore.all.bind(readStore);
    jest.spyOn(readStore, 'all').mockImplementation((kind, cb) => {
      readAll(kind, (allFlags) => {
        cb({ ...allFlags, ...extra } as unknown as typeof allFlags);
      });
    });
  }

  beforeEach(async () => {
    td = new TestData();
    logger = new TestLogger();
    onError = jest.fn();
    client = new LDClientImpl(
      'sdk-key-all-flags-evaluator-throws',
      createBasicPlatform(),
      {
        updateProcessor: td.getFactory(),
        sendEvents: false,
        logger,
      },
      { ...makeCallbacks(true), onError },
    );

    await client.waitForInitialization({ timeout: 10 });
    await td.usePreconfiguredFlag({
      key: 'throws',
      version: 1,
      on: false,
      offVariation: 0,
      variations: ['a'],
    });
    await td.usePreconfiguredFlag({
      key: 'healthy',
      version: 1,
      on: false,
      offVariation: 0,
      variations: ['b'],
      clientSideAvailability: { usingEnvironmentId: true },
    });
    await td.usePreconfiguredFlag({
      key: 'slow',
      version: 1,
      on: false,
      offVariation: 0,
      variations: ['c'],
      clientSideAvailability: { usingEnvironmentId: true },
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    client.close();
  });

  it.each([
    { name: 'an error', thrown: new Error('evaluation failed'), message: 'evaluation failed' },
    { name: 'a revoked proxy', thrown: revokedProxy(), message: '[unprintable value]' },
  ])(
    'gives an error result to a flag whose evaluation throws $name and keeps the other flags',
    async ({ thrown, message }) => {
      overrideEvaluateCb({
        throws: () => {
          throw thrown;
        },
      });

      // Evaluate all flags while the evaluation of one flag throws before it gives a result.
      const state = await client.allFlagsState(defaultUser, { withReasons: true });

      // The error is reported once with the message of the exception.
      expect(state.valid).toBe(true);
      expect(state.getFlagValue('healthy')).toBe('b');
      expect(state.getFlagValue('throws')).toBeNull();
      expect(state.getFlagReason('throws')).toEqual({ kind: 'ERROR', errorKind: 'MALFORMED_FLAG' });
      const json = state.toJSON() as { $flagsState: Record<string, object> };
      expect(json.$flagsState.throws).not.toHaveProperty('variation');
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][0].message).toBe(
        `Error for feature flag "throws" while evaluating all flags: ${message}`,
      );
    },
  );

  it.each([
    {
      name: 'a value',
      result: EvalResult.forSuccess('delivered', { kind: 'FALLTHROUGH' }, 0),
      value: 'delivered',
      reason: { kind: 'FALLTHROUGH' },
      reported: 'evaluation failed after the result',
    },
    {
      name: 'an error result',
      result: EvalResult.forError(ErrorKinds.MalformedFlag, 'bad flag'),
      value: null,
      reason: { kind: 'ERROR', errorKind: 'MALFORMED_FLAG' },
      reported: 'bad flag',
    },
  ])(
    'keeps the result and reports one error when the evaluation throws after it gives $name',
    async ({ result, value, reason, reported }) => {
      overrideEvaluateCb({
        throws: (_flag, _context, cb) => {
          cb(result);
          throw new Error('evaluation failed after the result');
        },
      });

      // Evaluate all flags while the evaluation of one flag throws after it gives a result.
      const state = await client.allFlagsState(defaultUser, { withReasons: true });

      // The flag keeps the result it was given, and one error is reported for the flag. An error
      // result is reported, and the later exception is not.
      expect(state.valid).toBe(true);
      expect(state.getFlagValue('healthy')).toBe('b');
      expect(state.getFlagValue('throws')).toBe(value);
      expect(state.getFlagReason('throws')).toEqual(reason);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][0].message).toBe(
        `Error for feature flag "throws" while evaluating all flags: ${reported}`,
      );
    },
  );

  it('resolves and logs once when the error listener throws for a result given later', async () => {
    onError.mockImplementation(() => {
      throw Object.create(null);
    });
    const throws = holdEvaluation(EvalResult.forError(ErrorKinds.MalformedFlag, 'bad flag'));
    overrideEvaluateCb({ throws: throws.evaluateCb });

    // Request all flags, then give the error result after the evaluation of the flag returns.
    const statePromise = client.allFlagsState(defaultUser, { withReasons: true });
    expect(throws.deliver).not.toThrow();
    const state = await statePromise;

    // The listener exception is logged once and does not reach the caller.
    expect(state.valid).toBe(true);
    expect(state.getFlagValue('healthy')).toBe('b');
    expect(state.getFlagValue('throws')).toBeNull();
    expect(state.getFlagReason('throws')).toEqual({ kind: 'ERROR', errorKind: 'MALFORMED_FLAG' });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(logger.getMessages(LogLevel.Error)).toEqual([
      'allFlagsState error listener threw: [object Object]',
    ]);
  });

  it.each([
    {
      name: 'throws before it gives a result',
      evaluation: () => ({
        evaluateCb: (() => {
          throw new Error('evaluation failed');
        }) as EvaluateCb,
        deliver: () => undefined,
      }),
    },
    {
      name: 'gives a result after it returns',
      evaluation: () =>
        holdEvaluation(EvalResult.forSuccess('delivered', { kind: 'FALLTHROUGH' }, 0)),
    },
  ])(
    'keeps the other flags when adding a result to the state throws and the evaluation $name',
    async ({ evaluation }) => {
      failBuilderForThrows();
      const throws = evaluation();
      const slow = holdSlow({ throws: throws.evaluateCb });

      // Request all flags and let the pending promise reactions run. Then give the result of the
      // flag that fails, and the result of the flag that completes later.
      const statePromise = client.allFlagsState(defaultUser, { withReasons: true });
      await flushReactions();
      expect(throws.deliver).not.toThrow();
      slow.deliver();
      const state = await statePromise;

      // The exception from adding the result is logged once, and the other flags stay in the state.
      expect(state.valid).toBe(true);
      expect(state.getFlagValue('healthy')).toBe('b');
      expect(state.getFlagValue('slow')).toBe('c');
      expect(state.getFlagValue('throws')).toBeUndefined();
      expect(logger.getMessages(LogLevel.Error)).toEqual([
        'Error while evaluating all flags: Error: builder failed',
      ]);
    },
  );

  it('keeps a value written before reading flag metadata throws', async () => {
    addStoreItems({
      throws: {
        key: 'throws',
        on: false,
        offVariation: 0,
        variations: ['a'],
        get version(): number {
          throw new Error('version failed');
        },
      },
    });

    // Evaluate all flags with a store item whose version cannot be read.
    const state = await client.allFlagsState(defaultUser);

    // The value remains in the state, but the failed flag has no metadata entry.
    expect(state.valid).toBe(true);
    expect(state.allValues()).toEqual({ throws: 'a', healthy: 'b', slow: 'c' });
    expect(state.getFlagReason('throws')).toBeNull();
    expect(state.toJSON()).toEqual({
      throws: 'a',
      healthy: 'b',
      slow: 'c',
      $flagsState: {
        healthy: { version: 1, variation: 0 },
        slow: { version: 1, variation: 0 },
      },
      $valid: true,
    });
  });

  it('keeps the error result of a flag when a later result is delivered', async () => {
    const late = holdEvaluation(EvalResult.forSuccess('late', { kind: 'FALLTHROUGH' }, 0));
    const slow = holdSlow({
      throws: (flag, context, cb, eventFactory) => {
        late.evaluateCb(flag, context, cb, eventFactory);
        throw new Error('evaluation failed');
      },
    });

    // Request all flags, deliver a later result for the flag that threw, then give the result of
    // the flag that completes later.
    const statePromise = client.allFlagsState(defaultUser, { withReasons: true });
    late.deliver();
    slow.deliver();
    const state = await statePromise;

    expect(state.valid).toBe(true);
    expect(state.getFlagValue('throws')).toBeNull();
    expect(state.getFlagReason('throws')).toEqual({ kind: 'ERROR', errorKind: 'MALFORMED_FLAG' });
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('logs a callback exception that is a revoked proxy', async () => {
    // Request all flags with a callback that throws the value.
    const state = await client.allFlagsState(defaultUser, { withReasons: true }, () => {
      throw revokedProxy();
    });

    expect(state.valid).toBe(true);
    expect(logger.getMessages(LogLevel.Error)).toEqual([
      'allFlagsState callback threw: [unprintable value]',
    ]);
  });

  it('keeps the pending flags when a client-side request reads a store item that is not an object', async () => {
    addStoreItems({ broken: null });
    const slow = holdSlow();

    // Request the client-side flags and let the pending promise reactions run. Then give the
    // result of the flag that completes later.
    const statePromise = client.allFlagsState(defaultUser, {
      withReasons: true,
      clientSideOnly: true,
    });
    await flushReactions();
    slow.deliver();
    const state = await statePromise;

    // The store item that is not an object is logged once and is left out.
    expect(state.valid).toBe(true);
    expect(state.allValues()).toEqual({ healthy: 'b', slow: 'c' });
    expect(onError).not.toHaveBeenCalled();
    expect(logger.getMessages(LogLevel.Error)).toEqual([
      expect.stringMatching(/^Error while evaluating all flags: TypeError/),
    ]);
  });
});
