import { internal, subsystem } from '@launchdarkly/js-sdk-common';
import type { LDLogger } from '@launchdarkly/js-sdk-common';

import { createFDv2DataSource } from '../../../src/data_sources/fdv2/FDv2DataSource';
import OneShotInitializerFDv2 from '../../../src/data_sources/OneShotInitializerFDv2';
import PollingProcessorFDv2 from '../../../src/data_sources/PollingProcessorFDv2';
import Requestor from '../../../src/data_sources/Requestor';
import waitFor from '../../waitFor';

const {
  changeSet,
  errorInfoFromHttpError,
  errorInfoFromUnknown,
  goodbye,
  interrupted,
  shutdown,
  valid,
} = internal;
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
    create: () => {
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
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

it('blocks a source that shuts down with an unexpected failure', async () => {
  const onSourceError = jest.fn();
  const secondCreate = jest.fn();
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest
        .fn()
        .mockResolvedValue(shutdown(errorInfoFromUnknown('rejected'), noFallback, 'unexpected')),
      close: jest.fn(),
    }),
  };
  const second: SynchronizerFactory = {
    name: 'second',
    create: () => {
      secondCreate();
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest
          .fn()
          .mockResolvedValueOnce(changeSet(payload, undefined, noFallback))
          .mockReturnValue(
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
          ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const statusCallback = jest.fn();
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, second],
    onSourceError,
    logger,
  });

  const running = source.start(jest.fn(), statusCallback, () => undefined);
  await waitFor(() => secondCreate.mock.calls.length === 1);
  expect(secondCreate).toHaveBeenCalledTimes(1);
  expect(onSourceError).toHaveBeenCalledWith(expect.objectContaining({ message: 'rejected' }));
  expect(statusCallback).toHaveBeenCalledWith(
    subsystem.DataSourceState.Interrupted,
    expect.objectContaining({ message: 'rejected' }),
  );
  source.stop();
  await running;
});

it('reports the initializer shutdown error and logs the failure', async () => {
  const statusCallback = jest.fn();
  const initializer: InitializerFactory = {
    name: 'cache',
    create: () => ({
      run: jest
        .fn()
        .mockResolvedValue(shutdown(errorInfoFromUnknown('rejected'), noFallback, 'normal')),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [initializer],
    synchronizerFactories: [pendingSynchronizer('primary')],
    logger,
  });

  const running = source.start(jest.fn(), statusCallback, () => undefined);
  await waitFor(() =>
    statusCallback.mock.calls.some((call) => call[0] === subsystem.DataSourceState.Interrupted),
  );
  expect(statusCallback).toHaveBeenCalledWith(
    subsystem.DataSourceState.Interrupted,
    expect.objectContaining({ message: 'rejected' }),
  );
  expect(logger.warn).toHaveBeenCalledWith("Initializer 'cache' failed: rejected");
  source.stop();
  await running;
});

it('notifies when a directed fallback has no FDv1 fallback', async () => {
  const onUnrecoverableError = jest.fn();
  const statusCallback = jest.fn();
  const partial = { ...payload, type: 'partial' as const };
  const initializer: InitializerFactory = {
    name: 'initializer',
    create: () => ({
      run: jest.fn().mockResolvedValue(changeSet(partial, undefined, { fdv1Fallback: true })),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [initializer],
    synchronizerFactories: [],
    onUnrecoverableError,
    logger,
  });

  jest.useFakeTimers();
  try {
    const running = source.start(jest.fn(), statusCallback, () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(onUnrecoverableError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Initializer response was not a full basis.' }),
    );
    expect(statusCallback).toHaveBeenLastCalledWith(
      subsystem.DataSourceState.Interrupted,
      expect.objectContaining({ message: 'Initializer response was not a full basis.' }),
    );
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('notifies when a synchronizer-directed fallback has no FDv1 fallback', async () => {
  const onUnrecoverableError = jest.fn();
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn().mockResolvedValue(changeSet(payload, undefined, { fdv1Fallback: true })),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    onUnrecoverableError,
    logger,
  });

  jest.useFakeTimers();
  try {
    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(onUnrecoverableError).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          'The server directed FDv1 fallback and no FDv1 fallback synchronizer is configured.',
      }),
    );
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('fails over when a synchronizer next() rejects', async () => {
  const onSourceError = jest.fn();
  const secondCreate = jest.fn();
  const statusCallback = jest.fn();
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn().mockRejectedValue(new Error('boom')),
      close: jest.fn(),
    }),
  };
  const second: SynchronizerFactory = {
    name: 'second',
    create: () => {
      secondCreate();
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, second],
    onSourceError,
    logger,
  });

  const running = source.start(jest.fn(), statusCallback, () => undefined);
  await waitFor(() => secondCreate.mock.calls.length === 1);
  expect(secondCreate).toHaveBeenCalledTimes(1);
  expect(onSourceError).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }));
  expect(statusCallback).toHaveBeenCalledWith(
    subsystem.DataSourceState.Interrupted,
    expect.objectContaining({ message: 'boom' }),
  );
  expect(statusCallback).not.toHaveBeenCalledWith(
    subsystem.DataSourceState.Closed,
    expect.anything(),
  );
  source.stop();
  await running;
});

it('fails over when a synchronizer next() throws synchronously', async () => {
  const secondCreate = jest.fn();
  const statusCallback = jest.fn();
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn(() => {
        throw new Error('sync boom');
      }),
      close: jest.fn(),
    }),
  };
  const second: SynchronizerFactory = {
    name: 'second',
    create: () => {
      secondCreate();
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, second],
    logger,
  });

  const running = source.start(jest.fn(), statusCallback, () => undefined);
  await waitFor(() => secondCreate.mock.calls.length === 1);
  expect(secondCreate).toHaveBeenCalledTimes(1);
  expect(statusCallback).toHaveBeenCalledWith(
    subsystem.DataSourceState.Interrupted,
    expect.objectContaining({ message: 'sync boom' }),
  );
  source.stop();
  await running;
});

it('fails over when a synchronizer rejects with a hostile value', async () => {
  const secondCreate = jest.fn();
  const hostile = {
    [Symbol.toPrimitive]() {
      throw new Error('hostile');
    },
  };
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn().mockRejectedValue(hostile),
      close: jest.fn(),
    }),
  };
  const second: SynchronizerFactory = {
    name: 'second',
    create: () => {
      secondCreate();
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, second],
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => secondCreate.mock.calls.length === 1);
  expect(secondCreate).toHaveBeenCalledTimes(1);
  source.stop();
  await running;
});

it('fails over when a synchronizer rejects with a hostile Error', async () => {
  const secondCreate = jest.fn();
  class HostileError extends Error {
    override toString(): string {
      throw new Error('hostile stringification');
    }
  }
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn().mockRejectedValue(new HostileError('rejected')),
      close: jest.fn(),
    }),
  };
  const second: SynchronizerFactory = {
    name: 'second',
    create: () => {
      secondCreate();
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, second],
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => secondCreate.mock.calls.length === 1);
  expect(secondCreate).toHaveBeenCalledTimes(1);
  source.stop();
  await running;
});

it('applies a delta after a full payload without an external selector', async () => {
  let selector: string | undefined;
  const dataCallback = jest.fn((_: boolean, data: any) => {
    if (data.payload.type !== 'none') {
      selector = data.payload.state || undefined;
    }
  });
  const statusCallback = jest.fn();
  const partial = { ...payload, state: 'basis-2', type: 'partial' as const };
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => {
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest
          .fn()
          .mockResolvedValueOnce(changeSet(payload, undefined, noFallback))
          .mockResolvedValueOnce(changeSet(partial, undefined, noFallback))
          .mockReturnValue(
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
          ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  const running = source.start(dataCallback, statusCallback, () => selector);
  await waitFor(() => dataCallback.mock.calls.length === 2);
  expect(dataCallback).toHaveBeenCalledTimes(2);
  expect(statusCallback).not.toHaveBeenCalledWith(
    subsystem.DataSourceState.Interrupted,
    expect.anything(),
  );
  source.stop();
  await running;
});

it('rejects a delta after a selector-less full payload with a stale selector', async () => {
  let selector: string | undefined = 'stale-basis';
  const dataCallback = jest.fn((_: boolean, data: any) => {
    if (data.payload.type !== 'none') {
      selector = data.payload.state || undefined;
    }
  });
  const statusCallback = jest.fn();
  const selectorlessFull = { ...payload, state: '' };
  const partial = { ...payload, state: 'basis-3', type: 'partial' as const };
  let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest
        .fn()
        .mockResolvedValueOnce(changeSet(payload, undefined, noFallback))
        .mockResolvedValueOnce(changeSet(selectorlessFull, undefined, noFallback))
        .mockResolvedValueOnce(changeSet(partial, undefined, noFallback))
        .mockReturnValue(
          new Promise<FDv2SourceResult>((resolve) => {
            resolveRead = resolve;
          }),
        ),
      close: jest.fn(() => {
        resolveRead?.(shutdown());
      }),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  const running = source.start(dataCallback, statusCallback, () => selector);
  await waitFor(() =>
    statusCallback.mock.calls.some((call) => call[0] === subsystem.DataSourceState.Interrupted),
  );
  expect(dataCallback).toHaveBeenCalledTimes(2);
  source.stop();
  await running;
});

it('reports closed when the data callback throws a hostile value', async () => {
  const statusCallback = jest.fn();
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
  const hostile = {
    [Symbol.toPrimitive]() {
      throw new Error('hostile');
    },
  };

  await expect(
    source.start(
      () => {
        throw hostile;
      },
      statusCallback,
      () => undefined,
    ),
  ).resolves.toBeUndefined();

  expect(statusCallback).toHaveBeenLastCalledWith(
    subsystem.DataSourceState.Closed,
    expect.objectContaining({ message: 'Unknown error' }),
  );
});

it('uses the current selector getter after restart', async () => {
  const dataCallback = jest.fn();
  const observedSelectors: Array<string | undefined> = [];
  const selectorlessFull = { ...payload, state: '' };
  const partial = { ...payload, state: 'basis-3', type: 'partial' as const };
  let createCount = 0;
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: (selectorGetter) => {
      createCount += 1;
      observedSelectors.push(selectorGetter());
      const result = createCount === 1 ? selectorlessFull : partial;
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest
          .fn()
          .mockResolvedValueOnce(changeSet(result, undefined, noFallback))
          .mockReturnValue(
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
          ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  const firstRun = source.start(dataCallback, jest.fn(), () => undefined);
  await waitFor(() => dataCallback.mock.calls.length === 1);
  source.stop();
  await firstRun;

  const secondRun = source.start(dataCallback, jest.fn(), () => 'stale-basis');
  await waitFor(() => dataCallback.mock.calls.length === 2);
  expect(dataCallback).toHaveBeenCalledTimes(2);
  expect(observedSelectors).toEqual([undefined, 'stale-basis']);
  source.stop();
  await secondRun;
});

it('cleans up and starts again when the initial status callback throws', async () => {
  const statusCallback = jest.fn((state: subsystem.DataSourceState) => {
    if (state === subsystem.DataSourceState.Initializing) {
      throw new Error('status boom');
    }
  });
  let createCount = 0;
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => {
      createCount += 1;
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  await expect(source.start(jest.fn(), statusCallback, () => undefined)).resolves.toBeUndefined();
  expect(createCount).toBe(0);
  expect(statusCallback).toHaveBeenCalledWith(subsystem.DataSourceState.Closed, expect.anything());

  const secondStatus = jest.fn();
  const running = source.start(jest.fn(), secondStatus, () => undefined);
  await waitFor(() => createCount === 1);
  expect(secondStatus).toHaveBeenCalledWith(subsystem.DataSourceState.Initializing, undefined);
  source.stop();
  await running;
});

it('reuses the tracked run when the initial status callback reenters start', async () => {
  let nested: unknown;
  let source: ReturnType<typeof createFDv2DataSource>;
  const statusCallback = jest.fn((state: subsystem.DataSourceState) => {
    if (state === subsystem.DataSourceState.Initializing) {
      nested = source.start(jest.fn(), jest.fn(), () => undefined);
    }
  });
  let createCount = 0;
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => {
      createCount += 1;
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  const running = source.start(jest.fn(), statusCallback, () => undefined);
  expect(nested).toBe(running);
  await waitFor(() => createCount === 1);
  expect(createCount).toBe(1);
  source.stop();
  await running;
});

it('fails over when closing a failed synchronizer throws', async () => {
  const secondCreate = jest.fn();
  const statusCallback = jest.fn();
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest
        .fn()
        .mockResolvedValue(shutdown(errorInfoFromUnknown('rejected'), noFallback, 'unexpected')),
      close: jest.fn(() => {
        throw new Error('close boom');
      }),
    }),
  };
  const second: SynchronizerFactory = {
    name: 'second',
    create: () => {
      secondCreate();
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, second],
    logger,
  });

  const running = source.start(jest.fn(), statusCallback, () => undefined);
  await waitFor(() => secondCreate.mock.calls.length === 1);
  expect(secondCreate).toHaveBeenCalledTimes(1);
  expect(statusCallback).toHaveBeenCalledWith(
    subsystem.DataSourceState.Interrupted,
    expect.objectContaining({ message: 'rejected' }),
  );
  expect(logger.warn).toHaveBeenCalledWith('Failed to close source primary: close boom');
  source.stop();
  await running;
});

it('passes the applied full selector to a replacement synchronizer', async () => {
  let selector: string | undefined = 'stale-basis';
  const dataCallback = jest.fn((_: boolean, data: any) => {
    if (data.payload.type !== 'none') {
      selector = data.payload.state || undefined;
    }
  });
  const selectorlessFull = { ...payload, state: '' };
  const observedSelectors: Array<string | undefined> = [];
  let createCount = 0;
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest
        .fn()
        .mockResolvedValueOnce(changeSet(selectorlessFull, undefined, noFallback))
        .mockResolvedValueOnce(
          shutdown(errorInfoFromUnknown('rejected'), noFallback, 'unexpected'),
        ),
      close: jest.fn(),
    }),
  };
  const fallback: SynchronizerFactory = {
    name: 'fallback',
    create: (selectorGetter) => {
      createCount += 1;
      observedSelectors.push(selectorGetter());
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, fallback],
    logger,
  });

  const running = source.start(dataCallback, jest.fn(), () => selector);
  await waitFor(() => createCount === 1);
  expect(observedSelectors).toEqual([undefined]);
  source.stop();
  await running;
});

it('blocks a source that reports an interrupted unexpected failure', async () => {
  const secondCreate = jest.fn();
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest
        .fn()
        .mockResolvedValue(interrupted(errorInfoFromUnknown('rejected'), noFallback, 'unexpected')),
      close: jest.fn(),
    }),
  };
  const second: SynchronizerFactory = {
    name: 'second',
    create: () => {
      secondCreate();
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest
          .fn()
          .mockResolvedValueOnce(changeSet(payload, undefined, noFallback))
          .mockReturnValue(
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
          ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, second],
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => secondCreate.mock.calls.length === 1);
  expect(secondCreate).toHaveBeenCalledTimes(1);
  source.stop();
  await running;
});

it('preserves the invalid-initializer error when a directive has no FDv1 fallback', async () => {
  const statusCallback = jest.fn();
  const partial = { ...payload, type: 'partial' as const };
  const initializer: InitializerFactory = {
    name: 'initializer',
    create: () => ({
      run: jest.fn().mockResolvedValue(changeSet(partial, undefined, { fdv1Fallback: true })),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [initializer],
    synchronizerFactories: [],
    logger,
  });

  jest.useFakeTimers();
  try {
    const running = source.start(jest.fn(), statusCallback, () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(statusCallback).toHaveBeenLastCalledWith(
      subsystem.DataSourceState.Interrupted,
      expect.objectContaining({ message: 'Initializer response was not a full basis.' }),
    );
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('preserves the basis-less delta error when a directive has no FDv1 fallback', async () => {
  const statusCallback = jest.fn();
  const partial = { ...payload, type: 'partial' as const };
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn().mockResolvedValue(changeSet(partial, undefined, { fdv1Fallback: true })),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  jest.useFakeTimers();
  try {
    const running = source.start(jest.fn(), statusCallback, () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(statusCallback).toHaveBeenLastCalledWith(
      subsystem.DataSourceState.Interrupted,
      expect.objectContaining({
        message: 'Received a delta or up-to-date response without a basis.',
      }),
    );
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('requires a new valid interval for recovery after a goodbye', async () => {
  jest.useFakeTimers();
  try {
    let time = 0;
    const primaryCreate = jest.fn();
    const primary: SynchronizerFactory = {
      name: 'primary',
      create: () => {
        primaryCreate();
        let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
        return {
          next: jest
            .fn()
            .mockResolvedValueOnce(interrupted(undefined, noFallback))
            .mockReturnValue(
              new Promise<FDv2SourceResult>((resolve) => {
                resolveRead = resolve;
              }),
            ),
          close: jest.fn(() => {
            resolveRead?.(shutdown());
          }),
        };
      },
    };
    let fallbackResolve: ((r: FDv2SourceResult) => void) | undefined;
    const fallback: SynchronizerFactory = {
      name: 'fallback',
      create: () => ({
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              fallbackResolve = resolve;
            }),
        ),
        close: jest.fn(() => {
          fallbackResolve?.(shutdown());
        }),
      }),
    };
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [primary, fallback],
      conditions: { initFallbackTimeoutMs: false, fallbackTimeoutMs: 0, recoveryTimeoutMs: 5 },
      now: () => time,
      logger,
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(primaryCreate).toHaveBeenCalledTimes(1);

    time = 10000;
    await jest.advanceTimersByTimeAsync(10000);
    expect(fallbackResolve).toBeDefined();

    fallbackResolve?.(changeSet(payload, undefined, noFallback));
    await jest.advanceTimersByTimeAsync(0);
    fallbackResolve?.(goodbye('migrate'));
    await jest.advanceTimersByTimeAsync(0);

    time = 20000;
    await jest.advanceTimersByTimeAsync(10000);
    expect(primaryCreate).toHaveBeenCalledTimes(1);

    fallbackResolve?.(changeSet(payload, undefined, noFallback));
    await jest.advanceTimersByTimeAsync(0);

    time = 30000;
    await jest.advanceTimersByTimeAsync(10000);
    expect(primaryCreate).toHaveBeenCalledTimes(2);

    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('reports INTERRUPTED and restarts a single source at its unpark time', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const statusCallback = jest.fn();
    const create = jest.fn(() => ({
      next: jest
        .fn()
        .mockResolvedValue(shutdown(errorInfoFromUnknown('rejected'), noFallback, 'unexpected')),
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
      expect.objectContaining({ message: 'rejected' }),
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
  } finally {
    jest.useRealTimers();
  }
});

it('parks an unexpected failure and starts the next source after failover delay', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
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
  } finally {
    jest.useRealTimers();
  }
});

it('fails over on a normal shutdown without parking or spinning', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const sticky = shutdown(errorInfoFromUnknown('HTTP 500'), noFallback, 'normal');
    let reads = 0;
    const create = jest.fn(() => ({
      next: jest.fn(() => {
        reads += 1;
        return Promise.resolve(sticky);
      }),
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
    await jest.advanceTimersByTimeAsync(0);
    expect(reads).toBe(1);
    await jest.advanceTimersByTimeAsync(999);
    expect(reads).toBe(1);
    await jest.advanceTimersByTimeAsync(1);

    expect(reads).toBe(2);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('backing off'));
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('parks a construction failure and fails over', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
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
  } finally {
    jest.useRealTimers();
  }
});

it('processes retry reset before a failure on the same run', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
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
  } finally {
    jest.useRealTimers();
  }
});

it('reports INTERRUPTED once for an unexpected failure', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const statusCallback = jest.fn();
    const primary: SynchronizerFactory = {
      name: 'primary',
      create: () => ({
        next: jest
          .fn()
          .mockResolvedValue(
            interrupted(errorInfoFromUnknown('HTTP 401'), noFallback, 'unexpected'),
          ),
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
  } finally {
    jest.useRealTimers();
  }
});

it('makes no further status reports when a report callback stops the source', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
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
          .mockResolvedValue(
            interrupted(errorInfoFromUnknown('HTTP 401'), noFallback, 'unexpected'),
          ),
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
  } finally {
    jest.useRealTimers();
  }
});

it('settles the start promise when the all-parked report triggers a stop', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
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
  } finally {
    jest.useRealTimers();
  }
});

it('settles the superseded start promise when the all-parked report restarts the source', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const constructionFailure = (name: string): SynchronizerFactory => ({
      name,
      create: () => {
        throw new Error('bad configuration');
      },
    });
    let interruptedReports = 0;
    let source: ReturnType<typeof createFDv2DataSource>;
    let second: Promise<void> | undefined;
    const statusCallback = jest.fn((state: subsystem.DataSourceState) => {
      if (state === subsystem.DataSourceState.Interrupted) {
        interruptedReports += 1;
        if (interruptedReports === 3) {
          source.stop();
          second = source.start(jest.fn(), jest.fn(), () => undefined) as unknown as Promise<void>;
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

    let firstSettled = false;
    const first = source.start(
      jest.fn(),
      statusCallback,
      () => undefined,
    ) as unknown as Promise<void>;
    first.then(
      () => {
        firstSettled = true;
      },
      () => {
        firstSettled = true;
      },
    );
    await jest.advanceTimersByTimeAsync(4000);

    expect(firstSettled).toBe(true);
    source.stop();
    await second;
  } finally {
    jest.useRealTimers();
  }
});

it('interrupts a pending failover wait on stop', async () => {
  jest.useFakeTimers();
  try {
    const primary: SynchronizerFactory = {
      name: 'primary',
      create: () => ({
        next: jest
          .fn()
          .mockResolvedValue(
            interrupted(errorInfoFromUnknown('HTTP 401'), noFallback, 'unexpected'),
          ),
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
  } finally {
    jest.useRealTimers();
  }
});

it('parks a synchronizer whose next call throws and fails over', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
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
  } finally {
    jest.useRealTimers();
  }
});

it('parks a synchronizer whose next call rejects and fails over', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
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
  } finally {
    jest.useRealTimers();
  }
});

it('keeps a normal interruption on the same synchronizer', async () => {
  let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
  const next = jest
    .fn()
    .mockResolvedValueOnce(interrupted(undefined, noFallback))
    .mockReturnValueOnce(
      new Promise<FDv2SourceResult>((resolve) => {
        resolveRead = resolve;
      }),
    );
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: jest.fn(() => ({
      next,
      close: jest.fn(() => {
        resolveRead?.(shutdown());
      }),
    })),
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
    expect.objectContaining({
      name: 'ExhaustedDataSources',
      message: 'All initializers exhausted and there are no available synchronizers.',
    }),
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
    expect.objectContaining({
      name: 'ExhaustedDataSources',
      message: 'All initializers exhausted and there are no available synchronizers.',
    }),
  );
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
  const close = jest.fn();
  const failingDataCallback = jest.fn(() => {
    throw new Error('callback failed');
  });
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn().mockResolvedValue(changeSet(payload, undefined, noFallback)),
      close,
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
  expect(close).toHaveBeenCalledTimes(1);
  expect(statusCallback).toHaveBeenLastCalledWith(
    subsystem.DataSourceState.Closed,
    expect.any(Error),
  );
});

it('logs a synchronizer status change once until the status changes', async () => {
  let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
  const next = jest
    .fn()
    .mockResolvedValueOnce(interrupted(undefined, noFallback))
    .mockResolvedValueOnce(interrupted(undefined, noFallback))
    .mockReturnValueOnce(
      new Promise<FDv2SourceResult>((resolve) => {
        resolveRead = resolve;
      }),
    );
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next,
      close: jest.fn(() => {
        resolveRead?.(shutdown());
      }),
    }),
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

it('keeps the active FDv1 synchronizer running when the directive repeats', async () => {
  jest.useFakeTimers();
  let source: ReturnType<typeof createFDv2DataSource> | undefined;
  let running: void | undefined;
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
    let resolveFdv1Read: ((r: FDv2SourceResult) => void) | undefined;
    const fdv1Close = jest.fn(() => {
      resolveFdv1Read?.(shutdown());
    });
    const fdv1Next = jest
      .fn<Promise<FDv2SourceResult>, []>()
      .mockResolvedValueOnce(changeSet(payload, undefined, directive))
      .mockReturnValue(
        new Promise<FDv2SourceResult>((resolve) => {
          resolveFdv1Read = resolve;
        }),
      );
    const fdv1Create = jest.fn(() => ({ next: fdv1Next, close: fdv1Close }));
    const primary: SynchronizerFactory = {
      name: 'primary',
      create: () => ({
        next: jest.fn().mockResolvedValue(changeSet(payload, undefined, directive)),
        close: jest.fn(),
      }),
    };
    source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [primary],
      fdv1FallbackSynchronizer: { name: 'fdv1', create: fdv1Create },
      logger,
    });

    running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(30000);

    expect(fdv1Create).toHaveBeenCalledTimes(1);
    expect(fdv1Close).not.toHaveBeenCalled();
  } finally {
    source?.stop();
    await running;
    jest.useRealTimers();
  }
});

it('keeps a single subscription on the pending read across condition ticks', async () => {
  jest.useFakeTimers();
  let source: ReturnType<typeof createFDv2DataSource> | undefined;
  let running: void | undefined;
  try {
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

    const next = jest.fn(() => stalled);
    const synchronizer: SynchronizerFactory = {
      name: 'stalled',
      create: () => ({
        next,
        close() {
          resolveStalled?.(shutdown());
        },
      }),
    };
    source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [synchronizer, pendingSynchronizer('other')],
      logger,
      now: () => 0,
    });

    running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(30000);

    expect(next).toHaveBeenCalledTimes(1);
    expect(readSubscriptions + wrapperSubscriptions).toBe(1);
    expect(jest.getTimerCount()).toBe(1);
  } finally {
    source?.stop();
    await running;
    jest.useRealTimers();
  }
});

it('evaluates fallback even when the synchronizer produces results continuously', async () => {
  jest.useFakeTimers();
  let source: ReturnType<typeof createFDv2DataSource> | undefined;
  let running: void | undefined;
  try {
    // Results arrive more often than the condition deadline, so condition
    // evaluation must not depend on a gap between reads.
    let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
    const primary: SynchronizerFactory = {
      name: 'primary',
      create: () => ({
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
              setTimeout(
                () => resolve(interrupted(errorInfoFromUnknown('interrupted'), noFallback)),
                1000,
              );
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      }),
    };
    const fallbackCreate = jest.fn(() => {
      let resolveFallbackRead: ((r: FDv2SourceResult) => void) | undefined;
      let firstRead = true;
      return {
        next: jest.fn(() => {
          if (firstRead) {
            firstRead = false;
            return Promise.resolve(changeSet(payload, undefined, noFallback));
          }
          return new Promise<FDv2SourceResult>((resolve) => {
            resolveFallbackRead = resolve;
          });
        }),
        close: jest.fn(() => {
          resolveFallbackRead?.(shutdown());
        }),
      };
    });
    source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [primary, { name: 'fallback', create: fallbackCreate }],
      logger,
      conditions: {
        initFallbackTimeoutMs: false,
        fallbackTimeoutMs: 2000,
        recoveryRequiresValid: false,
      },
    });

    running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(11000);

    expect(fallbackCreate).toHaveBeenCalledTimes(1);
  } finally {
    source?.stop();
    await running;
    jest.useRealTimers();
  }
});

function pendingWithShutdown(name: string): SynchronizerFactory {
  return {
    name,
    create: () => {
      let resolveRead: ((r: internal.FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<internal.FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
}

function onceThenPending(result: internal.FDv2SourceResult) {
  let resolveRead: ((r: internal.FDv2SourceResult) => void) | undefined;
  return {
    next: jest
      .fn<Promise<internal.FDv2SourceResult>, []>()
      .mockResolvedValueOnce(result)
      .mockReturnValue(
        new Promise<internal.FDv2SourceResult>((resolve) => {
          resolveRead = resolve;
        }),
      ),
    close: jest.fn(() => {
      resolveRead?.(shutdown());
    }),
  };
}

it('rejects an initializer response that is not a full basis', async () => {
  const dataCallback = jest.fn();
  const partial = { version: 1, state: '', type: 'partial' as const, updates: [] };
  const first: InitializerFactory = {
    name: 'cache',
    create: () => ({
      run: jest.fn().mockResolvedValue(changeSet(partial, undefined, noFallback)),
      close: jest.fn(),
    }),
  };
  const secondRun = jest.fn().mockResolvedValue(shutdown());
  const second: InitializerFactory = {
    name: 'second',
    create: () => ({ run: secondRun, close: jest.fn() }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [first, second],
    synchronizerFactories: [pendingWithShutdown('primary')],
    logger,
  });

  const running = source.start(dataCallback, jest.fn(), () => undefined);
  try {
    await waitFor(() => secondRun.mock.calls.length > 0);

    // The partial response is a failed fetch. Nothing is applied, and the next
    // initializer runs.
    expect(dataCallback).not.toHaveBeenCalled();
    expect(secondRun).toHaveBeenCalledTimes(1);
  } finally {
    source.stop();
    await running;
  }
});

it('rejects a synchronizer delta received without a basis', async () => {
  const dataCallback = jest.fn();
  const statusCallback = jest.fn();
  const partial = { version: 2, state: 'selector-1', type: 'partial' as const, updates: [] };
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => onceThenPending(changeSet(partial, undefined, noFallback)),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  const running = source.start(dataCallback, statusCallback, () => undefined);
  try {
    await waitFor(() => statusCallback.mock.calls.length >= 2);

    // The request carried no selector, so the delta is invalid. Nothing is
    // applied, and the status is interrupted instead of valid.
    expect(dataCallback).not.toHaveBeenCalled();
    expect(statusCallback).toHaveBeenLastCalledWith(
      subsystem.DataSourceState.Interrupted,
      expect.any(Error),
    );
  } finally {
    source.stop();
    await running;
  }
});

it('applies a synchronizer delta when a basis exists', async () => {
  const dataCallback = jest.fn();
  const partial = { version: 2, state: 'selector-1', type: 'partial' as const, updates: [] };
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => onceThenPending(changeSet(partial, undefined, noFallback)),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  const running = source.start(dataCallback, jest.fn(), () => 'selector-0');
  try {
    await waitFor(() => dataCallback.mock.calls.length > 0);

    expect(dataCallback).toHaveBeenCalledWith(false, expect.objectContaining({ payload: partial }));
  } finally {
    source.stop();
    await running;
  }
});

it('reports interrupted instead of closing when a directive has no FDv1 fallback', async () => {
  const statusCallback = jest.fn();
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => onceThenPending(interrupted(errorInfoFromUnknown('rejected'), directive)),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  // The directive halts FDv2 with no FDv1 fallback configured. The source
  // reports an interrupted status that preserves the originating error while
  // it waits for the fallback TTL to elapse, not a terminal closure.
  jest.useFakeTimers();
  try {
    const running = source.start(jest.fn(), statusCallback, () => undefined);
    await jest.advanceTimersByTimeAsync(0);

    expect(statusCallback).toHaveBeenLastCalledWith(
      subsystem.DataSourceState.Interrupted,
      expect.objectContaining({ message: 'rejected' }),
    );
    expect(statusCallback).not.toHaveBeenCalledWith(
      subsystem.DataSourceState.Closed,
      expect.anything(),
    );
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('treats an initializer shutdown as exhaustion for readiness', async () => {
  const onInitializersExhausted = jest.fn();
  const source = createFDv2DataSource({
    initializerFactories: [
      {
        name: 'cache',
        create: () => ({ run: jest.fn().mockResolvedValue(shutdown()), close: jest.fn() }),
      },
    ],
    synchronizerFactories: [pendingWithShutdown('primary')],
    onInitializersExhausted,
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  try {
    await waitFor(() => onInitializersExhausted.mock.calls.length > 0);

    // A source that shuts itself down still ends the initializer phase, so
    // readiness is not withheld from later selector-less data.
    expect(onInitializersExhausted).toHaveBeenCalledTimes(1);
    expect(source.initializing).toBe(false);
  } finally {
    source.stop();
    await running;
  }
});

it('starts a new run when started again after stop', async () => {
  const factory = pendingWithShutdown('primary');
  const createSpy = jest.spyOn(factory, 'create');
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [factory],
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => createSpy.mock.calls.length >= 1);
  source.stop();
  await running;

  const statusCallback = jest.fn();
  const restarted = source.start(jest.fn(), statusCallback, () => undefined);
  try {
    await waitFor(() => createSpy.mock.calls.length >= 2);

    // A stopped source starts a fresh run. New sources are constructed, and
    // the new callbacks receive the initializing status.
    expect(restarted).not.toBe(running);
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(statusCallback).toHaveBeenCalledWith(subsystem.DataSourceState.Initializing, undefined);
  } finally {
    source.stop();
    await restarted;
  }
});

it('suppresses repeated identical status callbacks', async () => {
  const statusCallback = jest.fn();
  let resolveRead: ((r: internal.FDv2SourceResult) => void) | undefined;
  const next = jest
    .fn<Promise<internal.FDv2SourceResult>, []>()
    .mockResolvedValueOnce(interrupted(undefined, noFallback))
    .mockResolvedValueOnce(interrupted(undefined, noFallback))
    .mockReturnValue(
      new Promise<internal.FDv2SourceResult>((resolve) => {
        resolveRead = resolve;
      }),
    );
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next,
      close: jest.fn(() => {
        resolveRead?.(shutdown());
      }),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, pendingWithShutdown('fallback')],
    logger,
  });

  const running = source.start(jest.fn(), statusCallback, () => undefined);
  try {
    await waitFor(() => next.mock.calls.length >= 3);

    // Two identical interruptions produce one status callback.
    const interruptedCalls = statusCallback.mock.calls.filter(
      (call) => call[0] === subsystem.DataSourceState.Interrupted,
    );
    expect(interruptedCalls).toHaveLength(1);
  } finally {
    source.stop();
    await running;
  }
});

it('preserves the error kind and time at the status boundary', async () => {
  const statusCallback = jest.fn();
  const errorInfo = errorInfoFromUnknown('rejected');
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => onceThenPending(interrupted(errorInfo, noFallback)),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  const running = source.start(jest.fn(), statusCallback, () => undefined);
  try {
    await waitFor(() =>
      statusCallback.mock.calls.some((call) => call[0] === subsystem.DataSourceState.Interrupted),
    );

    const error = statusCallback.mock.calls.find(
      (call) => call[0] === subsystem.DataSourceState.Interrupted,
    )?.[1];
    expect(error).toMatchObject({
      kind: errorInfo.kind,
      time: errorInfo.time,
      message: 'rejected',
    });
  } finally {
    source.stop();
    await running;
  }
});

it('labels an initializer callback failure with the initializer phase', async () => {
  const initializer: InitializerFactory = {
    name: 'cache',
    create: () => ({
      run: jest.fn().mockResolvedValue(changeSet(payload, undefined, noFallback)),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [initializer],
    synchronizerFactories: [pendingWithShutdown('primary')],
    logger,
  });

  await source.start(
    jest.fn(() => {
      throw new Error('callback failed');
    }),
    jest.fn(),
    () => undefined,
  );

  expect(logger.error).toHaveBeenCalledWith(
    "Orchestration error running initializer 'cache': Error: callback failed",
  );
});

it('reports interrupted when an initializer-only chain receives a directive without FDv1 fallback', async () => {
  const statusCallback = jest.fn();
  const initializer: InitializerFactory = {
    name: 'initializer',
    create: () => ({
      run: jest
        .fn()
        .mockResolvedValue(
          changeSet(payload, undefined, { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 }),
        ),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [initializer],
    synchronizerFactories: [],
    logger,
  });

  jest.useFakeTimers();
  try {
    const running = source.start(jest.fn(), statusCallback, () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(statusCallback).toHaveBeenLastCalledWith(
      subsystem.DataSourceState.Interrupted,
      undefined,
    );
    expect(statusCallback).not.toHaveBeenCalledWith(
      subsystem.DataSourceState.Closed,
      expect.anything(),
    );
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('closes the active synchronizer when the data callback throws', async () => {
  const close = jest.fn();
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn().mockResolvedValue(changeSet(payload, undefined, noFallback)),
      close,
    }),
  };
  const statusCallback = jest.fn();
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  await source.start(
    () => {
      throw new Error('callback boom');
    },
    statusCallback,
    () => undefined,
  );

  expect(close).toHaveBeenCalledTimes(1);
  expect(statusCallback).toHaveBeenLastCalledWith(
    subsystem.DataSourceState.Closed,
    expect.objectContaining({ message: 'callback boom' }),
  );
});

it('passes the selector of an accepted delta to a replacement synchronizer', async () => {
  let selector: string | undefined = 'stale-basis';
  const dataCallback = jest.fn((_: boolean, data: any) => {
    if (data.payload.type !== 'none') {
      selector = data.payload.state || undefined;
    }
  });
  const delta = { ...payload, type: 'partial' as const, state: 'basis-2' };
  const observedSelectors: Array<string | undefined> = [];
  let createCount = 0;
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest
        .fn()
        .mockResolvedValueOnce(changeSet(payload, undefined, noFallback))
        .mockResolvedValueOnce(changeSet(delta, undefined, noFallback))
        .mockResolvedValueOnce(
          shutdown(errorInfoFromUnknown('rejected'), noFallback, 'unexpected'),
        ),
      close: jest.fn(),
    }),
  };
  const fallback: SynchronizerFactory = {
    name: 'fallback',
    create: (selectorGetter) => {
      createCount += 1;
      observedSelectors.push(selectorGetter());
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, fallback],
    logger,
  });

  const running = source.start(dataCallback, jest.fn(), () => selector);
  await waitFor(() => createCount === 1);
  expect(observedSelectors).toEqual(['basis-2']);
  source.stop();
  await running;
});

it('starts the FDv1 fallback when closing the synchronizer on a directive throws', async () => {
  let fdv1Creates = 0;
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn().mockResolvedValue(changeSet(payload, undefined, directive)),
      close: jest.fn(() => {
        throw new Error('close boom');
      }),
    }),
  };
  const fdv1: SynchronizerFactory = {
    name: 'fdv1',
    create: () => {
      fdv1Creates += 1;
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    fdv1FallbackSynchronizer: fdv1,
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => fdv1Creates === 1);
  expect(fdv1Creates).toBe(1);
  expect(logger.warn).toHaveBeenCalledWith('Failed to close source primary: close boom');
  source.stop();
  await running;
});

it('starts the FDv1 fallback when closing the initializer on a directive throws', async () => {
  let fdv1Creates = 0;
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const initializer: InitializerFactory = {
    name: 'initializer',
    create: () => ({
      run: jest.fn().mockResolvedValue(changeSet(payload, undefined, directive)),
      close: jest.fn(() => {
        throw new Error('close boom');
      }),
    }),
  };
  const fdv1: SynchronizerFactory = {
    name: 'fdv1',
    create: () => {
      fdv1Creates += 1;
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [initializer],
    synchronizerFactories: [],
    fdv1FallbackSynchronizer: fdv1,
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => fdv1Creates === 1);
  expect(fdv1Creates).toBe(1);
  expect(logger.warn).toHaveBeenCalledWith('Failed to close source initializer: close boom');
  source.stop();
  await running;
});

it('resolves a run when stopping a synchronizer whose close throws', async () => {
  let created = false;
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => {
      created = true;
      return {
        next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
        close: jest.fn(() => {
          throw new Error('close boom');
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => created);
  expect(() => source.stop()).not.toThrow();
  await running;
  expect(logger.warn).toHaveBeenCalledWith('Failed to close source primary: close boom');
});

it('logs a finalizer close error and resolves start', async () => {
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn().mockResolvedValue(changeSet(payload, undefined, noFallback)),
      close: jest.fn(() => {
        throw new Error('final close boom');
      }),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    logger,
  });

  await expect(
    source.start(
      () => {
        throw new Error('callback boom');
      },
      jest.fn(),
      () => undefined,
    ),
  ).resolves.toBeUndefined();
  expect(logger.warn).toHaveBeenCalledWith('Failed to close source primary: final close boom');
});

it('reports a terminal initializer failure to onSourceError and continues', async () => {
  const onSourceError = jest.fn();
  const initializer: InitializerFactory = {
    name: 'cache',
    create: () => ({
      run: jest
        .fn()
        .mockResolvedValue(shutdown(errorInfoFromUnknown('rejected'), noFallback, 'unexpected')),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [initializer],
    synchronizerFactories: [pendingSynchronizer('primary')],
    onSourceError,
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => onSourceError.mock.calls.length === 1);
  expect(onSourceError).toHaveBeenCalledWith(expect.objectContaining({ message: 'rejected' }));
  source.stop();
  await running;
});

it('does not report a normal interruption to onSourceError', async () => {
  jest.useFakeTimers();
  try {
    const onSourceError = jest.fn();
    const primary: SynchronizerFactory = {
      name: 'primary',
      create: () => ({
        next: jest
          .fn()
          .mockResolvedValueOnce(interrupted(errorInfoFromUnknown('retrying'), noFallback))
          .mockResolvedValueOnce(
            shutdown(errorInfoFromUnknown('rejected'), noFallback, 'unexpected'),
          ),
        close: jest.fn(),
      }),
    };
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [primary],
      onSourceError,
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(onSourceError).toHaveBeenCalledTimes(1);
    expect(onSourceError).toHaveBeenCalledWith(expect.objectContaining({ message: 'rejected' }));
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('runs the next initializer when closing the failed initializer throws', async () => {
  const secondRun = jest.fn().mockResolvedValue(changeSet(payload, undefined, noFallback));
  const first: InitializerFactory = {
    name: 'first',
    create: () => ({
      run: jest
        .fn()
        .mockResolvedValue(shutdown(errorInfoFromUnknown('rejected'), noFallback, 'unexpected')),
      close: jest.fn(() => {
        throw new Error('close boom');
      }),
    }),
  };
  const second: InitializerFactory = {
    name: 'second',
    create: () => ({
      run: secondRun,
      close: jest.fn(),
    }),
  };
  const dataCallback = jest.fn();
  const source = createFDv2DataSource({
    initializerFactories: [first, second],
    synchronizerFactories: [pendingSynchronizer('primary')],
    logger,
  });

  const running = source.start(dataCallback, jest.fn(), () => undefined);
  await waitFor(() => dataCallback.mock.calls.length > 0);
  expect(secondRun).toHaveBeenCalledTimes(1);
  expect(dataCallback).toHaveBeenCalledWith(true, expect.objectContaining({ payload }));
  source.stop();
  await running;
});

it('reports a rejected initializer run to onSourceError and continues', async () => {
  const onSourceError = jest.fn();
  const secondRun = jest.fn().mockResolvedValue(changeSet(payload, undefined, noFallback));
  const first: InitializerFactory = {
    name: 'first',
    create: () => ({
      run: jest.fn().mockRejectedValue(new Error('initializer rejected')),
      close: jest.fn(),
    }),
  };
  const second: InitializerFactory = {
    name: 'second',
    create: () => ({
      run: secondRun,
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [first, second],
    synchronizerFactories: [],
    onSourceError,
    logger,
  });

  await source.start(jest.fn(), jest.fn(), () => undefined);
  expect(onSourceError).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'initializer rejected' }),
  );
  expect(secondRun).toHaveBeenCalledTimes(1);
});

it('reports an initializer construction failure to onSourceError and continues', async () => {
  const onSourceError = jest.fn();
  const secondRun = jest.fn().mockResolvedValue(changeSet(payload, undefined, noFallback));
  const first: InitializerFactory = {
    name: 'first',
    create: () => {
      throw new Error('create failed');
    },
  };
  const second: InitializerFactory = {
    name: 'second',
    create: () => ({
      run: secondRun,
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [first, second],
    synchronizerFactories: [],
    onSourceError,
    logger,
  });

  await source.start(jest.fn(), jest.fn(), () => undefined);
  expect(onSourceError).toHaveBeenCalledWith(expect.objectContaining({ message: 'create failed' }));
  expect(secondRun).toHaveBeenCalledTimes(1);
});

it('reports a synchronizer construction failure to onSourceError and fails over', async () => {
  const onSourceError = jest.fn();
  let secondCreate = 0;
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => {
      throw new Error('create failed');
    },
  };
  const second: SynchronizerFactory = {
    name: 'second',
    create: () => {
      secondCreate += 1;
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, second],
    onSourceError,
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => secondCreate === 1);
  expect(onSourceError).toHaveBeenCalledWith(expect.objectContaining({ message: 'create failed' }));
  source.stop();
  await running;
});

it('reports a terminal synchronizer error that carries the FDv1 directive', async () => {
  const onSourceError = jest.fn();
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  let fdv1Creates = 0;
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest
        .fn()
        .mockResolvedValue(shutdown(errorInfoFromUnknown('terminal'), directive, 'unexpected')),
      close: jest.fn(),
    }),
  };
  const fdv1: SynchronizerFactory = {
    name: 'fdv1',
    create: () => {
      fdv1Creates += 1;
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    fdv1FallbackSynchronizer: fdv1,
    onSourceError,
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => fdv1Creates === 1);
  expect(onSourceError).toHaveBeenCalledWith(expect.objectContaining({ message: 'terminal' }));
  source.stop();
  await running;
});

it('reports a directed terminal error once when no FDv1 fallback is configured', async () => {
  const onSourceError = jest.fn();
  const onUnrecoverableError = jest.fn();
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest
        .fn()
        .mockResolvedValue(shutdown(errorInfoFromUnknown('terminal'), directive, 'unexpected')),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary],
    onSourceError,
    onUnrecoverableError,
    logger,
  });

  jest.useFakeTimers();
  try {
    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(onSourceError).not.toHaveBeenCalled();
    expect(onUnrecoverableError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'terminal' }),
    );
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('continues failover when onSourceError throws', async () => {
  const onSourceError = jest.fn(() => {
    throw new Error('callback boom');
  });
  let secondCreate = 0;
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest
        .fn()
        .mockResolvedValue(shutdown(errorInfoFromUnknown('rejected'), noFallback, 'unexpected')),
      close: jest.fn(),
    }),
  };
  const second: SynchronizerFactory = {
    name: 'second',
    create: () => {
      secondCreate += 1;
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, second],
    onSourceError,
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => secondCreate === 1);
  expect(secondCreate).toBe(1);
  expect(logger.error).toHaveBeenCalledWith(
    'Error in data source error callback: Error: callback boom',
  );
  source.stop();
  await running;
});

it('reports a terminal initializer error that carries the FDv1 directive', async () => {
  const onSourceError = jest.fn();
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  let fdv1Creates = 0;
  const initializer: InitializerFactory = {
    name: 'initializer',
    create: () => ({
      run: jest
        .fn()
        .mockResolvedValue(shutdown(errorInfoFromUnknown('terminal'), directive, 'unexpected')),
      close: jest.fn(),
    }),
  };
  const fdv1: SynchronizerFactory = {
    name: 'fdv1',
    create: () => {
      fdv1Creates += 1;
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [initializer],
    synchronizerFactories: [],
    fdv1FallbackSynchronizer: fdv1,
    onSourceError,
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => fdv1Creates === 1);
  expect(onSourceError).toHaveBeenCalledWith(expect.objectContaining({ message: 'terminal' }));
  source.stop();
  await running;
});

it('reports a directed initializer terminal error once when no FDv1 fallback is configured', async () => {
  const onSourceError = jest.fn();
  const onUnrecoverableError = jest.fn();
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const initializer: InitializerFactory = {
    name: 'initializer',
    create: () => ({
      run: jest
        .fn()
        .mockResolvedValue(shutdown(errorInfoFromUnknown('terminal'), directive, 'unexpected')),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [initializer],
    synchronizerFactories: [],
    onSourceError,
    onUnrecoverableError,
    logger,
  });

  jest.useFakeTimers();
  try {
    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(onSourceError).not.toHaveBeenCalled();
    expect(onUnrecoverableError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'terminal' }),
    );
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('restarts immediately after stop without awaiting the previous run', async () => {
  let createCount = 0;
  const factory: SynchronizerFactory = {
    name: 'primary',
    create: () => {
      createCount += 1;
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [factory],
    logger,
  });

  const firstRun = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => createCount === 1);
  source.stop();

  const secondStatus = jest.fn();
  const secondRun = source.start(jest.fn(), secondStatus, () => undefined);
  expect(secondRun).not.toBe(firstRun);
  await waitFor(() => createCount === 2);
  expect(secondStatus).toHaveBeenCalledWith(subsystem.DataSourceState.Initializing, undefined);
  source.stop();
  await Promise.all([firstRun, secondRun]);
});

it('reports an unexpected interrupted initializer failure to onSourceError and continues', async () => {
  const onSourceError = jest.fn();
  const secondRun = jest.fn().mockResolvedValue(changeSet(payload, undefined, noFallback));
  const first: InitializerFactory = {
    name: 'first',
    create: () => ({
      run: jest
        .fn()
        .mockResolvedValue(interrupted(errorInfoFromUnknown('rejected'), noFallback, 'unexpected')),
      close: jest.fn(),
    }),
  };
  const second: InitializerFactory = {
    name: 'second',
    create: () => ({
      run: secondRun,
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [first, second],
    synchronizerFactories: [],
    onSourceError,
    logger,
  });

  await source.start(jest.fn(), jest.fn(), () => undefined);
  expect(onSourceError).toHaveBeenCalledWith(expect.objectContaining({ message: 'rejected' }));
  expect(secondRun).toHaveBeenCalledTimes(1);
});

it('does not restore the old run selector after a re-entrant restart', async () => {
  const secondData = jest.fn();
  const secondStatus = jest.fn();
  let secondRun: unknown;
  let source: ReturnType<typeof createFDv2DataSource>;
  const firstData = jest.fn(() => {
    source.stop();
    secondRun = source.start(secondData, secondStatus, () => undefined);
  });
  const full = { ...payload, state: 'old-basis' };
  const partial = { ...payload, type: 'partial' as const, state: 'new-basis' };
  let createCount = 0;
  const factory: SynchronizerFactory = {
    name: 'primary',
    create: () => {
      createCount += 1;
      const result = changeSet(createCount === 1 ? full : partial, undefined, noFallback);
      return {
        next: jest
          .fn()
          .mockResolvedValueOnce(result)
          .mockImplementationOnce(() => new Promise<FDv2SourceResult>(() => {})),
        close: jest.fn(),
      };
    },
  };
  source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [factory],
    logger,
  });

  const firstRun = source.start(firstData, jest.fn(), () => 'old-basis');
  await waitFor(() => secondRun !== undefined);
  await waitFor(() =>
    secondStatus.mock.calls.some((call) => call[0] === subsystem.DataSourceState.Interrupted),
  );
  expect(secondData).not.toHaveBeenCalled();
  source.stop();
  await Promise.all([firstRun, secondRun]);
});

it('does not report an old initializer rejection into a replacement run', async () => {
  const onSourceError = jest.fn();
  let rejectFirst: ((error: Error) => void) | undefined;
  let runCount = 0;
  const first: InitializerFactory = {
    name: 'first',
    create: () => ({
      run: jest.fn(() => {
        runCount += 1;
        if (runCount > 1) {
          return Promise.resolve(changeSet(payload, undefined, noFallback));
        }
        return new Promise<FDv2SourceResult>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [first],
    synchronizerFactories: [pendingSynchronizer('primary')],
    onSourceError,
    logger,
  });

  const firstRun = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => rejectFirst !== undefined);
  rejectFirst!(new Error('old-rejection'));
  source.stop();
  const secondRun = source.start(jest.fn(), jest.fn(), () => undefined);
  await firstRun;
  expect(onSourceError).not.toHaveBeenCalled();
  source.stop();
  await secondRun;
});

it('does not commit an old initializer directive after a re-entrant restart', async () => {
  let source: ReturnType<typeof createFDv2DataSource>;
  const secondStatus = jest.fn();
  let secondRun: unknown;
  let resolveSecond: ((r: FDv2SourceResult) => void) | undefined;
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const partial = { ...payload, type: 'partial' as const };
  const statusCallback = jest.fn((state: subsystem.DataSourceState) => {
    if (state === subsystem.DataSourceState.Interrupted && secondRun === undefined) {
      source.stop();
      secondRun = source.start(jest.fn(), secondStatus, () => undefined);
    }
  });
  let runCount = 0;
  const initializer: InitializerFactory = {
    name: 'first',
    create: () => ({
      run: jest.fn(() => {
        runCount += 1;
        if (runCount === 1) {
          return Promise.resolve(changeSet(partial, undefined, directive));
        }
        return new Promise<FDv2SourceResult>((resolve) => {
          resolveSecond = resolve;
        });
      }),
      close: jest.fn(),
    }),
  };
  source = createFDv2DataSource({
    initializerFactories: [initializer],
    synchronizerFactories: [pendingSynchronizer('primary')],
    logger,
  });

  const firstRun = source.start(jest.fn(), statusCallback, () => undefined);
  await waitFor(() => secondRun !== undefined);
  await firstRun;
  expect(source.initializing).toBe(true);
  source.stop();
  resolveSecond?.(shutdown());
  await secondRun;
});

it('does not commit an old initializer directive after onSourceError restarts the source', async () => {
  let source: ReturnType<typeof createFDv2DataSource>;
  let secondRun: unknown;
  let resolveSecond: ((r: FDv2SourceResult) => void) | undefined;
  let restarted = false;
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const onSourceError = jest.fn(() => {
    if (!restarted) {
      restarted = true;
      source.stop();
      secondRun = source.start(jest.fn(), jest.fn(), () => undefined);
    }
  });
  let runCount = 0;
  const initializer: InitializerFactory = {
    name: 'first',
    create: () => ({
      run: jest.fn(() => {
        runCount += 1;
        if (runCount === 1) {
          return Promise.resolve(
            shutdown(errorInfoFromUnknown('old-error'), directive, 'unexpected'),
          );
        }
        return new Promise<FDv2SourceResult>((resolve) => {
          resolveSecond = resolve;
        });
      }),
      close: jest.fn(() => {
        resolveSecond?.(shutdown());
      }),
    }),
  };
  source = createFDv2DataSource({
    initializerFactories: [initializer],
    synchronizerFactories: [pendingSynchronizer('primary')],
    fdv1FallbackSynchronizer: pendingSynchronizer('fdv1'),
    onSourceError,
    logger,
  });

  const firstRun = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => secondRun !== undefined);
  await firstRun;
  expect(onSourceError).toHaveBeenCalledTimes(1);
  expect(source.initializing).toBe(true);
  source.stop();
  await secondRun;
});

it('does not report an old synchronizer rejection after a re-entrant restart', async () => {
  let source: ReturnType<typeof createFDv2DataSource>;
  const onSourceError = jest.fn();
  let secondRun: unknown;
  let rejectFirst: ((error: Error) => void) | undefined;
  let restarted = false;
  const statusCallback = jest.fn((state: subsystem.DataSourceState) => {
    if (state === subsystem.DataSourceState.Interrupted && !restarted) {
      restarted = true;
      source.stop();
      secondRun = source.start(jest.fn(), jest.fn(), () => undefined);
    }
  });
  const factory: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn(
        () =>
          new Promise<FDv2SourceResult>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      ),
      close: jest.fn(),
    }),
  };
  source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [factory],
    onSourceError,
    logger,
  });

  const firstRun = source.start(jest.fn(), statusCallback, () => undefined);
  await waitFor(() => rejectFirst !== undefined);
  rejectFirst!(new Error('old-error'));
  await waitFor(() => secondRun !== undefined);
  await firstRun;
  expect(onSourceError).not.toHaveBeenCalled();
  source.stop();
  await secondRun;
});

it('does not report an old synchronizer construction failure after a re-entrant restart', async () => {
  let source: ReturnType<typeof createFDv2DataSource>;
  const onSourceError = jest.fn();
  let secondRun: unknown;
  let firstCreate = true;
  const factory: SynchronizerFactory = {
    name: 'primary',
    create: () => {
      if (firstCreate) {
        firstCreate = false;
        source.stop();
        secondRun = source.start(jest.fn(), jest.fn(), () => undefined);
        throw new Error('old-create');
      }
      return {
        next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
        close: jest.fn(),
      };
    },
  };
  source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [factory],
    onSourceError,
    logger,
  });

  const firstRun = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => secondRun !== undefined);
  await firstRun;
  expect(onSourceError).not.toHaveBeenCalled();
  source.stop();
  await secondRun;
});

it('does not report an unrecoverable fallback error after a re-entrant restart', async () => {
  let source: ReturnType<typeof createFDv2DataSource>;
  const onUnrecoverableError = jest.fn();
  let secondRun: unknown;
  let restarted = false;
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
  const statusCallback = jest.fn((state: subsystem.DataSourceState) => {
    if (state === subsystem.DataSourceState.Interrupted && !restarted) {
      restarted = true;
      source.stop();
      secondRun = source.start(jest.fn(), jest.fn(), () => undefined);
    }
  });
  let createCount = 0;
  const factory: SynchronizerFactory = {
    name: 'primary',
    create: () => {
      createCount += 1;
      return {
        next: jest.fn(() =>
          createCount === 1
            ? Promise.resolve(changeSet(payload, undefined, directive))
            : new Promise<FDv2SourceResult>(() => {}),
        ),
        close: jest.fn(),
      };
    },
  };
  source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [factory],
    onUnrecoverableError,
    logger,
  });

  const firstRun = source.start(jest.fn(), statusCallback, () => undefined);
  await waitFor(() => secondRun !== undefined);
  await firstRun;
  expect(onUnrecoverableError).not.toHaveBeenCalled();
  source.stop();
  await secondRun;
});

it('closes an initializer constructed after a re-entrant restart', async () => {
  let source: ReturnType<typeof createFDv2DataSource>;
  let secondRun: unknown;
  let createCount = 0;
  const firstRunFn = jest.fn().mockResolvedValue(changeSet(payload, undefined, noFallback));
  const firstClose = jest.fn();
  let resolveSecondInitializer: ((r: FDv2SourceResult) => void) | undefined;
  const factory: InitializerFactory = {
    name: 'first',
    create: () => {
      createCount += 1;
      const isFirst = createCount === 1;
      if (isFirst) {
        source.stop();
        secondRun = source.start(jest.fn(), jest.fn(), () => undefined);
      }
      return {
        run: isFirst
          ? firstRunFn
          : jest.fn(
              () =>
                new Promise<FDv2SourceResult>((resolve) => {
                  resolveSecondInitializer = resolve;
                }),
            ),
        close: isFirst ? firstClose : jest.fn(() => resolveSecondInitializer?.(shutdown())),
      };
    },
  };
  source = createFDv2DataSource({
    initializerFactories: [factory],
    synchronizerFactories: [pendingSynchronizer('primary')],
    logger,
  });

  const firstRun = source.start(jest.fn(), jest.fn(), () => undefined);
  await waitFor(() => secondRun !== undefined);
  await firstRun;
  expect(firstRunFn).not.toHaveBeenCalled();
  expect(firstClose).toHaveBeenCalledTimes(1);
  source.stop();
  await secondRun;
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
    .mockImplementation(() => {
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    });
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
    .mockImplementationOnce(() => {
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    });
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

it('applies the recovery-time floor to a short directive TTL', async () => {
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

  await jest.advanceTimersByTimeAsync(299999);
  expect(create).toHaveBeenCalledTimes(1);

  await jest.advanceTimersByTimeAsync(1);
  expect(create).toHaveBeenCalledTimes(2);
  expect(logger.info).toHaveBeenCalledWith('Fallback TTL elapsed, restarting FDv2 data sources.');
  source.stop();
  await running;
  jest.useRealTimers();
});

describe.each([Number.NaN, -1, Number.POSITIVE_INFINITY])(
  'invalid recovery timeouts take the default (%p)',
  (recoveryTimeoutMs) => {
    it('floors a short directive TTL at the default recovery timeout', async () => {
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
        .mockImplementation(() => ({
          next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
          close: jest.fn(),
        }));
      const source = createFDv2DataSource({
        initializerFactories: [],
        synchronizerFactories: [{ name: 'primary', create }],
        fdv1FallbackSynchronizer: undefined,
        conditions: { recoveryTimeoutMs },
        logger,
        random: () => 0,
        now: () => Date.now(),
      });

      const running = source.start(jest.fn(), jest.fn(), () => undefined);
      await jest.advanceTimersByTimeAsync(0);
      expect(logger.info).toHaveBeenCalledWith('FDv2 retry scheduled in 300s.');

      await jest.advanceTimersByTimeAsync(300000);
      expect(create).toHaveBeenCalledTimes(2);
      source.stop();
      await running;
      jest.useRealTimers();
    });
  },
);

it('uses the default TTL when the directive TTL exceeds one hour', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 2 * 60 * 60 * 1000 };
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
    .mockImplementationOnce(() => {
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    });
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
    .mockImplementation(() => {
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    });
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
    .mockImplementation(() => {
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    });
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

it('parks an unexpected failure for the server-directed delay', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const create = jest
      .fn()
      .mockImplementationOnce(() => ({
        next: jest
          .fn()
          .mockResolvedValue(
            shutdown(errorInfoFromUnknown('HTTP 401'), noFallback, 'unexpected', 600000),
          ),
        close: jest.fn(),
      }))
      .mockImplementation(() => ({
        next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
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
    await jest.advanceTimersByTimeAsync(0);
    expect(logger.warn).toHaveBeenCalledWith(
      "Synchronizer 'primary' is backing off for 600s after an unexpected error (HTTP 401); it will be retried.",
    );
    await jest.advanceTimersByTimeAsync(599000);
    expect(create).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);

    expect(create).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('does not park a normal directive result and recovers at the TTL', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 };
    const create = jest
      .fn()
      .mockImplementationOnce(() => ({
        next: jest
          .fn()
          .mockResolvedValue(shutdown(errorInfoFromUnknown('HTTP 500'), directive, 'normal')),
        close: jest.fn(),
      }))
      .mockImplementation(() => ({
        next: jest.fn(() => new Promise<FDv2SourceResult>(() => {})),
        close: jest.fn(),
      }));
    const onSourceError = jest.fn();
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create }],
      conditions: { recoveryTimeoutMs: 1000 },
      onSourceError,
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(1000);

    expect(create).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('backing off'));
    expect(onSourceError).not.toHaveBeenCalled();
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('does not park a normal terminal error with a directive and recovers at the TTL', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 };
    const create = jest
      .fn()
      .mockImplementationOnce(() => ({
        next: jest
          .fn()
          .mockResolvedValue(shutdown(errorInfoFromUnknown('HTTP 500'), directive, 'normal')),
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

    expect(create).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('backing off'));
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('waits before recreating an FDv1 source on a sticky normal shutdown with a directive', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
    const sticky = shutdown(errorInfoFromUnknown('HTTP 500'), directive, 'normal');
    let reads = 0;
    const primaryCreate = jest.fn(() => ({
      next: jest
        .fn()
        .mockResolvedValue(interrupted(errorInfoFromUnknown('use FDv1'), directive, 'normal')),
      close: jest.fn(),
    }));
    const fdv1Create = jest.fn(() => ({
      next: jest.fn(() => {
        reads += 1;
        return Promise.resolve(sticky);
      }),
      close: jest.fn(),
    }));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
      fdv1FallbackSynchronizer: { name: 'fdv1', create: fdv1Create },
      conditions: { recoveryTimeoutMs: 1000 },
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    // The primary's directive hands off to FDv1 on the same checkpoint.
    expect(primaryCreate).toHaveBeenCalledTimes(1);
    expect(fdv1Create).toHaveBeenCalledTimes(1);
    expect(reads).toBe(1);

    // The FDv1 source is not rebuilt at zero elapsed time after a normal
    // terminal result, even when the directive repeats.
    await jest.advanceTimersByTimeAsync(999);
    expect(fdv1Create).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1);
    expect(fdv1Create).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('caps an oversized park wait at the largest delay a timer can honor', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const create = jest.fn(() => ({
      next: jest
        .fn()
        .mockResolvedValue(interrupted(errorInfoFromUnknown('HTTP 401'), noFallback, 'unexpected')),
      close: jest.fn(),
    }));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', operatingCadenceMs: 3_000_000_000_000, create }],
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const timers: number[] = [];
    const schedule = jest
      .spyOn(globalThis as unknown as { setTimeout: jest.Mock }, 'setTimeout')
      .mockImplementation((handler: () => void, delay?: number) => {
        timers.push(delay ?? 0);
        return jest.requireActual('timers').setTimeout(handler, delay);
      });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    // Every armed wait stays inside the timer range, so the loop cannot spin
    // at millisecond cadence on an oversized deadline.
    timers.forEach((delay) => expect(delay).toBeLessThanOrEqual(2 ** 31 - 1));
    schedule.mockRestore();
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('preserves park escalation across a stop and start', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const failure = interrupted(errorInfoFromUnknown('HTTP 401'), noFallback, 'unexpected');
    const create = jest.fn(() => ({
      next: jest.fn().mockResolvedValue(failure),
      close: jest.fn(),
    }));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create }],
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const first = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(logger.warn).toHaveBeenCalledWith(
      "Synchronizer 'primary' is backing off for 300s after an unexpected error (HTTP 401); it will be retried.",
    );
    source.stop();
    await first;

    const second = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(2000);

    // The replacement run escalates from the count its predecessor recorded,
    // instead of restarting the backoff at the initial delay.
    expect(logger.warn).toHaveBeenCalledWith(
      "Synchronizer 'primary' is backing off for 600s after an unexpected error (HTTP 401); it will be retried.",
    );
    source.stop();
    await second;
  } finally {
    jest.useRealTimers();
  }
});

it('reports a normal terminal error to onSourceError', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const onSourceError = jest.fn();
    const create = jest.fn(() => ({
      next: jest
        .fn()
        .mockResolvedValue(
          shutdown(errorInfoFromUnknown('bad terminal response'), noFallback, 'normal'),
        ),
      close: jest.fn(),
    }));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create }],
      onSourceError,
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(2000);

    expect(onSourceError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'bad terminal response' }),
    );
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('parks an unexpected directive result with a server-directed delay', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 };
    const create = jest
      .fn()
      .mockImplementationOnce(() => ({
        next: jest
          .fn()
          .mockResolvedValue(
            shutdown(errorInfoFromHttpError(401, 'HTTP 401'), directive, 'unexpected', 600000),
          ),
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
    expect(logger.warn).toHaveBeenCalledWith(
      "Synchronizer 'primary' is backing off for 600s after an unexpected error (HTTP 401); it will be retried.",
    );
    await jest.advanceTimersByTimeAsync(599000);

    expect(create).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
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
    .mockImplementation(() => {
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    });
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
    .mockImplementation(() => {
      let resolveRead: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    });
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
  jest.advanceTimersByTime(10_000);
  jest.advanceTimersByTime(50_000);
  await jest.advanceTimersByTimeAsync(10_000);

  expect(primaryCreate).toHaveBeenCalledTimes(2);
  expect(logger.info).toHaveBeenCalledWith('Fallback TTL elapsed, restarting FDv2 data sources.');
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
      invalidateETagCache: jest.fn(),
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
      invalidateETagCache: jest.fn(),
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
      invalidateETagCache: jest.fn(),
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
      invalidateETagCache: jest.fn(),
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

it('recovers at the TTL after a stop and start', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
    const primaryCreate = jest.fn(() => ({
      next: jest
        .fn()
        .mockResolvedValue(interrupted(errorInfoFromUnknown('use FDv1'), directive, 'normal')),
      close: jest.fn(),
    }));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
      fdv1FallbackSynchronizer: pendingSynchronizer('fdv1'),
      conditions: { recoveryTimeoutMs: 1000 },
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const first = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    source.stop();
    await first;
    expect(primaryCreate).toHaveBeenCalledTimes(1);

    const second = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(primaryCreate).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(60000);
    expect(primaryCreate).toHaveBeenCalledTimes(3);
    source.stop();
    await second;
  } finally {
    jest.useRealTimers();
  }
});

it('reruns initializers on FDv2 recovery', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
    const run = jest.fn().mockResolvedValue(changeSet(payload, undefined, directive));
    const initializer: InitializerFactory = {
      name: 'init',
      create: () => ({ run, close: jest.fn() }),
    };
    const source = createFDv2DataSource({
      initializerFactories: [initializer],
      synchronizerFactories: [],
      conditions: { recoveryTimeoutMs: 1000 },
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(60000);
    expect(run).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});
