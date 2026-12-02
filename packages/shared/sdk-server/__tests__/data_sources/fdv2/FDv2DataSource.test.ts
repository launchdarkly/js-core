import { internal, subsystem } from '@launchdarkly/js-sdk-common';
import type { LDLogger } from '@launchdarkly/js-sdk-common';

import { createFDv2DataSource } from '../../../src/data_sources/fdv2/FDv2DataSource';
import waitFor from '../../waitFor';

const { changeSet, errorInfoFromUnknown, interrupted, terminalError } = internal;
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

it('blocks a terminal source and closes when every source is exhausted', async () => {
  const statusCallback = jest.fn();
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest
        .fn()
        .mockResolvedValue(terminalError(errorInfoFromUnknown('rejected'), noFallback)),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  await source.start(jest.fn(), statusCallback, () => undefined);

  expect(statusCallback).toHaveBeenLastCalledWith(
    subsystem.DataSourceState.Closed,
    expect.objectContaining({ message: 'All data sources exhausted without receiving data.' }),
  );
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
