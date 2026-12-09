import { AttributeReference, Context } from '@launchdarkly/js-sdk-common';

import { BigSegmentStoreMembership } from '../../src/api/interfaces';
import { Clause } from '../../src/evaluation/data/Clause';
import { Flag } from '../../src/evaluation/data/Flag';
import { Segment } from '../../src/evaluation/data/Segment';
import EvalResult from '../../src/evaluation/EvalResult';
import Evaluator from '../../src/evaluation/Evaluator';
import { Queries } from '../../src/evaluation/Queries';
import EventFactory from '../../src/events/EventFactory';
import { createBasicPlatform } from '../createBasicPlatform';

// LaunchDarkly never sends these shapes, but a custom store, a data file, or an override can
// hand the evaluator anything. The evaluator does not check shapes; reading one of these throws,
// and the exception becomes an error result. Each test awaits the evaluation directly: if the
// evaluator threw, the promise would reject, and if it never delivered a result, the test would
// time out.

const userContext = Context.fromLDContext({ key: 'user-key' });

// The definitions are deliberately malformed, so they are built as plain objects and cast
// rather than typed as Flag or Segment.
function makeFlag(overrides: Record<string, unknown>): Flag {
  return {
    key: 'malformed-flag',
    version: 1,
    on: true,
    fallthrough: { variation: 1 },
    variations: ['zero', 'one'],
    ...overrides,
  } as unknown as Flag;
}

function makeClause(overrides: Record<string, unknown>): Clause {
  return {
    attribute: 'key',
    attributeReference: new AttributeReference('key'),
    op: 'in',
    values: ['user-key'],
    contextKind: 'user',
    ...overrides,
  } as unknown as Clause;
}

function makeSegment(overrides: Record<string, unknown>): Segment {
  return { key: 'segment', version: 1, ...overrides } as unknown as Segment;
}

function makeFlagMatchingSegment(segmentKey: string): Flag {
  return makeFlag({
    rules: [
      {
        id: 'rule',
        variation: 0,
        clauses: [makeClause({ op: 'segmentMatch', values: [segmentKey] })],
      },
    ],
  });
}

class TestQueries implements Queries {
  constructor(
    private readonly _data: {
      flags?: Flag[];
      segments?: Segment[];
      membership?: BigSegmentStoreMembership;
    },
    private readonly _callsBackAsync: boolean = false,
  ) {}

  getFlag(key: string, cb: (flag: Flag | undefined) => void): void {
    this._deliver(() => cb(this._data.flags?.find((flag) => flag.key === key)));
  }

  getSegment(key: string, cb: (segment: Segment | undefined) => void): void {
    this._deliver(() => cb(this._data.segments?.find((segment) => segment.key === key)));
  }

  getBigSegmentsMembership(): Promise<[BigSegmentStoreMembership | null, string] | undefined> {
    const result: [BigSegmentStoreMembership | null, string] = [
      this._data.membership ?? null,
      'HEALTHY',
    ];
    return Promise.resolve(result);
  }

  // A store backed by a database calls back after its own promise resolves, which takes the
  // evaluator off the stack of the call that started the evaluation.
  private _deliver(fn: () => void): void {
    if (this._callsBackAsync) {
      Promise.resolve().then(fn);
    } else {
      fn();
    }
  }
}

function expectMalformed(result: EvalResult) {
  expect(result.isError).toBe(true);
  expect(result.detail).toMatchObject({
    value: null,
    variationIndex: null,
    reason: { kind: 'ERROR', errorKind: 'MALFORMED_FLAG' },
  });
}

describe('given an evaluator and flag definitions it cannot read', () => {
  let evaluator: Evaluator;

  beforeEach(() => {
    evaluator = new Evaluator(createBasicPlatform(), new TestQueries({}));
  });

  it('returns a malformed flag result for a flag with no variations', async () => {
    const result = await evaluator.evaluate(makeFlag({ variations: undefined }), userContext);
    expectMalformed(result);
    expect(result.message).toContain('Flag "malformed-flag" has a malformed definition');
  });

  it('returns a malformed flag result for a clause with no values', async () => {
    const flag = makeFlag({
      rules: [{ id: 'rule', variation: 0, clauses: [makeClause({ values: undefined })] }],
    });
    const result = await evaluator.evaluate(flag, userContext);
    expectMalformed(result);
    expect(result.message).toContain('Flag "malformed-flag" has a malformed definition');
  });

  it('returns a malformed flag result for a target with no values', async () => {
    const flag = makeFlag({ targets: [{ variation: 0 }] });
    const result = await evaluator.evaluate(flag, userContext);
    expectMalformed(result);
    expect(result.message).toContain('Flag "malformed-flag" has a malformed definition');
  });

  it('returns a malformed flag result for a context target with no values', async () => {
    // A context target is only read for a context of its kind.
    const flag = makeFlag({ contextTargets: [{ contextKind: 'org', variation: 0 }] });
    const orgContext = Context.fromLDContext({ kind: 'org', key: 'org-key' });
    const result = await evaluator.evaluate(flag, orgContext);
    expectMalformed(result);
    expect(result.message).toContain('Flag "malformed-flag" has a malformed definition');
  });

  it('delivers the result once and propagates an exception thrown by the receiving callback', () => {
    // The handling is for exceptions raised while reading the definition. One raised by the
    // caller after the result was delivered is not a flag problem and must stay visible, and
    // it must not cause the result to be delivered a second time on its way out.
    const flag = makeFlag({
      rules: [{ id: 'rule', variation: 0, clauses: [makeClause({ values: undefined })] }],
    });
    const cb = jest.fn(() => {
      throw new Error('from the caller');
    });
    expect(() => {
      evaluator.evaluateCb(flag, userContext, cb);
    }).toThrow('from the caller');
    expect(cb).toHaveBeenCalledTimes(1);
  });
});

describe.each([
  ['synchronously', false],
  ['asynchronously', true],
])('given a store that calls back %s', (_description, callsBackAsync) => {
  it('returns a malformed flag result for a segment whose included list is not an array', async () => {
    const segment = makeSegment({ included: {} });
    const evaluator = new Evaluator(
      createBasicPlatform(),
      new TestQueries({ segments: [segment] }, callsBackAsync),
    );
    const result = await evaluator.evaluate(makeFlagMatchingSegment(segment.key), userContext);
    expectMalformed(result);
    expect(result.message).toContain('Flag "malformed-flag" has a malformed definition');
  });

  it('returns a malformed flag result for a segment rule clause with no values', async () => {
    const segment = makeSegment({ rules: [{ clauses: [makeClause({ values: undefined })] }] });
    const evaluator = new Evaluator(
      createBasicPlatform(),
      new TestQueries({ segments: [segment] }, callsBackAsync),
    );
    const result = await evaluator.evaluate(makeFlagMatchingSegment(segment.key), userContext);
    expectMalformed(result);
    expect(result.message).toContain('Flag "malformed-flag" has a malformed definition');
  });

  it('returns a malformed flag result for the parent of a malformed prerequisite', async () => {
    const prerequisite = makeFlag({ key: 'prerequisite', targets: [{ variation: 0 }] });
    const parent = makeFlag({
      key: 'parent',
      prerequisites: [{ key: 'prerequisite', variation: 1 }],
    });
    const evaluator = new Evaluator(
      createBasicPlatform(),
      new TestQueries({ flags: [prerequisite] }, callsBackAsync),
    );
    const result = await evaluator.evaluate(parent, userContext, new EventFactory(true));
    expectMalformed(result);
    expect(result.message).toContain('Flag "parent" has a malformed definition');
    // The prerequisite never produced a result, so there is no evaluation to record for it
    // and no event to send. Recording it without an event would misreport what ran.
    expect(result.prerequisites).toBeUndefined();
    expect(result.events).toBeUndefined();
  });

  it('delivers the parent result when a prerequisite key throws after its first read', async () => {
    // The key reads normally while the evaluator checks the path, records it, and queries the
    // store. The evaluator reads it once, so the cleanups in the store callback use that value
    // and the getter never runs again. If a cleanup read the key again, the throw would leave
    // the evaluation without a result.
    let reads = 0;
    const parent = makeFlag({
      offVariation: 0,
      prerequisites: [
        {
          get key(): string {
            reads += 1;
            if (reads > 1) {
              throw new Error('key failed');
            }
            return 'prerequisite';
          },
          variation: 1,
        },
      ],
    });
    const evaluator = new Evaluator(createBasicPlatform(), new TestQueries({}, callsBackAsync));

    // The prerequisite is missing, so the parent takes its off variation.
    const result = await evaluator.evaluate(parent, userContext, new EventFactory(true));

    expect(result.isError).toBe(false);
    expect(result.detail).toMatchObject({
      value: 'zero',
      variationIndex: 0,
      reason: { kind: 'PREREQUISITE_FAILED', prerequisiteKey: 'prerequisite' },
    });
    expect(reads).toBe(1);
  });

  it('returns a malformed flag result when a prerequisite key throws when it is read', async () => {
    // A key that cannot be read at all is a malformed prerequisite reference. The evaluation
    // must deliver the error result, not reject or stay pending.
    const parent = makeFlag({
      offVariation: 0,
      prerequisites: [
        {
          get key(): string {
            throw new Error('key failed');
          },
          variation: 1,
        },
      ],
    });
    const evaluator = new Evaluator(createBasicPlatform(), new TestQueries({}, callsBackAsync));

    const result = await evaluator.evaluate(parent, userContext, new EventFactory(true));

    expectMalformed(result);
    expect(result.message).toContain('references a malformed prerequisite');
  });
});

it('returns a malformed flag result for a flag that cannot be read after a deep chain of prerequisites', async () => {
  // Each flag in the chain has the next flag as its only prerequisite. The targets of the
  // flag at the top cannot be read, and they are read after every prerequisite is met.
  const depth = 200;
  const chain = Array.from({ length: depth }, (_, level) =>
    makeFlag({
      key: `prereq${level}`,
      fallthrough: { variation: 0 },
      prerequisites: level === depth - 1 ? [] : [{ key: `prereq${level + 1}`, variation: 0 }],
    }),
  );
  const flag = makeFlag({
    prerequisites: [{ key: 'prereq0', variation: 0 }],
    targets: [{ variation: 0 }],
  });
  const evaluator = new Evaluator(createBasicPlatform(), new TestQueries({ flags: chain }));

  // Evaluate the flag at the top of the chain.
  const result = await evaluator.evaluate(flag, userContext);

  // The flag gets the error result.
  expectMalformed(result);
  expect(result.message).toContain('Flag "malformed-flag" has a malformed definition');
});

it('returns a malformed flag result for a prerequisite cycle through three flags', async () => {
  // Flag A requires B, B requires C, and C requires A. The cycle closes on A, which is not the
  // newest flag of the path when C is read.
  const flagA = makeFlag({ key: 'A', prerequisites: [{ key: 'B', variation: 0 }] });
  const flagB = makeFlag({ key: 'B', prerequisites: [{ key: 'C', variation: 0 }] });
  const flagC = makeFlag({ key: 'C', prerequisites: [{ key: 'A', variation: 0 }] });
  const evaluator = new Evaluator(
    createBasicPlatform(),
    new TestQueries({ flags: [flagA, flagB, flagC] }),
  );

  // Evaluate flag A, which starts the cycle.
  const result = await evaluator.evaluate(flagA, userContext);

  // The flag gets the error result for the cycle.
  expectMalformed(result);
  expect(result.message).toContain('circular reference');
});

it('returns a malformed flag result for a segment cycle through three segments', async () => {
  // Each segment matches when the next segment matches, and the last segment refers to the
  // first. The cycle closes on s0, which is not the newest segment of the path when s2 is read.
  const segments = [
    makeSegment({
      key: 's0',
      rules: [{ clauses: [makeClause({ op: 'segmentMatch', values: ['s1'] })] }],
    }),
    makeSegment({
      key: 's1',
      rules: [{ clauses: [makeClause({ op: 'segmentMatch', values: ['s2'] })] }],
    }),
    makeSegment({
      key: 's2',
      rules: [{ clauses: [makeClause({ op: 'segmentMatch', values: ['s0'] })] }],
    }),
  ];
  const evaluator = new Evaluator(createBasicPlatform(), new TestQueries({ segments }));

  // Evaluate the flag whose rule matches s0.
  const result = await evaluator.evaluate(makeFlagMatchingSegment('s0'), userContext);

  // The flag gets the error result for the cycle.
  expectMalformed(result);
  expect(result.message).toContain('circular reference');
});

it('returns a malformed flag result when a malformed clause follows a deep segment chain', async () => {
  // Each segment matches only when the next segment matches, so the chain is read to its end
  // before the flag reads its next clause.
  const depth = 20;
  const segments = Array.from({ length: depth }, (_, level) =>
    makeSegment({
      key: `seg${level}`,
      rules: [
        {
          clauses: [
            level === depth - 1
              ? makeClause({})
              : makeClause({ op: 'segmentMatch', values: [`seg${level + 1}`] }),
          ],
        },
      ],
    }),
  );
  const flag = makeFlag({
    rules: [
      {
        id: 'rule',
        variation: 0,
        clauses: [
          makeClause({ op: 'segmentMatch', values: ['seg0'] }),
          makeClause({ values: undefined }),
        ],
      },
    ],
  });
  const evaluator = new Evaluator(createBasicPlatform(), new TestQueries({ segments }, false));

  // Evaluate the flag whose rule reads the segment chain and then the malformed clause.
  const result = await evaluator.evaluate(flag, userContext);

  // The flag gets the error result.
  expectMalformed(result);
  expect(result.message).toContain('Flag "malformed-flag" has a malformed definition');
});

// A store for flags whose keys are given. The stores for the keys in throwAfterCallback call
// back and then throw, like a store that loses its connection mid-call. The stores for the keys
// in callsBackAsync call back from a promise, so the descent continues off the caller's stack.
class ThrowingStoreQueries implements Queries {
  private readonly _calls = new Map<string, number>();

  constructor(
    private readonly _flags: Record<string, Flag>,
    private readonly _throwAfterCallback: string[],
    private readonly _callsBackAsync: string[] = [],
  ) {}

  getFlag(key: string, cb: (flag: Flag | undefined) => void): void {
    this._calls.set(key, (this._calls.get(key) ?? 0) + 1);
    const flag = this._flags[key];
    if (this._callsBackAsync.includes(key)) {
      Promise.resolve().then(() => cb(flag));
      return;
    }
    cb(flag);
    if (this._throwAfterCallback.includes(key)) {
      throw new Error(`store failed for ${key}`);
    }
  }

  getSegment(key: string, cb: (segment: Segment | undefined) => void): void {
    cb(undefined);
  }

  getBigSegmentsMembership(): Promise<[BigSegmentStoreMembership | null, string] | undefined> {
    return Promise.resolve([null, 'HEALTHY']);
  }

  calls(key: string): number {
    return this._calls.get(key) ?? 0;
  }
}

it('keeps cycle protection when a store throws after calling back during a prerequisite descent', async () => {
  // R requires P, P requires Q, Q requires S, and S requires P. The stores for P and Q call
  // back and then throw, and the store for S calls back from a promise, so the descent from S
  // is still pending while the exceptions unwind. The path keeps the keys of the aborted
  // descents, so S still sees P on the path and the store for P is read only once.
  const flagP = makeFlag({
    key: 'P',
    fallthrough: { variation: 0 },
    prerequisites: [{ key: 'Q', variation: 0 }],
  });
  const flagQ = makeFlag({
    key: 'Q',
    fallthrough: { variation: 0 },
    prerequisites: [{ key: 'S', variation: 0 }],
  });
  const flagS = makeFlag({
    key: 'S',
    fallthrough: { variation: 0 },
    prerequisites: [{ key: 'P', variation: 0 }],
  });
  const top = makeFlag({
    key: 'R',
    fallthrough: { variation: 0 },
    prerequisites: [{ key: 'P', variation: 0 }],
  });
  const queries = new ThrowingStoreQueries({ P: flagP, Q: flagQ, S: flagS }, ['P', 'Q'], ['S']);
  const evaluator = new Evaluator(createBasicPlatform(), queries);

  // The cycle between the flags ends the evaluation with the error result.
  const result = await evaluator.evaluate(top, userContext);

  expectMalformed(result);
  // Reading P a second time would mean the aborted descents lost their cycle protection.
  expect(queries.calls('P')).toBe(1);
});

it('evaluates a healthy prerequisite chain for a parent whose key cannot be read again', async () => {
  // The evaluator reads a flag key at most once for its own bookkeeping. Reading the parent key
  // again while recording the path would turn a healthy evaluation into an error.
  let reads = 0;
  const parent = {
    get key(): string {
      reads += 1;
      if (reads > 1) {
        throw new Error('key failed');
      }
      return 'parent';
    },
    version: 1,
    on: true,
    fallthrough: { variation: 0 },
    variations: ['zero', 'one'],
    prerequisites: [{ key: 'prerequisite', variation: 0 }],
  } as unknown as Flag;
  const prerequisite = makeFlag({ key: 'prerequisite', fallthrough: { variation: 0 } });
  const evaluator = new Evaluator(
    createBasicPlatform(),
    new TestQueries({ flags: [prerequisite] }),
  );

  // The prerequisite is met, so the parent takes its fallthrough value.
  const result = await evaluator.evaluate(parent, userContext);

  expect(result.isError).toBe(false);
  expect(result.detail).toMatchObject({
    value: 'zero',
    variationIndex: 0,
    reason: { kind: 'FALLTHROUGH' },
  });
});

describe('given an unbounded segment whose rules cannot be read', () => {
  // Big segment membership is looked up through a promise, so the rest of the evaluation
  // runs inside promise continuations rather than on the caller's stack.
  const segment = makeSegment({
    unbounded: true,
    generation: 1,
    rules: [{ clauses: [makeClause({ values: undefined })] }],
  });
  let evaluator: Evaluator;

  beforeEach(() => {
    evaluator = new Evaluator(
      createBasicPlatform(),
      new TestQueries({ segments: [segment], membership: {} }),
    );
  });

  it('returns a malformed flag result instead of an unhandled rejection', async () => {
    const result = await evaluator.evaluate(makeFlagMatchingSegment(segment.key), userContext);
    expectMalformed(result);
    expect(result.message).toContain('Flag "malformed-flag" has a malformed definition');
    // The error result carries the state gathered before the failure, like other errors do.
    expect(result.detail.reason.bigSegmentsStatus).toBe('HEALTHY');
  });
});

describe('given a big segment lookup that rejects', () => {
  // The big segments manager turns store failures into a status, so a rejection here would be
  // a bug. Before the guard it was an unhandled rejection and the evaluation never finished.
  const segment = makeSegment({ unbounded: true, generation: 1 });

  class RejectingQueries extends TestQueries {
    override getBigSegmentsMembership(): Promise<
      [BigSegmentStoreMembership | null, string] | undefined
    > {
      return Promise.reject(new Error('lookup failed'));
    }
  }

  it('returns a malformed flag result carrying the rejection message', async () => {
    const evaluator = new Evaluator(
      createBasicPlatform(),
      new RejectingQueries({ segments: [segment] }),
    );
    const result = await evaluator.evaluate(makeFlagMatchingSegment(segment.key), userContext);
    expectMalformed(result);
    expect(result.message).toContain('Flag "malformed-flag" has a malformed definition');
    expect(result.message).toContain('lookup failed');
  });
});
