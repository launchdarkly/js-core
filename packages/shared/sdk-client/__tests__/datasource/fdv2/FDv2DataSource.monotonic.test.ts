import { internal, monotonicNow } from '@launchdarkly/js-sdk-common';

import { createFDv2DataSource } from '../../../src/datasource/fdv2/FDv2DataSource';
import {
  makeErrorInfo,
  makeMockSynchronizer,
  makePayload,
  makeStatusManager,
  noSelector,
} from './orchestrationTestHelpers';

jest.mock('@launchdarkly/js-sdk-common', () => ({
  ...jest.requireActual('@launchdarkly/js-sdk-common'),
  monotonicNow: jest.fn(),
}));

const mockMonotonicNow = monotonicNow as jest.MockedFunction<typeof monotonicNow>;
const { interrupted, shutdown } = internal;
type FDv2SourceResult = internal.FDv2SourceResult;
type Synchronizer = internal.Synchronizer;

function changeSet(
  payload: internal.Payload,
  fallback: internal.FallbackDirective,
): internal.ChangeSetResult {
  return internal.changeSet(payload, undefined, fallback);
}

let ds: ReturnType<typeof createFDv2DataSource> | undefined;

beforeEach(() => {
  jest.clearAllMocks();
  ds = undefined;
  mockMonotonicNow.mockReturnValue(0);
});

afterEach(() => {
  ds?.close();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('uses monotonic elapsed time for fallback across wall-clock steps', async () => {
  jest.useFakeTimers();
  let monotonicTime = 0;
  let wallTime = 10_000;
  mockMonotonicNow.mockImplementation(() => monotonicTime);
  jest.spyOn(Date, 'now').mockImplementation(() => wallTime);

  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'selector' });
  let primaryResolve: ((r: FDv2SourceResult) => void) | undefined;
  const primary: Synchronizer = {
    next: jest
      .fn<Promise<FDv2SourceResult>, []>()
      .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
      .mockReturnValue(
        new Promise<FDv2SourceResult>((resolve) => {
          primaryResolve = resolve;
        }),
      ),
    close() {
      primaryResolve?.(shutdown());
    },
  };
  const fallbackCreate = jest.fn(() =>
    makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]),
  );
  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: () => primary }),
    internal.createSynchronizerSlot({ create: fallbackCreate }),
  ];
  ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
    fallbackTimeoutMs: 1_000,
  });

  const starting = ds.start();
  await jest.advanceTimersByTimeAsync(0);

  monotonicTime = 999;
  wallTime = 100_000;
  await jest.advanceTimersByTimeAsync(10_000);
  expect(fallbackCreate).not.toHaveBeenCalled();

  monotonicTime = 1_000;
  wallTime = 0;
  await jest.advanceTimersByTimeAsync(10_000);
  await starting;

  expect(fallbackCreate).toHaveBeenCalledTimes(1);
  expect(dataCallback).toHaveBeenCalledWith(payload);
  expect(mockMonotonicNow).toHaveBeenCalled();
});

it('uses monotonic elapsed time for recovery across wall-clock steps', async () => {
  jest.useFakeTimers();
  let monotonicTime = 0;
  let wallTime = 10_000;
  mockMonotonicNow.mockImplementation(() => monotonicTime);
  jest.spyOn(Date, 'now').mockImplementation(() => wallTime);

  const dataCallback = jest.fn();
  const statusManager = makeStatusManager();
  const payload = makePayload({ state: 'selector' });
  let primaryCallCount = 0;
  const primaryFactory = () => {
    primaryCallCount += 1;
    if (primaryCallCount === 1) {
      let primaryResolve: ((r: FDv2SourceResult) => void) | undefined;
      return {
        next: jest
          .fn<Promise<FDv2SourceResult>, []>()
          .mockResolvedValueOnce(interrupted(makeErrorInfo(), { fdv1Fallback: false }))
          .mockReturnValue(
            new Promise<FDv2SourceResult>((resolve) => {
              primaryResolve = resolve;
            }),
          ),
        close() {
          primaryResolve?.(shutdown());
        },
      } as Synchronizer;
    }
    return makeMockSynchronizer([changeSet(payload, { fdv1Fallback: false })]);
  };
  let fallbackResolve: ((r: FDv2SourceResult) => void) | undefined;
  const fallbackCreate = jest.fn(() => ({
    next: jest.fn<Promise<FDv2SourceResult>, []>().mockReturnValue(
      new Promise<FDv2SourceResult>((resolve) => {
        fallbackResolve = resolve;
      }),
    ),
    close() {
      fallbackResolve?.(shutdown());
    },
  }));
  const slots: internal.SynchronizerSlot[] = [
    internal.createSynchronizerSlot({ create: primaryFactory }),
    internal.createSynchronizerSlot({ create: fallbackCreate }),
  ];
  ds = createFDv2DataSource({
    initializerFactories: [],
    synchronizerSlots: slots,
    dataCallback,
    statusManager,
    selectorGetter: noSelector,
    fallbackTimeoutMs: 1_000,
    recoveryTimeoutMs: 2_000,
  });

  const starting = ds.start();
  await jest.advanceTimersByTimeAsync(0);

  monotonicTime = 1_000;
  wallTime = 11_000;
  await jest.advanceTimersByTimeAsync(10_000);
  expect(fallbackCreate).toHaveBeenCalledTimes(1);

  monotonicTime = 1_999;
  wallTime = 200_000;
  await jest.advanceTimersByTimeAsync(10_000);
  expect(primaryCallCount).toBe(1);

  monotonicTime = 3_000;
  wallTime = 0;
  await jest.advanceTimersByTimeAsync(10_000);
  await starting;

  expect(primaryCallCount).toBe(2);
  expect(dataCallback).toHaveBeenCalledWith(payload);
  expect(mockMonotonicNow).toHaveBeenCalled();
});
