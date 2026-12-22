import { internal, subsystem } from '@launchdarkly/js-sdk-common';
import type { LDLogger } from '@launchdarkly/js-sdk-common';

import { createFDv2DataSource } from '../../../src/data_sources/fdv2/FDv2DataSource';
import waitFor from '../../waitFor';

const { changeSet, errorInfoFromUnknown, goodbye, interrupted, shutdown } = internal;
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
  expect(source.inInitializerPhase).toBe(false);
  source.stop();
  await running;
});

it('continues after a selector-less initializer and reports exhaustion', async () => {
  const selectorLess = { ...payload, state: '' };
  const onInitializerPhaseComplete = jest.fn();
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
    onInitializerPhaseComplete,
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  expect(onInitializerPhaseComplete).toHaveBeenCalledTimes(1);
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

it('does not delay FDv1 fallback for a server-directed delay', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
    const primary: SynchronizerFactory = {
      name: 'primary',
      create: () => ({
        next: jest
          .fn()
          .mockResolvedValueOnce(
            interrupted(errorInfoFromUnknown('busy'), directive, 'normal', false, 3600000),
          )
          .mockReturnValueOnce(new Promise<FDv2SourceResult>(() => {})),
        close: jest.fn(),
      }),
    };
    const fdv1Create = jest.fn(() => pendingSynchronizer('fdv1').create(() => undefined));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [primary],
      fdv1FallbackSynchronizer: { name: 'fdv1', create: fdv1Create },
      logger,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);

    expect(fdv1Create).toHaveBeenCalledTimes(1);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('does not start FDv1 fallback when onInitializerPhaseComplete stops the source', async () => {
  const fdv1Create = jest.fn(() => pendingSynchronizer('fdv1').create(() => undefined));
  const selectorless = { ...payload, state: '' };
  const initializer: InitializerFactory = {
    name: 'initializer',
    create: () => ({
      run: jest
        .fn()
        .mockResolvedValue(
          changeSet(selectorless, undefined, { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 }),
        ),
      close: jest.fn(),
    }),
  };
  const source = createFDv2DataSource({
    initializerFactories: [initializer],
    synchronizerFactories: [pendingSynchronizer('primary')],
    fdv1FallbackSynchronizer: { name: 'fdv1', create: fdv1Create },
    onInitializerPhaseComplete: () => source.stop(),
    logger,
  });

  await source.start(jest.fn(), jest.fn(), () => undefined);

  expect(fdv1Create).not.toHaveBeenCalled();
  expect(logger.info).not.toHaveBeenCalledWith('Falling back to FDv1 fallback synchronizer.');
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

it('engages the fallback when an initializer directs it with no synchronizers', async () => {
  const onFdv1FallbackError = jest.fn();
  const dataCallback = jest.fn();
  const partial = { ...payload, type: 'partial' as const };
  const first: InitializerFactory = {
    name: 'first',
    create: () => ({
      run: jest.fn().mockResolvedValue(changeSet(partial, undefined, { fdv1Fallback: true })),
      close: jest.fn(),
    }),
  };
  const secondRun = jest.fn().mockResolvedValue(changeSet(payload, undefined, noFallback));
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
    onFdv1FallbackError,
    logger,
  });

  jest.useFakeTimers();
  try {
    const running = source.start(dataCallback, jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(secondRun).not.toHaveBeenCalled();
    expect(dataCallback).not.toHaveBeenCalled();
    expect(onFdv1FallbackError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Initializer response was not a full basis.' }),
    );
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('notifies when a synchronizer-directed fallback has no FDv1 fallback', async () => {
  const onFdv1FallbackError = jest.fn();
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
    onFdv1FallbackError,
    logger,
  });

  jest.useFakeTimers();
  try {
    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(onFdv1FallbackError).toHaveBeenCalledWith(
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

it("does not hold an eligible fallback source behind another source's directed delay", async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const first: SynchronizerFactory = {
      name: 'primary',
      create: () => ({
        next: jest
          .fn()
          .mockResolvedValueOnce(
            interrupted(errorInfoFromUnknown('busy'), noFallback, 'normal', false, 3600000),
          )
          .mockReturnValueOnce(new Promise<FDv2SourceResult>(() => {})),
        close: jest.fn(),
      }),
    };
    const fallbackCreate = jest.fn(() => pendingSynchronizer('fallback').create(() => undefined));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [first, { name: 'fallback', create: fallbackCreate }],
      logger,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(10000);
    expect(fallbackCreate).toHaveBeenCalledTimes(1);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('does not rotate after an up-to-date response confirms the basis', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const primaryCreate = jest.fn(() =>
      onceThenPending(
        changeSet(
          { version: 1, state: 'selector-1', type: 'none', updates: [] },
          undefined,
          noFallback,
        ),
      ),
    );
    const fallbackCreate = jest.fn(() => pendingSynchronizer('fallback').create(() => undefined));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [
        { name: 'primary', create: primaryCreate },
        { name: 'fallback', create: fallbackCreate },
      ],
      logger,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => 'selector-1');
    await jest.advanceTimersByTimeAsync(10000);

    expect(primaryCreate).toHaveBeenCalledTimes(1);
    expect(fallbackCreate).not.toHaveBeenCalled();
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('retries the earliest parked source instead of reporting exhaustion', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const primaryCreate = jest.fn(() =>
      onceThenPending(interrupted(errorInfoFromUnknown('primary down'), noFallback, 'unexpected')),
    );
    const fallbackCreate = jest.fn(() =>
      onceThenPending(interrupted(errorInfoFromUnknown('fallback down'), noFallback, 'unexpected')),
    );
    const statusCallback = jest.fn();
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [
        { name: 'primary', create: primaryCreate },
        { name: 'fallback', create: fallbackCreate },
      ],
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), statusCallback, () => undefined);
    await jest.advanceTimersByTimeAsync(2000);

    expect(primaryCreate).toHaveBeenCalledTimes(1);
    expect(fallbackCreate).toHaveBeenCalledTimes(1);
    expect(statusCallback).not.toHaveBeenCalledWith(
      subsystem.DataSourceState.Closed,
      expect.anything(),
    );
    await jest.advanceTimersByTimeAsync(297999);
    expect(primaryCreate).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);

    expect(primaryCreate).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('selects again when a park expires during the exhaustion check', async () => {
  jest.useFakeTimers();
  try {
    let clock = 0;
    const primaryCreate = jest.fn(() =>
      onceThenPending(shutdown(errorInfoFromUnknown('primary failed'), noFallback, 'unexpected')),
    );
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
      logger,
      random: () => 0,
      now: () => {
        clock += 80000;
        return clock;
      },
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(2000);

    expect(primaryCreate).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('recovers FDv2 before starting FDv1 when the recovery deadline elapses during a directed delay', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 500 };
    const primaryCreate = jest.fn(() => onceThenPending(changeSet(payload, undefined, directive)));
    const fdv1Create = jest.fn(() =>
      onceThenPending(
        interrupted(errorInfoFromUnknown('slow down'), noFallback, 'unexpected', false, 5000),
      ),
    );
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
      fdv1FallbackSynchronizer: { name: 'FDv1 Polling', create: fdv1Create },
      conditions: { initFallbackTimeoutMs: false, recoveryTimeoutMs: 1000 },
      logger,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(1000);
    // Recovery restarts FDv2 at the deadline instead of waiting out the old
    // FDv1 Retry-After.
    expect(primaryCreate).toHaveBeenCalledTimes(2);
    expect(fdv1Create).toHaveBeenCalledTimes(1);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('does not let the FDv1 directed delay gate initializer-only recovery', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 };
    const initializerRun = jest
      .fn()
      .mockResolvedValueOnce(changeSet(payload, undefined, directive))
      .mockResolvedValue(changeSet(payload, undefined, noFallback));
    const initializer: InitializerFactory = {
      name: 'initializer',
      create: () => ({ run: initializerRun, close: jest.fn() }),
    };
    const fdv1Create = jest.fn(() =>
      onceThenPending(
        interrupted(errorInfoFromUnknown('slow down'), directive, 'unexpected', false, 5000),
      ),
    );
    const source = createFDv2DataSource({
      initializerFactories: [initializer],
      synchronizerFactories: [],
      fdv1FallbackSynchronizer: { name: 'FDv1 Polling', create: fdv1Create },
      conditions: { initFallbackTimeoutMs: false, recoveryTimeoutMs: 1000 },
      logger,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(1000);
    expect(initializerRun).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('does not report exhaustion when initializer-only recovery delivers a basis', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 };
    const run = jest
      .fn()
      .mockResolvedValueOnce(shutdown(errorInfoFromUnknown('directive'), directive, 'unexpected'))
      .mockResolvedValueOnce(changeSet(payload, undefined, noFallback));
    const initializer: InitializerFactory = {
      name: 'initializer',
      create: () => ({ run, close: jest.fn() }),
    };
    const dataCallback = jest.fn();
    const statusCallback = jest.fn();
    const source = createFDv2DataSource({
      initializerFactories: [initializer],
      synchronizerFactories: [],
      conditions: { initFallbackTimeoutMs: false, recoveryTimeoutMs: 0 },
      logger,
      now: () => Date.now(),
    });

    const running = source.start(dataCallback, statusCallback, () => undefined);
    await jest.advanceTimersByTimeAsync(1000);

    expect(run).toHaveBeenCalledTimes(2);
    expect(dataCallback).toHaveBeenCalledWith(true, expect.objectContaining({ payload }));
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

it('does not report exhaustion when initializer-only recovery delivers a selectorless basis', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 };
    const selectorlessPayload = { ...payload, state: '' };
    const run = jest
      .fn()
      .mockResolvedValueOnce(shutdown(errorInfoFromUnknown('directive'), directive, 'unexpected'))
      .mockResolvedValueOnce(changeSet(selectorlessPayload, undefined, noFallback));
    const initializer: InitializerFactory = {
      name: 'initializer',
      create: () => ({ run, close: jest.fn() }),
    };
    const dataCallback = jest.fn();
    const statusCallback = jest.fn();
    const source = createFDv2DataSource({
      initializerFactories: [initializer],
      synchronizerFactories: [],
      conditions: { initFallbackTimeoutMs: false, recoveryTimeoutMs: 0 },
      logger,
      now: () => Date.now(),
    });

    const running = source.start(dataCallback, statusCallback, () => undefined);
    await jest.advanceTimersByTimeAsync(1000);

    expect(run).toHaveBeenCalledTimes(2);
    expect(dataCallback).toHaveBeenCalledWith(
      false,
      expect.objectContaining({ payload: selectorlessPayload }),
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

it('does not retry a fallback-directive source before its own Retry-After', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 500 };
    const primaryCreate = jest.fn(() =>
      onceThenPending(
        interrupted(errorInfoFromUnknown('slow down'), directive, 'normal', false, 5000),
      ),
    );
    const fdv1Create = jest.fn(() => pendingSynchronizer('FDv1 Polling').create(() => undefined));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
      fdv1FallbackSynchronizer: { name: 'FDv1 Polling', create: fdv1Create },
      conditions: { initFallbackTimeoutMs: false, recoveryTimeoutMs: 0 },
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(primaryCreate).toHaveBeenCalledTimes(1);
    expect(fdv1Create).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(500);
    expect(primaryCreate).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(4500);
    expect(primaryCreate).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('keeps recovery state when a stopped run settles during the replacement run', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 };
    const resolvers: Array<(result: FDv2SourceResult) => void> = [];
    const run = jest.fn(
      () =>
        new Promise<FDv2SourceResult>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const initializer: InitializerFactory = {
      name: 'initializer',
      create: () => ({ run, close: jest.fn() }),
    };
    const statusCallback = jest.fn();
    const source = createFDv2DataSource({
      initializerFactories: [initializer],
      synchronizerFactories: [],
      conditions: { initFallbackTimeoutMs: false, recoveryTimeoutMs: 0 },
      logger,
      now: () => Date.now(),
    });

    const runningA = source.start(jest.fn(), jest.fn(), () => undefined);
    resolvers[0](shutdown(errorInfoFromUnknown('directive'), directive, 'unexpected'));
    await jest.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(2);

    source.stop();
    const runningB = source.start(jest.fn(), statusCallback, () => undefined);
    resolvers[2](shutdown(errorInfoFromUnknown('directive'), directive, 'unexpected'));
    await jest.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(4);

    // Run A's stale recovery initializer settles after run B started its own.
    resolvers[1](changeSet(payload, undefined, noFallback));
    await runningA;
    resolvers[3](changeSet(payload, undefined, noFallback));
    await jest.advanceTimersByTimeAsync(0);

    expect(statusCallback).not.toHaveBeenCalledWith(
      subsystem.DataSourceState.Closed,
      expect.anything(),
    );
    source.stop();
    await runningB;
  } finally {
    jest.useRealTimers();
  }
});

it('falls back to another eligible source while the active source waits its Retry-After', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const primaryCreate = jest.fn(() =>
      onceThenPending(
        interrupted(errorInfoFromUnknown('slow down'), noFallback, 'normal', false, 5000),
      ),
    );
    const secondaryCreate = jest.fn(() => ({
      next: jest.fn(() => new Promise<FDv2SourceResult>(() => undefined)),
      close: jest.fn(),
    }));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [
        { name: 'primary', create: primaryCreate },
        { name: 'secondary', create: secondaryCreate },
      ],
      conditions: {
        initFallbackTimeoutMs: false,
        fallbackTimeoutMs: 100,
        recoveryTimeoutMs: 60 * 60 * 1000,
      },
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(100);

    expect(secondaryCreate).toHaveBeenCalledTimes(1);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('reports exhaustion when a later initializer-only recovery delivers no basis', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 };
    const run = jest
      .fn()
      .mockResolvedValueOnce(shutdown(errorInfoFromUnknown('directive'), directive, 'unexpected'))
      .mockResolvedValueOnce(changeSet(payload, undefined, directive))
      .mockResolvedValueOnce(shutdown(errorInfoFromUnknown('failed'), noFallback, 'unexpected'));
    const initializer: InitializerFactory = {
      name: 'initializer',
      create: () => ({ run, close: jest.fn() }),
    };
    const statusCallback = jest.fn();
    const source = createFDv2DataSource({
      initializerFactories: [initializer],
      synchronizerFactories: [],
      conditions: { initFallbackTimeoutMs: false, recoveryTimeoutMs: 0 },
      logger,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), statusCallback, () => undefined);
    await jest.advanceTimersByTimeAsync(1000);
    await jest.advanceTimersByTimeAsync(1000);

    expect(run).toHaveBeenCalledTimes(3);
    expect(statusCallback).toHaveBeenCalledWith(
      subsystem.DataSourceState.Closed,
      expect.objectContaining({ name: 'ExhaustedDataSources' }),
    );
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('waits for the monotonic recovery deadline when the timer wakes early', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 };
    const nowMs = 0;
    const primaryCreate = jest.fn(() => onceThenPending(changeSet(payload, undefined, directive)));
    const fdv1Create = jest.fn(() => pendingSynchronizer('FDv1 Polling').create(() => undefined));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
      fdv1FallbackSynchronizer: { name: 'FDv1 Polling', create: fdv1Create },
      conditions: { initFallbackTimeoutMs: false, recoveryTimeoutMs: 0 },
      logger,
      random: () => 0,
      now: () => nowMs,
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(fdv1Create).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1000);
    expect(primaryCreate).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1000);
    expect(primaryCreate).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('does not add the failover delay when directed FDv1 parking recovers', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 500 };
    const primaryCreate = jest.fn(() => onceThenPending(changeSet(payload, undefined, directive)));
    const fdv1Create = jest.fn(() =>
      onceThenPending(interrupted(errorInfoFromUnknown('fdv1 failed'), directive, 'unexpected')),
    );
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
      fdv1FallbackSynchronizer: { name: 'FDv1 Polling', create: fdv1Create },
      conditions: { initFallbackTimeoutMs: false, recoveryTimeoutMs: 0 },
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(500);

    expect(primaryCreate).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('recovers when a preferred source unparks under an idle fallback', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const primaryCreate = jest.fn(() =>
      onceThenPending(shutdown(errorInfoFromUnknown('primary failed'), noFallback, 'unexpected')),
    );
    let resolveFallback: ((result: FDv2SourceResult) => void) | undefined;
    const fallbackCreate = jest.fn(() => ({
      next: jest
        .fn()
        .mockResolvedValueOnce(changeSet(payload, undefined, noFallback))
        .mockReturnValue(
          new Promise<FDv2SourceResult>((resolve) => {
            resolveFallback = resolve;
          }),
        ),
      close: jest.fn(() => resolveFallback?.(shutdown())),
    }));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [
        { name: 'primary', create: primaryCreate },
        { name: 'fallback', create: fallbackCreate },
      ],
      conditions: { initFallbackTimeoutMs: false, recoveryTimeoutMs: 5000 },
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(1000);
    expect(primaryCreate).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(300000);
    expect(primaryCreate).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('extends recovery when the FDv1 source repeats the fallback directive', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 };
    const primaryCreate = jest.fn(() => onceThenPending(changeSet(payload, undefined, directive)));
    const pendingReads: Array<(result: FDv2SourceResult) => void> = [];
    const fdv1Create = jest.fn(() => ({
      next: jest.fn(
        () =>
          new Promise<FDv2SourceResult>((resolve) => {
            pendingReads.push(resolve);
          }),
      ),
      close: jest.fn(() => {
        pendingReads.splice(0).forEach((resolve) => resolve(shutdown()));
      }),
    }));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
      fdv1FallbackSynchronizer: { name: 'fdv1', create: fdv1Create },
      conditions: { recoveryTimeoutMs: 0 },
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(fdv1Create).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(500);
    pendingReads[0](changeSet(payload, undefined, directive));
    await jest.advanceTimersByTimeAsync(999);
    expect(primaryCreate).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);

    expect(primaryCreate).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('does not cap a longer recovery timeout at one hour', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 };
    const primaryCreate = jest.fn(() =>
      onceThenPending(interrupted(errorInfoFromUnknown('fallback requested'), directive, 'normal')),
    );
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
      conditions: { recoveryTimeoutMs: 2 * 60 * 60 * 1000 },
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(primaryCreate).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(primaryCreate).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('starts the next source after the failover delay for a normal terminal result', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const primaryCreate = jest.fn(() =>
      onceThenPending(shutdown(errorInfoFromUnknown('graceful close'), noFallback, 'normal')),
    );
    const fallbackCreate = jest.fn(() => pendingSynchronizer('fallback').create(() => undefined));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [
        { name: 'primary', create: primaryCreate },
        { name: 'fallback', create: fallbackCreate },
      ],
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(999);
    expect(fallbackCreate).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);

    expect(primaryCreate).toHaveBeenCalledTimes(1);
    expect(fallbackCreate).toHaveBeenCalledTimes(1);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('does not immediately rebuild a single source after a normal terminal result', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const primaryCreate = jest.fn(() =>
      onceThenPending(shutdown(errorInfoFromUnknown('closed'), noFallback, 'normal')),
    );
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(primaryCreate).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(primaryCreate).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(299000);

    expect(primaryCreate).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('selects the next eligible source after parking a normal terminal result', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const primaryCreate = jest.fn(() =>
      onceThenPending(
        interrupted(errorInfoFromUnknown('primary failed'), noFallback, 'unexpected'),
      ),
    );
    let resolveTerminal: ((result: FDv2SourceResult) => void) | undefined;
    const secondaryCreate = jest.fn(() => ({
      next: jest
        .fn()
        .mockResolvedValueOnce(changeSet(payload, undefined, noFallback))
        .mockReturnValueOnce(
          new Promise<FDv2SourceResult>((resolve) => {
            resolveTerminal = resolve;
          }),
        ),
      close: jest.fn(),
    }));
    const tertiaryCreate = jest.fn(() => pendingSynchronizer('tertiary').create(() => undefined));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [
        { name: 'primary', create: primaryCreate },
        { name: 'secondary', create: secondaryCreate },
        { name: 'tertiary', create: tertiaryCreate },
      ],
      conditions: { recoveryTimeoutMs: 60 * 60 * 1000 },
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(1000);
    expect(secondaryCreate).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(300000);
    expect(primaryCreate).toHaveBeenCalledTimes(1);

    resolveTerminal?.(shutdown(errorInfoFromUnknown('secondary closed'), noFallback, 'normal'));
    await jest.advanceTimersByTimeAsync(999);
    expect(tertiaryCreate).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);

    expect(primaryCreate).toHaveBeenCalledTimes(1);
    expect(tertiaryCreate).toHaveBeenCalledTimes(1);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('waits the park failover delay before restarting a normal terminal FDv1 result', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };
    const primaryCreate = jest.fn(() => onceThenPending(changeSet(payload, undefined, directive)));
    const fdv1Create = jest.fn(() =>
      onceThenPending(shutdown(errorInfoFromUnknown('fdv1 closed'), directive, 'normal')),
    );
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
      fdv1FallbackSynchronizer: { name: 'fdv1', create: fdv1Create },
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(1000);
    expect(fdv1Create).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(299000);

    expect(fdv1Create).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('does not park a normal failure that carries a fallback directive', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 };
    const primaryCreate = jest.fn(() =>
      onceThenPending(shutdown(errorInfoFromUnknown('fallback requested'), directive, 'normal')),
    );
    const fdv1Create = jest.fn(() => pendingSynchronizer('fdv1').create(() => undefined));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
      fdv1FallbackSynchronizer: { name: 'fdv1', create: fdv1Create },
      conditions: { recoveryTimeoutMs: 0 },
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(fdv1Create).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);

    expect(primaryCreate).toHaveBeenCalledTimes(2);
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
});

it('does not repeat a sticky normal terminal FDv1 directive or move its recovery deadline', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 1000 };
    const terminal = shutdown(errorInfoFromUnknown('terminal'), directive, 'normal');
    const primaryCreate = jest.fn(() => onceThenPending(changeSet(payload, undefined, directive)));
    let reads = 0;
    const fdv1Create = jest.fn(() => ({
      next: jest.fn(() => {
        reads += 1;
        if (reads <= 20) {
          jest.setSystemTime(reads * 100);
          return Promise.resolve(terminal);
        }
        return new Promise<FDv2SourceResult>(() => undefined);
      }),
      close: jest.fn(),
    }));
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
      fdv1FallbackSynchronizer: { name: 'fdv1', create: fdv1Create },
      conditions: { recoveryTimeoutMs: 0 },
      now: () => Date.now(),
      random: () => 0,
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);

    expect(reads).toBe(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(primaryCreate).toHaveBeenCalledTimes(2);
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
    fdv1FallbackSynchronizer: pendingSynchronizer('fdv1'),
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
    fdv1FallbackSynchronizer: pendingSynchronizer('fdv1'),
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
  const onInitializerPhaseComplete = jest.fn();
  const source = createFDv2DataSource({
    initializerFactories: [
      {
        name: 'cache',
        create: () => ({ run: jest.fn().mockResolvedValue(shutdown()), close: jest.fn() }),
      },
    ],
    synchronizerFactories: [pendingWithShutdown('primary')],
    onInitializerPhaseComplete,
    logger,
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  try {
    await waitFor(() => onInitializerPhaseComplete.mock.calls.length > 0);

    // A source that shuts itself down still ends the initializer phase, so
    // readiness is not withheld from later selector-less data.
    expect(onInitializerPhaseComplete).toHaveBeenCalledTimes(1);
    expect(source.inInitializerPhase).toBe(false);
  } finally {
    source.stop();
    await running;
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

it('applies initializer data when a directive has no synchronizers', async () => {
  const dataCallback = jest.fn();
  const statusCallback = jest.fn();
  const run = jest
    .fn()
    .mockResolvedValue(
      changeSet(payload, undefined, { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 }),
    );
  const initializer: InitializerFactory = {
    name: 'initializer',
    create: () => ({
      run,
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
    const running = source.start(dataCallback, statusCallback, () => undefined);
    await jest.advanceTimersByTimeAsync(0);

    expect(dataCallback).toHaveBeenCalledWith(true, expect.objectContaining({ payload }));
    expect(statusCallback).toHaveBeenCalledWith(subsystem.DataSourceState.Interrupted, undefined);

    // Recovery reruns the initializer chain when there are no synchronizers.
    await jest.advanceTimersByTimeAsync(300000);
    expect(run).toHaveBeenCalledTimes(2);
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
    synchronizerFactories: [pendingSynchronizer('primary')],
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

it('logs a synchronizer construction failure at error level with the park delay', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  try {
    const primary: SynchronizerFactory = {
      name: 'primary',
      create: () => {
        throw new Error('create failed');
      },
    };
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [primary],
      logger,
      random: () => 0,
      now: () => Date.now(),
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);

    expect(logger.error).toHaveBeenCalledWith(
      "Synchronizer 'primary' is backing off for 300s after a construction failure (create failed); it will be retried.",
    );
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('is backing off'));
    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
  }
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
  const onFdv1FallbackError = jest.fn();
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
    onFdv1FallbackError,
    logger,
  });

  jest.useFakeTimers();
  try {
    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(onFdv1FallbackError).toHaveBeenCalledTimes(1);
    expect(onFdv1FallbackError).toHaveBeenCalledWith(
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
    synchronizerFactories: [pendingSynchronizer('primary')],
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
  const onFdv1FallbackError = jest.fn();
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
    onFdv1FallbackError,
    logger,
  });

  jest.useFakeTimers();
  try {
    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect(onFdv1FallbackError).toHaveBeenCalledTimes(1);
    expect(onFdv1FallbackError).toHaveBeenCalledWith(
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
  let source: ReturnType<typeof createFDv2DataSource>;
  const secondData = jest.fn();
  const secondStatus = jest.fn();
  let secondRun: unknown;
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
  expect(source.inInitializerPhase).toBe(true);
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
  expect(source.inInitializerPhase).toBe(true);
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

it('does not report a fallback error after a re-entrant restart', async () => {
  let source: ReturnType<typeof createFDv2DataSource>;
  const onSourceError = jest.fn();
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
    onSourceError,
    logger,
  });

  const firstRun = source.start(jest.fn(), statusCallback, () => undefined);
  await waitFor(() => secondRun !== undefined);
  await firstRun;
  expect(onSourceError).not.toHaveBeenCalled();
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
