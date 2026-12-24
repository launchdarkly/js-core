import { internal, type ChangeSetResult } from '@launchdarkly/js-sdk-common';

import { createDataSourceStatusManager } from '../../../src/datasource/DataSourceStatusManager';
import { createFDv2DataSource } from '../../../src/datasource/fdv2/FDv2DataSource';
import LDEmitter from '../../../src/LDEmitter';
import {
  makeCacheInitFactory,
  makeErrorInfo,
  makeInitFactory,
  makeLogger,
  makeMockInitializer,
  makeMockSynchronizer,
  makePayload,
  makeStatusManager,
  noSelector,
} from './orchestrationTestHelpers';

const { goodbye, interrupted, shutdown, valid } = internal;
type FDv2SourceResult = internal.FDv2SourceResult;
type Initializer = internal.Initializer;
type Synchronizer = internal.Synchronizer;

function changeSet(
  payload: internal.Payload,
  fallback: internal.FallbackDirective,
): ChangeSetResult {
  return internal.changeSet(payload, undefined, fallback);
}

// -- initialization phase --

it('resolves start() when initializer returns changeSet with selector', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'my-selector' });

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeInitFactory(makeMockInitializer(changeSet(payload, { fdv1Fallback: false }))),
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(dataCallback).toHaveBeenCalledWith(payload);
  expect(statusManager.requestStateUpdate).toHaveBeenCalledWith('INITIALIZING');
  expect(statusManager.requestStateUpdate).toHaveBeenCalledWith('VALID');
  ds.close();
});

it('continues to next initializer when changeSet has no selector', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payloadNoSelector = makePayload({ state: '' });
  const payloadWithSelector = makePayload({ state: 'good-selector' });

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeInitFactory(makeMockInitializer(changeSet(payloadNoSelector, { fdv1Fallback: false }))),
      makeInitFactory(makeMockInitializer(changeSet(payloadWithSelector, { fdv1Fallback: false }))),
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(dataCallback).toHaveBeenCalledTimes(2);
  ds.close();
});

it('resolves start() when all initializers exhausted but data was received', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payloadNoSelector = makePayload({ state: '' });

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeInitFactory(makeMockInitializer(changeSet(payloadNoSelector, { fdv1Fallback: false }))),
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(dataCallback).toHaveBeenCalledTimes(1);
  expect(statusManager.requestStateUpdate).toHaveBeenCalledWith('VALID');
  ds.close();
});

it('skips transfer-none initializer results without calling dataCallback', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const nonePayload = makePayload({ type: 'none' });
  const fullPayload = makePayload({ state: 'selector' });

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeInitFactory(makeMockInitializer(changeSet(nonePayload, { fdv1Fallback: false }))),
      makeInitFactory(makeMockInitializer(changeSet(fullPayload, { fdv1Fallback: false }))),
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(dataCallback).toHaveBeenCalledTimes(1);
  expect(dataCallback).toHaveBeenCalledWith(fullPayload);
  ds.close();
});

it('does not mark data received for transfer-none initializer results', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const nonePayload = makePayload({ type: 'none' });

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeInitFactory(makeMockInitializer(changeSet(nonePayload, { fdv1Fallback: false }))),
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await expect(ds.start()).rejects.toThrow('All data sources exhausted');
  expect(dataCallback).not.toHaveBeenCalled();
  ds.close();
});

it('resolves start() when only initializer is a cache initializer that returns transfer-none', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const nonePayload = makePayload({ type: 'none' });

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeCacheInitFactory(makeMockInitializer(changeSet(nonePayload, { fdv1Fallback: false }))),
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(statusManager.requestStateUpdate).toHaveBeenCalledWith('VALID');
  expect(dataCallback).not.toHaveBeenCalled();
  ds.close();
});

it('does not overwrite an error status when a later initializer fails after data was received', async () => {
  // Scenario: initializer 1 delivers a payload without a selector (data
  // received, status VALID). Initializer 2 errors, which reports an error
  // status. When the chain exhausts with dataReceived=true, the orchestrator
  // must NOT re-assert VALID, because doing so would silently overwrite the
  // error status from the failed initializer.
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const logger = makeLogger();
  const payloadNoSelector = makePayload({ state: '' });

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeInitFactory(makeMockInitializer(changeSet(payloadNoSelector, { fdv1Fallback: false }))),
      makeInitFactory(makeMockInitializer(interrupted(makeErrorInfo(), { fdv1Fallback: false }))),
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
    logger,
  });

  await ds.start();

  expect(dataCallback).toHaveBeenCalledWith(payloadNoSelector);
  expect(statusManager.reportError).toHaveBeenCalled();
  // Exactly one VALID request: from applyChangeSet on the first initializer.
  // No second VALID from the exhaustion branch.
  const validCalls = statusManager.requestStateUpdate.mock.calls.filter(
    (args) => args[0] === 'VALID',
  );
  expect(validCalls).toHaveLength(1);
  ds.close();
});

it('rejects start() when close() is called before cache-only initialization runs', async () => {
  // Race: close() happens before the runInitializers microtask starts.
  // The cache-only success path must not fire a spurious VALID or resolve
  // the start() promise; it must reject with "closed before initialization".
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const nonePayload = makePayload({ type: 'none' });

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeCacheInitFactory(makeMockInitializer(changeSet(nonePayload, { fdv1Fallback: false }))),
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  const startPromise = ds.start().catch((e) => e);
  ds.close();
  const error = await startPromise;

  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain('closed before initialization');
  expect(statusManager.requestStateUpdate).not.toHaveBeenCalledWith('VALID');
});

it('does not overwrite error status when a cache-only initializer reports interrupted', async () => {
  // Latent guard: even though the default CacheInitializer never emits
  // interrupted/shutdown, a custom cache-marked factory could.
  // The cache-only exhaustion branch must not overwrite the reported
  // error status with VALID.
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const logger = makeLogger();

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeCacheInitFactory(
        makeMockInitializer(interrupted(makeErrorInfo(), { fdv1Fallback: false })),
      ),
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
    logger,
  });

  // Initialization still completes (cache-only mode is always ready) but
  // without overriding the reported error status.
  await ds.start();

  expect(statusManager.reportError).toHaveBeenCalled();
  expect(statusManager.requestStateUpdate).not.toHaveBeenCalledWith('VALID');
  ds.close();
});

it('rejects when a cache initializer is followed by a non-cache initializer and neither delivers data', async () => {
  // Cache initializer misses (transfer-none) and a non-cache initializer
  // also returns transfer-none. Because the chain includes a non-cache
  // initializer, cacheOnlyDataSystem is false and the exhaustion branch
  // must NOT complete initialization successfully.
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const nonePayload = makePayload({ type: 'none' });

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeCacheInitFactory(makeMockInitializer(changeSet(nonePayload, { fdv1Fallback: false }))),
      makeInitFactory(makeMockInitializer(changeSet(nonePayload, { fdv1Fallback: false }))),
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await expect(ds.start()).rejects.toThrow('All data sources exhausted');
  expect(dataCallback).not.toHaveBeenCalled();
  ds.close();
});

it('keeps initialization pending when a cache initializer returns transfer-none and synchronizers are parked', async () => {
  jest.useFakeTimers();
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const nonePayload = makePayload({ type: 'none' });

  // A synchronizer that produces an unexpected failure immediately. It parks
  // with a bounded retry, so initialization stays pending without data.
  const sync = makeMockSynchronizer([
    shutdown(makeErrorInfo(), { fdv1Fallback: false }, 'unexpected'),
  ]);
  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => sync }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeCacheInitFactory(makeMockInitializer(changeSet(nonePayload, { fdv1Fallback: false }))),
    ],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
    random: () => 0,
  });

  try {
    const start = ds.start();
    const settled = jest.fn();
    start.then(settled, settled);
    await jest.advanceTimersByTimeAsync(1000);
    expect(settled).not.toHaveBeenCalled();
  } finally {
    ds.close();
    jest.useRealTimers();
  }
});

it('reports a closed status when one-shot initializers fail with shutdown', async () => {
  const dataCallback = jest.fn();
  const statusManager = createDataSourceStatusManager(new LDEmitter());
  const failedShutdown = () =>
    makeInitFactory(
      makeMockInitializer(shutdown(makeErrorInfo(), { fdv1Fallback: false }, 'unexpected')),
    );

  const ds = createFDv2DataSource({
    initializerFactories: [failedShutdown(), failedShutdown()],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await expect(ds.start()).rejects.toThrow('All data sources exhausted');
  expect(statusManager.status.state).toBe('CLOSED');
  ds.close();
});

it('continues past initializer errors', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const logger = makeLogger();
  const payload = makePayload({ state: 'selector' });

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeInitFactory(makeMockInitializer(interrupted(makeErrorInfo(), { fdv1Fallback: false }))),
      makeInitFactory(makeMockInitializer(changeSet(payload, { fdv1Fallback: false }))),
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
    logger,
  });

  await ds.start();

  expect(logger.warn).toHaveBeenCalled();
  expect(statusManager.reportError).toHaveBeenCalled();
  expect(dataCallback).toHaveBeenCalledWith(payload);
  ds.close();
});

it('continues past unexpected shutdowns in initializers', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'selector' });

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeInitFactory(
        makeMockInitializer(shutdown(makeErrorInfo(), { fdv1Fallback: false }, 'unexpected')),
      ),
      makeInitFactory(makeMockInitializer(changeSet(payload, { fdv1Fallback: false }))),
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();
  expect(dataCallback).toHaveBeenCalledWith(payload);
  ds.close();
});

it('skips to synchronizers when no initializers are configured', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'selector' });

  const sync = makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]);
  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => sync }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(dataCallback).toHaveBeenCalledWith(payload);
  ds.close();
});

// -- synchronization phase --

it('delivers changeSet from synchronizer to callback', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'sync-selector' });

  const sync = makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]);
  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => sync }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(dataCallback).toHaveBeenCalledWith(payload);
  expect(statusManager.requestStateUpdate).toHaveBeenCalledWith('VALID');
  ds.close();
});

it('parks a terminal synchronizer and moves to next', async () => {
  jest.useFakeTimers();
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const logger = makeLogger();
  const payload = makePayload({ state: 'selector' });

  const sync1 = makeMockSynchronizer([
    shutdown(makeErrorInfo(), { fdv1Fallback: false }, 'unexpected'),
  ]);
  const sync2 = makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]);

  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => sync1 }),
    internal.createSynchronizerSlot({ create: () => sync2 }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
    logger,
    random: () => 0,
  });

  try {
    const start = ds.start();
    await jest.advanceTimersByTimeAsync(1000);
    await start;

    expect(logger.error).toHaveBeenCalled();
    expect(statusManager.reportError).toHaveBeenCalled();
    expect(dataCallback).toHaveBeenCalledWith(payload);
  } finally {
    ds.close();
    jest.useRealTimers();
  }
});

it('continues on interrupted results from synchronizer', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'selector' });

  const sync = makeMockSynchronizer([
    interrupted(makeErrorInfo(), { fdv1Fallback: false }),
    changeSet(payload, { fdv1Fallback: false }),
  ]);
  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => sync }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(statusManager.reportError).toHaveBeenCalled();
  expect(dataCallback).toHaveBeenCalledWith(payload);
  ds.close();
});

it('continues on goodbye results from synchronizer', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'selector' });

  const sync = makeMockSynchronizer([
    goodbye('reconnect', { fdv1Fallback: false }),
    changeSet(payload, { fdv1Fallback: false }),
  ]);
  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => sync }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(statusManager.reportError).not.toHaveBeenCalled();
  expect(dataCallback).toHaveBeenCalledWith(payload);
  ds.close();
});

it('keeps start() pending when all synchronizers are parked without data', async () => {
  jest.useFakeTimers();
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();

  const sync = makeMockSynchronizer([
    shutdown(makeErrorInfo(), { fdv1Fallback: false }, 'unexpected'),
  ]);
  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => sync }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
    random: () => 0,
  });

  try {
    const start = ds.start();
    const settled = jest.fn();
    start.then(settled, settled);
    await jest.advanceTimersByTimeAsync(1000);
    expect(settled).not.toHaveBeenCalled();
  } finally {
    ds.close();
    jest.useRealTimers();
  }
});

it('reports VALID when a synchronizer emits a valid status', async () => {
  jest.useFakeTimers();
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();

  // A valid status carries no payload. The following shutdown parks the
  // source, and initialization stays pending without initialization data.
  const sync = makeMockSynchronizer([valid(), shutdown()]);
  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => sync }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
    random: () => 0,
  });

  try {
    const start = ds.start();
    const settled = jest.fn();
    start.then(settled, settled);
    await jest.advanceTimersByTimeAsync(1000);
    expect(settled).not.toHaveBeenCalled();

    expect(statusManager.requestStateUpdate).toHaveBeenCalledWith('VALID');
    expect(dataCallback).not.toHaveBeenCalled();
  } finally {
    ds.close();
    jest.useRealTimers();
  }
});

// -- fdv1 fallback --

it('selects an initially-available FDv1 synchronizer without a directive', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'fdv1-selector' });

  const fdv1Factory = jest.fn(() =>
    makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]),
  );
  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot(
      { create: fdv1Factory },
      { isFDv1Fallback: true, initialState: 'available' },
    ),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(fdv1Factory).toHaveBeenCalledTimes(1);
  expect(dataCallback).toHaveBeenCalledWith(payload);
  ds.close();
});

it('triggers fdv1 fallback when synchronizer changeSet has fdv1Fallback flag', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();

  const fdv2Payload = makePayload({ state: 'selector' });
  const fdv1Payload = makePayload({ state: 'fdv1-selector' });

  const fdv2Sync = makeMockSynchronizer([changeSet(fdv2Payload, { fdv1Fallback: true })]);
  const fdv1Sync = makeMockSynchronizer([changeSet(fdv1Payload, { fdv1Fallback: false })]);

  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => fdv2Sync }),
    internal.createSynchronizerSlot({ create: () => fdv1Sync }, { isFDv1Fallback: true }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  // Wait for the fdv1 synchronizer to deliver its changeSet (second VALID).
  await statusManager.waitForState('VALID', 2);

  expect(dataCallback).toHaveBeenCalledTimes(2);
  expect(dataCallback).toHaveBeenCalledWith(fdv2Payload);
  expect(dataCallback).toHaveBeenCalledWith(fdv1Payload);
  ds.close();
});

it('triggers fdv1 fallback on unexpected shutdown with fdv1Fallback flag', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const logger = makeLogger();

  const fdv1Payload = makePayload({ state: 'fdv1-selector' });

  const fdv2Sync = makeMockSynchronizer([
    shutdown(makeErrorInfo(), { fdv1Fallback: true }, 'unexpected'),
  ]);
  const fdv1Sync = makeMockSynchronizer([changeSet(fdv1Payload, { fdv1Fallback: false })]);

  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => fdv2Sync }),
    internal.createSynchronizerSlot({ create: () => fdv1Sync }, { isFDv1Fallback: true }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
    logger,
  });

  // Start resolves when the fdv1 synchronizer delivers its changeSet.
  await ds.start();

  expect(logger.error).toHaveBeenCalled();
  expect(dataCallback).toHaveBeenCalledWith(fdv1Payload);
  ds.close();
});

// -- conditions --

it('evaluates fallback at the condition deadline', async () => {
  jest.useFakeTimers();
  let ds: ReturnType<typeof createFDv2DataSource> | undefined;
  try {
    const dataCallback = jest.fn();
    const statusManager = makeStatusManager();
    const logger = makeLogger();
    const payload = makePayload({ state: 'selector' });
    let primaryResolve: ((r: FDv2SourceResult) => void) | undefined;
    const primary: Synchronizer = {
      next: jest
        .fn<Promise<FDv2SourceResult>, []>()
        .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
        .mockReturnValue(
          new Promise<FDv2SourceResult>((resolve) => {
            primaryResolve = resolve;
          }),
        ),
      close() {
        primaryResolve?.(shutdown());
      },
    };
    const fallbackCreate = jest.fn(() =>
      makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]),
    );
    const slots: internal.SynchronizerSlot[] = [
      internal.createSynchronizerSlot({ create: () => primary }),
      internal.createSynchronizerSlot({ create: fallbackCreate }),
    ];
    ds = createFDv2DataSource({
      initializerFactories: [],
      synchronizerSlots: slots,
      dataCallback,
      statusManager,
      selectorGetter: noSelector,
      logger,
      fallbackTimeoutMs: 10,
    });

    const starting = ds.start();
    await jest.advanceTimersByTimeAsync(9);
    expect(fallbackCreate).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    await starting;

    expect(fallbackCreate).toHaveBeenCalledTimes(1);
    expect(dataCallback).toHaveBeenCalledWith(payload);
  } finally {
    ds?.close();
    jest.useRealTimers();
  }
});

it('recovers to the primary synchronizer at the condition deadline', async () => {
  jest.useFakeTimers();
  let ds: ReturnType<typeof createFDv2DataSource> | undefined;
  try {
    const dataCallback = jest.fn();
    const statusManager = makeStatusManager();
    const logger = makeLogger();
    const payload = makePayload({ state: 'selector' });
    let primaryCallCount = 0;
    const primaryFactory = () => {
      primaryCallCount += 1;
      if (primaryCallCount === 1) {
        let primaryResolve: ((r: FDv2SourceResult) => void) | undefined;
        return {
          next: jest
            .fn<Promise<FDv2SourceResult>, []>()
            .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
            .mockReturnValue(
              new Promise<FDv2SourceResult>((resolve) => {
                primaryResolve = resolve;
              }),
            ),
          close() {
            primaryResolve?.(shutdown());
          },
        } as Synchronizer;
      }
      return makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]);
    };
    let fallbackResolve: ((r: FDv2SourceResult) => void) | undefined;
    const fallbackFactory = () => ({
      next: jest.fn<Promise<FDv2SourceResult>, []>().mockReturnValue(
        new Promise<FDv2SourceResult>((resolve) => {
          fallbackResolve = resolve;
        }),
      ),
      close() {
        fallbackResolve?.(shutdown());
      },
    });
    const slots: internal.SynchronizerSlot[] = [
      internal.createSynchronizerSlot({ create: primaryFactory }),
      internal.createSynchronizerSlot({ create: fallbackFactory }),
    ];
    ds = createFDv2DataSource({
      initializerFactories: [],
      synchronizerSlots: slots,
      dataCallback,
      statusManager,
      selectorGetter: noSelector,
      logger,
      fallbackTimeoutMs: 10_000,
      recoveryTimeoutMs: 20_000,
    });

    const starting = ds.start();
    await jest.advanceTimersByTimeAsync(10000);
    expect(primaryCallCount).toBe(1);

    await jest.advanceTimersByTimeAsync(19999);
    expect(primaryCallCount).toBe(1);

    await jest.advanceTimersByTimeAsync(1);
    await starting;

    expect(primaryCallCount).toBe(2);
    expect(dataCallback).toHaveBeenCalledWith(payload);
  } finally {
    ds?.close();
    jest.useRealTimers();
  }
});

it('recovers to primary after the fallback remains valid for the recovery timeout', async () => {
  jest.useFakeTimers();
  let ds: ReturnType<typeof createFDv2DataSource> | undefined;
  try {
    const dataCallback = jest.fn();
    const statusManager = makeStatusManager();
    const logger = makeLogger();
    const primaryPayload = makePayload({ state: 'primary-recovered' });
    const fallbackPayload = makePayload({ state: 'fallback-valid' });
    let primaryCreations = 0;
    let primaryPending: ((result: FDv2SourceResult) => void) | undefined;
    const primaryFactory = () => {
      primaryCreations += 1;
      if (primaryCreations === 1) {
        return {
          next: jest
            .fn<Promise<FDv2SourceResult>, []>()
            .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
            .mockReturnValue(
              new Promise<FDv2SourceResult>((resolve) => {
                primaryPending = resolve;
              }),
            ),
          close() {
            primaryPending?.(shutdown());
          },
        } as Synchronizer;
      }
      return makeMockSynchronizer([changeSet(primaryPayload, { fdv1Fallback: false })]);
    };
    let fallbackPending: ((result: FDv2SourceResult) => void) | undefined;
    const fallbackFactory = () => ({
      next: jest
        .fn<Promise<FDv2SourceResult>, []>()
        .mockResolvedValueOnce(changeSet(fallbackPayload, { fdv1Fallback: false }))
        .mockReturnValue(
          new Promise<FDv2SourceResult>((resolve) => {
            fallbackPending = resolve;
          }),
        ),
      close() {
        fallbackPending?.(shutdown());
      },
    });
    const slots: internal.SynchronizerSlot[] = [
      internal.createSynchronizerSlot({ create: primaryFactory }),
      internal.createSynchronizerSlot({ create: fallbackFactory }),
    ];
    ds = createFDv2DataSource({
      initializerFactories: [],
      synchronizerSlots: slots,
      dataCallback,
      statusManager,
      selectorGetter: noSelector,
      logger,
      fallbackTimeoutMs: 10,
      recoveryTimeoutMs: 20,
    });

    const start = ds.start();
    await jest.advanceTimersByTimeAsync(10);
    await start;
    expect(primaryCreations).toBe(1);
    await jest.advanceTimersByTimeAsync(20);
    expect(primaryCreations).toBe(2);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Recovery condition fired'));
    expect(dataCallback).toHaveBeenCalledWith(primaryPayload);
  } finally {
    ds?.close();
    jest.useRealTimers();
  }
});

// -- close --

it('close during initialization causes start to reject', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();

  // Initializer that blocks forever until closed
  let resolveRun: ((r: FDv2SourceResult) => void) | undefined;
  const blockingInit: Initializer = {
    run: () =>
      new Promise<FDv2SourceResult>((resolve) => {
        resolveRun = resolve;
      }),
    close() {
      resolveRun?.(shutdown());
    },
  };

  const ds = createFDv2DataSource({
    initializerFactories: [makeInitFactory(blockingInit)],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  const startPromise = ds.start().catch((e) => e);

  // close resolves the blocked init with shutdown, causing orchestration to exit.
  ds.close();

  const error = await startPromise;
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain('closed before initialization');
  expect(dataCallback).not.toHaveBeenCalled();
});

it('close during synchronization causes exit', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'selector' });

  // Sync that produces one changeSet then blocks
  let pendingResolve: ((r: FDv2SourceResult) => void) | undefined;
  const sync: Synchronizer = {
    next: jest
      .fn<Promise<FDv2SourceResult>, []>()
      .mockResolvedValueOnce(changeSet(payload, { fdv1Fallback: false }))
      .mockReturnValue(
        new Promise<FDv2SourceResult>((resolve) => {
          pendingResolve = resolve;
        }),
      ),
    close() {
      pendingResolve?.(shutdown());
    },
  };

  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => sync }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  // Now the sync loop is running in the background, waiting on next().
  // close() resolves the pending next() with shutdown.
  ds.close();

  // Only the first changeSet was delivered; shutdown does not produce data.
  expect(dataCallback).toHaveBeenCalledTimes(1);
});

// -- selectorGetter --

it('passes selectorGetter from config through to source factories', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const selectorGetter = jest.fn(() => 'test-selector');
  const payload = makePayload({ state: 'selector' });

  const syncFactory = jest.fn(() =>
    makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]),
  );
  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: syncFactory }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter,
  });

  await ds.start();

  expect(syncFactory).toHaveBeenCalledWith(selectorGetter);
  ds.close();
});

// -- empty configurations --

it('resolves start() immediately with VALID when no initializers and no synchronizers', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const logger = makeLogger();

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
    logger,
  });

  await ds.start();

  expect(statusManager.requestStateUpdate).toHaveBeenCalledWith('VALID');
  expect(dataCallback).not.toHaveBeenCalled();
  expect(logger.warn).toHaveBeenCalledWith(
    expect.stringContaining('no initializers or synchronizers'),
  );
  ds.close();
});

it('resolves with initializer data even when no synchronizers exist', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'selector' });

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeInitFactory(makeMockInitializer(changeSet(payload, { fdv1Fallback: false }))),
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(dataCallback).toHaveBeenCalledWith(payload);
  ds.close();
});

// -- shutdown exits immediately --

it('parks a synchronizer that shuts down without a close request', async () => {
  jest.useFakeTimers();
  const payload = makePayload({ state: 'selector' });
  const secondSyncFactory = jest.fn(() =>
    makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]),
  );
  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({
      create: () => makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false }), shutdown()]),
    }),
    internal.createSynchronizerSlot({ create: secondSyncFactory }),
  ];
  const statusManager = makeStatusManager();
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback: jest.fn(),
    statusManager,
    selectorGetter: noSelector,
    random: () => 0,
  });

  try {
    const start = ds.start();
    await jest.advanceTimersByTimeAsync(1000);
    await start;
    await statusManager.waitForState('VALID', 2);
    expect(secondSyncFactory).toHaveBeenCalledTimes(1);
  } finally {
    ds.close();
    jest.useRealTimers();
  }
});

it('continues after a failed initializer shutdown and reports a recoverable error', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'selector' });
  const errorInfo = makeErrorInfo();
  const ds = createFDv2DataSource({
    initializerFactories: [
      makeInitFactory(
        makeMockInitializer(shutdown(errorInfo, { fdv1Fallback: false }, 'unexpected')),
      ),
      makeInitFactory(makeMockInitializer(changeSet(payload, { fdv1Fallback: false }))),
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(statusManager.reportError).toHaveBeenCalledWith(
    errorInfo.kind,
    errorInfo.message,
    undefined,
    true,
  );
  expect(dataCallback).toHaveBeenCalledWith(payload);
  ds.close();
});

it('handles fallback carried by a graceful initializer shutdown', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'fdv1-selector' });
  const secondInit = makeMockInitializer(
    changeSet(makePayload({ state: 'second-selector' }), { fdv1Fallback: false }),
  );
  const secondInitRun = jest.spyOn(secondInit, 'run');
  const ds = createFDv2DataSource({
    initializerFactories: [
      makeInitFactory(makeMockInitializer(shutdown(undefined, { fdv1Fallback: true }))),
      makeInitFactory(secondInit),
    ],
    synchronizerSlots: [
      internal.createSynchronizerSlot(
        { create: () => makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]) },
        { isFDv1Fallback: true },
      ),
    ],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(secondInitRun).not.toHaveBeenCalled();
  expect(dataCallback).toHaveBeenCalledWith(payload);
  ds.close();
});

it('blocks a failed synchronizer shutdown and moves to the next source', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'selector' });
  const errorInfo = makeErrorInfo();
  const first = makeMockSynchronizer([shutdown(errorInfo, { fdv1Fallback: false }, 'normal')]);
  const second = makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]);
  const slots = [
    internal.createSynchronizerSlot({ create: () => first }),
    internal.createSynchronizerSlot({ create: () => second }),
  ];
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(statusManager.reportError).toHaveBeenCalledWith(
    errorInfo.kind,
    errorInfo.message,
    undefined,
    true,
  );
  expect(dataCallback).toHaveBeenCalledWith(payload);
  expect(slots[0].parkCount ?? 0).toBe(0);
  expect(slots[0].parkedUntil).toBeUndefined();
  ds.close();
});

it('does not rebuild a sticky normal shutdown source at zero elapsed time', async () => {
  jest.useFakeTimers();
  try {
    let creations = 0;
    const factory = jest.fn(() => {
      creations += 1;
      return creations <= 3
        ? makeMockSynchronizer([shutdown(makeErrorInfo(), { fdv1Fallback: false }, 'normal')])
        : makeMockSynchronizer([
            changeSet(makePayload({ state: 'recovered' }), { fdv1Fallback: false }),
          ]);
    });
    const ds = createFDv2DataSource({
      initializerFactories: [],
      synchronizerSlots: [internal.createSynchronizerSlot({ name: 'only', create: factory })],
      dataCallback: jest.fn(),
      statusManager: makeStatusManager(),
      selectorGetter: noSelector,
      random: () => 0,
    });

    const start = ds.start();
    await jest.advanceTimersByTimeAsync(0);

    expect(creations).toBe(1);
    ds.close();
    await start.catch(() => undefined);
  } finally {
    jest.useRealTimers();
  }
});

it('handles fallback carried by a failed synchronizer shutdown', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'fdv1-selector' });
  const first = makeMockSynchronizer([
    shutdown(makeErrorInfo(), { fdv1Fallback: true }, 'unexpected'),
  ]);
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      internal.createSynchronizerSlot({ create: () => first }),
      internal.createSynchronizerSlot(
        { create: () => makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]) },
        { isFDv1Fallback: true },
      ),
    ],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(dataCallback).toHaveBeenCalledWith(payload);
  ds.close();
});

// -- multiple changeSets --

it('delivers multiple changeSets from synchronizer in order', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload1 = makePayload({ state: 'selector-1' });
  const payload2 = makePayload({ state: 'selector-2' });
  const payload3 = makePayload({ state: 'selector-3' });

  const sync = makeMockSynchronizer([
    changeSet(payload1, { fdv1Fallback: false }),
    changeSet(payload2, { fdv1Fallback: false }),
    changeSet(payload3, { fdv1Fallback: false }),
  ]);
  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => sync }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  // Wait for all three changeSets to be processed.
  await statusManager.waitForState('VALID', 3);

  expect(dataCallback).toHaveBeenCalledTimes(3);
  expect(dataCallback).toHaveBeenNthCalledWith(1, payload1);
  expect(dataCallback).toHaveBeenNthCalledWith(2, payload2);
  expect(dataCallback).toHaveBeenNthCalledWith(3, payload3);
  ds.close();
});

// -- initializer short-circuit --

it('first initializer with selector prevents second initializer from running', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'good-selector' });

  const secondInitCreate = jest.fn(() =>
    makeMockInitializer(changeSet(makePayload({ state: 'second' }), { fdv1Fallback: false })),
  );

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeInitFactory(makeMockInitializer(changeSet(payload, { fdv1Fallback: false }))),
      { create: secondInitCreate },
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(dataCallback).toHaveBeenCalledTimes(1);
  expect(dataCallback).toHaveBeenCalledWith(payload);
  expect(secondInitCreate).not.toHaveBeenCalled();
  ds.close();
});

// -- close idempotency --

it('multiple close calls do not throw', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'selector' });

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeInitFactory(makeMockInitializer(changeSet(payload, { fdv1Fallback: false }))),
    ],
    synchronizerSlots: [],
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  ds.close();
  ds.close();
  ds.close();
  // Should not throw
});

// -- close during condition waiting --

it('close during condition waiting exits cleanly', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();

  // Sync sends changeSet then interrupted, then blocks; the interrupted result starts the condition timer
  let pendingResolve: ((r: FDv2SourceResult) => void) | undefined;
  const sync: Synchronizer = {
    next: jest
      .fn<Promise<FDv2SourceResult>, []>()
      .mockResolvedValueOnce(changeSet(makePayload({ state: 'selector' }), { fdv1Fallback: false }))
      .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
      .mockReturnValue(
        new Promise<FDv2SourceResult>((resolve) => {
          pendingResolve = resolve;
        }),
      ),
    close() {
      pendingResolve?.(shutdown());
    },
  };

  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => sync }),
    internal.createSynchronizerSlot({ create: () => makeMockSynchronizer([]) }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
    fallbackTimeoutMs: 60000,
  });

  await ds.start();

  // Sync loop is running and the condition timer is active; close should not hang.
  ds.close();
});

it('keeps a single subscription on the pending read across condition ticks', async () => {
  jest.useFakeTimers();
  let ds: ReturnType<typeof createFDv2DataSource> | undefined;
  try {
    const dataCallback = jest.fn();
    const statusManager = makeStatusManager();
    const logger = makeLogger();

    // Repeated races against the orchestrator's derived wrapper would stack a
    // new reaction on the pending read per tick, so both links of the
    // subscription chain are counted.
    let resolveStalled: ((r: FDv2SourceResult) => void) | undefined;
    const stalled = new Promise<FDv2SourceResult>((resolve) => {
      resolveStalled = resolve;
    });
    const readThen = stalled.then.bind(stalled);
    let readSubscriptions = 0;
    let wrapperSubscriptions = 0;
    stalled.then = ((...args: Parameters<typeof readThen>) => {
      readSubscriptions += 1;
      const wrapper = readThen(...args);
      const wrapperThen = wrapper.then.bind(wrapper);
      wrapper.then = ((...wrapperArgs: Parameters<typeof wrapperThen>) => {
        wrapperSubscriptions += 1;
        return wrapperThen(...wrapperArgs);
      }) as typeof wrapper.then;
      return wrapper;
    }) as typeof stalled.then;

    const next = jest
      .fn<Promise<FDv2SourceResult>, []>()
      .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
      .mockReturnValue(stalled);
    const sync: Synchronizer = {
      next,
      close() {
        resolveStalled?.(shutdown());
      },
    };
    const fallback: Synchronizer = {
      next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
      close: jest.fn(),
    };
    const slots: internal.SynchronizerSlot[] = [
      internal.createSynchronizerSlot({ create: () => sync }),
      internal.createSynchronizerSlot({ create: () => fallback }),
    ];

    ds = createFDv2DataSource({
      initializerFactories: [],
      synchronizerSlots: slots,
      dataCallback,
      statusManager,
      selectorGetter: noSelector,
      fallbackTimeoutMs: 1000,
      logger,
    });

    ds.start().catch(() => undefined);
    await jest.advanceTimersByTimeAsync(1000);

    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('Fallback condition fired, moving from synchronizer'),
    );
    expect(next).toHaveBeenCalledTimes(2);
    expect(readSubscriptions + wrapperSubscriptions).toBe(1);
  } finally {
    ds?.close();
    jest.useRealTimers();
  }
});

it('evaluates fallback even when the synchronizer produces results continuously', async () => {
  jest.useFakeTimers();
  let ds: ReturnType<typeof createFDv2DataSource> | undefined;
  try {
    const dataCallback = jest.fn();
    const statusManager = makeStatusManager();
    const logger = makeLogger();
    const payload = makePayload({ state: 'selector' });

    // Results arrive more often than the condition interval, so condition
    // evaluation must not depend on a gap between reads.
    let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
    const primary: Synchronizer = {
      next: jest.fn(
        () =>
          new Promise<FDv2SourceResult>((resolve) => {
            resolveRead = resolve;
            setTimeout(() => resolve(interrupted(makeErrorInfo(), { fdv1Fallback: false })), 1000);
          }),
      ),
      close() {
        resolveRead?.(shutdown());
      },
    };
    const fallbackCreate = jest.fn(() =>
      makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]),
    );
    const slots: internal.SynchronizerSlot[] = [
      internal.createSynchronizerSlot({ create: () => primary }),
      internal.createSynchronizerSlot({ create: fallbackCreate }),
    ];
    ds = createFDv2DataSource({
      initializerFactories: [],
      synchronizerSlots: slots,
      dataCallback,
      statusManager,
      selectorGetter: noSelector,
      logger,
      fallbackTimeoutMs: 2000,
    });

    ds.start().catch(() => undefined);
    await jest.advanceTimersByTimeAsync(11000);

    expect(fallbackCreate).toHaveBeenCalledTimes(1);
    expect(dataCallback).toHaveBeenCalledWith(payload);
  } finally {
    ds?.close();
    jest.useRealTimers();
  }
});

// -- fdv1 fallback additional coverage --

it('fdv1 fallback not triggered when fdv1Fallback flag is absent', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'selector' });

  const fdv1Factory = jest.fn(() => makeMockSynchronizer([]));

  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({
      create: () => makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]),
    }),
    internal.createSynchronizerSlot({ create: fdv1Factory }, { isFDv1Fallback: true }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  expect(dataCallback).toHaveBeenCalledWith(payload);
  expect(fdv1Factory).not.toHaveBeenCalled();
  ds.close();
});

it('fdv1 fallback blocks other synchronizers', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const fdv2Payload = makePayload({ state: 'selector' });
  const fdv1Payload = makePayload({ state: 'fdv1-selector' });

  const secondSyncFactory = jest.fn(() => makeMockSynchronizer([]));

  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({
      create: () => makeMockSynchronizer([changeSet(fdv2Payload, { fdv1Fallback: true })]),
    }),
    internal.createSynchronizerSlot({ create: secondSyncFactory }),
    internal.createSynchronizerSlot(
      { create: () => makeMockSynchronizer([changeSet(fdv1Payload, { fdv1Fallback: false })]) },
      { isFDv1Fallback: true },
    ),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  // Wait for fdv1 synchronizer to deliver its changeSet (second VALID).
  await statusManager.waitForState('VALID', 2);

  // FDv1 fallback blocks non-FDv1 synchronizers: second sync should not be called
  expect(secondSyncFactory).not.toHaveBeenCalled();
  expect(dataCallback).toHaveBeenCalledWith(fdv1Payload);
  ds.close();
});

it('fdv1 fallback ignored when no FDv1 synchronizer is configured', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'selector' });

  // Synchronizer sends changeSet with fdv1Fallback flag but no FDv1 slot exists
  const sync = makeMockSynchronizer([changeSet(payload, { fdv1Fallback: true })]);
  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => sync }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  await ds.start();

  // Should process the changeSet normally without error
  expect(dataCallback).toHaveBeenCalledWith(payload);
  ds.close();
});

it('fdv1 fallback triggered on interrupted result with fdv1Fallback flag', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const fdv1Payload = makePayload({ state: 'fdv1-selector' });

  const fdv2Sync = makeMockSynchronizer([interrupted(makeErrorInfo(), { fdv1Fallback: true })]);
  const fdv1Sync = makeMockSynchronizer([changeSet(fdv1Payload, { fdv1Fallback: false })]);

  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => fdv2Sync }),
    internal.createSynchronizerSlot({ create: () => fdv1Sync }, { isFDv1Fallback: true }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  // Start resolves when the fdv1 synchronizer delivers its changeSet.
  await ds.start();

  expect(dataCallback).toHaveBeenCalledWith(fdv1Payload);
  ds.close();
});

it('stops initializer chain when a status result triggers fdv1 fallback', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const fdv1Payload = makePayload({ state: 'fdv1-selector' });

  const secondInit = makeMockInitializer(
    changeSet(makePayload({ state: 'second-selector' }), { fdv1Fallback: false }),
  );
  const secondInitRunSpy = jest.spyOn(secondInit, 'run');

  const fdv1Sync = makeMockSynchronizer([changeSet(fdv1Payload, { fdv1Fallback: false })]);

  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => fdv1Sync }, { isFDv1Fallback: true }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeInitFactory(
        makeMockInitializer(shutdown(makeErrorInfo(), { fdv1Fallback: true }, 'unexpected')),
      ),
      makeInitFactory(secondInit),
    ],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  // Start resolves when the fdv1 synchronizer delivers its changeSet.
  await ds.start();

  expect(secondInitRunSpy).not.toHaveBeenCalled();
  expect(dataCallback).toHaveBeenCalledWith(fdv1Payload);
  ds.close();
});

it('stops initializer chain when a transfer-none changeSet triggers fdv1 fallback', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  // Shape produced by PollingBase on an HTTP 304: no payload content and no
  // selector, but the response headers still carried the fallback directive.
  const nonePayload = makePayload({ type: 'none', state: '' });
  const fdv1Payload = makePayload({ state: 'fdv1-selector' });

  const secondInit = makeMockInitializer(
    changeSet(makePayload({ state: 'second-selector' }), { fdv1Fallback: false }),
  );
  const secondInitRunSpy = jest.spyOn(secondInit, 'run');

  const fdv1Sync = makeMockSynchronizer([changeSet(fdv1Payload, { fdv1Fallback: false })]);

  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => fdv1Sync }, { isFDv1Fallback: true }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [
      makeInitFactory(makeMockInitializer(changeSet(nonePayload, { fdv1Fallback: true }))),
      makeInitFactory(secondInit),
    ],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
  });

  // Start resolves when the fdv1 synchronizer delivers its changeSet.
  await ds.start();

  expect(secondInitRunSpy).not.toHaveBeenCalled();
  expect(dataCallback).not.toHaveBeenCalledWith(nonePayload);
  expect(dataCallback).toHaveBeenCalledWith(fdv1Payload);
  ds.close();
});

// -- FDv1 fallback re-trigger guard (regression: SDK-2617) --

it('does not re-trigger fallback when the fdv1 synchronizer itself yields a fallback-flagged result', async () => {
  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const logger = makeLogger();

  const fdv2Payload = makePayload({ state: 'fdv2-selector' });
  const fdv1PayloadA = makePayload({ state: 'fdv1-a' });
  const fdv1PayloadB = makePayload({ state: 'fdv1-b' });

  let fdv2Created = 0;
  const fdv2Factory = jest.fn(() => {
    fdv2Created += 1;
    return makeMockSynchronizer([
      changeSet(fdv2Payload, { fdv1Fallback: true, fdv1FallbackTtlMs: 0 }),
    ]);
  });
  const fdv1Sync = makeMockSynchronizer([
    changeSet(fdv1PayloadA, { fdv1Fallback: true }),
    changeSet(fdv1PayloadB, { fdv1Fallback: false }),
  ]);

  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: fdv2Factory }),
    internal.createSynchronizerSlot({ create: () => fdv1Sync }, { isFDv1Fallback: true }),
  ];

  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
    logger,
  });

  await ds.start();

  await statusManager.waitForState('VALID', 3);
  expect(dataCallback).toHaveBeenCalledWith(fdv1PayloadA);
  expect(dataCallback).toHaveBeenCalledWith(fdv1PayloadB);
  expect(fdv2Created).toBe(1);

  ds.close();
});

it('clamps the condition timer and re-arms after its callback fires', async () => {
  jest.useFakeTimers();
  let ds: ReturnType<typeof createFDv2DataSource> | undefined;
  let setTimeoutSpy: jest.SpyInstance | undefined;
  try {
    const maxTimerDelayMs = 2 ** 31 - 1;
    setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    const dataCallback = jest.fn();
    const statusManager = makeStatusManager();
    let primaryResolve: ((r: FDv2SourceResult) => void) | undefined;
    const primary: Synchronizer = {
      next: jest
        .fn<Promise<FDv2SourceResult>, []>()
        .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
        .mockReturnValue(
          new Promise<FDv2SourceResult>((resolve) => {
            primaryResolve = resolve;
          }),
        ),
      close() {
        primaryResolve?.(shutdown());
      },
    };
    const fallbackCreate = jest.fn(() => makeMockSynchronizer([]));
    ds = createFDv2DataSource({
      initializerFactories: [],
      synchronizerSlots: [
        internal.createSynchronizerSlot({ create: () => primary }),
        internal.createSynchronizerSlot({ create: fallbackCreate }),
      ],
      dataCallback,
      statusManager,
      selectorGetter: noSelector,
      fallbackTimeoutMs: maxTimerDelayMs + 1000,
    });

    const starting = ds.start().catch(() => undefined);
    await jest.advanceTimersByTimeAsync(0);
    const firstCall = setTimeoutSpy!.mock.calls.find(([, delay]) => delay === maxTimerDelayMs);
    expect(firstCall).toBeDefined();
    if (!firstCall) {
      throw new Error('Expected a clamped timer call');
    }

    (firstCall[0] as () => void)();
    await jest.advanceTimersByTimeAsync(0);

    expect(setTimeoutSpy!.mock.calls.filter(([, delay]) => delay === maxTimerDelayMs)).toHaveLength(
      2,
    );
    expect(fallbackCreate).not.toHaveBeenCalled();
    ds.close();
    await starting;
  } finally {
    ds?.close();
    setTimeoutSpy?.mockRestore();
    jest.useRealTimers();
  }
});

it('handles an already-due condition without a zero-delay busy loop', async () => {
  jest.useFakeTimers();
  let ds: ReturnType<typeof createFDv2DataSource> | undefined;
  try {
    const dataCallback = jest.fn();
    const statusManager = makeStatusManager();
    const payload = makePayload({ state: 'selector' });
    let primaryResolve: ((r: FDv2SourceResult) => void) | undefined;
    const primary: Synchronizer = {
      next: jest
        .fn<Promise<FDv2SourceResult>, []>()
        .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
        .mockReturnValue(
          new Promise<FDv2SourceResult>((resolve) => {
            primaryResolve = resolve;
          }),
        ),
      close() {
        primaryResolve?.(shutdown());
      },
    };
    const fallbackCreate = jest.fn(() =>
      makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]),
    );
    ds = createFDv2DataSource({
      initializerFactories: [],
      synchronizerSlots: [
        internal.createSynchronizerSlot({ create: () => primary }),
        internal.createSynchronizerSlot({ create: fallbackCreate }),
      ],
      dataCallback,
      statusManager,
      selectorGetter: noSelector,
      fallbackTimeoutMs: 0,
    });

    const starting = ds.start();
    await jest.advanceTimersByTimeAsync(10000);
    await starting;

    expect(fallbackCreate).toHaveBeenCalledTimes(1);
    expect(primary.next).toHaveBeenCalledTimes(1);
  } finally {
    ds?.close();
    jest.useRealTimers();
  }
});

it('clears the condition timer when close settles the pending read', async () => {
  jest.useFakeTimers();
  let ds: ReturnType<typeof createFDv2DataSource> | undefined;
  try {
    const dataCallback = jest.fn();
    const statusManager = makeStatusManager();
    let primaryResolve: ((r: FDv2SourceResult) => void) | undefined;
    const primary: Synchronizer = {
      next: jest
        .fn<Promise<FDv2SourceResult>, []>()
        .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
        .mockReturnValue(
          new Promise<FDv2SourceResult>((resolve) => {
            primaryResolve = resolve;
          }),
        ),
      close() {
        primaryResolve?.(shutdown());
      },
    };
    ds = createFDv2DataSource({
      initializerFactories: [],
      synchronizerSlots: [
        internal.createSynchronizerSlot({ create: () => primary }),
        internal.createSynchronizerSlot({ create: () => makeMockSynchronizer([]) }),
      ],
      dataCallback,
      statusManager,
      selectorGetter: noSelector,
      fallbackTimeoutMs: 60000,
    });

    const starting = ds.start().catch(() => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(jest.getTimerCount()).toBe(1);

    ds.close();
    await jest.advanceTimersByTimeAsync(0);
    await starting;
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    ds?.close();
    jest.useRealTimers();
  }
});

it('parks a synchronizer whose direct read rejects before initialization', async () => {
  jest.useFakeTimers();
  const statusManager = makeStatusManager();
  const sync: Synchronizer = {
    next: jest.fn().mockRejectedValue(new Error('read failed')),
    close: jest.fn(),
  };
  const slots = [internal.createSynchronizerSlot({ create: () => sync })];
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback: jest.fn(),
    statusManager,
    selectorGetter: noSelector,
    random: () => 0,
  });

  try {
    const start = ds.start();
    const settled = jest.fn();
    start.then(settled, settled);
    await jest.advanceTimersByTimeAsync(1000);

    expect(settled).not.toHaveBeenCalled();
    expect(slots[0].parkCount).toBe(1);
    expect(statusManager.reportError).toHaveBeenCalledWith(
      'UNKNOWN',
      'read failed',
      undefined,
      true,
    );
  } finally {
    ds.close();
    jest.useRealTimers();
  }
});

it('parks a synchronizer whose direct read rejects after initialization', async () => {
  const logger = makeLogger();
  let resolveLogged: (() => void) | undefined;
  const logged = new Promise<void>((resolve) => {
    resolveLogged = resolve;
  });
  logger.warn.mockImplementation((message: string) => {
    if (message.includes('Synchronizer interrupted')) {
      resolveLogged?.();
    }
  });
  const payload = makePayload({ state: 'selector' });
  const sync: Synchronizer = {
    next: jest
      .fn<Promise<FDv2SourceResult>, []>()
      .mockResolvedValueOnce(changeSet(payload, { fdv1Fallback: false }))
      .mockRejectedValueOnce(new Error('read failed')),
    close: jest.fn(),
  };
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [internal.createSynchronizerSlot({ create: () => sync })],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    logger,
  });

  await ds.start();
  await logged;

  expect(logger.warn).toHaveBeenCalledWith('Synchronizer interrupted: read failed');
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('is backing off'));
  ds.close();
});

it('logs a direct synchronizer read rejection after a condition-driven fallback', async () => {
  jest.useFakeTimers();
  const logger = makeLogger();
  let resolveLogged: (() => void) | undefined;
  const logged = new Promise<void>((resolve) => {
    resolveLogged = resolve;
  });
  logger.warn.mockImplementation((message: string) => {
    if (message.includes('fallback read failed')) {
      resolveLogged?.();
    }
  });
  const payload = makePayload({ state: 'selector' });
  const primary: Synchronizer = {
    next: jest
      .fn<Promise<FDv2SourceResult>, []>()
      .mockResolvedValueOnce(changeSet(payload, { fdv1Fallback: false }))
      .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
      .mockReturnValue(new Promise<FDv2SourceResult>(() => {})),
    close: jest.fn(),
  };
  const fallback: Synchronizer = {
    next: jest.fn().mockRejectedValue(new Error('fallback read failed')),
    close: jest.fn(),
  };
  const ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: [
      internal.createSynchronizerSlot({ create: () => primary }),
      internal.createSynchronizerSlot({ create: () => fallback }),
    ],
    dataCallback: jest.fn(),
    statusManager: makeStatusManager(),
    selectorGetter: noSelector,
    fallbackTimeoutMs: 1000,
    logger,
  });

  try {
    const starting = ds.start();
    await starting;
    await jest.advanceTimersByTimeAsync(1000);
    await logged;

    expect(logger.warn).toHaveBeenCalledWith('Synchronizer interrupted: fallback read failed');
  } finally {
    ds.close();
    jest.useRealTimers();
  }
});
