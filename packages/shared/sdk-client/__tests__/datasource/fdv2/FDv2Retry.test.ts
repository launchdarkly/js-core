import {
  DataSourceErrorKind,
  internal,
  LDPollingError,
  monotonicNow,
} from '@launchdarkly/js-sdk-common';

import { createFDv2DataSource } from '../../../src/datasource/fdv2/FDv2DataSource';
import {
  makeErrorInfo,
  makeLogger,
  makeMockSynchronizer,
  makePayload,
  makeStatusManager,
  noSelector,
} from './orchestrationTestHelpers';

jest.mock('@launchdarkly/js-sdk-common', () => ({
  ...jest.requireActual('@launchdarkly/js-sdk-common'),
  monotonicNow: jest.fn(),
}));

const { goodbye, interrupted, shutdown, valid } = internal;
const { createSynchronizerSlot } = internal;
type FDv2SourceResult = internal.FDv2SourceResult;
const mockMonotonicNow = monotonicNow as jest.MockedFunction<typeof monotonicNow>;

function changeSet(
  payload: internal.Payload,
  fallback: internal.FallbackDirective,
): internal.ChangeSetResult {
  return internal.changeSet(payload, undefined, fallback);
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  mockMonotonicNow.mockImplementation(() => Date.now());
});

afterEach(() => {
  jest.useRealTimers();
});

it('reports all-parked as interrupted and restarts at the earliest unpark', async () => {
  let now = 0;
  mockMonotonicNow.mockImplementation(() => now);
  let creations = 0;
  const payload = makePayload({ state: 'after-park' });
  const factory = jest.fn(() => {
    creations += 1;
    return creations === 1
      ? makeMockSynchronizer([shutdown(makeErrorInfo(), { fdv1Fallback: false }, 'unexpected')])
      : makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]);
  });
  const statusManager = makeStatusManager();
  const logger = makeLogger();
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [createSynchronizerSlot({ name: 'only', create: factory })],
    dataCallback: jest.fn(),
    statusManager,
    selectorGetter: noSelector,
    logger,
    random: () => 0,
  });

  const start = ds.start();
  let settled = false;
  start.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await jest.advanceTimersByTimeAsync(1000);
  expect(settled).toBe(false);
  expect(statusManager.requestStateUpdate).toHaveBeenCalledWith('INTERRUPTED');
  expect(logger.warn).toHaveBeenCalledWith(
    expect.stringContaining('All synchronizers are backing off'),
  );

  now = 299999;
  await jest.advanceTimersByTimeAsync(299999);
  expect(factory).toHaveBeenCalledTimes(1);
  now = 300000;
  await jest.advanceTimersByTimeAsync(1);
  expect(factory).toHaveBeenCalledTimes(2);
  await expect(start).resolves.toBeUndefined();
  ds.close();
});

it('recovers to the preferred source when its park expires during a quiet fallback', async () => {
  let now = 0;
  mockMonotonicNow.mockImplementation(() => now);
  let primaryCreations = 0;
  const primaryFactory = jest.fn(() => {
    primaryCreations += 1;
    return primaryCreations === 1
      ? makeMockSynchronizer([shutdown(makeErrorInfo(), { fdv1Fallback: false }, 'unexpected')])
      : makeMockSynchronizer([
          changeSet(makePayload({ state: 'recovered' }), { fdv1Fallback: false }),
        ]);
  });
  const fallback = makeMockSynchronizer([
    changeSet(makePayload({ state: 'fallback' }), { fdv1Fallback: false }),
  ]);
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      createSynchronizerSlot({ name: 'primary', create: primaryFactory }),
      createSynchronizerSlot({ name: 'fallback', create: () => fallback }),
    ],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    random: () => 0,
  });

  const start = ds.start();
  await jest.advanceTimersByTimeAsync(1000);
  await expect(start).resolves.toBeUndefined();
  expect(primaryCreations).toBe(1);

  now = 300000;
  await jest.advanceTimersByTimeAsync(300000);
  expect(primaryCreations).toBe(2);
  ds.close();
});

it('resets park count before handling a failure on the same result', async () => {
  let now = 0;
  mockMonotonicNow.mockImplementation(() => now);
  let creations = 0;
  const slots = [
    createSynchronizerSlot({
      name: 'only',
      create: jest.fn(() => {
        creations += 1;
        if (creations === 1) {
          return makeMockSynchronizer([
            interrupted(makeErrorInfo(), { fdv1Fallback: false }, 'unexpected'),
          ]);
        }
        return makeMockSynchronizer([
          valid(true),
          interrupted(makeErrorInfo(), { fdv1Fallback: false }, 'unexpected'),
        ]);
      }),
    }),
  ];
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    random: () => 0,
  });

  const start = ds.start();
  start.catch(() => {});
  await jest.advanceTimersByTimeAsync(0);
  now = 300000;
  await jest.advanceTimersByTimeAsync(300000);
  expect(slots[0]).toMatchObject({ parkCount: 1, parkedUntil: 600000 });
  ds.close();
});

it('parks a synchronizer whose construction throws', async () => {
  const payload = makePayload({ state: 'constructed' });
  const slots = [
    createSynchronizerSlot({
      name: 'broken',
      create: () => {
        throw new Error('build failed');
      },
    }),
    createSynchronizerSlot({
      name: 'working',
      create: () => makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]),
    }),
  ];
  const logger = makeLogger();
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    logger,
    random: () => 0,
  });

  const start = ds.start();
  await jest.advanceTimersByTimeAsync(1000);
  await expect(start).resolves.toBeUndefined();
  expect(slots[0].parkCount).toBe(1);
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('build failed'));
  expect(logger.error).toHaveBeenCalledWith("Error running synchronizer 'broken': build failed");
  ds.close();
});

it('parks a synchronizer when its construction error has a throwing message getter', async () => {
  const payload = makePayload({ state: 'constructed' });
  const hostile = new Error('unused');
  Object.defineProperty(hostile, 'message', {
    get() {
      throw new Error('message getter escaped');
    },
  });
  const slots = [
    createSynchronizerSlot({
      name: 'hostile',
      create: () => {
        throw hostile;
      },
    }),
    createSynchronizerSlot({
      name: 'working',
      create: () => makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]),
    }),
  ];
  const logger = makeLogger();
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    logger,
    random: () => 0,
  });

  const start = ds.start();
  await jest.advanceTimersByTimeAsync(1000);
  await expect(start).resolves.toBeUndefined();
  expect(slots[0].parkCount).toBe(1);
  expect(logger.error).toHaveBeenCalledWith("Error running synchronizer 'hostile': Unknown error");
  ds.close();
});

it('parks synchronizers with Symbol and stateful error messages', async () => {
  const payload = makePayload({ state: 'constructed' });
  const symbolMessage = new Error('unused');
  Object.defineProperty(symbolMessage, 'message', {
    get: () => Symbol('hostile'),
  });
  const statefulMessage = new Error('unused');
  let reads = 0;
  Object.defineProperty(statefulMessage, 'message', {
    get() {
      reads += 1;
      if (reads > 1) {
        throw new Error('second read escaped');
      }
      return 'first read';
    },
  });
  const slots = [
    createSynchronizerSlot({
      name: 'symbol',
      create: () => {
        throw symbolMessage;
      },
    }),
    createSynchronizerSlot({
      name: 'stateful',
      create: () => {
        throw statefulMessage;
      },
    }),
    createSynchronizerSlot({
      name: 'working',
      create: () => makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]),
    }),
  ];
  const logger = makeLogger();
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    logger,
    random: () => 0,
  });

  const start = ds.start();
  await jest.advanceTimersByTimeAsync(2000);
  await expect(start).resolves.toBeUndefined();
  expect(slots[0].parkCount).toBe(1);
  expect(slots[1].parkCount).toBe(1);
  expect(logger.error).toHaveBeenCalledWith("Error running synchronizer 'symbol': Unknown error");
  expect(logger.error).toHaveBeenCalledWith("Error running synchronizer 'stateful': first read");
  ds.close();
});

it('continues to the next initializer when a factory error has a Symbol message', async () => {
  const payload = makePayload({ state: 'initialized' });
  const hostile = new Error('unused');
  Object.defineProperty(hostile, 'message', {
    get: () => Symbol('hostile'),
  });
  const logger = makeLogger();
  const ds = createFDv2DataSource({
    initializerFactories: [
      {
        name: 'hostile',
        create: () => {
          throw hostile;
        },
      },
      {
        name: 'working',
        create: () => ({
          run: () => Promise.resolve(changeSet(payload, { fdv1Fallback: false })),
          close: jest.fn(),
        }),
      },
    ],
    synchronizerSlots: [],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    logger,
  });

  await expect(ds.start()).resolves.toBeUndefined();
  expect(logger.error).toHaveBeenCalledWith("Error running initializer 'hostile': Unknown error");
  ds.close();
});

it('does not let Retry-After shorten a park', async () => {
  const slots = [
    createSynchronizerSlot({
      create: () =>
        makeMockSynchronizer([
          interrupted(makeErrorInfo(), { fdv1Fallback: false }, 'unexpected', false, 1000),
        ]),
    }),
  ];
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    random: () => 0,
  });

  mockMonotonicNow.mockReturnValue(0);
  const start = ds.start();
  start.catch(() => {});
  await jest.advanceTimersByTimeAsync(0);
  expect(slots[0].parkedUntil).toBe(300000);
  ds.close();
});

it('does not recreate a directed-delayed preferred synchronizer during fallback', async () => {
  let now = 0;
  mockMonotonicNow.mockImplementation(() => now);
  let primaryCreations = 0;
  let fallbackCreations = 0;
  const fallbackPayload = makePayload({ state: 'fallback' });
  const slots = [
    createSynchronizerSlot({
      name: 'streaming',
      create: () => {
        primaryCreations += 1;
        return makeMockSynchronizer(
          primaryCreations === 1
            ? [interrupted(makeErrorInfo(), { fdv1Fallback: false }, 'normal', false, 900000)]
            : [changeSet(makePayload({ state: 'primary' }), { fdv1Fallback: false })],
        );
      },
    }),
    createSynchronizerSlot({
      name: 'polling',
      create: () => {
        fallbackCreations += 1;
        return makeMockSynchronizer([changeSet(fallbackPayload, { fdv1Fallback: false })]);
      },
    }),
  ];
  const dataCallback = jest.fn();
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    fallbackTimeoutMs: 1000,
    recoveryTimeoutMs: 1000,
    random: () => 0,
  });

  const start = ds.start();
  await jest.advanceTimersByTimeAsync(0);
  expect(slots[0].directedDelayUntil).toBe(900000);

  now = 1000;
  await jest.advanceTimersByTimeAsync(1000);
  await expect(start).resolves.toBeUndefined();
  expect(primaryCreations).toBe(1);
  expect(fallbackCreations).toBe(1);
  expect(dataCallback).toHaveBeenCalledWith(fallbackPayload);

  now = 899999;
  await jest.advanceTimersByTimeAsync(898999);
  expect(primaryCreations).toBe(1);

  now = 900000;
  await jest.advanceTimersByTimeAsync(1);
  expect(primaryCreations).toBe(2);
  expect(slots[0].directedDelayUntil).toBeUndefined();
  ds.close();
});

it('clears a directed delay after a valid result', async () => {
  const now = 0;
  mockMonotonicNow.mockImplementation(() => now);
  let resolveValid: ((result: FDv2SourceResult) => void) | undefined;
  const sync = {
    next: jest
      .fn()
      .mockResolvedValueOnce(
        interrupted(makeErrorInfo(), { fdv1Fallback: false }, 'normal', false, 900000),
      )
      .mockReturnValueOnce(
        new Promise<FDv2SourceResult>((resolve) => {
          resolveValid = resolve;
        }),
      ),
    close() {
      resolveValid?.(shutdown());
    },
  };
  const slots = [createSynchronizerSlot({ name: 'streaming', create: () => sync })];
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    random: () => 0,
  });

  const start = ds.start();
  start.catch(() => {});
  await jest.advanceTimersByTimeAsync(0);
  expect(slots[0].directedDelayUntil).toBe(900000);

  resolveValid?.(changeSet(makePayload({ state: 'valid' }), { fdv1Fallback: false }));
  await jest.advanceTimersByTimeAsync(0);
  expect(slots[0].directedDelayUntil).toBeUndefined();
  ds.close();
});

it('selects a source when its backoff expires between selection and the deadline check', async () => {
  let nowCalls = 0;
  mockMonotonicNow.mockImplementation(() => {
    nowCalls += 1;
    return nowCalls <= 3 ? 299999 : 300000;
  });
  const payload = makePayload({ state: 'recovered' });
  const factory = jest.fn(() =>
    makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]),
  );
  const slot = createSynchronizerSlot({ name: 'only', create: factory });
  slot.parkedUntil = 300000;
  const dataCallback = jest.fn();
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [slot],
    dataCallback,
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    random: () => 0,
  });

  const start = ds.start();
  await jest.advanceTimersByTimeAsync(0);
  await expect(start).resolves.toBeUndefined();
  expect(factory).toHaveBeenCalledTimes(1);
  expect(dataCallback).toHaveBeenCalledWith(payload);
  ds.close();
});

it('selects an eligible source when another source remains parked', async () => {
  let nowCalls = 0;
  mockMonotonicNow.mockImplementation(() => {
    nowCalls += 1;
    return nowCalls <= 6 ? 299999 : 300000;
  });
  const payload = makePayload({ state: 'recovered' });
  const factory = jest.fn(() =>
    makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]),
  );
  const first = createSynchronizerSlot({ name: 'first', create: factory });
  const second = createSynchronizerSlot({
    name: 'second',
    create: jest.fn(() => makeMockSynchronizer([])),
  });
  first.parkedUntil = 300000;
  second.parkedUntil = 600000;
  const dataCallback = jest.fn();
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [first, second],
    dataCallback,
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    random: () => 0,
  });

  const start = ds.start();
  await jest.advanceTimersByTimeAsync(0);
  await expect(start).resolves.toBeUndefined();
  expect(factory).toHaveBeenCalledTimes(1);
  expect(dataCallback).toHaveBeenCalledWith(payload);
  ds.close();
});

it('does not restart the fallback deadline on duplicate interruptions', async () => {
  let secondResult: ((result: FDv2SourceResult) => void) | undefined;
  let pending: ((result: FDv2SourceResult) => void) | undefined;
  const primary = {
    next: jest
      .fn()
      .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
      .mockReturnValueOnce(
        new Promise<FDv2SourceResult>((resolve) => {
          secondResult = resolve;
        }),
      )
      .mockReturnValue(
        new Promise<FDv2SourceResult>((resolve) => {
          pending = resolve;
        }),
      ),
    close() {
      pending?.(valid());
    },
  } as any;
  const secondaryFactory = jest.fn(() =>
    makeMockSynchronizer([changeSet(makePayload(), { fdv1Fallback: false })]),
  );
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      createSynchronizerSlot({ create: () => primary }),
      createSynchronizerSlot({ create: secondaryFactory }),
    ],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    fallbackTimeoutMs: 15000,
  });

  const start = ds.start();
  start.catch(() => {});
  await jest.advanceTimersByTimeAsync(0);
  await jest.advanceTimersByTimeAsync(9000);
  expect(secondResult).toBeDefined();
  secondResult!(interrupted(makeErrorInfo(), { fdv1Fallback: false }));
  await jest.advanceTimersByTimeAsync(1000);
  expect(secondaryFactory).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(10000);
  await expect(start).resolves.toBeUndefined();
  expect(secondaryFactory).toHaveBeenCalledTimes(1);
  ds.close();
});

it('cancels the fallback deadline when a change set arrives', async () => {
  let pending: ((result: FDv2SourceResult) => void) | undefined;
  const primary = {
    next: jest
      .fn()
      .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
      .mockResolvedValueOnce(changeSet(makePayload(), { fdv1Fallback: false }))
      .mockReturnValue(
        new Promise<FDv2SourceResult>((resolve) => {
          pending = resolve;
        }),
      ),
    close() {
      pending?.(valid());
    },
  } as any;
  const secondaryFactory = jest.fn(() => makeMockSynchronizer([]));
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      createSynchronizerSlot({ create: () => primary }),
      createSynchronizerSlot({ create: secondaryFactory }),
    ],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    fallbackTimeoutMs: 10,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(10000);
  expect(secondaryFactory).not.toHaveBeenCalled();
  ds.close();
});

it('logs a synchronizer and status tuple only once in a row', async () => {
  const logger = makeLogger();
  const sync = makeMockSynchronizer([
    interrupted(makeErrorInfo(), { fdv1Fallback: false }),
    interrupted(makeErrorInfo(), { fdv1Fallback: false }),
  ]);
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [createSynchronizerSlot({ name: 'polling', create: () => sync })],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    logger,
  });

  const start = ds.start();
  start.catch(() => {});
  await jest.advanceTimersByTimeAsync(0);
  const updates = logger.info.mock.calls.filter(
    (call) => call[0] === "Synchronizer 'polling' reported status: INTERRUPTED.",
  );
  expect(updates).toHaveLength(1);
  ds.close();
});

it('logs an initializer exception and continues to the next initializer', async () => {
  const logger = makeLogger();
  const payload = makePayload({ state: 'initialized' });
  const ds = createFDv2DataSource({
    initializerFactories: [
      {
        name: 'broken initializer',
        create: () => ({
          run: () => Promise.reject(new Error('read failed')),
          close: jest.fn(),
        }),
      },
      {
        name: 'working initializer',
        create: () => ({
          run: () => Promise.resolve(changeSet(payload, { fdv1Fallback: false })),
          close: jest.fn(),
        }),
      },
    ],
    synchronizerSlots: [],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    logger,
  });

  const start = ds.start();
  start.catch(() => {});
  await jest.advanceTimersByTimeAsync(0);
  await expect(start).resolves.toBeUndefined();
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('broken initializer'));
  expect(logger.info).toHaveBeenCalledWith("Initializer 'working initializer' is starting.");
  expect(logger.info).toHaveBeenCalledWith("Initialized via 'working initializer'.");
  ds.close();
});

it('names the failing initializer when its factory throws', async () => {
  const logger = makeLogger();
  const ds = createFDv2DataSource({
    initializerFactories: [
      {
        name: 'first initializer',
        create: () => ({
          run: () => Promise.resolve(interrupted(makeErrorInfo(), { fdv1Fallback: false })),
          close: jest.fn(),
        }),
      },
      {
        name: 'second initializer',
        create: () => {
          throw new Error('construction failed');
        },
      },
    ],
    synchronizerSlots: [],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    logger,
  });

  const start = ds.start();
  start.catch(() => undefined);
  await jest.advanceTimersByTimeAsync(0);
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('second initializer'));
  expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('first initializer'));
  ds.close();
});

it('does not loop forever when a failing initializer close throws', async () => {
  const logger = makeLogger();
  const payload = makePayload({ state: 'initialized' });
  const ds = createFDv2DataSource({
    initializerFactories: [
      {
        name: 'broken initializer',
        create: () => ({
          run: () => Promise.reject(new Error('read failed')),
          close: () => {
            throw new Error('close failed');
          },
        }),
      },
      {
        name: 'working initializer',
        create: () => ({
          run: () => Promise.resolve(changeSet(payload, { fdv1Fallback: false })),
          close: jest.fn(),
        }),
      },
    ],
    synchronizerSlots: [],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    logger,
  });

  const start = ds.start();
  start.catch(() => {});
  await jest.advanceTimersByTimeAsync(0);
  await expect(start).resolves.toBeUndefined();
  const errors = logger.error.mock.calls.filter((call) => call[0].includes('broken initializer'));
  expect(errors).toHaveLength(1);
  expect(logger.warn).toHaveBeenCalledWith(
    'Failed to close source broken initializer: close failed',
  );
  expect(logger.info).toHaveBeenCalledWith("Initialized via 'working initializer'.");
  ds.close();
});

it('does not accumulate parked waits, close listeners, or timers across repeated park cycles', async () => {
  let creations = 0;
  const factory = jest.fn(() => {
    creations += 1;
    return makeMockSynchronizer([shutdown(makeErrorInfo(), { fdv1Fallback: false }, 'unexpected')]);
  });
  const thenSpy = jest.spyOn(Promise.prototype, 'then');
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [createSynchronizerSlot({ name: 'flaky', create: factory })],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    random: () => 0,
  });

  try {
    const start = ds.start();
    start.catch(() => undefined);
    // Complete the failover delay and enter the first parked wait.
    await jest.advanceTimersByTimeAsync(1000);
    expect(creations).toBe(1);
    expect(jest.getTimerCount()).toBe(1);
    const oneArgThenCalls = thenSpy.mock.calls.filter((call) => call.length === 1).length;

    for (const delay of [299000, 600000, 1200000]) {
      // Each advance must finish before the next park cycle starts.
      // eslint-disable-next-line no-await-in-loop
      await jest.advanceTimersByTimeAsync(delay);
      expect(jest.getTimerCount()).toBe(1);
      expect(thenSpy.mock.calls.filter((call) => call.length === 1)).toHaveLength(oneArgThenCalls);
    }
    expect(creations).toBe(4);

    ds.close();
    await jest.advanceTimersByTimeAsync(0);
    await expect(start).rejects.toThrow('closed before initialization');
    expect(jest.getTimerCount()).toBe(0);
    const creationsAtClose = creations;
    await jest.advanceTimersByTimeAsync(10_000_000);
    expect(creations).toBe(creationsAtClose);
  } finally {
    ds.close();
    thenSpy.mockRestore();
  }
});

it('logs initializer success and goodbye outcomes', async () => {
  const logger = makeLogger();
  const payload = makePayload({ state: 'initialized' });
  const ds = createFDv2DataSource({
    initializerFactories: [
      {
        name: 'goodbye initializer',
        create: () => ({
          run: () => Promise.resolve(goodbye('reconnect', { fdv1Fallback: false })),
          close: jest.fn(),
        }),
      },
      {
        name: 'working initializer',
        create: () => ({
          run: () => Promise.resolve(changeSet(payload, { fdv1Fallback: false })),
          close: jest.fn(),
        }),
      },
    ],
    synchronizerSlots: [],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    logger,
  });

  await ds.start();

  expect(logger.warn).toHaveBeenCalledWith("Initializer 'goodbye initializer' ended with goodbye.");
  expect(logger.info).toHaveBeenCalledWith("Initializer 'working initializer' succeeded.");
  ds.close();
});

it('logs synchronizer start and status transitions with the source name', async () => {
  const logger = makeLogger();
  const sync = makeMockSynchronizer([
    changeSet(makePayload({ state: 'selector' }), { fdv1Fallback: false }),
  ]);
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [createSynchronizerSlot({ name: 'primary', create: () => sync })],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    logger,
  });

  await ds.start();

  expect(logger.info).toHaveBeenCalledWith("Synchronizer 'primary' is starting.");
  expect(logger.info).toHaveBeenCalledWith("Synchronizer 'primary' reported status: VALID.");
  ds.close();
});

it('logs the synchronizer name and message when a read rejects', async () => {
  const logger = makeLogger();
  const sync: internal.Synchronizer = {
    next: jest.fn().mockRejectedValue(new Error('read failed')),
    close: jest.fn(),
  };
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [createSynchronizerSlot({ name: 'streaming', create: () => sync })],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    logger,
    random: () => 0,
  });

  try {
    const start = ds.start();
    start.catch(() => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(logger.error).toHaveBeenCalledWith("Synchronizer 'streaming' read failed: read failed");
  } finally {
    ds.close();
  }
});

it('preserves SDK error kind and status when a synchronizer read rejects', async () => {
  const statusManager = makeStatusManager();
  const sync: internal.Synchronizer = {
    next: jest
      .fn()
      .mockRejectedValue(new LDPollingError(DataSourceErrorKind.ErrorResponse, 'denied', 401)),
    close: jest.fn(),
  };
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [createSynchronizerSlot({ name: 'polling', create: () => sync })],
    dataCallback: jest.fn(),
    statusManager,
    selectorGetter: noSelector,
    random: () => 0,
  });

  try {
    const start = ds.start();
    start.catch(() => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(statusManager.reportError).toHaveBeenCalledWith(
      DataSourceErrorKind.ErrorResponse,
      'denied',
      401,
      true,
    );
  } finally {
    ds.close();
  }
});

it('logs the active synchronizer name and message when dataCallback throws', async () => {
  const logger = makeLogger();
  const sync = makeMockSynchronizer([
    changeSet(makePayload({ state: 'selector' }), { fdv1Fallback: false }),
  ]);
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [createSynchronizerSlot({ name: 'primary', create: () => sync })],
    dataCallback: () => {
      throw new Error('callback boom');
    },
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    logger,
  });

  await expect(ds.start()).rejects.toThrow('callback boom');
  expect(logger.error).toHaveBeenCalledWith("Error running synchronizer 'primary': callback boom");
  ds.close();
});

it('does not busy-loop on an expired recovery deadline when no preferred source is eligible', async () => {
  let pending: ((result: FDv2SourceResult) => void) | undefined;
  const factory = jest.fn(
    () =>
      ({
        next: jest
          .fn()
          .mockResolvedValueOnce(valid())
          .mockReturnValue(
            new Promise<FDv2SourceResult>((resolve) => {
              pending = resolve;
            }),
          ),
        close() {
          pending?.(valid());
        },
      }) as any,
  );
  const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [createSynchronizerSlot({ create: factory })],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    recoveryTimeoutMs: 100,
  });

  const start = ds.start();
  start.catch(() => {});
  await jest.advanceTimersByTimeAsync(0);
  const callsBefore = setTimeoutSpy.mock.calls.length;
  // Advance well past the deadline; a busy-looping orchestrator would create
  // an unbounded number of delay timers in this window.
  await jest.advanceTimersByTimeAsync(300);
  expect(setTimeoutSpy.mock.calls.length - callsBefore).toBeLessThanOrEqual(2);
  ds.close();
  setTimeoutSpy.mockRestore();
});

it('does not busy-loop on an expired fallback deadline when no other source is eligible', async () => {
  let pending: ((result: FDv2SourceResult) => void) | undefined;
  const factory = jest.fn(
    () =>
      ({
        next: jest
          .fn()
          .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
          .mockReturnValue(
            new Promise<FDv2SourceResult>((resolve) => {
              pending = resolve;
            }),
          ),
        close() {
          pending?.(valid());
        },
      }) as any,
  );
  const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [createSynchronizerSlot({ create: factory })],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    fallbackTimeoutMs: 10,
  });

  const start = ds.start();
  start.catch(() => {});
  await jest.advanceTimersByTimeAsync(0);
  const callsBefore = setTimeoutSpy.mock.calls.length;
  await jest.advanceTimersByTimeAsync(30);
  expect(setTimeoutSpy.mock.calls.length - callsBefore).toBeLessThanOrEqual(2);
  expect(factory).toHaveBeenCalledTimes(1);
  ds.close();
  setTimeoutSpy.mockRestore();
});

it('does not busy-loop on heuristic deadlines while a directed recovery is pending', async () => {
  const fdv2Factory = jest.fn(() =>
    makeMockSynchronizer([
      changeSet(makePayload(), { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 }),
    ]),
  );
  let pending: ((result: FDv2SourceResult) => void) | undefined;
  const fdv1Factory = jest.fn(
    () =>
      ({
        next: jest
          .fn()
          .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
          .mockReturnValue(
            new Promise<FDv2SourceResult>((resolve) => {
              pending = resolve;
            }),
          ),
        close() {
          pending?.(valid());
        },
      }) as any,
  );
  const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      createSynchronizerSlot({ create: fdv2Factory }),
      createSynchronizerSlot({ create: fdv1Factory }, { isFDv1Fallback: true }),
    ],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    fallbackTimeoutMs: 10,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(0);
  const callsBefore = setTimeoutSpy.mock.calls.length;
  await jest.advanceTimersByTimeAsync(300);
  expect(setTimeoutSpy.mock.calls.length - callsBefore).toBeLessThanOrEqual(2);
  ds.close();
  setTimeoutSpy.mockRestore();
});
