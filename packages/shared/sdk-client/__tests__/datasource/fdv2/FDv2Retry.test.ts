import { internal, monotonicNow } from '@launchdarkly/js-sdk-common';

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

const { interrupted, shutdown, valid } = internal;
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

it('parks an unexpected source and starts the next source after failover', async () => {
  const first = makeMockSynchronizer([
    interrupted(makeErrorInfo(), { fdv1Fallback: false }, 'unexpected'),
  ]);
  const payload = makePayload({ state: 'recovered' });
  const secondFactory = jest.fn(() =>
    makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]),
  );
  const slots = [
    createSynchronizerSlot({ name: 'first', create: () => first }),
    createSynchronizerSlot({ name: 'second', create: secondFactory }),
  ];
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    random: () => 0.5,
  });

  mockMonotonicNow.mockReturnValue(0);
  const start = ds.start();
  start.catch(() => {});
  await jest.advanceTimersByTimeAsync(749);
  expect(secondFactory).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  await expect(start).resolves.toBeUndefined();
  expect(slots[0]).toMatchObject({ parkCount: 1, parkedUntil: 225000 });
  ds.close();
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
  start.catch(() => {});
  await jest.advanceTimersByTimeAsync(1000);
  await expect(start).rejects.toThrow('All data sources exhausted');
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

it('does not recover a fallback before the recovery timeout', async () => {
  let primaryCreations = 0;
  let primaryPending: ((result: FDv2SourceResult) => void) | undefined;
  const primaryFactory = () => {
    primaryCreations += 1;
    if (primaryCreations > 1) {
      return makeMockSynchronizer([changeSet(makePayload(), { fdv1Fallback: false })]);
    }
    return {
      next: jest
        .fn()
        .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
        .mockReturnValue(
          new Promise((resolve) => {
            primaryPending = resolve;
          }),
        ),
      close() {
        primaryPending?.(valid());
      },
    } as any;
  };
  const fallback = makeMockSynchronizer([]);
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      createSynchronizerSlot({ create: primaryFactory }),
      createSynchronizerSlot({ create: () => fallback }),
    ],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    fallbackTimeoutMs: 10,
    recoveryTimeoutMs: 30000,
  });

  const start = ds.start();
  start.catch(() => {});
  await jest.advanceTimersByTimeAsync(10000);
  expect(primaryCreations).toBe(1);
  await jest.advanceTimersByTimeAsync(20000);
  expect(primaryCreations).toBe(1);
  await jest.advanceTimersByTimeAsync(10000);
  expect(primaryCreations).toBe(2);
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

it('warns when no sources are configured', async () => {
  const logger = makeLogger();
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    logger,
  });

  await ds.start();
  expect(logger.warn).toHaveBeenCalledWith(
    expect.stringContaining('no initializers or synchronizers'),
  );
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

it('keeps an interrupted source running when no other source is eligible', async () => {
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
  await jest.advanceTimersByTimeAsync(100);
  expect(factory).toHaveBeenCalledTimes(1);
  ds.close();
});
