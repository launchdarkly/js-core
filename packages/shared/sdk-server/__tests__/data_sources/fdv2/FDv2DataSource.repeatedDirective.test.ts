// A repeated directive while FDv1 is active must keep the FDv1 source running.
import { internal, subsystem } from '@launchdarkly/js-sdk-common';

import { createFDv2DataSource } from '../../../src/data_sources/fdv2/FDv2DataSource';
import { createLegacySynchronizer } from '../../../src/data_sources/fdv2/LegacySourceAdapter';

const { changeSet } = internal;
type InitializerFactory = internal.InitializerFactory;
type SynchronizerFactory = internal.SynchronizerFactory;

const payload: internal.Payload = {
  version: 1,
  state: 'selector-1',
  type: 'full',
  updates: [],
};

it('keeps the FDv1 fallback running when the directive repeats', async () => {
  const statuses: Array<{ state: subsystem.DataSourceState; error?: unknown }> = [];
  const fdv1Source = {
    start: jest.fn((dataCallback: (basis: boolean, data: any) => void) => {
      // The FDv1 poll repeats the fallback directive while FDv1 is active.
      dataCallback(true, {
        payload,
        fallbackToFDv1: true,
        fdv1FallbackTtlMs: 60000,
      });
    }),
    stop: jest.fn(),
  };
  const fdv1: SynchronizerFactory = {
    name: 'FDv1 Polling',
    create: () =>
      createLegacySynchronizer(fdv1Source as unknown as subsystem.DataSource, 'polling'),
  };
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
    fdv1FallbackSynchronizer: fdv1,
    logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
  });

  const running = source.start(
    jest.fn(),
    (state, error) => statuses.push({ state, error }),
    () => undefined,
  );
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });

  expect(statuses.some((entry) => entry.state === subsystem.DataSourceState.Closed)).toBe(false);

  source.stop();
  await running;
});
