import {
  DataSourceErrorKind,
  LDFlagDeliveryFallbackError,
  LDPollingError,
  LDStreamingError,
  subsystem,
} from '@launchdarkly/js-sdk-common';
import type { internal } from '@launchdarkly/js-sdk-common';

import {
  asPollingError,
  asStreamingError,
  createLegacyInitializer,
  createLegacySynchronizer,
  GoodbyeSignal,
  httpStatusOf,
  readFallbackTtlMs,
  snapshotHttpError,
} from '../../../src/data_sources/fdv2/LegacySourceAdapter';

const payload: internal.Payload = {
  version: 1,
  state: 'selector-1',
  type: 'full',
  updates: [],
};

function legacySource() {
  return {
    start: jest.fn(),
    stop: jest.fn(),
  };
}

it('runs a legacy initializer until it produces data', async () => {
  const source = legacySource();
  source.start.mockImplementation((dataCallback) => {
    dataCallback(true, { payload });
  });
  const initializer = createLegacyInitializer(source);

  const result = await initializer.run();

  expect(result).toMatchObject({ type: 'changeSet', payload, fdv1Fallback: false });
});

it('buffers legacy synchronizer data and ignores initialization status', async () => {
  const source = legacySource();
  source.start.mockImplementation((dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Initializing);
    dataCallback(true, { payload });
  });
  const synchronizer = createLegacySynchronizer(source, 'streaming');

  const result = await synchronizer.next();

  expect(result).toMatchObject({ type: 'changeSet', payload });
  expect(source.start).toHaveBeenCalledTimes(1);
});

it('maps a legacy terminal error without losing its fallback marker', async () => {
  const source = legacySource();
  const error = new LDFlagDeliveryFallbackError(
    DataSourceErrorKind.ErrorResponse,
    'rejected',
    401,
    60000,
  );
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Closed, error);
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  const result = await synchronizer.next();

  expect(result).toMatchObject({
    type: 'status',
    state: 'shutdown',
    fdv1Fallback: true,
    fdv1FallbackTtlMs: 60000,
    failureClass: 'unexpected',
    errorInfo: expect.objectContaining({
      kind: DataSourceErrorKind.ErrorResponse,
      message: 'rejected',
      statusCode: 401,
    }),
  });
});

it('closes the legacy source and resolves a pending next call', async () => {
  const source = legacySource();
  const synchronizer = createLegacySynchronizer(source, 'polling');
  const pending = synchronizer.next();

  synchronizer.close();

  await expect(pending).resolves.toMatchObject({ state: 'shutdown' });
  expect(source.stop).toHaveBeenCalledTimes(1);
});

it('keeps a terminal result available to later reads', async () => {
  const source = legacySource();
  const error = new LDPollingError(DataSourceErrorKind.ErrorResponse, 'rejected', 401, false);
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Closed, error);
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  await expect(synchronizer.next()).resolves.toMatchObject({ state: 'shutdown' });
  await expect(synchronizer.next()).resolves.toMatchObject({ state: 'shutdown' });
});

it('returns shutdown when closed before the first read', async () => {
  const source = legacySource();
  const synchronizer = createLegacySynchronizer(source, 'polling');

  synchronizer.close();

  await expect(synchronizer.next()).resolves.toMatchObject({ state: 'shutdown' });
  expect(source.start).not.toHaveBeenCalled();
  expect(source.stop).toHaveBeenCalledTimes(1);
});

it('stops the source only once across repeated closes', async () => {
  const source = legacySource();
  const synchronizer = createLegacySynchronizer(source, 'polling');

  synchronizer.close();
  synchronizer.close();

  expect(source.stop).toHaveBeenCalledTimes(1);
});

it('maps an initializer closed error to shutdown with an unexpected failure', async () => {
  const source = legacySource();
  const error = new LDPollingError(DataSourceErrorKind.ErrorResponse, 'rejected', 401, false);
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Closed, error);
  });
  const initializer = createLegacyInitializer(source);

  const result = await initializer.run();

  expect(result).toMatchObject({ state: 'shutdown', failureClass: 'unexpected' });
});

it('reports a failed fetch when an initializer closes without data', async () => {
  const source = legacySource();
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Valid);
    statusCallback(subsystem.DataSourceState.Closed);
  });
  const initializer = createLegacyInitializer(source);

  const result = await initializer.run();

  expect(result).toMatchObject({
    state: 'interrupted',
    errorInfo: expect.objectContaining({ kind: DataSourceErrorKind.InvalidData }),
  });
});

it('reports streaming recovery after an interruption', async () => {
  const source = legacySource();
  let statusCallback: any;
  source.start.mockImplementation((_dataCallback, status) => {
    statusCallback = status;
  });
  const synchronizer = createLegacySynchronizer(source, 'streaming');

  const first = synchronizer.next();
  statusCallback(subsystem.DataSourceState.Interrupted, new Error('dropped'));
  await expect(first).resolves.toMatchObject({ state: 'interrupted' });

  const second = synchronizer.next();
  statusCallback(subsystem.DataSourceState.Valid);
  await expect(second).resolves.toMatchObject({ state: 'valid', retryReset: false });
  synchronizer.close();
});

it('forwards a server-directed delay from an interrupted synchronizer', async () => {
  const source = legacySource();
  const error = new LDStreamingError(
    DataSourceErrorKind.ErrorResponse,
    'slow down',
    503,
    true,
    5000,
  );
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Interrupted, error);
  });
  const synchronizer = createLegacySynchronizer(source, 'streaming');

  await expect(synchronizer.next()).resolves.toMatchObject({
    state: 'interrupted',
    failureClass: 'normal',
    serverDirectedDelay: 5000,
  });
});

it('forwards a server-directed delay from a failed initializer', async () => {
  const source = legacySource();
  const error = new LDPollingError(
    DataSourceErrorKind.ErrorResponse,
    'slow down',
    503,
    true,
    12000,
  );
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Closed, error);
  });
  const initializer = createLegacyInitializer(source);

  await expect(initializer.run()).resolves.toMatchObject({
    state: 'shutdown',
    failureClass: 'normal',
    serverDirectedDelay: 12000,
  });
});

it('caps a server-directed delay from a source at one hour', async () => {
  const source = legacySource();
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(
      subsystem.DataSourceState.Interrupted,
      new LDPollingError(
        DataSourceErrorKind.ErrorResponse,
        'slow down',
        429,
        true,
        2 * 60 * 60 * 1000,
      ),
    );
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  await expect(synchronizer.next()).resolves.toMatchObject({
    state: 'interrupted',
    serverDirectedDelay: 60 * 60 * 1000,
  });
});

it.each([-1, NaN, Infinity])(
  'ignores an invalid server-directed delay %p from a source',
  async (delay) => {
    const source = legacySource();
    source.start.mockImplementation((_dataCallback, statusCallback) => {
      statusCallback(
        subsystem.DataSourceState.Interrupted,
        new LDPollingError(DataSourceErrorKind.ErrorResponse, 'slow down', 429, true, delay),
      );
    });
    const synchronizer = createLegacySynchronizer(source, 'polling');

    const result = await synchronizer.next();
    expect(result).not.toHaveProperty('serverDirectedDelay');
  },
);

it('reports a retry reset after two consecutive successful polling statuses', async () => {
  const source = legacySource();
  let statusCallback: any;
  source.start.mockImplementation((_dataCallback, status) => {
    statusCallback = status;
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  const first = synchronizer.next();
  statusCallback(subsystem.DataSourceState.Valid);
  await expect(first).resolves.toMatchObject({ state: 'valid', retryReset: false });

  const second = synchronizer.next();
  statusCallback(subsystem.DataSourceState.Valid);
  await expect(second).resolves.toMatchObject({ state: 'valid', retryReset: true });
  synchronizer.close();
});

it('classifies an interruption without an error as a normal failure', async () => {
  const source = legacySource();
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Interrupted);
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  const result = await synchronizer.next();

  expect(result).toMatchObject({ state: 'interrupted', failureClass: 'normal' });
});

it('resolves a pending read when the source fails to stop', async () => {
  const source = legacySource();
  source.stop.mockImplementation(() => {
    throw new Error('stop failed');
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');
  const pending = synchronizer.next();

  synchronizer.close();

  await expect(pending).resolves.toMatchObject({ state: 'shutdown' });
});

it('reports a shutdown with an unexpected failure when the source fails to start', async () => {
  const source = legacySource();
  source.start.mockImplementation(() => {
    throw new Error('start failed');
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  await expect(synchronizer.next()).resolves.toMatchObject({
    state: 'shutdown',
    failureClass: 'unexpected',
    errorInfo: expect.objectContaining({ message: 'start failed' }),
  });
});

it('resolves shutdown when stop reports Closed during close', async () => {
  const source = legacySource();
  let statusCallback: any;
  source.start.mockImplementation((_dataCallback, status) => {
    statusCallback = status;
  });
  source.stop.mockImplementation(() => {
    statusCallback(subsystem.DataSourceState.Closed);
  });
  const initializer = createLegacyInitializer(source);

  const pending = initializer.run();
  initializer.close();

  await expect(pending).resolves.toMatchObject({ state: 'shutdown' });
});

it('reports a streaming retry reset only once per healthy streak', async () => {
  jest.useFakeTimers();
  try {
    const source = legacySource();
    let statusCallback: any;
    source.start.mockImplementation((_dataCallback, status) => {
      statusCallback = status;
    });
    const synchronizer = createLegacySynchronizer(source, 'streaming');

    const first = synchronizer.next();
    statusCallback(subsystem.DataSourceState.Valid);
    await expect(first).resolves.toMatchObject({ state: 'valid', retryReset: false });

    const second = synchronizer.next();
    jest.advanceTimersByTime(60000);
    await expect(second).resolves.toMatchObject({ state: 'valid', retryReset: true });

    // A second Valid without an intervening failure must not rearm the timer.
    statusCallback(subsystem.DataSourceState.Valid);
    jest.advanceTimersByTime(120000);

    const marker = Symbol('no-result');
    const outcome = await Promise.race([synchronizer.next(), Promise.resolve(marker)]);
    expect(outcome).toBe(marker);
    synchronizer.close();
  } finally {
    jest.useRealTimers();
  }
});

it('reports a due streaming reset when a reopen arrives before the timer fires', async () => {
  jest.useFakeTimers();
  const nowSpy = jest.spyOn(performance, 'now').mockReturnValue(1000);
  try {
    const source = legacySource();
    let statusCallback: any;
    source.start.mockImplementation((_dataCallback, status) => {
      statusCallback = status;
    });
    const synchronizer = createLegacySynchronizer(source, 'streaming');

    const first = synchronizer.next();
    statusCallback(subsystem.DataSourceState.Valid);
    await expect(first).resolves.toMatchObject({ state: 'valid', retryReset: false });
    nowSpy.mockReturnValue(1000 + 60 * 1000);
    const pending = synchronizer.next();
    statusCallback(subsystem.DataSourceState.Valid);

    await expect(pending).resolves.toMatchObject({ state: 'valid', retryReset: true });
    synchronizer.close();
  } finally {
    nowSpy.mockRestore();
    jest.useRealTimers();
  }
});

it('reports a due streaming reset on the interruption that follows it', async () => {
  jest.useFakeTimers();
  const nowSpy = jest.spyOn(performance, 'now').mockReturnValue(1000);
  try {
    const source = legacySource();
    let statusCallback: any;
    source.start.mockImplementation((_dataCallback, status) => {
      statusCallback = status;
    });
    const synchronizer = createLegacySynchronizer(source, 'streaming');

    const first = synchronizer.next();
    statusCallback(subsystem.DataSourceState.Valid);
    await expect(first).resolves.toMatchObject({ state: 'valid', retryReset: false });
    nowSpy.mockReturnValue(1000 + 60 * 1000);
    const pending = synchronizer.next();
    statusCallback(subsystem.DataSourceState.Interrupted, new Error('dropped'));

    await expect(pending).resolves.toMatchObject({ state: 'interrupted', retryReset: true });
    synchronizer.close();
  } finally {
    nowSpy.mockRestore();
    jest.useRealTimers();
  }
});

it('reports a due streaming reset before a terminal error', async () => {
  jest.useFakeTimers();
  const nowSpy = jest.spyOn(performance, 'now').mockReturnValue(1000);
  try {
    const source = legacySource();
    let statusCallback: any;
    source.start.mockImplementation((_dataCallback, status) => {
      statusCallback = status;
    });
    const synchronizer = createLegacySynchronizer(source, 'streaming');

    const first = synchronizer.next();
    statusCallback(subsystem.DataSourceState.Valid);
    await expect(first).resolves.toMatchObject({ state: 'valid', retryReset: false });
    nowSpy.mockReturnValue(1000 + 60 * 1000);
    const pending = synchronizer.next();
    statusCallback(
      subsystem.DataSourceState.Closed,
      new LDPollingError(DataSourceErrorKind.ErrorResponse, 'rejected', 401, false),
    );

    await expect(pending).resolves.toMatchObject({ state: 'valid', retryReset: true });
    await expect(synchronizer.next()).resolves.toMatchObject({ state: 'shutdown' });
    synchronizer.close();
  } finally {
    nowSpy.mockRestore();
    jest.useRealTimers();
  }
});

it('reports a due streaming reset before a graceful close', async () => {
  jest.useFakeTimers();
  const nowSpy = jest.spyOn(performance, 'now').mockReturnValue(1000);
  try {
    const source = legacySource();
    let statusCallback: any;
    source.start.mockImplementation((_dataCallback, status) => {
      statusCallback = status;
    });
    const synchronizer = createLegacySynchronizer(source, 'streaming');

    const first = synchronizer.next();
    statusCallback(subsystem.DataSourceState.Valid);
    await expect(first).resolves.toMatchObject({ state: 'valid', retryReset: false });
    nowSpy.mockReturnValue(1000 + 60 * 1000);
    const pending = synchronizer.next();
    statusCallback(subsystem.DataSourceState.Closed);

    await expect(pending).resolves.toMatchObject({ state: 'valid', retryReset: true });
    await expect(synchronizer.next()).resolves.toMatchObject({ state: 'shutdown' });
    synchronizer.close();
  } finally {
    nowSpy.mockRestore();
    jest.useRealTimers();
  }
});

it('reports a due streaming reset on a change set before a fallback close', async () => {
  jest.useFakeTimers();
  const nowSpy = jest.spyOn(performance, 'now').mockReturnValue(1000);
  try {
    const source = legacySource();
    let dataCallback: any;
    let statusCallback: any;
    source.start.mockImplementation((data, status) => {
      dataCallback = data;
      statusCallback = status;
    });
    const synchronizer = createLegacySynchronizer(source, 'streaming');

    const first = synchronizer.next();
    statusCallback(subsystem.DataSourceState.Valid);
    await expect(first).resolves.toMatchObject({ state: 'valid', retryReset: false });
    nowSpy.mockReturnValue(1000 + 60 * 1000);
    const pending = synchronizer.next();
    dataCallback(true, { payload, fallbackToFDv1: true, fdv1FallbackTtlMs: 60000 });

    await expect(pending).resolves.toMatchObject({
      type: 'changeSet',
      retryReset: true,
      fdv1Fallback: true,
    });
    synchronizer.close();
  } finally {
    nowSpy.mockRestore();
    jest.useRealTimers();
  }
});

it('does not emit a later reset after a due change set reports it', async () => {
  jest.useFakeTimers();
  const nowSpy = jest.spyOn(performance, 'now').mockReturnValue(1000);
  try {
    const source = legacySource();
    let dataCallback: any;
    let statusCallback: any;
    source.start.mockImplementation((data, status) => {
      dataCallback = data;
      statusCallback = status;
    });
    const synchronizer = createLegacySynchronizer(source, 'streaming');

    const first = synchronizer.next();
    statusCallback(subsystem.DataSourceState.Valid);
    await expect(first).resolves.toMatchObject({ state: 'valid', retryReset: false });
    nowSpy.mockReturnValue(1000 + 60 * 1000);
    const pending = synchronizer.next();
    dataCallback(true, { payload });

    await expect(pending).resolves.toMatchObject({ type: 'changeSet', retryReset: true });
    jest.advanceTimersByTime(120000);
    const marker = Symbol('no-result');
    const outcome = await Promise.race([synchronizer.next(), Promise.resolve(marker)]);
    expect(outcome).toBe(marker);
    synchronizer.close();
  } finally {
    nowSpy.mockRestore();
    jest.useRealTimers();
  }
});

it('reports a polling retry reset on the Valid result after a fallback poll', async () => {
  const source = legacySource();
  let dataCallback: any;
  let statusCallback: any;
  source.start.mockImplementation((data, status) => {
    dataCallback = data;
    statusCallback = status;
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  const first = synchronizer.next();
  statusCallback(subsystem.DataSourceState.Valid);
  await expect(first).resolves.toMatchObject({ state: 'valid', retryReset: false });
  const poll = synchronizer.next();
  dataCallback(true, { payload, fallbackToFDv1: true });
  await expect(poll).resolves.toMatchObject({
    type: 'changeSet',
    retryReset: false,
    fdv1Fallback: true,
  });
  const valid = synchronizer.next();
  statusCallback(subsystem.DataSourceState.Valid);
  await expect(valid).resolves.toMatchObject({ state: 'valid', retryReset: true });
  synchronizer.close();
});

it('measures the streaming reset from the first Valid of the healthy streak', async () => {
  jest.useFakeTimers();
  try {
    const source = legacySource();
    let statusCallback: any;
    source.start.mockImplementation((_dataCallback, status) => {
      statusCallback = status;
    });
    const synchronizer = createLegacySynchronizer(source, 'streaming');

    const first = synchronizer.next();
    statusCallback(subsystem.DataSourceState.Valid);
    await expect(first).resolves.toMatchObject({ state: 'valid', retryReset: false });
    // Another Valid on the same stream does not move the start of the healthy
    // interval.
    jest.advanceTimersByTime(30 * 1000);
    statusCallback(subsystem.DataSourceState.Valid);

    const pending = synchronizer.next();
    jest.advanceTimersByTime(29 * 1000);
    const marker = Symbol('no-result');
    const outcome = await Promise.race([pending, Promise.resolve(marker)]);
    expect(outcome).toBe(marker);

    jest.advanceTimersByTime(1000);
    await expect(pending).resolves.toMatchObject({ state: 'valid', retryReset: true });
    synchronizer.close();
  } finally {
    jest.useRealTimers();
  }
});

it('delivers a fallback directive change set without closing the queue', async () => {
  const source = legacySource();
  source.start.mockImplementation((dataCallback) => {
    dataCallback(true, { payload, fallbackToFDv1: true, fdv1FallbackTtlMs: 60000 });
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  await expect(synchronizer.next()).resolves.toMatchObject({
    type: 'changeSet',
    fdv1Fallback: true,
    fdv1FallbackTtlMs: 60000,
  });
  // A directive that repeats while FDv1 is active leaves the source running.
  const marker = Symbol('pending');
  const outcome = await Promise.race([synchronizer.next(), Promise.resolve(marker)]);
  expect(outcome).toBe(marker);
  synchronizer.close();
});

it('clears the streaming reset timer when the synchronizer closes after a directive', async () => {
  jest.useFakeTimers();
  try {
    const source = legacySource();
    let dataCallback: any;
    let statusCallback: any;
    source.start.mockImplementation((data, status) => {
      dataCallback = data;
      statusCallback = status;
    });
    const synchronizer = createLegacySynchronizer(source, 'streaming');

    const pending = synchronizer.next();
    statusCallback(subsystem.DataSourceState.Valid);
    await expect(pending).resolves.toMatchObject({ state: 'valid', retryReset: false });
    // A healthy stream arms the reset timer.
    expect(jest.getTimerCount()).toBe(1);

    const directive = synchronizer.next();
    dataCallback(true, { payload, fallbackToFDv1: true });
    await expect(directive).resolves.toMatchObject({ type: 'changeSet', fdv1Fallback: true });

    synchronizer.close();

    // The close clears the reset timer.
    expect(jest.getTimerCount()).toBe(0);
    await expect(synchronizer.next()).resolves.toMatchObject({ state: 'shutdown' });
  } finally {
    jest.useRealTimers();
  }
});

it('resets consecutive successful polls on a goodbye', async () => {
  const source = legacySource();
  let statusCallback: any;
  let dataCallback: any;
  source.start.mockImplementation((data, status) => {
    dataCallback = data;
    statusCallback = status;
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  const first = synchronizer.next();
  dataCallback(true, { payload });
  statusCallback(subsystem.DataSourceState.Valid);
  await expect(first).resolves.toMatchObject({ type: 'changeSet' });
  await expect(synchronizer.next()).resolves.toMatchObject({ state: 'valid', retryReset: false });

  const second = synchronizer.next();
  statusCallback(subsystem.DataSourceState.Interrupted, new GoodbyeSignal('migrate'));
  await expect(second).resolves.toMatchObject({ state: 'goodbye' });

  // The Valid after a goodbye starts a new healthy streak and must not report
  // a retry reset from the poll before the disconnect.
  const third = synchronizer.next();
  statusCallback(subsystem.DataSourceState.Valid);
  await expect(third).resolves.toMatchObject({ state: 'valid', retryReset: false });
  synchronizer.close();
});

it('keeps the fallback directive on a valid status', async () => {
  const source = legacySource();
  let statusCallback: any;
  source.start.mockImplementation((_dataCallback, status) => {
    statusCallback = status;
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  const pending = synchronizer.next();
  statusCallback(
    subsystem.DataSourceState.Valid,
    new LDFlagDeliveryFallbackError(
      DataSourceErrorKind.ErrorResponse,
      'fallback',
      undefined,
      60000,
    ),
  );

  await expect(pending).resolves.toMatchObject({
    type: 'status',
    state: 'valid',
    fdv1Fallback: true,
    fdv1FallbackTtlMs: 60000,
  });
  synchronizer.close();
});

it('repeats valid results when a directive follows a reported valid status', async () => {
  const source = legacySource();
  let statusCallback: any;
  source.start.mockImplementation((_dataCallback, status) => {
    statusCallback = status;
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  const first = synchronizer.next();
  statusCallback(subsystem.DataSourceState.Valid);
  await expect(first).resolves.toMatchObject({ state: 'valid', fdv1Fallback: false });

  const second = synchronizer.next();
  statusCallback(
    subsystem.DataSourceState.Valid,
    new LDFlagDeliveryFallbackError(
      DataSourceErrorKind.ErrorResponse,
      'fallback',
      undefined,
      120000,
    ),
  );
  await expect(second).resolves.toMatchObject({
    state: 'valid',
    fdv1Fallback: true,
    fdv1FallbackTtlMs: 120000,
  });
  synchronizer.close();
});

it('returns undefined for a hostile status getter', () => {
  const hostile = {
    get status(): number {
      throw new Error('hostile');
    },
  };

  expect(httpStatusOf(hostile)).toBeUndefined();
});

it('keeps a normal failure class on a terminal result with a recoverable status', async () => {
  const source = legacySource();
  const error = new LDFlagDeliveryFallbackError(
    DataSourceErrorKind.ErrorResponse,
    'falling back',
    500,
    60000,
  );
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Closed, error);
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  const result = await synchronizer.next();

  expect(result).toMatchObject({
    state: 'shutdown',
    failureClass: 'normal',
    fdv1Fallback: true,
    fdv1FallbackTtlMs: 60000,
  });
});

it('does not throw when normalizing a hostile error value', () => {
  const hostile = {
    get message(): string {
      throw new Error('hostile');
    },
  };

  expect(() => asPollingError(hostile)).not.toThrow();
  expect(asPollingError(hostile).kind).toBe(DataSourceErrorKind.Unknown);
  expect(() => asStreamingError(hostile)).not.toThrow();
  expect(asStreamingError(hostile).kind).toBe(DataSourceErrorKind.Unknown);
});

it('resolves pending reads when stop throws a hostile value', async () => {
  const source = legacySource();
  const hostile = {
    [Symbol.toPrimitive]() {
      throw new Error('hostile');
    },
  };
  source.stop.mockImplementation(() => {
    throw hostile;
  });
  const logger = { warn: jest.fn() } as any;
  const synchronizer = createLegacySynchronizer(source, 'polling', () => undefined, logger);
  const pending = synchronizer.next();

  expect(() => synchronizer.close()).not.toThrow();

  await expect(pending).resolves.toMatchObject({ state: 'shutdown' });
  expect(logger.warn).toHaveBeenCalled();
});

it('returns a terminal result when a start failure is a hostile value', async () => {
  const source = legacySource();
  source.start.mockImplementation(() => {
    throw {
      [Symbol.toPrimitive]() {
        throw new Error('hostile');
      },
    };
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  await expect(synchronizer.next()).resolves.toMatchObject({
    state: 'shutdown',
    failureClass: 'unexpected',
  });
});

it('normalizes a revoked proxy without throwing', () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();

  expect(() => asPollingError(revoked.proxy)).not.toThrow();
  expect(asPollingError(revoked.proxy).kind).toBe(DataSourceErrorKind.Unknown);
  expect(() => asStreamingError(revoked.proxy)).not.toThrow();
  expect(asStreamingError(revoked.proxy).kind).toBe(DataSourceErrorKind.Unknown);
});

it('classifies an interrupted unrecognized error as a normal failure', async () => {
  const source = legacySource();
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Interrupted, new Error('unrecognized'));
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  const result = await synchronizer.next();

  expect(result).toMatchObject({ state: 'interrupted', failureClass: 'normal' });
});

it('classifies a terminal unrecognized error as unexpected', async () => {
  const source = legacySource();
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Closed, new Error('unrecognized'));
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  const result = await synchronizer.next();

  expect(result).toMatchObject({ state: 'shutdown', failureClass: 'unexpected' });
});

it('returns a shutdown result when an Error message getter throws', async () => {
  const source = legacySource();
  const hostile = new Error('placeholder');
  Object.defineProperty(hostile, 'message', {
    get() {
      throw new Error('hostile message getter');
    },
  });
  source.start.mockImplementation(() => {
    throw hostile;
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  await expect(synchronizer.next()).resolves.toMatchObject({
    state: 'shutdown',
    failureClass: 'unexpected',
  });
});

it('emits a due reset when a reopen arrives before the timer', async () => {
  jest.useFakeTimers();
  const nowSpy = jest.spyOn(performance, 'now').mockReturnValue(1000);
  try {
    const source = legacySource();
    let dataCallback: any;
    let statusCallback: any;
    source.start.mockImplementation((data, status) => {
      dataCallback = data;
      statusCallback = status;
    });
    const synchronizer = createLegacySynchronizer(source, 'streaming');

    const first = synchronizer.next();
    statusCallback(subsystem.DataSourceState.Valid);
    await expect(first).resolves.toMatchObject({ state: 'valid', retryReset: false });

    // The reset is due but the timer has not fired yet. A reopen must not
    // discard it.
    nowSpy.mockReturnValue(1000 + 60 * 1000);
    statusCallback(subsystem.DataSourceState.Initializing);
    const pending = synchronizer.next();
    statusCallback(subsystem.DataSourceState.Interrupted, new Error('reconnect'));

    await expect(pending).resolves.toMatchObject({ state: 'valid', retryReset: true });
    synchronizer.close();
  } finally {
    nowSpy.mockRestore();
    jest.useRealTimers();
  }
});

it('snapshots accessible transport fields when another accessor throws', () => {
  const headers = { 'retry-after': '5' };
  const error = {
    get message(): string {
      throw new Error('hostile message');
    },
    status: 503,
    headers,
  };

  expect(snapshotHttpError(error)).toEqual({
    message: 'unknown error',
    status: 503,
    headers,
  });
});

it('snapshots a revoked proxy without throwing', () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();

  expect(snapshotHttpError(revoked.proxy)).toEqual({ message: 'unknown error' });
});

it('ignores fallback TTL headers that throw during enumeration or reads', () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();

  expect(readFallbackTtlMs(revoked.proxy as Record<string, string>)).toBeUndefined();
});

it('reports an interruption when the directed-delay accessor throws', async () => {
  const source = legacySource();
  const error = new LDStreamingError(DataSourceErrorKind.ErrorResponse, 'slow down', 503);
  Object.defineProperty(error, 'serverDirectedDelay', {
    get() {
      throw new Error('hostile delay');
    },
  });
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Interrupted, error);
  });
  const synchronizer = createLegacySynchronizer(source, 'streaming');

  await expect(synchronizer.next()).resolves.toMatchObject({
    state: 'interrupted',
    failureClass: 'normal',
  });
  synchronizer.close();
});

it.each([
  [400, 'normal'],
  [408, 'normal'],
  [429, 'normal'],
  [500, 'normal'],
  [503, 'normal'],
  [401, 'unexpected'],
  [403, 'unexpected'],
  [404, 'unexpected'],
  [418, 'unexpected'],
])('classifies terminal HTTP %i as %s', async (status, failureClass) => {
  const source = legacySource();
  const error = new LDPollingError(
    DataSourceErrorKind.ErrorResponse,
    `HTTP ${status}`,
    status,
    failureClass === 'normal',
  );
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Closed, error);
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  const result = await synchronizer.next();

  expect(result).toMatchObject({
    state: 'shutdown',
    failureClass,
    errorInfo: expect.objectContaining({
      kind: DataSourceErrorKind.ErrorResponse,
      message: `HTTP ${status}`,
      statusCode: status,
    }),
  });
  synchronizer.close();
});

it('classifies a terminal transport failure as normal', async () => {
  const source = legacySource();
  const error = new LDPollingError(DataSourceErrorKind.NetworkError, 'connection reset');
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Closed, error);
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  const result = await synchronizer.next();

  expect(result).toMatchObject({ state: 'shutdown', failureClass: 'normal' });
  synchronizer.close();
});

it('keeps an unexpected terminal result without starting another legacy run', async () => {
  const source = legacySource();
  const error = new LDPollingError(DataSourceErrorKind.ErrorResponse, 'rejected', 401, false);
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Closed, error);
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  await expect(synchronizer.next()).resolves.toMatchObject({
    state: 'shutdown',
    failureClass: 'unexpected',
  });
  await expect(synchronizer.next()).resolves.toMatchObject({
    state: 'shutdown',
    failureClass: 'unexpected',
  });
  expect(source.start).toHaveBeenCalledTimes(1);
  synchronizer.close();
});

it('reports a polling reset on the second consecutive successful poll', async () => {
  const source = legacySource();
  let statusCallback: (state: subsystem.DataSourceState, error?: Error) => void;
  source.start.mockImplementation((_dataCallback, callback) => {
    statusCallback = callback;
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');
  const first = synchronizer.next();
  statusCallback!(subsystem.DataSourceState.Valid);

  expect(await first).toMatchObject({ state: 'valid', retryReset: false });
  const second = synchronizer.next();
  statusCallback!(subsystem.DataSourceState.Valid);
  expect(await second).toMatchObject({ state: 'valid', retryReset: true });

  const failure = synchronizer.next();
  statusCallback!(subsystem.DataSourceState.Interrupted);
  expect(await failure).toMatchObject({ state: 'interrupted', retryReset: false });
  const afterFailure = synchronizer.next();
  statusCallback!(subsystem.DataSourceState.Valid);
  expect(await afterFailure).toMatchObject({ state: 'valid', retryReset: false });
  synchronizer.close();
});

it('reports a polling reset on the Valid result after a payload poll', async () => {
  const source = legacySource();
  let dataCallback: (basis: boolean, data: unknown) => void;
  let statusCallback: (state: subsystem.DataSourceState) => void;
  source.start.mockImplementation((data, status) => {
    dataCallback = data;
    statusCallback = status;
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');
  const first = synchronizer.next();
  dataCallback!(true, { payload });
  expect(await first).toMatchObject({ type: 'changeSet', retryReset: false });
  const firstValid = synchronizer.next();
  statusCallback!(subsystem.DataSourceState.Valid);
  expect(await firstValid).toMatchObject({ state: 'valid', retryReset: false });

  const second = synchronizer.next();
  dataCallback!(true, { payload });
  expect(await second).toMatchObject({ type: 'changeSet', retryReset: false });
  const secondValid = synchronizer.next();
  statusCallback!(subsystem.DataSourceState.Valid);
  expect(await secondValid).toMatchObject({ state: 'valid', retryReset: true });
  synchronizer.close();
});

it('reports a streaming reset sixty seconds after the first valid payload', async () => {
  jest.useFakeTimers();
  try {
    const source = legacySource();
    let dataCallback: (basis: boolean, data: unknown) => void;
    let statusCallback: (state: subsystem.DataSourceState) => void;
    source.start.mockImplementation((data, status) => {
      dataCallback = data;
      statusCallback = status;
    });
    const synchronizer = createLegacySynchronizer(source, 'streaming');
    const first = synchronizer.next();
    dataCallback!(true, { payload });
    expect(await first).toMatchObject({ type: 'changeSet', retryReset: false });
    const firstValid = synchronizer.next();
    statusCallback!(subsystem.DataSourceState.Valid);
    expect(await firstValid).toMatchObject({ state: 'valid', retryReset: false });

    const reset = synchronizer.next();
    await jest.advanceTimersByTimeAsync(60000);
    await expect(reset).resolves.toMatchObject({ state: 'valid', retryReset: true });
    synchronizer.close();
  } finally {
    jest.useRealTimers();
  }
});

it('restarts streaming health measurement after an interruption', async () => {
  jest.useFakeTimers();
  try {
    const source = legacySource();
    let dataCallback: (basis: boolean, data: unknown) => void;
    let statusCallback: (state: subsystem.DataSourceState, error?: Error) => void;
    source.start.mockImplementation((data, status) => {
      dataCallback = data;
      statusCallback = status;
    });
    const synchronizer = createLegacySynchronizer(source, 'streaming');
    const first = synchronizer.next();
    dataCallback!(true, { payload });
    await first;
    const firstValid = synchronizer.next();
    statusCallback!(subsystem.DataSourceState.Valid);
    await firstValid;
    const failure = synchronizer.next();
    statusCallback!(subsystem.DataSourceState.Interrupted, new Error('bad event'));
    await failure;
    const reconnected = synchronizer.next();
    dataCallback!(true, { payload });
    await reconnected;
    const recovered = synchronizer.next();
    statusCallback!(subsystem.DataSourceState.Valid);
    await recovered;
    const reset = synchronizer.next();

    await jest.advanceTimersByTimeAsync(59999);
    let settled = false;
    void reset.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await expect(reset).resolves.toMatchObject({ state: 'valid', retryReset: true });
    synchronizer.close();
  } finally {
    jest.useRealTimers();
  }
});
