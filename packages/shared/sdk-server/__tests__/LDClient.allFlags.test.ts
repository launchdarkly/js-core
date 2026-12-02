import { internal } from '@launchdarkly/js-sdk-common';

import { LDClientImpl } from '../src';
import * as collection from '../src/evaluation/collection';
import EvalResult from '../src/evaluation/EvalResult';
import Evaluator from '../src/evaluation/Evaluator';
import FlagsStateBuilder from '../src/FlagsStateBuilder';
import TestData from '../src/integrations/test_data/TestData';
import type { ReadStore } from '../src/overrides';
import { createBasicPlatform } from './createBasicPlatform';
import TestLogger, { LogLevel } from './Logger';
import makeCallbacks from './makeCallbacks';
import useDeepSegmentChainFlag from './useDeepSegmentChainFlag';
import useWideSegmentChainFlag from './useWideSegmentChainFlag';

interface ClientWithEvaluator {
  _evaluator: Evaluator;
}

interface ClientWithReadStore {
  _readStore: ReadStore;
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

  it('evaluates a flag with many rules that each reference a deep chain of segments', async () => {
    await useDeepSegmentChainFlag(td, 'deep-flag');

    // Evaluate all flags for a context that is in no segment.
    const state = await client.allFlagsState(defaultUser, { withReasons: true });

    // The state is valid and the flag falls through.
    expect(state.valid).toBe(true);
    expect(state.getFlagValue('deep-flag')).toBe(false);
    expect(state.getFlagReason('deep-flag')).toEqual({ kind: 'FALLTHROUGH' });
  });

  it('includes every flag when one flag matches through a deep chain of segments', async () => {
    await useWideSegmentChainFlag(td, 'wide-flag');
    await td.usePreconfiguredFlag({
      key: 'plain-flag',
      version: 1,
      on: false,
      offVariation: 0,
      variations: ['plain'],
    });

    // Evaluate all flags for the context that the last segment of the chain matches.
    const state = await client.allFlagsState(defaultUser, { withReasons: true });

    // The state is valid, the deep flag matches its rule, and the other flag keeps its value.
    expect(state.valid).toBe(true);
    expect(state.allValues()).toEqual({ 'wide-flag': true, 'plain-flag': 'plain' });
    expect(state.getFlagReason('wide-flag')).toEqual({
      kind: 'RULE_MATCH',
      ruleIndex: 0,
      ruleId: 'rule0',
    });
  });

  it('evaluates every flag of a deep chain of prerequisites', async () => {
    // Each flag has the next flag as its only prerequisite. Every flag is on and falls through to
    // the value true, so every prerequisite is met.
    const depth = 1500;
    await Promise.all(
      Array.from({ length: depth }, (_, level) =>
        td.usePreconfiguredFlag({
          key: `prereq${level}`,
          version: 1,
          on: true,
          variations: [true, false],
          fallthrough: { variation: 0 },
          offVariation: 1,
          prerequisites: level === depth - 1 ? [] : [{ key: `prereq${level + 1}`, variation: 0 }],
        }),
      ),
    );

    // Evaluate all flags. Each flag evaluates its whole chain again, so the test needs more time
    // than the default timeout gives.
    const state = await client.allFlagsState(defaultUser);

    // The state is valid, and every flag has the value true.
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

  it('resolves the promise and logs an error when the callback throws', async () => {
    await td.usePreconfiguredFlag({
      key: 'flag',
      version: 1,
      on: false,
      offVariation: 0,
      variations: ['a'],
    });

    // Request the state with a callback that throws.
    const state = await client.allFlagsState(defaultUser, {}, () => {
      throw new Error('callback failed');
    });

    // The promise resolves with the state, and the exception is logged as a callback error.
    expect(state.getFlagValue('flag')).toBe('a');
    expect(logger.getMessages(LogLevel.Error)).toEqual([
      'allFlagsState callback threw: Error: callback failed',
    ]);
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

    // The promise resolves with the empty state, and the exception is logged as a callback error.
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
    {
      name: 'an object without a prototype',
      thrown: Object.create(null),
      message: '[object Object]',
    },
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

      // The flag has a null value and an error reason, the other flag keeps its value, the state
      // stays valid, and the exception is reported once with a message that is a string.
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

  it.each([
    { name: 'an error', thrown: new Error('listener failed'), logged: 'Error: listener failed' },
    {
      name: 'an object without a prototype',
      thrown: Object.create(null),
      logged: '[object Object]',
    },
  ])(
    'resolves and logs once when the error listener throws $name for a result given later',
    async ({ thrown, logged }) => {
      onError.mockImplementation(() => {
        throw thrown;
      });
      const throws = holdEvaluation(EvalResult.forError(ErrorKinds.MalformedFlag, 'bad flag'));
      overrideEvaluateCb({ throws: throws.evaluateCb });

      // Request all flags, then give the error result after the evaluation of the flag returns.
      const statePromise = client.allFlagsState(defaultUser, { withReasons: true });
      expect(throws.deliver).not.toThrow();
      const state = await statePromise;

      // The state has the error result of the flag, and the error is reported once. The listener
      // exception is logged once.
      expect(state.valid).toBe(true);
      expect(state.getFlagValue('healthy')).toBe('b');
      expect(state.getFlagValue('throws')).toBeNull();
      expect(state.getFlagReason('throws')).toEqual({ kind: 'ERROR', errorKind: 'MALFORMED_FLAG' });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(logger.getMessages(LogLevel.Error)).toEqual([
        `allFlagsState error listener threw: ${logged}`,
      ]);
    },
  );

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
    'logs an exception from building the flag state when the evaluation $name',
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

      // The state is valid and keeps the flags that completed. The exception from the builder is
      // logged once, and the flag that failed is not in the state.
      expect(state.valid).toBe(true);
      expect(state.getFlagValue('healthy')).toBe('b');
      expect(state.getFlagValue('slow')).toBe('c');
      expect(state.getFlagValue('throws')).toBeUndefined();
      expect(logger.getMessages(LogLevel.Error)).toEqual([
        'Error while evaluating all flags: Error: builder failed',
      ]);
    },
  );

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

    // The flag keeps the error result from the exception, and the error is reported once.
    expect(state.valid).toBe(true);
    expect(state.getFlagValue('throws')).toBeNull();
    expect(state.getFlagReason('throws')).toEqual({ kind: 'ERROR', errorKind: 'MALFORMED_FLAG' });
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'a symbol', thrown: Symbol('callback failed'), logged: 'Symbol(callback failed)' },
    { name: 'a revoked proxy', thrown: revokedProxy(), logged: '[unprintable value]' },
  ])('logs a callback exception that is $name', async ({ thrown, logged }) => {
    // Request all flags with a callback that throws the value.
    const state = await client.allFlagsState(defaultUser, { withReasons: true }, () => {
      throw thrown;
    });

    // The state is valid, and the callback exception is logged with its string form or with a
    // fallback text.
    expect(state.valid).toBe(true);
    expect(logger.getMessages(LogLevel.Error)).toEqual([`allFlagsState callback threw: ${logged}`]);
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

    // The state has the client-side flags, including the flag that completes later. The store
    // item that is not an object is logged once and is not in the state.
    expect(state.valid).toBe(true);
    expect(state.allValues()).toEqual({ healthy: 'b', slow: 'c' });
    expect(onError).not.toHaveBeenCalled();
    expect(logger.getMessages(LogLevel.Error)).toEqual([
      expect.stringMatching(/^Error while evaluating all flags: TypeError/),
    ]);
  });

  it('does not add a server-side flag when reading its client-side availability throws', async () => {
    addStoreItems({
      'server-only': {
        key: 'server-only',
        version: 1,
        get clientSideAvailability(): never {
          throw new Error('getter failed');
        },
      },
    });

    // Request the client-side flags. The client-side availability of the server-side flag cannot be read.
    const state = await client.allFlagsState(defaultUser, { clientSideOnly: true });

    // The state has the client-side flags and not the server-side flag. The exception is logged
    // once and is not reported to the error listener.
    expect(state.valid).toBe(true);
    expect(state.allValues()).toEqual({ healthy: 'b', slow: 'c' });
    expect(onError).not.toHaveBeenCalled();
    expect(logger.getMessages(LogLevel.Error)).toEqual([
      'Error while evaluating all flags: Error: getter failed',
    ]);
  });

  it('resolves an empty state that is not valid when the build of the state throws', async () => {
    jest.spyOn(FlagsStateBuilder.prototype, 'build').mockImplementationOnce(() => {
      throw new Error('build failed');
    });
    const callback = jest.fn();

    // Request all flags while the first build of the state throws.
    const state = await client.allFlagsState(defaultUser, { withReasons: true }, callback);

    // The state is empty and not valid, and the callback gets the same state. The exception is
    // logged once.
    expect(state.valid).toBe(false);
    expect(state.allValues()).toEqual({});
    expect(callback).toHaveBeenCalledWith(null, state);
    expect(logger.getMessages(LogLevel.Error)).toEqual([
      'Error while evaluating all flags: Error: build failed',
    ]);
  });

  it('resolves a state that does not change when an exception escapes the guard of a flag', async () => {
    const realAllAsync = collection.allAsync;
    jest.spyOn(collection, 'allAsync').mockImplementation((items, check, cb, onCheckError) =>
      realAllAsync(
        items,
        (item, itemCb) => {
          if ((item as { key: string }).key === 'throws') {
            throw new Error('check failed');
          }
          check(item, itemCb);
        },
        cb,
        onCheckError,
      ),
    );
    const slow = holdSlow();

    // Request all flags with a callback that throws while the check of one flag throws outside
    // its guard. The evaluation of the flag that completes later is still pending.
    const state = await client.allFlagsState(defaultUser, { withReasons: true }, () => {
      throw new Error('callback failed');
    });

    // The state has the value of the healthy flag and no entry for the other flags. The
    // exception from the check is logged once, and the callback exception is logged.
    expect(state.valid).toBe(true);
    expect(state.allValues()).toEqual({ healthy: 'b' });
    expect(onError).not.toHaveBeenCalled();
    expect(logger.getMessages(LogLevel.Error)).toEqual([
      'Error while evaluating all flags: Error: check failed',
      'allFlagsState callback threw: Error: callback failed',
    ]);

    // Give the result of the flag that completes later.
    slow.deliver();

    // The resolved state does not change.
    expect(state.allValues()).toEqual({ healthy: 'b' });
    expect(state.getFlagReason('slow')).toBeNull();
  });
});
