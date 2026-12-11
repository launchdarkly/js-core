import { internal, subsystem } from '@launchdarkly/js-sdk-common';
import type { LDLogger } from '@launchdarkly/js-sdk-common';

import { CONDITION_CHECK_INTERVAL_MS } from '../../../src/data_sources/fdv2/Conditions';
import { createFDv2DataSource } from '../../../src/data_sources/fdv2/FDv2DataSource';
import OneShotInitializerFDv2 from '../../../src/data_sources/OneShotInitializerFDv2';
import PollingProcessorFDv2 from '../../../src/data_sources/PollingProcessorFDv2';
import Requestor from '../../../src/data_sources/Requestor';
import waitFor from '../../waitFor';

const { changeSet, errorInfoFromUnknown, interrupted, valid } = internal;
type FDv2SourceResult = internal.FDv2SourceResult;
type InitializerFactory = internal.InitializerFactory;
type SynchronizerFactory = internal.SynchronizerFactory;

const noFallback = { fdv1Fallback: false };
const payload: internal.Payload = {
  version: 1,
  state: 'selector-1',
  type: 'full',
  updates: [],
};
beforeEach(() => {
  jest.clearAllMocks();
});

const logger: LDLogger = {
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
};

function pendingSynchronizer(name: string): SynchronizerFactory {
  return {
    name,
    create: () => ({
      next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
      close: jest.fn(),
    }),
  };
}

it('applies an initializer basis before starting a synchronizer', async () => {
  const dataCallback = jest.fn();
  const initializer: InitializerFactory = {
    name: 'initializer',
    create: () => ({
      run: jest.fn().mockResolvedValue(changeSet(payload, undefined, noFallback)),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [initializer],
    synchronizerFactories: [pendingSynchronizer('primary')],
    logger,
  });

  const running = source.start(dataCallback, jest.fn(), () => undefined);
  await Promise.resolve();
  await Promise.resolve();

  expect(dataCallback).toHaveBeenCalledWith(true, {
    initMetadata: undefined,
    payload,
  });
  expect(source.initializing).toBe(false);
  source.stop();
  await running;
});

it('continues after a selector-less initializer and reports exhaustion', async () => {
  const selectorLess = { ...payload, state: '' };
  const onInitializersExhausted = jest.fn();
  const initializer: InitializerFactory = {
    name: 'cache',
    create: () => ({
      run: jest.fn().mockResolvedValue(changeSet(selectorLess, undefined, noFallback)),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [initializer],
    synchronizerFactories: [pendingSynchronizer('primary')],
    onInitializersExhausted,
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  expect(onInitializersExhausted).toHaveBeenCalledTimes(1);
  source.stop();
  await running;
});

it('applies directive data before selecting the FDv1 fallback', async () => {
  const dataCallback = jest.fn();
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn().mockResolvedValue(changeSet(payload, undefined, directive)),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    fdv1FallbackSynchronizer: pendingSynchronizer('fdv1'),
    logger,
  });

  const running = source.start(dataCallback, jest.fn(), () => undefined);
  await waitFor(() => dataCallback.mock.calls.length > 0);

  expect(dataCallback).toHaveBeenCalledWith(true, {
    initMetadata: undefined,
    payload,
    fallbackToFDv1: true,
    fdv1FallbackTtlMs: 60000,
  });
  expect(logger.info).toHaveBeenCalledWith("Synchronizer 'fdv1' is starting.");
  source.stop();
  await running;
});

it('falls back when initialization data does not arrive', async () => {
  jest.useFakeTimers();
  const fallback = pendingSynchronizer('fallback');
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [pendingSynchronizer('primary'), fallback],
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await Promise.resolve();
  await jest.advanceTimersByTimeAsync(10000);

  expect(logger.info).toHaveBeenCalledWith("Synchronizer 'fallback' is starting.");
  source.stop();
  await running;
  jest.useRealTimers();
});

it('keeps a normal interruption on the same synchronizer', async () => {
  const next = jest
    .fn()
    .mockResolvedValueOnce(interrupted(undefined, noFallback))
    .mockReturnValueOnce(new Promise<FDv2SourceResult>(() => {}));
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: jest.fn(() => ({ next, close: jest.fn() })),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, pendingSynchronizer('fallback')],
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => next.mock.calls.length >= 2);

  expect(next).toHaveBeenCalledTimes(2);
  expect(primary.create).toHaveBeenCalledTimes(1);
  expect(logger.info).toHaveBeenCalledWith("Synchronizer 'primary' reported status: Interrupted.");
  source.stop();
  await running;
});

it('warns when no data sources are configured', async () => {
  const statusCallback = jest.fn();
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [],
    logger,
  });

  await source.start(jest.fn(), statusCallback, () => undefined);

  expect(logger.warn).toHaveBeenCalledWith(
    'The data source will not connect to LaunchDarkly for feature flag data due to no initializers or synchronizers configured.',
  );
  expect(statusCallback).toHaveBeenLastCalledWith(
    subsystem.DataSourceState.Closed,
    expect.objectContaining({ name: 'ExhaustedDataSources' }),
  );
});

it('does not warn about no data sources when an initializer is configured', async () => {
  const statusCallback = jest.fn();
  const source = createFDv2DataSource({
    initializerFactories: [
      {
        name: 'file-data',
        create: () => ({ run: jest.fn().mockResolvedValue(internal.shutdown()), close: jest.fn() }),
      },
    ],
    synchronizerFactories: [],
    logger,
  });

  await source.start(jest.fn(), statusCallback, () => undefined);

  expect(logger.warn).not.toHaveBeenCalledWith(
    'The data source will not connect to LaunchDarkly for feature flag data due to no initializers or synchronizers configured.',
  );
  expect(statusCallback).toHaveBeenLastCalledWith(
    subsystem.DataSourceState.Closed,
    expect.objectContaining({ name: 'ExhaustedDataSources' }),
  );
});

it('warns with the initializer name when an initializer reports a failure', async () => {
  const source = createFDv2DataSource({
    initializerFactories: [
      {
        name: 'cache',
        create: () => ({
          run: jest
            .fn()
            .mockResolvedValue(interrupted(errorInfoFromUnknown('cache read failed'), noFallback)),
          close: jest.fn(),
        }),
      },
    ],
    synchronizerFactories: [pendingSynchronizer('primary')],
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => (logger.warn as jest.Mock).mock.calls.length > 0);

  expect(logger.warn).toHaveBeenCalledWith("Initializer 'cache' failed: cache read failed");
  source.stop();
  await running;
});

it('includes the initializer name in the construction error log', async () => {
  const source = createFDv2DataSource({
    initializerFactories: [
      {
        name: 'boom',
        create: () => {
          throw new Error('cannot construct');
        },
      },
    ],
    synchronizerFactories: [pendingSynchronizer('primary')],
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => (logger.error as jest.Mock).mock.calls.length > 0);

  expect(logger.error).toHaveBeenCalledWith(
    "Error running initializer 'boom': Error: cannot construct",
  );
  source.stop();
  await running;
});

it('includes the synchronizer name in the orchestration error log', async () => {
  const statusCallback = jest.fn();
  const failingDataCallback = jest.fn(() => {
    throw new Error('callback failed');
  });
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn().mockResolvedValue(changeSet(payload, undefined, noFallback)),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  await source.start(failingDataCallback, statusCallback, () => undefined);

  expect(logger.error).toHaveBeenCalledWith(
    "Orchestration error running synchronizer 'primary': Error: callback failed",
  );
  expect(statusCallback).toHaveBeenLastCalledWith(
    subsystem.DataSourceState.Closed,
    expect.any(Error),
  );
});

it('logs a synchronizer status change once until the status changes', async () => {
  const next = jest
    .fn()
    .mockResolvedValueOnce(interrupted(undefined, noFallback))
    .mockResolvedValueOnce(interrupted(undefined, noFallback))
    .mockReturnValueOnce(new Promise<FDv2SourceResult>(() => {}));
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({ next, close: jest.fn() }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, pendingSynchronizer('fallback')],
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => next.mock.calls.length >= 3);

  const infoMock = logger.info as jest.Mock;
  const statusLogs = infoMock.mock.calls.filter(
    (call) => call[0] === "Synchronizer 'primary' reported status: Interrupted.",
  );
  expect(statusLogs).toHaveLength(1);
  source.stop();
  await running;
});

it('closes a synchronizer exactly once across fallback engagement and stop', async () => {
  const close = jest.fn();
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: jest.fn(() => ({
      next: jest.fn().mockResolvedValue(changeSet(payload, undefined, directive)),
      close,
    })),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    fdv1FallbackSynchronizer: pendingSynchronizer('fdv1'),
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => close.mock.calls.length > 0);
  source.stop();
  await running;

  expect(close).toHaveBeenCalledTimes(1);
});

it('parks an unexpected failure and starts the next source after failover delay', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const errorInfo = errorInfoFromUnknown('HTTP 401');
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn().mockResolvedValue(interrupted(errorInfo, noFallback, 'unexpected')),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, pendingSynchronizer('fallback')],
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(0);
  expect(logger.warn).toHaveBeenCalledWith(
    "Synchronizer 'primary' is backing off for 300s after an unexpected error (HTTP 401); it will be retried.",
  );
  await jest.advanceTimersByTimeAsync(999);
  expect(logger.info).not.toHaveBeenCalledWith("Synchronizer 'fallback' is starting.");
  await jest.advanceTimersByTimeAsync(1);

  expect(logger.info).toHaveBeenCalledWith("Synchronizer 'fallback' is starting.");
  source.stop();
  await running;
  jest.useRealTimers();
});

it('reports INTERRUPTED and restarts a single source at its unpark time', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const statusCallback = jest.fn();
  const create = jest.fn(() => ({
    next: jest
      .fn()
      .mockResolvedValue(interrupted(errorInfoFromUnknown('HTTP 401'), noFallback, 'unexpected')),
    close: jest.fn(),
  }));
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [{ name: 'primary', create }],
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), statusCallback, () => undefined);
  await jest.advanceTimersByTimeAsync(1000);

  expect(statusCallback).toHaveBeenCalledWith(
    subsystem.DataSourceState.Interrupted,
    expect.objectContaining({ message: 'HTTP 401' }),
  );
  expect(statusCallback).not.toHaveBeenCalledWith(
    subsystem.DataSourceState.Closed,
    expect.anything(),
  );
  expect(logger.warn).toHaveBeenCalledWith(
    'All synchronizers are backing off; the next attempt is in 299s.',
  );
  await jest.advanceTimersByTimeAsync(299000);

  expect(create).toHaveBeenCalledTimes(2);
  source.stop();
  await running;
  jest.useRealTimers();
});

it('parks a construction failure and fails over', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => {
      throw new Error('bad configuration');
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, pendingSynchronizer('fallback')],
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(1000);

  expect(logger.warn).toHaveBeenCalledWith(
    "Synchronizer 'primary' is backing off for 300s after an unexpected error (bad configuration); it will be retried.",
  );
  expect(logger.info).toHaveBeenCalledWith("Synchronizer 'fallback' is starting.");
  source.stop();
  await running;
  jest.useRealTimers();
});

it('processes retry reset before a failure on the same run', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const failure = () => interrupted(errorInfoFromUnknown('HTTP 401'), noFallback, 'unexpected');
  const create = jest
    .fn()
    .mockImplementationOnce(() => ({
      next: jest.fn().mockResolvedValue(failure()),
      close: jest.fn(),
    }))
    .mockImplementationOnce(() => ({
      next: jest
        .fn()
        .mockResolvedValueOnce({
          type: 'status' as const,
          state: 'valid' as const,
          fdv1Fallback: false,
          retryReset: true,
        })
        .mockResolvedValueOnce(failure()),
      close: jest.fn(),
    }));
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [{ name: 'primary', create }],
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(301000);

  const parkLogs = (logger.warn as jest.Mock).mock.calls
    .map(([message]) => message)
    .filter((message) => message.includes('is backing off'));
  expect(parkLogs).toEqual([
    "Synchronizer 'primary' is backing off for 300s after an unexpected error (HTTP 401); it will be retried.",
    "Synchronizer 'primary' is backing off for 300s after an unexpected error (HTTP 401); it will be retried.",
  ]);
  source.stop();
  await running;
  jest.useRealTimers();
});

it('reports INTERRUPTED once for an unexpected failure', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const statusCallback = jest.fn();
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest
        .fn()
        .mockResolvedValue(interrupted(errorInfoFromUnknown('HTTP 401'), noFallback, 'unexpected')),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), statusCallback, () => undefined);
  await jest.advanceTimersByTimeAsync(0);
  source.stop();
  await running;

  const interruptedReports = statusCallback.mock.calls.filter(
    ([state]) => state === subsystem.DataSourceState.Interrupted,
  );
  expect(interruptedReports).toHaveLength(1);
  jest.useRealTimers();
});

it('makes no further status reports when a report callback stops the source', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  let source: ReturnType<typeof createFDv2DataSource>;
  let callsAtStop: number | undefined;
  const statusCallback = jest.fn((state: subsystem.DataSourceState) => {
    if (state === subsystem.DataSourceState.Interrupted && callsAtStop === undefined) {
      callsAtStop = statusCallback.mock.calls.length;
      source.stop();
    }
  });
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest
        .fn()
        .mockResolvedValue(interrupted(errorInfoFromUnknown('HTTP 401'), noFallback, 'unexpected')),
      close: jest.fn(),
    }),
  };
  source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), statusCallback, () => undefined);
  await jest.advanceTimersByTimeAsync(2000);

  await expect(running).resolves.toBeUndefined();
  expect(statusCallback.mock.calls.length).toBe(callsAtStop);
  jest.useRealTimers();
});

it('settles the start promise when the all-parked report triggers a stop', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const constructionFailure = (name: string): SynchronizerFactory => ({
    name,
    create: () => {
      throw new Error('bad configuration');
    },
  });
  let interruptedReports = 0;
  let source: ReturnType<typeof createFDv2DataSource>;
  const statusCallback = jest.fn((state: subsystem.DataSourceState) => {
    if (state === subsystem.DataSourceState.Interrupted) {
      interruptedReports += 1;
      // The first two Interrupted reports are the construction failures; the third
      // comes from the all-parked branch.
      if (interruptedReports === 3) {
        source.stop();
      }
    }
  });
  source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [constructionFailure('primary'), constructionFailure('fallback')],
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  let settled = false;
  // The implementation returns the start promise even though the interface types start as void.
  const running = source.start(
    jest.fn(),
    statusCallback,
    () => undefined,
  ) as unknown as Promise<void>;
  running.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await jest.advanceTimersByTimeAsync(4000);

  // The unpark is ~300s away, so the start promise must settle on the stop alone.
  expect(settled).toBe(true);
  await running;
  jest.useRealTimers();
});

it('settles the start promise when stop lands during the recovery window', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 600000 };
  const create = jest
    .fn()
    .mockImplementationOnce(() => ({
      next: jest
        .fn()
        .mockResolvedValue(interrupted(errorInfoFromUnknown('use FDv1'), directive, 'normal')),
      close: jest.fn(),
    }))
    .mockImplementation(() => ({
      next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
      close: jest.fn(),
    }));
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [{ name: 'primary', create }],
    fdv1FallbackSynchronizer: undefined,
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(0);
  source.stop();

  await expect(running).resolves.toBeUndefined();
  jest.useRealTimers();
});

it('interrupts a pending failover wait on stop', async () => {
  jest.useFakeTimers();
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest
        .fn()
        .mockResolvedValue(interrupted(errorInfoFromUnknown('HTTP 401'), noFallback, 'unexpected')),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
    random: () => 0,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(0);
  source.stop();

  await expect(running).resolves.toBeUndefined();
  jest.useRealTimers();
});

it('reports INTERRUPTED and restarts FDv2 after a directive TTL without FDv1', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const statusCallback = jest.fn();
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const create = jest
    .fn()
    .mockImplementationOnce(() => ({
      next: jest
        .fn()
        .mockResolvedValue(interrupted(errorInfoFromUnknown('use FDv1'), directive, 'normal')),
      close: jest.fn(),
    }))
    .mockImplementationOnce(() => ({
      next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
      close: jest.fn(),
    }));
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [{ name: 'primary', create }],
    fdv1FallbackSynchronizer: undefined,
    conditions: { recoveryTimeoutMs: 30000 },
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), statusCallback, () => undefined);
  await jest.advanceTimersByTimeAsync(0);
  expect(statusCallback).toHaveBeenCalledWith(
    subsystem.DataSourceState.Interrupted,
    expect.objectContaining({ message: 'use FDv1' }),
  );
  expect(logger.info).toHaveBeenCalledWith('FDv2 retry scheduled in 60s.');
  await jest.advanceTimersByTimeAsync(60000);

  expect(create).toHaveBeenCalledTimes(2);
  expect(logger.info).toHaveBeenCalledWith('Fallback TTL elapsed, restarting FDv2 data sources.');
  expect(statusCallback).not.toHaveBeenCalledWith(
    subsystem.DataSourceState.Closed,
    expect.anything(),
  );
  source.stop();
  await running;
  jest.useRealTimers();
});

it('does not restart FDv2 before the recovery time when the directive TTL is shorter', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 };
  const create = jest
    .fn()
    .mockImplementationOnce(() => ({
      next: jest
        .fn()
        .mockResolvedValue(interrupted(errorInfoFromUnknown('use FDv1'), directive, 'normal')),
      close: jest.fn(),
    }))
    .mockImplementationOnce(() => ({
      next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
      close: jest.fn(),
    }));
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [{ name: 'primary', create }],
    fdv1FallbackSynchronizer: undefined,
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(0);
  expect(logger.info).toHaveBeenCalledWith('FDv2 retry scheduled in 300s.');

  await jest.advanceTimersByTimeAsync(1000);
  expect(create).toHaveBeenCalledTimes(1);

  await jest.advanceTimersByTimeAsync(299000);
  expect(create).toHaveBeenCalledTimes(2);
  expect(logger.info).toHaveBeenCalledWith('Fallback TTL elapsed, restarting FDv2 data sources.');
  source.stop();
  await running;
  jest.useRealTimers();
});

it('caps the recovery time floor at one hour when the recovery time is longer', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const create = jest
    .fn()
    .mockImplementationOnce(() => ({
      next: jest
        .fn()
        .mockResolvedValue(interrupted(errorInfoFromUnknown('use FDv1'), directive, 'normal')),
      close: jest.fn(),
    }))
    .mockImplementationOnce(() => ({
      next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
      close: jest.fn(),
    }));
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [{ name: 'primary', create }],
    fdv1FallbackSynchronizer: undefined,
    conditions: { recoveryTimeoutMs: 2 * 60 * 60 * 1000 },
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(0);
  expect(logger.info).toHaveBeenCalledWith('FDv2 retry scheduled in 3600s.');

  await jest.advanceTimersByTimeAsync(60 * 60 * 1000 - 1);
  expect(create).toHaveBeenCalledTimes(1);

  await jest.advanceTimersByTimeAsync(1);
  expect(create).toHaveBeenCalledTimes(2);
  source.stop();
  await running;
  jest.useRealTimers();
});

it('stops FDv1 before restarting FDv2 when the TTL elapses', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const primaryCreate = jest
    .fn()
    .mockImplementationOnce(() => ({
      next: jest.fn().mockResolvedValue(changeSet(payload, undefined, directive)),
      close: jest.fn(),
    }))
    .mockImplementationOnce(() => ({
      next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
      close: jest.fn(),
    }));
  const fdv1Close = jest.fn();
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
    fdv1FallbackSynchronizer: {
      name: 'fdv1',
      create: () => ({
        next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
        close: fdv1Close,
      }),
    },
    conditions: { recoveryTimeoutMs: 30000 },
    logger,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(60000);

  expect(primaryCreate).toHaveBeenCalledTimes(2);
  expect(fdv1Close).toHaveBeenCalled();
  expect(fdv1Close.mock.invocationCallOrder[0]).toBeLessThan(
    primaryCreate.mock.invocationCallOrder[1],
  );
  source.stop();
  await running;
  jest.useRealTimers();
});

it('replaces the pending TTL when FDv1 reports another directive', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const firstDirective = { fdv1Fallback: true, fdv1FallbackTtlMs: 30000 };
  const secondDirective = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const primaryCreate = jest
    .fn()
    .mockImplementationOnce(() => ({
      next: jest.fn().mockResolvedValue(interrupted(undefined, firstDirective, 'normal')),
      close: jest.fn(),
    }))
    .mockImplementation(() => ({
      next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
      close: jest.fn(),
    }));
  const fdv1Create = jest.fn(() => ({
    next: jest
      .fn()
      .mockResolvedValueOnce(valid(false, secondDirective))
      .mockReturnValueOnce(new Promise<FDv2SourceResult>(() => {})),
    close: jest.fn(),
  }));
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
    fdv1FallbackSynchronizer: { name: 'fdv1', create: fdv1Create },
    conditions: { recoveryTimeoutMs: 10000 },
    logger,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(30000);
  expect(primaryCreate).toHaveBeenCalledTimes(1);
  expect(fdv1Create).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(30000);

  expect(primaryCreate).toHaveBeenCalledTimes(2);
  expect(fdv1Create).toHaveBeenCalledTimes(1);
  source.stop();
  await running;
  jest.useRealTimers();
});

it('parks an unexpected directive result without starting another FDv2 source', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 };
  const create = jest
    .fn()
    .mockImplementationOnce(() => ({
      next: jest
        .fn()
        .mockResolvedValue(interrupted(errorInfoFromUnknown('HTTP 401'), directive, 'unexpected')),
      close: jest.fn(),
    }))
    .mockImplementation(() => ({
      next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
      close: jest.fn(),
    }));
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [{ name: 'primary', create }],
    conditions: { recoveryTimeoutMs: 1000 },
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(1000);
  expect(create).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(299000);

  expect(create).toHaveBeenCalledTimes(2);
  expect(logger.warn).toHaveBeenCalledWith(
    "Synchronizer 'primary' is backing off for 300s after an unexpected error (HTTP 401); it will be retried.",
  );
  source.stop();
  await running;
  jest.useRealTimers();
});

it('unparks FDv1 during directed fallback without starting FDv2 early', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 600000 };
  const primaryCreate = jest.fn(() => ({
    next: jest.fn().mockResolvedValue(interrupted(undefined, directive, 'normal')),
    close: jest.fn(),
  }));
  const fdv1Create = jest
    .fn()
    .mockImplementationOnce(() => ({
      next: jest
        .fn()
        .mockResolvedValue(
          interrupted(errorInfoFromUnknown('HTTP 401'), { fdv1Fallback: false }, 'unexpected'),
        ),
      close: jest.fn(),
    }))
    .mockImplementation(() => ({
      next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
      close: jest.fn(),
    }));
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
    fdv1FallbackSynchronizer: { name: 'fdv1', create: fdv1Create },
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(300000);

  expect(fdv1Create).toHaveBeenCalledTimes(2);
  expect(primaryCreate).toHaveBeenCalledTimes(1);
  source.stop();
  await running;
  jest.useRealTimers();
});

it('reaches the initialization fallback while a source reports frequent failures', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const next = jest.fn(
    () =>
      new Promise<FDv2SourceResult>((resolve) => {
        setTimeout(() => resolve(interrupted(undefined, noFallback)), 1000);
      }),
  );
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({ next, close: jest.fn() }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, pendingSynchronizer('fallback')],
    logger,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(11000);

  expect(logger.info).toHaveBeenCalledWith("Synchronizer 'fallback' is starting.");
  source.stop();
  await running;
  jest.useRealTimers();
});

it('recovers to a preferred source while the active source reports frequent results', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const primaryCreate = jest
    .fn()
    .mockImplementationOnce(() => ({
      next: jest
        .fn()
        .mockResolvedValue(interrupted(errorInfoFromUnknown('HTTP 401'), noFallback, 'unexpected')),
      close: jest.fn(),
    }))
    .mockImplementation(() => ({
      next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
      close: jest.fn(),
    }));
  const fallbackNext = jest.fn(
    () =>
      new Promise<FDv2SourceResult>((resolve) => {
        setTimeout(() => resolve(changeSet(payload, undefined, noFallback)), 1000);
      }),
  );
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [
      { name: 'primary', create: primaryCreate },
      { name: 'fallback', create: () => ({ next: fallbackNext, close: jest.fn() }) },
    ],
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(310000);

  expect(primaryCreate).toHaveBeenCalledTimes(2);
  source.stop();
  await running;
  jest.useRealTimers();
});

it.each(['partial', 'none'] as const)(
  'rejects an initializer %s payload and runs the next initializer',
  async (payloadType) => {
    const dataCallback = jest.fn();
    const onInitializersExhausted = jest.fn();
    const initializer: InitializerFactory = {
      name: 'cache',
      create: () => ({
        run: jest
          .fn()
          .mockResolvedValue(changeSet({ ...payload, type: payloadType }, undefined, noFallback)),
        close: jest.fn(),
      }),
    };
    const source = createFDv2DataSource({
      initializerFactories: [initializer],
      synchronizerFactories: [pendingSynchronizer('primary')],
      onInitializersExhausted,
      logger,
    });

    const running = source.start(dataCallback, jest.fn(), () => undefined);
    await waitFor(() => onInitializersExhausted.mock.calls.length > 0);

    expect(dataCallback).not.toHaveBeenCalled();
    expect(onInitializersExhausted).toHaveBeenCalledTimes(1);
    source.stop();
    await running;
  },
);

it('engages FDv1 for a fallback-marked partial initializer payload without applying it', async () => {
  const dataCallback = jest.fn();
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const initializer: InitializerFactory = {
    name: 'cache',
    create: () => ({
      run: jest
        .fn()
        .mockResolvedValue(changeSet({ ...payload, type: 'partial' }, undefined, directive)),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [initializer],
    synchronizerFactories: [],
    fdv1FallbackSynchronizer: pendingSynchronizer('fdv1'),
    logger,
  });

  const running = source.start(dataCallback, jest.fn(), () => undefined);
  await waitFor(() =>
    (logger.info as jest.Mock).mock.calls.some(
      (call) => call[0] === "Synchronizer 'fdv1' is starting.",
    ),
  );

  // The directive is honored (FDv1 engaged) but the non-full delta is never delivered.
  expect(dataCallback).not.toHaveBeenCalled();
  source.stop();
  await running;
});

it.each(['partial', 'none'] as const)(
  'keeps the fallback directive when a basis-less synchronizer %s changeSet is rejected',
  async (payloadType) => {
    const dataCallback = jest.fn();
    const statusCallback = jest.fn();
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
    const next = jest
      .fn()
      .mockResolvedValueOnce(changeSet({ ...payload, type: payloadType }, undefined, directive))
      .mockReturnValueOnce(new Promise<FDv2SourceResult>(() => {}));
    const primary: SynchronizerFactory = {
      name: 'primary',
      create: () => ({ next, close: jest.fn() }),
    };
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [primary],
      fdv1FallbackSynchronizer: pendingSynchronizer('fdv1'),
      conditions: { recoveryTimeoutMs: 30000 },
      logger,
    });

    const running = source.start(dataCallback, statusCallback, () => undefined);
    await waitFor(() =>
      (logger.info as jest.Mock).mock.calls.some(
        (call) => call[0] === "Synchronizer 'fdv1' is starting.",
      ),
    );

    // The rejected payload is not delivered and the server's directive (with its
    // TTL) survives the rejection so FDv1 is engaged.
    expect(dataCallback).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith('FDv2 retry scheduled in 60s.');
    source.stop();
    await running;
  },
);

it('rejects a delta from a synchronizer whose request carried no basis', async () => {
  const delta: internal.Payload = {
    version: 1,
    state: 'selector-2',
    type: 'partial',
    updates: [],
  };
  const dataCallback = jest.fn();
  const statusCallback = jest.fn();
  const next = jest
    .fn()
    .mockResolvedValueOnce(changeSet(delta, undefined, noFallback))
    .mockReturnValueOnce(new Promise<FDv2SourceResult>(() => {}));
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({ next, close: jest.fn() }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  const running = source.start(dataCallback, statusCallback, () => undefined);
  await waitFor(() => next.mock.calls.length >= 2);

  expect(dataCallback).not.toHaveBeenCalled();
  expect(statusCallback).toHaveBeenCalledWith(
    subsystem.DataSourceState.Interrupted,
    expect.any(Error),
  );
  source.stop();
  await running;
});

it('applies a delta from a synchronizer whose request carried a basis', async () => {
  const delta: internal.Payload = {
    version: 1,
    state: 'selector-2',
    type: 'partial',
    updates: [],
  };
  const dataCallback = jest.fn();
  const statusCallback = jest.fn();
  const next = jest
    .fn()
    .mockResolvedValueOnce(changeSet(delta, undefined, noFallback))
    .mockReturnValueOnce(new Promise<FDv2SourceResult>(() => {}));
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({ next, close: jest.fn() }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  const running = source.start(dataCallback, statusCallback, () => 'selector-1');
  await waitFor(() => dataCallback.mock.calls.length > 0);

  expect(dataCallback).toHaveBeenCalledWith(false, { initMetadata: undefined, payload: delta });
  expect(statusCallback).toHaveBeenCalledWith(subsystem.DataSourceState.Valid, undefined);
  source.stop();
  await running;
});

it('keeps one result subscription across condition ticks on an idle read', async () => {
  jest.useFakeTimers();
  let subscriptions = 0;
  const derived: Promise<FDv2SourceResult>[] = [];
  const idle: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: () => {
        const pending = new Promise<FDv2SourceResult>(() => {});
        // A thenable that records every subscription to the pending read,
        // including derived promises that a later Promise.race would
        // subscribe to.
        return {
          then: (
            onFulfilled: ((value: FDv2SourceResult) => void) | undefined,
            onRejected: ((reason: unknown) => void) | undefined,
          ) => {
            subscriptions += 1;
            const derivedPromise = pending.then(
              onFulfilled,
              onRejected,
            ) as unknown as Promise<FDv2SourceResult>;
            derived.push(derivedPromise);
            return derivedPromise;
          },
        } as unknown as Promise<FDv2SourceResult>;
      },
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [idle],
    logger,
  });

  const raceSpy = jest.spyOn(Promise, 'race');
  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(100000);

  // Each Promise.race over the read's promise (or a derivative of it) is a
  // subscription too, so a per-tick race would accumulate one reaction per tick.
  const raceMemberships = raceSpy.mock.calls
    .flatMap((call) => call[0] as unknown as Promise<unknown>[])
    .filter((waiter) => derived.includes(waiter as Promise<FDv2SourceResult>)).length;
  expect(raceSpy.mock.calls.length).toBeGreaterThan(10);
  expect(subscriptions).toBe(1);
  expect(raceMemberships).toBe(0);
  source.stop();
  await running;
  jest.useRealTimers();
  raceSpy.mockRestore();
});

it('engages FDv1 when the one-shot initializer gets a zero-payload body with a directive', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const headers = { 'x-ld-envid': 'envKey' };
  const requestor = {
    requestAllData: jest.fn((cb) =>
      cb(undefined, '{"events":[]}', headers, true, { ...directive }),
    ),
  };
  const dataCallback = jest.fn();
  const source = createFDv2DataSource({
    initializerFactories: [
      {
        name: 'oneshot',
        create: () => new OneShotInitializerFDv2(requestor as unknown as Requestor, logger),
      },
    ],
    synchronizerFactories: [pendingSynchronizer('primary')],
    fdv1FallbackSynchronizer: pendingSynchronizer('fdv1'),
    logger,
  });

  const running = source.start(dataCallback, jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(0);

  // The zero-payload response must not resolve as a plain shutdown that moves on to the
  // ordinary synchronizers; the directive must engage FDv1 instead.
  expect(logger.info).toHaveBeenCalledWith("Synchronizer 'fdv1' is starting.");
  expect(logger.info).not.toHaveBeenCalledWith("Synchronizer 'primary' is starting.");
  expect(dataCallback).not.toHaveBeenCalled();
  source.stop();
  await running;
  jest.useRealTimers();
});

it('engages FDv1 when the primary FDv2 poll returns a zero-payload body with a directive', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const headers = { 'x-ld-envid': 'envKey' };
  const requestor = {
    requestAllData: jest.fn((cb) =>
      cb(undefined, '{"events":[]}', headers, true, { ...directive }),
    ),
  };
  const primary = new PollingProcessorFDv2(requestor as unknown as Requestor, 30, logger);
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [{ name: 'primary', create: () => primary }],
    fdv1FallbackSynchronizer: pendingSynchronizer('fdv1'),
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(0);

  expect(logger.info).toHaveBeenCalledWith("Synchronizer 'fdv1' is starting.");
  source.stop();
  await running;
  jest.useRealTimers();
});

it('reports a throwing selector through the outer handler without an unhandled rejection', async () => {
  const statusCallback = jest.fn();
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn(() => {
        throw new Error('next exploded');
      }),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  // The selector throws on the same iteration where next() already produced a rejected
  // read. The rejection must already carry its handler by the time the selector throw
  // unwinds the loop, or Node's unhandled-rejection detection fails the suite.
  await source.start(jest.fn(), statusCallback, () => {
    throw new Error('selector exploded');
  });

  expect(logger.error).toHaveBeenCalledWith(
    "Orchestration error running synchronizer 'primary': Error: selector exploded",
  );
  expect(statusCallback).toHaveBeenLastCalledWith(
    subsystem.DataSourceState.Closed,
    expect.objectContaining({ message: 'selector exploded' }),
  );
});

it('keeps every per-tick race waiter short-lived while a recovery timer is active', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 3600000 };
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn().mockResolvedValue(changeSet(payload, undefined, directive)),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    fdv1FallbackSynchronizer: pendingSynchronizer('fdv1'),
    logger,
  });

  const raceSpy = jest.spyOn(Promise, 'race');
  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(100000);

  // The long-lived recovery promise is subscribed exactly once per timer identity, so no
  // single waiter may appear in two races; a per-tick membership would grow with ticks.
  const waiters = raceSpy.mock.calls.flatMap((call) => call[0] as unknown as Promise<unknown>[]);
  const membershipCounts = new Map<Promise<unknown>, number>();
  waiters.forEach((waiter) =>
    membershipCounts.set(waiter, (membershipCounts.get(waiter) ?? 0) + 1),
  );
  const repeated = [...membershipCounts.entries()].filter(([, count]) => count > 1);
  expect(raceSpy.mock.calls.length).toBeGreaterThan(10);
  expect(repeated).toEqual([]);
  source.stop();
  await running;
  jest.useRealTimers();
  raceSpy.mockRestore();
});

it('delivers a result that settles in the same checkpoint as the tick it loses to', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  let readResolve: (result: FDv2SourceResult) => void = () => {};
  const next = jest
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<FDv2SourceResult>((resolve) => {
          readResolve = resolve;
        }),
    )
    .mockReturnValue(new Promise<FDv2SourceResult>(() => {}));
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({ next, close: jest.fn() }),
  };
  const dataCallback = jest.fn();
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  const running = source.start(dataCallback, jest.fn(), () => 'selector-1');
  await jest.advanceTimersByTimeAsync(0);
  expect(next).toHaveBeenCalledTimes(1);
  expect(dataCallback).not.toHaveBeenCalled();

  // The condition tick settles first and the read settles before the loop's
  // continuation resumes, so the result must survive the lost race.
  jest.advanceTimersByTime(CONDITION_CHECK_INTERVAL_MS);
  readResolve(changeSet(payload, undefined, noFallback));
  await jest.advanceTimersByTimeAsync(CONDITION_CHECK_INTERVAL_MS);

  expect(dataCallback).toHaveBeenCalledWith(true, { initMetadata: undefined, payload });
  source.stop();
  await running;
  jest.useRealTimers();
});

it('restarts FDv2 at the deadline when recovery settles in the same checkpoint as a tick', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const primaryCreate = jest
    .fn()
    .mockImplementationOnce(() => ({
      next: jest.fn().mockResolvedValue(changeSet(payload, undefined, directive)),
      close: jest.fn(),
    }))
    .mockImplementation(() => ({
      next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
      close: jest.fn(),
    }));
  const fdv1Next = jest
    .fn()
    .mockResolvedValueOnce(valid(false, directive))
    .mockReturnValue(new Promise<FDv2SourceResult>(() => {}));
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
    fdv1FallbackSynchronizer: {
      name: 'fdv1',
      create: () => ({ next: fdv1Next, close: jest.fn() }),
    },
    conditions: { recoveryTimeoutMs: 30000 },
    logger,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(0);
  expect(fdv1Next).toHaveBeenCalledTimes(2);
  expect(logger.info).toHaveBeenCalledWith('FDv2 retry scheduled in 60s.');

  // The condition tick settles first and the recovery timer settles before the
  // loop's continuation resumes; the recovery deadline must still be honored.
  jest.advanceTimersByTime(CONDITION_CHECK_INTERVAL_MS);
  jest.advanceTimersByTime(60000 - CONDITION_CHECK_INTERVAL_MS);
  await jest.advanceTimersByTimeAsync(CONDITION_CHECK_INTERVAL_MS);

  expect(primaryCreate).toHaveBeenCalledTimes(2);
  expect(logger.info).toHaveBeenCalledWith('Fallback TTL elapsed, restarting FDv2 data sources.');
  source.stop();
  await running;
  jest.useRealTimers();
});

it('parks a synchronizer whose next call throws and fails over', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const statusCallback = jest.fn();
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn(() => {
        throw new Error('createEventSource failed');
      }),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, pendingSynchronizer('fallback')],
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), statusCallback, () => undefined);
  await jest.advanceTimersByTimeAsync(0);
  expect(logger.warn).toHaveBeenCalledWith(
    "Synchronizer 'primary' is backing off for 300s after an unexpected error (createEventSource failed); it will be retried.",
  );
  // The synchronous throw must surface as an interruption like a rejected read,
  // not park the source silently while the data source still reports valid.
  expect(statusCallback).toHaveBeenCalledWith(
    subsystem.DataSourceState.Interrupted,
    expect.objectContaining({ message: 'createEventSource failed' }),
  );
  await jest.advanceTimersByTimeAsync(1000);

  expect(logger.info).toHaveBeenCalledWith("Synchronizer 'fallback' is starting.");
  expect(statusCallback).not.toHaveBeenCalledWith(
    subsystem.DataSourceState.Closed,
    expect.anything(),
  );
  source.stop();
  await running;
  jest.useRealTimers();
});

it('parks a synchronizer whose next call rejects and fails over', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const statusCallback = jest.fn();
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn().mockRejectedValue(new Error('next failed')),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, pendingSynchronizer('fallback')],
    logger,
    random: () => 0,
    now: () => Date.now(),
  });

  const running = source.start(jest.fn(), statusCallback, () => undefined);
  await jest.advanceTimersByTimeAsync(0);
  expect(logger.warn).toHaveBeenCalledWith(
    "Synchronizer 'primary' is backing off for 300s after an unexpected error (next failed); it will be retried.",
  );
  await jest.advanceTimersByTimeAsync(1000);

  expect(logger.info).toHaveBeenCalledWith("Synchronizer 'fallback' is starting.");
  expect(statusCallback).not.toHaveBeenCalledWith(
    subsystem.DataSourceState.Closed,
    expect.anything(),
  );
  source.stop();
  await running;
  jest.useRealTimers();
});

describe('given the real polling processor as the FDv1 fallback synchronizer', () => {
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const headers = { 'x-ld-envid': 'envKey' };

  afterEach(() => {
    jest.useRealTimers();
  });

  it('keeps polling after a repeated directive on a successful response', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(0);
    const fdv1Body = JSON.stringify({ flags: { flagA: { version: 456 } }, segments: {} });
    const requestor = {
      requestAllData: jest.fn((cb) => cb(undefined, fdv1Body, headers, true, { ...directive })),
    };
    const fdv1Processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      1,
      logger,
      true,
    );
    const primary: SynchronizerFactory = {
      name: 'primary',
      create: () => ({
        next: jest
          .fn()
          .mockResolvedValue(interrupted(errorInfoFromUnknown('use FDv1'), directive, 'normal')),
        close: jest.fn(),
      }),
    };
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [primary],
      fdv1FallbackSynchronizer: { name: 'fdv1', create: () => fdv1Processor },
      logger,
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(3000);

    expect(requestor.requestAllData.mock.calls.length).toBeGreaterThanOrEqual(3);
    source.stop();
    await running;
  });

  it('keeps polling after a repeated directive on a recoverable error response', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(0);
    const requestor = {
      requestAllData: jest.fn((cb) => cb({ status: 503 }, undefined, headers, true, directive)),
    };
    const fdv1Processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      1,
      logger,
      true,
    );
    const primary: SynchronizerFactory = {
      name: 'primary',
      create: () => ({
        next: jest
          .fn()
          .mockResolvedValue(interrupted(errorInfoFromUnknown('use FDv1'), directive, 'normal')),
        close: jest.fn(),
      }),
    };
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [primary],
      fdv1FallbackSynchronizer: { name: 'fdv1', create: () => fdv1Processor },
      logger,
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(3000);

    expect(requestor.requestAllData.mock.calls.length).toBeGreaterThanOrEqual(3);
    source.stop();
    await running;
  });

  it('keeps polling after a repeated directive on an up-to-date (304) response', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(0);
    const requestor = {
      requestAllData: jest.fn((cb) => cb(undefined, null, headers, true, { ...directive })),
    };
    const fdv1Processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      1,
      logger,
      true,
    );
    const primary: SynchronizerFactory = {
      name: 'primary',
      create: () => ({
        next: jest
          .fn()
          .mockResolvedValue(interrupted(errorInfoFromUnknown('use FDv1'), directive, 'normal')),
        close: jest.fn(),
      }),
    };
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [primary],
      fdv1FallbackSynchronizer: { name: 'fdv1', create: () => fdv1Processor },
      logger,
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(3000);

    expect(requestor.requestAllData.mock.calls.length).toBeGreaterThanOrEqual(3);
    source.stop();
    await running;
  });

  it('keeps polling after a repeated directive on a malformed response body', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(0);
    const requestor = {
      requestAllData: jest.fn((cb) => cb(undefined, '{not json', headers, true, { ...directive })),
    };
    const fdv1Processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      1,
      logger,
      true,
    );
    const primary: SynchronizerFactory = {
      name: 'primary',
      create: () => ({
        next: jest
          .fn()
          .mockResolvedValue(interrupted(errorInfoFromUnknown('use FDv1'), directive, 'normal')),
        close: jest.fn(),
      }),
    };
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [primary],
      fdv1FallbackSynchronizer: { name: 'fdv1', create: () => fdv1Processor },
      logger,
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(3000);

    expect(requestor.requestAllData.mock.calls.length).toBeGreaterThanOrEqual(3);
    source.stop();
    await running;
  });
});
