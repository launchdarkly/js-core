import {
  CONDITION_CHECK_INTERVAL_MS,
  createCancelableDelay,
  createConditionTracker,
} from '../../../src/internal/fdv2/Conditions';
import {
  changeSet,
  goodbye,
  interrupted,
  valid,
} from '../../../src/internal/fdv2/FDv2SourceResult';

const payload = { version: 1, state: 'selector', type: 'full' as const, updates: [] };
const noFallback = { fdv1Fallback: false };

it('uses a ten-second condition check interval', () => {
  expect(CONDITION_CHECK_INTERVAL_MS).toBe(10000);
});

it('falls back after ten seconds without initialization data', () => {
  const tracker = createConditionTracker(0);

  expect(tracker.shouldFallback(9999, false, 2)).toBe(false);
  expect(tracker.shouldFallback(10000, false, 2)).toBe(true);
  expect(tracker.shouldFallback(10000, true, 2)).toBe(false);
});

it('can disable initialization fallback for the client orchestrator', () => {
  const tracker = createConditionTracker(0, { initFallbackTimeoutMs: false });

  expect(tracker.shouldFallback(1000000, false, 2)).toBe(false);
});

it('falls back after two minutes continuously interrupted', () => {
  const tracker = createConditionTracker(0);
  tracker.inform(interrupted(undefined, noFallback), 1000);

  expect(tracker.shouldFallback(120999, true, 2)).toBe(false);
  expect(tracker.shouldFallback(121000, true, 2)).toBe(true);
});

it('restarts interruption measurement after valid data', () => {
  const tracker = createConditionTracker(0);
  tracker.inform(interrupted(undefined, noFallback), 0);
  tracker.inform(changeSet(payload, undefined, noFallback), 1000);
  tracker.inform(interrupted(undefined, noFallback), 2000);

  expect(tracker.shouldFallback(121999, true, 2)).toBe(false);
  expect(tracker.shouldFallback(122000, true, 2)).toBe(true);
});

it('recovers only after five minutes valid with a preferred eligible source', () => {
  const tracker = createConditionTracker(0);
  tracker.inform(valid(), 1000);

  expect(tracker.shouldRecover(300999, true)).toBe(false);
  expect(tracker.shouldRecover(301000, false)).toBe(false);
  expect(tracker.shouldRecover(301000, true)).toBe(true);
});

it('ends the valid interval on a goodbye', () => {
  const tracker = createConditionTracker(0);
  tracker.inform(valid(), 1000);
  tracker.inform(goodbye('migrate'), 2000);

  expect(tracker.shouldRecover(301000, true)).toBe(false);

  tracker.inform(valid(), 3000);
  expect(tracker.shouldRecover(302999, true)).toBe(false);
  expect(tracker.shouldRecover(303000, true)).toBe(true);
});

it('supports client recovery based on active-source duration', () => {
  const tracker = createConditionTracker(1000, { recoveryRequiresValid: false });

  expect(tracker.shouldRecover(300999, true)).toBe(false);
  expect(tracker.shouldRecover(301000, false)).toBe(false);
  expect(tracker.shouldRecover(301000, true)).toBe(true);
});

it('does not fall back when no other synchronizer is eligible', () => {
  const tracker = createConditionTracker(0);
  tracker.inform(interrupted(undefined, noFallback), 0);

  expect(tracker.shouldFallback(1000000, true, 1)).toBe(false);
});

it('cancels a pending condition delay', async () => {
  jest.useFakeTimers();
  try {
    const delay = createCancelableDelay(CONDITION_CHECK_INTERVAL_MS);

    delay.cancel();

    await expect(delay.promise).resolves.toBe('cancelled');
  } finally {
    jest.useRealTimers();
  }
});

it('resolves a condition delay when the tick elapses', async () => {
  jest.useFakeTimers();
  try {
    const delay = createCancelableDelay(CONDITION_CHECK_INTERVAL_MS);

    await jest.advanceTimersByTimeAsync(CONDITION_CHECK_INTERVAL_MS);

    await expect(delay.promise).resolves.toBe('elapsed');
  } finally {
    jest.useRealTimers();
  }
});
