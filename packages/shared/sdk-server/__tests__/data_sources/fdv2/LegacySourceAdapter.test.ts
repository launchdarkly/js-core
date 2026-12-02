import { DataSourceErrorKind, LDPollingError, subsystem } from '@launchdarkly/js-sdk-common';
import type { internal } from '@launchdarkly/js-sdk-common';

import {
  createLegacyInitializer,
  createLegacySynchronizer,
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

it('maps a legacy closed error to an interrupted result classified as unexpected', async () => {
  const source = legacySource();
  const error = new LDPollingError(DataSourceErrorKind.ErrorResponse, 'rejected', 401, false);
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Closed, error);
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  const result = await synchronizer.next();

  expect(result).toMatchObject({
    type: 'status',
    state: 'interrupted',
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
])('classifies HTTP %i as %s', async (status, failureClass) => {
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
    state: 'interrupted',
    failureClass,
    errorInfo: expect.objectContaining({
      kind: DataSourceErrorKind.ErrorResponse,
      message: `HTTP ${status}`,
      statusCode: status,
    }),
  });
  synchronizer.close();
});

it('classifies a transport failure as normal', async () => {
  const source = legacySource();
  const error = new LDPollingError(DataSourceErrorKind.NetworkError, 'connection reset');
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Closed, error);
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  const result = await synchronizer.next();

  expect(result).toMatchObject({ state: 'interrupted', failureClass: 'normal' });
  synchronizer.close();
});

it('does not start another legacy run after an unexpected result', async () => {
  const source = legacySource();
  const error = new LDPollingError(DataSourceErrorKind.ErrorResponse, 'rejected', 401, false);
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Closed, error);
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  await synchronizer.next();
  const pending = synchronizer.next();
  synchronizer.close();

  await expect(pending).resolves.toMatchObject({ state: 'shutdown' });
  expect(source.start).toHaveBeenCalledTimes(1);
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

it('counts a payload poll once when Valid follows its data callback', async () => {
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
  statusCallback!(subsystem.DataSourceState.Valid);

  expect(await first).toMatchObject({ type: 'changeSet', retryReset: false });
  const second = synchronizer.next();
  statusCallback!(subsystem.DataSourceState.Valid);
  expect(await second).toMatchObject({ state: 'valid', retryReset: true });
  synchronizer.close();
});

it('reports a streaming reset sixty seconds after the first valid payload', async () => {
  jest.useFakeTimers();
  const source = legacySource();
  let dataCallback: (basis: boolean, data: unknown) => void;
  source.start.mockImplementation((data) => {
    dataCallback = data;
  });
  const synchronizer = createLegacySynchronizer(source, 'streaming');
  const first = synchronizer.next();
  dataCallback!(true, { payload });

  expect(await first).toMatchObject({ type: 'changeSet', retryReset: false });
  const reset = synchronizer.next();
  await jest.advanceTimersByTimeAsync(60000);
  await expect(reset).resolves.toMatchObject({ state: 'valid', retryReset: true });
  synchronizer.close();
  jest.useRealTimers();
});

it('restarts streaming health measurement after an interruption', async () => {
  jest.useFakeTimers();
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
  const failure = synchronizer.next();
  statusCallback!(subsystem.DataSourceState.Interrupted, new Error('bad event'));
  await failure;
  const reconnected = synchronizer.next();
  dataCallback!(true, { payload });
  await reconnected;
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
  jest.useRealTimers();
});
