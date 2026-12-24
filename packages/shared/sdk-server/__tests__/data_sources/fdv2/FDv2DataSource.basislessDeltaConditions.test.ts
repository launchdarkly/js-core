// A basis-less delta is rejected as interrupted and starts the fallback timer.
import { internal } from '@launchdarkly/js-sdk-common';

import { createFDv2DataSource } from '../../../src/data_sources/fdv2/FDv2DataSource';

const { changeSet, shutdown } = internal;
type SynchronizerFactory = internal.SynchronizerFactory;

const selectorLessFull: internal.Payload = {
  version: 1,
  state: '',
  type: 'full',
  updates: [],
};

const selectorLessPartial: internal.Payload = {
  version: 1,
  state: '',
  type: 'partial',
  updates: [],
};

it('starts the fallback synchronizer after a basis-less delta is rejected', async () => {
  jest.useFakeTimers();
  const fallbackCreate = jest.fn();
  const primary: SynchronizerFactory = {
    name: 'primary',
    create: () => {
      const results: internal.FDv2SourceResult[] = [
        changeSet(selectorLessFull, undefined, { fdv1Fallback: false }),
        changeSet(selectorLessPartial, undefined, { fdv1Fallback: false }),
      ];
      let resolveRead: ((r: internal.FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(() => {
          const next = results.shift();
          if (next) {
            return Promise.resolve(next);
          }
          return new Promise<internal.FDv2SourceResult>((resolve) => {
            resolveRead = resolve;
          });
        }),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
  const fallback: SynchronizerFactory = {
    name: 'fallback',
    create: () => {
      fallbackCreate();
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
  const source = createFDv2DataSource({
    initializerFactories: [],
    synchronizerFactories: [primary, fallback],
    conditions: { initFallbackTimeoutMs: false, fallbackTimeoutMs: 0 },
    logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await jest.advanceTimersByTimeAsync(10000);

  expect(fallbackCreate).toHaveBeenCalledTimes(1);

  source.stop();
  await running;
  jest.useRealTimers();
});
