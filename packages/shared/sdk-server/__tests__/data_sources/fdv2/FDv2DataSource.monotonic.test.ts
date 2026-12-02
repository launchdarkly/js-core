import { internal, monotonicNow } from '@launchdarkly/js-sdk-common';

import { createFDv2DataSource } from '../../../src/data_sources/fdv2/FDv2DataSource';

jest.mock('@launchdarkly/js-sdk-common', () => ({
  ...jest.requireActual('@launchdarkly/js-sdk-common'),
  monotonicNow: jest.fn(),
}));

const mockMonotonicNow = monotonicNow as jest.MockedFunction<typeof monotonicNow>;
const { interrupted, shutdown } = internal;
type FDv2SourceResult = internal.FDv2SourceResult;
type SynchronizerFactory = internal.SynchronizerFactory;

const noFallback = { fdv1Fallback: false };
const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };

it('uses monotonic elapsed time for fallback across wall-clock steps', async () => {
  jest.useFakeTimers();
  try {
    let monotonicTime = 0;
    let wallTime = 10_000;
    mockMonotonicNow.mockImplementation(() => monotonicTime);
    jest.spyOn(Date, 'now').mockImplementation(() => wallTime);

    let primaryResolve: ((r: FDv2SourceResult) => void) | undefined;
    const primary: SynchronizerFactory = {
      name: 'primary',
      create: () => ({
        next: jest
          .fn()
          .mockResolvedValueOnce(interrupted(undefined, noFallback))
          .mockReturnValue(
            new Promise<FDv2SourceResult>((resolve) => {
              primaryResolve = resolve;
            }),
          ),
        close: jest.fn(() => {
          primaryResolve?.(shutdown());
        }),
      }),
    };
    let fallbackResolve: ((r: FDv2SourceResult) => void) | undefined;
    const fallbackCreate = jest.fn();
    const fallback: SynchronizerFactory = {
      name: 'fallback',
      create: () => {
        fallbackCreate();
        return {
          next: jest.fn(
            () =>
              new Promise<FDv2SourceResult>((resolve) => {
                fallbackResolve = resolve;
              }),
          ),
          close: jest.fn(() => {
            fallbackResolve?.(shutdown());
          }),
        };
      },
    };
    const source = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [primary, fallback],
      conditions: { initFallbackTimeoutMs: false, fallbackTimeoutMs: 1_000 },
      logger,
    });

    const running = source.start(jest.fn(), jest.fn(), () => undefined);
    await jest.advanceTimersByTimeAsync(0);

    // A forward wall-clock jump must not satisfy the fallback timeout.
    monotonicTime = 999;
    wallTime = 100_000;
    await jest.advanceTimersByTimeAsync(10_000);
    expect(fallbackCreate).not.toHaveBeenCalled();

    // The monotonic clock reaches the timeout even with a backward wall-clock jump.
    monotonicTime = 1_000;
    wallTime = 0;
    await jest.advanceTimersByTimeAsync(10_000);
    expect(fallbackCreate).toHaveBeenCalledTimes(1);

    source.stop();
    await running;
  } finally {
    jest.useRealTimers();
    jest.restoreAllMocks();
  }
});
