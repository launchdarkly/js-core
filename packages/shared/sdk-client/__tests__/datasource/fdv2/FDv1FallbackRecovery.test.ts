import { internal, monotonicNow } from '@launchdarkly/js-sdk-common';

import { createDataSourceStatusManager } from '../../../src/datasource/DataSourceStatusManager';
import { createFDv1PollingSynchronizer } from '../../../src/datasource/fdv2/FDv1PollingSynchronizer';
import { createFDv2DataSource } from '../../../src/datasource/fdv2/FDv2DataSource';
import { Requestor } from '../../../src/datasource/Requestor';
import {
  makeCacheInitFactory,
  makeErrorInfo,
  makeLogger,
  makeMockInitializer,
  makeMockSynchronizer,
  makePayload,
  makeStatusManager,
  noSelector,
} from './orchestrationTestHelpers';
import { makeHeaders } from './testHelpers';

jest.mock('@launchdarkly/js-sdk-common', () => ({
  ...jest.requireActual('@launchdarkly/js-sdk-common'),
  monotonicNow: jest.fn(),
}));

const { interrupted, shutdown } = internal;
const { createSynchronizerSlot } = internal;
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

it('applies the directive payload and closes FDv1 before preferred FDv2 at the TTL', async () => {
  const dataCallback = jest.fn();
  const fdv2Payload = makePayload({ state: 'fdv2' });
  const fdv1Payload = makePayload({ state: 'fdv1' });
  const recoveredPayload = makePayload({ state: 'recovered' });
  let fdv2Creations = 0;
  const fdv2Factory = jest.fn(() => {
    fdv2Creations += 1;
    return makeMockSynchronizer([
      changeSet(fdv2Creations === 1 ? fdv2Payload : recoveredPayload, {
        fdv1Fallback: fdv2Creations === 1,
        ...(fdv2Creations === 1 && { fdv1FallbackTtlMs: 1000 }),
      }),
    ]);
  });
  const fdv1 = makeMockSynchronizer([changeSet(fdv1Payload, { fdv1Fallback: false })]);
  const fdv1Factory = jest.fn(() => fdv1);
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      createSynchronizerSlot({ create: fdv2Factory }),
      createSynchronizerSlot({ create: fdv1Factory }, { isFDv1Fallback: true }),
    ],
    dataCallback,
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    recoveryTimeoutMs: 5000,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(0);
  expect(dataCallback.mock.invocationCallOrder[0]).toBeLessThan(
    fdv1Factory.mock.invocationCallOrder[0],
  );
  const fdv1Close = jest.spyOn(fdv1, 'close');
  await jest.advanceTimersByTimeAsync(999);
  expect(fdv2Creations).toBe(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(fdv2Creations).toBe(2);
  expect(fdv1Close.mock.invocationCallOrder[0]).toBeLessThan(
    fdv2Factory.mock.invocationCallOrder[1],
  );
  expect(dataCallback).toHaveBeenCalledWith(recoveredPayload);
  ds.close();
});

it('uses the default TTL when the supplied TTL exceeds one hour', async () => {
  let fdv2Creations = 0;
  const fdv2Factory = jest.fn(() => {
    fdv2Creations += 1;
    return makeMockSynchronizer([
      changeSet(makePayload({ state: fdv2Creations === 1 ? 'initial' : 'recovered' }), {
        fdv1Fallback: fdv2Creations === 1,
        ...(fdv2Creations === 1 && {
          fdv1FallbackTtlMs: 2 * internal.DEFAULT_FDV1_FALLBACK_TTL_MS,
        }),
      }),
    ]);
  });
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      createSynchronizerSlot({ create: fdv2Factory }),
      createSynchronizerSlot({ create: () => makeMockSynchronizer([]) }, { isFDv1Fallback: true }),
    ],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    random: () => 0,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(internal.DEFAULT_FDV1_FALLBACK_TTL_MS - 1);
  expect(fdv2Creations).toBe(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(fdv2Creations).toBe(2);
  ds.close();
});

it('uses the jittered default when a directive omits the TTL', async () => {
  let creations = 0;
  const factory = jest.fn(() => {
    creations += 1;
    return makeMockSynchronizer([
      changeSet(makePayload(), {
        fdv1Fallback: creations === 1,
        ...(creations === 2 && { fdv1FallbackTtlMs: undefined }),
      }),
    ]);
  });
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      createSynchronizerSlot({ create: factory }),
      createSynchronizerSlot({ create: () => makeMockSynchronizer([]) }, { isFDv1Fallback: true }),
    ],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    random: () => 0.5,
  });

  await ds.start();
  const expected = internal.DEFAULT_FDV1_FALLBACK_TTL_MS * 0.75;
  await jest.advanceTimersByTimeAsync(expected - 1);
  expect(creations).toBe(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(creations).toBe(2);
  ds.close();
});

it('cancels a pending recovery when the data source closes', async () => {
  const fdv2Factory = jest.fn(() =>
    makeMockSynchronizer([
      changeSet(makePayload(), { fdv1Fallback: true, fdv1FallbackTtlMs: 10000 }),
    ]),
  );
  const fdv1Factory = jest.fn(() => makeMockSynchronizer([]));
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      createSynchronizerSlot({ create: fdv2Factory }),
      createSynchronizerSlot({ create: fdv1Factory }, { isFDv1Fallback: true }),
    ],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    recoveryTimeoutMs: 1,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(0);
  ds.close();
  await jest.advanceTimersByTimeAsync(10000);
  expect(fdv2Factory).toHaveBeenCalledTimes(1);
  expect(fdv1Factory).toHaveBeenCalledTimes(1);
});

it('restarts FDv2 without FDv1 and never emits CLOSED while recovery is pending', async () => {
  const emitter = { emit: jest.fn(), on: jest.fn(), off: jest.fn() } as any;
  const statusManager = createDataSourceStatusManager(emitter);
  let creations = 0;
  const factory = jest.fn(() => {
    creations += 1;
    return makeMockSynchronizer([
      changeSet(makePayload({ state: creations === 1 ? 'initial' : 'recovered' }), {
        fdv1Fallback: creations === 1,
        ...(creations === 1 && { fdv1FallbackTtlMs: 1000 }),
      }),
    ]);
  });
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [createSynchronizerSlot({ create: factory })],
    dataCallback: jest.fn(),
    statusManager,
    selectorGetter: noSelector,
    recoveryTimeoutMs: 1,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(0);
  expect(statusManager.status.state).toBe('INTERRUPTED');
  const states = emitter.emit.mock.calls
    .filter((call: any[]) => call[0] === 'dataSourceStatus')
    .map((call: any[]) => call[1].state);
  expect(states).toEqual(['INITIALIZING', 'VALID', 'INTERRUPTED']);
  await jest.advanceTimersByTimeAsync(999);
  expect(creations).toBe(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(creations).toBe(2);
  ds.close();
});

it('reruns an initializer-only FDv2 configuration at the TTL', async () => {
  let creations = 0;
  const initializerFactory = {
    name: 'polling initializer',
    create: jest.fn(() => {
      creations += 1;
      return makeMockInitializer(
        changeSet(makePayload({ state: creations === 1 ? 'initial' : 'recovered' }), {
          fdv1Fallback: creations === 1,
          ...(creations === 1 && { fdv1FallbackTtlMs: 1000 }),
        }),
      );
    }),
  };
  const dataCallback = jest.fn();
  const ds = createFDv2DataSource({
    initializerFactories: [initializerFactory],
    synchronizerSlots: [],
    dataCallback,
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    recoveryTimeoutMs: 1,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(999);
  expect(creations).toBe(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(creations).toBe(2);
  expect(dataCallback).toHaveBeenCalledWith(makePayload({ state: 'recovered' }));
  ds.close();
});

it('reruns initializers at the TTL when only an FDv1 synchronizer slot is configured', async () => {
  let creations = 0;
  const initializerFactory = {
    name: 'polling initializer',
    create: jest.fn(() => {
      creations += 1;
      return makeMockInitializer(
        changeSet(makePayload({ state: creations === 1 ? 'initial' : 'recovered' }), {
          fdv1Fallback: creations === 1,
          ...(creations === 1 && { fdv1FallbackTtlMs: 1000 }),
        }),
      );
    }),
  };
  const fdv1Factory = jest.fn(() => makeMockSynchronizer([]));
  const dataCallback = jest.fn();
  const ds = createFDv2DataSource({
    initializerFactories: [initializerFactory],
    synchronizerSlots: [createSynchronizerSlot({ create: fdv1Factory }, { isFDv1Fallback: true })],
    dataCallback,
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    recoveryTimeoutMs: 1,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(0);
  expect(fdv1Factory).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(999);
  expect(creations).toBe(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(creations).toBe(2);
  expect(dataCallback).toHaveBeenCalledWith(makePayload({ state: 'recovered' }));
  ds.close();
});

it('re-engages FDv1 and schedules another recovery when the recovery rerun fails', async () => {
  let creations = 0;
  const initializerFactory = {
    name: 'polling initializer',
    create: jest.fn(() => {
      creations += 1;
      return makeMockInitializer(
        creations === 1
          ? changeSet(makePayload({ state: 'initial' }), {
              fdv1Fallback: true,
              fdv1FallbackTtlMs: 1000,
            })
          : interrupted(makeErrorInfo(), { fdv1Fallback: false }),
      );
    }),
  };
  const fdv1Factory = jest.fn(() => makeMockSynchronizer([]));
  const ds = createFDv2DataSource({
    initializerFactories: [initializerFactory],
    synchronizerSlots: [createSynchronizerSlot({ create: fdv1Factory }, { isFDv1Fallback: true })],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    recoveryTimeoutMs: 1,
    random: () => 0,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(0);
  expect(fdv1Factory).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1000);
  await jest.advanceTimersByTimeAsync(0);
  expect(creations).toBe(2);
  expect(fdv1Factory).toHaveBeenCalledTimes(2);
  ds.close();
});

it('reschedules recovery when an initializer-only recovery rerun fails', async () => {
  let creations = 0;
  const initializerFactory = {
    name: 'polling initializer',
    create: jest.fn(() => {
      creations += 1;
      if (creations === 1) {
        return makeMockInitializer(
          changeSet(makePayload({ state: 'initial' }), {
            fdv1Fallback: true,
            fdv1FallbackTtlMs: 1000,
          }),
        );
      }
      if (creations === 2) {
        return makeMockInitializer(interrupted(makeErrorInfo(), { fdv1Fallback: false }));
      }
      return makeMockInitializer(
        changeSet(makePayload({ state: 'recovered' }), { fdv1Fallback: false }),
      );
    }),
  };
  const dataCallback = jest.fn();
  const ds = createFDv2DataSource({
    initializerFactories: [initializerFactory],
    synchronizerSlots: [],
    dataCallback,
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    recoveryTimeoutMs: 1,
    random: () => 0,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(1000);
  await jest.advanceTimersByTimeAsync(0);
  expect(creations).toBe(2);
  await jest.advanceTimersByTimeAsync(3600000);
  expect(creations).toBe(3);
  expect(dataCallback).toHaveBeenCalledWith(makePayload({ state: 'recovered' }));
  ds.close();
});

it('does not treat a cache hit as a successful recovery when the network fails', async () => {
  const cacheInitializer = makeCacheInitFactory({
    run: () => Promise.resolve(changeSet(makePayload({ state: '' }), { fdv1Fallback: false })),
    close: jest.fn(),
  });
  let networkCreations = 0;
  const networkFactory = {
    name: 'polling initializer',
    create: jest.fn(() => {
      networkCreations += 1;
      if (networkCreations === 1) {
        return {
          run: () =>
            Promise.resolve(
              changeSet(makePayload({ state: 'initial' }), {
                fdv1Fallback: true,
                fdv1FallbackTtlMs: 1000,
              }),
            ),
          close: jest.fn(),
        };
      }
      if (networkCreations === 2) {
        return {
          run: () => Promise.resolve(interrupted(makeErrorInfo(), { fdv1Fallback: false })),
          close: jest.fn(),
        };
      }
      return {
        run: () =>
          Promise.resolve(changeSet(makePayload({ state: 'recovered' }), { fdv1Fallback: false })),
        close: jest.fn(),
      };
    }),
  };
  const fdv1Factory = jest.fn(() => makeMockSynchronizer([]));
  const dataCallback = jest.fn();
  const ds = createFDv2DataSource({
    initializerFactories: [cacheInitializer, networkFactory],
    synchronizerSlots: [createSynchronizerSlot({ create: fdv1Factory }, { isFDv1Fallback: true })],
    dataCallback,
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    recoveryTimeoutMs: 1,
    random: () => 0,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(1000);
  await jest.advanceTimersByTimeAsync(0);
  expect(networkCreations).toBe(2);
  expect(fdv1Factory).toHaveBeenCalledTimes(2);

  await jest.advanceTimersByTimeAsync(3600000);
  expect(networkCreations).toBe(3);
  expect(fdv1Factory).toHaveBeenCalledTimes(2);
  expect(dataCallback).toHaveBeenCalledWith(makePayload({ state: 'recovered' }));
  ds.close();
});

it('treats a network none confirmation as successful recovery with a retained basis', async () => {
  let creations = 0;
  const nonePayload = makePayload({ type: 'none' });
  const initializerFactory = {
    name: 'polling initializer',
    create: jest.fn(() => {
      creations += 1;
      if (creations === 1) {
        return makeMockInitializer(
          changeSet(makePayload({ state: 'initial' }), {
            fdv1Fallback: true,
            fdv1FallbackTtlMs: 1000,
          }),
        );
      }
      return makeMockInitializer(changeSet(nonePayload, { fdv1Fallback: false }));
    }),
  };
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const ds = createFDv2DataSource({
    initializerFactories: [initializerFactory],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: () => 'retained',
    recoveryTimeoutMs: 1,
    random: () => 0,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(1000);
  await jest.advanceTimersByTimeAsync(0);
  expect(creations).toBe(2);
  expect(dataCallback).toHaveBeenLastCalledWith(nonePayload);
  expect(statusManager.requestStateUpdate).toHaveBeenLastCalledWith('VALID');

  await jest.advanceTimersByTimeAsync(3600000);
  expect(creations).toBe(2);
  ds.close();
});

it('does not treat a cache miss as a recovery confirmation', async () => {
  let cacheCreations = 0;
  const cacheInitializer = makeCacheInitFactory({
    run: () => {
      cacheCreations += 1;
      return Promise.resolve(changeSet(makePayload({ type: 'none' }), { fdv1Fallback: false }));
    },
    close: jest.fn(),
  });
  let networkCreations = 0;
  const networkFactory = {
    name: 'polling initializer',
    create: jest.fn(() => {
      networkCreations += 1;
      if (networkCreations === 1) {
        return {
          run: () =>
            Promise.resolve(
              changeSet(makePayload({ state: 'initial' }), {
                fdv1Fallback: true,
                fdv1FallbackTtlMs: 1000,
              }),
            ),
          close: jest.fn(),
        };
      }
      return {
        run: () =>
          Promise.resolve(changeSet(makePayload({ type: 'none' }), { fdv1Fallback: false })),
        close: jest.fn(),
      };
    }),
  };
  const dataCallback = jest.fn();
  const ds = createFDv2DataSource({
    initializerFactories: [cacheInitializer, networkFactory],
    synchronizerSlots: [],
    dataCallback,
    statusManager: makeStatusManager(),
    selectorGetter: () => 'retained',
    recoveryTimeoutMs: 1,
    random: () => 0,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(1000);
  await jest.advanceTimersByTimeAsync(0);
  expect(cacheCreations).toBe(2);
  expect(networkCreations).toBe(2);
  expect(dataCallback).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'none' }));
  ds.close();
});

it('does not treat a none response without a retained basis as recovery confirmation', async () => {
  let creations = 0;
  const initializerFactory = {
    name: 'polling initializer',
    create: jest.fn(() => {
      creations += 1;
      if (creations === 1) {
        return makeMockInitializer(
          changeSet(makePayload({ state: 'initial' }), {
            fdv1Fallback: true,
            fdv1FallbackTtlMs: 1000,
          }),
        );
      }
      if (creations === 2) {
        return makeMockInitializer(
          changeSet(makePayload({ type: 'none' }), { fdv1Fallback: false }),
        );
      }
      return makeMockInitializer(
        changeSet(makePayload({ state: 'recovered' }), { fdv1Fallback: false }),
      );
    }),
  };
  const dataCallback = jest.fn();
  const ds = createFDv2DataSource({
    initializerFactories: [initializerFactory],
    synchronizerSlots: [],
    dataCallback,
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    recoveryTimeoutMs: 1,
    random: () => 0,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(1000);
  await jest.advanceTimersByTimeAsync(0);
  expect(creations).toBe(2);

  await jest.advanceTimersByTimeAsync(3600000);
  expect(creations).toBe(3);
  expect(dataCallback).toHaveBeenLastCalledWith(makePayload({ state: 'recovered' }));
  ds.close();
});

it('does not treat an empty selector as a retained basis for recovery confirmation', async () => {
  let creations = 0;
  const initializerFactory = {
    name: 'polling initializer',
    create: jest.fn(() => {
      creations += 1;
      if (creations === 1) {
        return makeMockInitializer(
          changeSet(makePayload({ state: 'initial' }), {
            fdv1Fallback: true,
            fdv1FallbackTtlMs: 1000,
          }),
        );
      }
      if (creations === 2) {
        return makeMockInitializer(
          changeSet(makePayload({ type: 'none' }), { fdv1Fallback: false }),
        );
      }
      return makeMockInitializer(
        changeSet(makePayload({ state: 'recovered' }), { fdv1Fallback: false }),
      );
    }),
  };
  const dataCallback = jest.fn();
  const ds = createFDv2DataSource({
    initializerFactories: [initializerFactory],
    synchronizerSlots: [],
    dataCallback,
    statusManager: makeStatusManager(),
    selectorGetter: () => '',
    recoveryTimeoutMs: 1,
    random: () => 0,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(1000);
  await jest.advanceTimersByTimeAsync(0);
  expect(creations).toBe(2);

  await jest.advanceTimersByTimeAsync(3600000);
  expect(creations).toBe(3);
  expect(dataCallback).toHaveBeenLastCalledWith(makePayload({ state: 'recovered' }));
  ds.close();
});

it('replaces the pending recovery TTL when a real FDv1 poll carries a directive', async () => {
  // A repeated directive replaces the original TTL without restarting FDv1.
  // The successful poll result carries the header to the orchestrator.
  const fdv1Requestor: Requestor = {
    requestPayload: jest.fn(),
    requestPayloadWithHeaders: jest.fn().mockResolvedValue({
      body: JSON.stringify({ flag: { version: 1, value: true } }),
      headers: makeHeaders({ 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '5' }),
    }),
  };
  let fdv2Creations = 0;
  const fdv2Factory = jest.fn(() => {
    fdv2Creations += 1;
    return makeMockSynchronizer([
      changeSet(makePayload(), { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 }),
    ]);
  });
  const fdv1Factory = jest.fn(() =>
    createFDv1PollingSynchronizer(fdv1Requestor, 60000, makeLogger()),
  );
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      createSynchronizerSlot({ create: fdv2Factory }),
      createSynchronizerSlot({ create: fdv1Factory }, { isFDv1Fallback: true }),
    ],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    recoveryTimeoutMs: 1,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(999);
  expect(fdv2Creations).toBe(1);
  expect(fdv1Factory).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(4000);
  // The poll's 5s directive replaced the original 1s TTL.
  expect(fdv2Creations).toBe(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(fdv2Creations).toBe(2);
  ds.close();
});

it('re-engages FDv1 with the new TTL when recovery observes a directive', async () => {
  let fdv2Creations = 0;
  const fdv2Factory = jest.fn(() => {
    fdv2Creations += 1;
    const ttl = fdv2Creations === 1 ? 1000 : 2000;
    return makeMockSynchronizer([
      changeSet(makePayload({ state: `fdv2-${fdv2Creations}` }), {
        fdv1Fallback: fdv2Creations < 3,
        ...(fdv2Creations < 3 && { fdv1FallbackTtlMs: ttl }),
      }),
    ]);
  });
  const fdv1Factory = jest.fn(() => makeMockSynchronizer([]));
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      createSynchronizerSlot({ create: fdv2Factory }),
      createSynchronizerSlot({ create: fdv1Factory }, { isFDv1Fallback: true }),
    ],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    recoveryTimeoutMs: 1,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(1000);
  expect(fdv2Creations).toBe(2);
  expect(fdv1Factory).toHaveBeenCalledTimes(2);
  await jest.advanceTimersByTimeAsync(1999);
  expect(fdv2Creations).toBe(2);
  await jest.advanceTimersByTimeAsync(1);
  expect(fdv2Creations).toBe(3);
  ds.close();
});

it('restarts FDv2 at the TTL when a normal failure carries the directive', async () => {
  // A normal failure with a directive must reach the orchestrator as an
  // interruption, not a terminal error. The slot must not be parked past the
  // TTL the directive supplied.
  let creations = 0;
  const factory = jest.fn(() => {
    creations += 1;
    return creations === 1
      ? makeMockSynchronizer([
          changeSet(makePayload({ state: 'initial' }), { fdv1Fallback: false }),
          interrupted(makeErrorInfo(), { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 }, 'normal'),
        ])
      : makeMockSynchronizer([
          changeSet(makePayload({ state: 'recovered' }), { fdv1Fallback: false }),
        ]);
  });
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [createSynchronizerSlot({ create: factory })],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    recoveryTimeoutMs: 1,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(999);
  expect(creations).toBe(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(creations).toBe(2);
  ds.close();
});

it('keeps an unexpectedly failed FDv2 source parked after the fallback TTL', async () => {
  let now = 0;
  mockMonotonicNow.mockImplementation(() => now);
  let creations = 0;
  const factory = jest.fn(() => {
    creations += 1;
    return creations === 1
      ? makeMockSynchronizer([
          shutdown(makeErrorInfo(), { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 }, 'unexpected'),
        ])
      : makeMockSynchronizer([
          changeSet(makePayload({ state: 'recovered' }), { fdv1Fallback: false }),
        ]);
  });
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [createSynchronizerSlot({ create: factory })],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    recoveryTimeoutMs: 1,
    random: () => 0,
  });

  const start = ds.start();
  start.catch(() => {});
  await jest.advanceTimersByTimeAsync(0);
  now = 1000;
  await jest.advanceTimersByTimeAsync(1000);
  expect(creations).toBe(1);
  now = 300000;
  await jest.advanceTimersByTimeAsync(299000);
  expect(creations).toBe(2);
  ds.close();
});

it('restarts parked FDv1 at its unpark time without starting FDv2 early', async () => {
  let now = 0;
  mockMonotonicNow.mockImplementation(() => now);
  let fdv2Creations = 0;
  const fdv2Factory = jest.fn(() => {
    fdv2Creations += 1;
    return makeMockSynchronizer([
      changeSet(makePayload(), { fdv1Fallback: true, fdv1FallbackTtlMs: 3600000 }),
    ]);
  });
  let fdv1Creations = 0;
  const fdv1Factory = jest.fn(() => {
    fdv1Creations += 1;
    return fdv1Creations === 1
      ? makeMockSynchronizer([shutdown(makeErrorInfo(), { fdv1Fallback: false }, 'unexpected')])
      : makeMockSynchronizer([]);
  });
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      createSynchronizerSlot({ create: fdv2Factory }),
      createSynchronizerSlot({ create: fdv1Factory }, { isFDv1Fallback: true }),
    ],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    random: () => 0,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(0);
  expect(fdv1Creations).toBe(1);
  now = 299999;
  await jest.advanceTimersByTimeAsync(299999);
  expect(fdv1Creations).toBe(1);
  expect(fdv2Creations).toBe(1);
  now = 300000;
  await jest.advanceTimersByTimeAsync(1);
  expect(fdv1Creations).toBe(2);
  expect(fdv2Creations).toBe(1);
  ds.close();
});

it('restarts FDv2 at a 100ms directed TTL after an FDv1 unexpected failure without failover delay', async () => {
  let fdv2Creations = 0;
  const fdv2Factory = jest.fn(() => {
    fdv2Creations += 1;
    return fdv2Creations === 1
      ? makeMockSynchronizer([
          changeSet(makePayload({ state: 'initial' }), {
            fdv1Fallback: true,
            fdv1FallbackTtlMs: 1000,
          }),
        ])
      : makeMockSynchronizer([
          changeSet(makePayload({ state: 'recovered' }), { fdv1Fallback: false }),
        ]);
  });
  const fdv1Factory = jest.fn(() =>
    makeMockSynchronizer([
      shutdown(makeErrorInfo(), { fdv1Fallback: true, fdv1FallbackTtlMs: 100 }, 'unexpected'),
    ]),
  );
  const logger = makeLogger();
  const dataCallback = jest.fn();
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      createSynchronizerSlot({ create: fdv2Factory }),
      createSynchronizerSlot({ create: fdv1Factory }, { isFDv1Fallback: true }),
    ],
    dataCallback,
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    logger,
    recoveryTimeoutMs: 1,
    random: () => 0,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(0);
  expect(fdv1Factory).toHaveBeenCalledTimes(1);
  expect(logger.info).toHaveBeenCalledWith('Falling back to FDv1 fallback synchronizer.');
  expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('FDv2 retry scheduled'));

  await jest.advanceTimersByTimeAsync(99);
  expect(fdv2Creations).toBe(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(fdv2Creations).toBe(2);
  expect(dataCallback).toHaveBeenCalledWith(makePayload({ state: 'recovered' }));
  expect(logger.info).toHaveBeenCalledWith('Fallback TTL elapsed, restarting FDv2 data sources.');
  ds.close();
});

it('does not apply heuristic fallback while directed fallback is engaged', async () => {
  let fdv2Creations = 0;
  const fdv2Factory = jest.fn(() => {
    fdv2Creations += 1;
    return makeMockSynchronizer([
      changeSet(makePayload(), { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 }),
    ]);
  });
  const fdv1Factory = jest.fn(() =>
    makeMockSynchronizer([interrupted(makeErrorInfo(), { fdv1Fallback: false })]),
  );
  const secondFdv1Factory = jest.fn(() => makeMockSynchronizer([]));
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      createSynchronizerSlot({ create: fdv2Factory }),
      createSynchronizerSlot({ create: fdv1Factory }, { isFDv1Fallback: true }),
      createSynchronizerSlot({ create: secondFdv1Factory }, { isFDv1Fallback: true }),
    ],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    recoveryTimeoutMs: 1,
    fallbackTimeoutMs: 10,
  });

  await ds.start();
  await jest.advanceTimersByTimeAsync(999);
  expect(fdv2Creations).toBe(1);
  expect(secondFdv1Factory).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(fdv2Creations).toBe(2);
  ds.close();
});
