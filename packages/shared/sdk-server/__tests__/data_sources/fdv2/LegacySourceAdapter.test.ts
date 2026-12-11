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

it('maps a legacy terminal error without losing its fallback marker', async () => {
  const source = legacySource();
  const error = new LDPollingError(DataSourceErrorKind.ErrorResponse, 'rejected', 401, false);
  source.start.mockImplementation((_dataCallback, statusCallback) => {
    statusCallback(subsystem.DataSourceState.Closed, error);
  });
  const synchronizer = createLegacySynchronizer(source, 'polling');

  const result = await synchronizer.next();

  expect(result).toMatchObject({
    type: 'status',
    state: 'terminal_error',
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
