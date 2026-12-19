import { createConditionTracker } from '../../../src/internal/fdv2/Conditions';
import {
  changeSet,
  errorInfoFromUnknown,
  goodbye,
  interrupted,
  shutdown,
  terminalError,
  valid,
} from '../../../src/internal/fdv2/FDv2SourceResult';

const payload = { version: 1, state: 'selector', type: 'full' as const, updates: [] };
const noFallback = { fdv1Fallback: false };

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

it('ends the valid interval on a goodbye without starting an interruption', () => {
  const tracker = createConditionTracker(0);
  tracker.inform(valid(), 1000);
  tracker.inform(goodbye('migrate'), 2000);

  expect(tracker.shouldRecover(301000, true)).toBe(false);
  expect(tracker.shouldFallback(1000000, true, 2)).toBe(false);
  expect(tracker.nextDeadlineMs(true, 2, false)).toBeUndefined();

  tracker.inform(valid(), 3000);
  expect(tracker.shouldRecover(302999, true)).toBe(false);
  expect(tracker.shouldRecover(303000, true)).toBe(true);
});

it('does not start a fallback timer for terminal_error or shutdown', () => {
  const tracker = createConditionTracker(0, { initFallbackTimeoutMs: false });
  const errorInfo = errorInfoFromUnknown('failed');

  tracker.inform(terminalError(errorInfo, noFallback), 1000);
  expect(tracker.shouldFallback(1000000, true, 2)).toBe(false);
  expect(tracker.nextDeadlineMs(true, 2, false)).toBeUndefined();

  tracker.inform(shutdown(errorInfo, noFallback, 'unexpected'), 2000);
  expect(tracker.shouldFallback(1000000, true, 2)).toBe(false);
  expect(tracker.nextDeadlineMs(true, 2, false)).toBeUndefined();
});

it('keeps an interruption running across a goodbye', () => {
  const tracker = createConditionTracker(0, { initFallbackTimeoutMs: false });
  tracker.inform(interrupted(undefined, noFallback), 1000);
  tracker.inform(goodbye('migrate'), 2000);

  expect(tracker.shouldFallback(121000, true, 2)).toBe(true);
  expect(tracker.nextDeadlineMs(true, 2, false)).toEqual(121000);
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

it('returns the earliest enabled condition deadline', () => {
  const tracker = createConditionTracker(100, {
    initFallbackTimeoutMs: 50,
    fallbackTimeoutMs: 200,
    recoveryTimeoutMs: 300,
    recoveryRequiresValid: false,
  });

  expect(tracker.nextDeadlineMs(false, 2, true)).toBe(150);

  tracker.inform(interrupted(undefined, noFallback), 120);
  expect(tracker.nextDeadlineMs(false, 2, true)).toBe(150);
  expect(tracker.nextDeadlineMs(true, 2, true)).toBe(320);
});

it('returns no deadline when fallback and recovery guards are false', () => {
  const tracker = createConditionTracker(100, {
    initFallbackTimeoutMs: 50,
    recoveryRequiresValid: false,
  });

  expect(tracker.nextDeadlineMs(false, 1, false)).toBeUndefined();
  expect(tracker.nextDeadlineMs(true, 2, false)).toBeUndefined();
});

it('returns an interruption deadline only when another source is eligible', () => {
  const tracker = createConditionTracker(0, { fallbackTimeoutMs: 200 });
  tracker.inform(interrupted(undefined, noFallback), 100);

  expect(tracker.nextDeadlineMs(true, 1, false)).toBeUndefined();
  expect(tracker.nextDeadlineMs(true, 2, false)).toBe(300);
});

it('withholds valid-based recovery until a valid result starts the interval', () => {
  const tracker = createConditionTracker(100, {
    recoveryTimeoutMs: 300,
    recoveryRequiresValid: true,
  });

  expect(tracker.nextDeadlineMs(true, 2, true)).toBeUndefined();
  tracker.inform(valid(), 200);
  expect(tracker.nextDeadlineMs(true, 2, true)).toBe(500);
});

it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])(
  'uses the default timeouts for the invalid override %p',
  (value) => {
    const tracker = createConditionTracker(0, {
      initFallbackTimeoutMs: value,
      fallbackTimeoutMs: value,
      recoveryTimeoutMs: value,
    });
    tracker.inform(interrupted(undefined, noFallback), 0);

    expect(tracker.nextDeadlineMs(false, 2, true)).toEqual(10000);
    expect(tracker.shouldFallback(120000, true, 2)).toBe(true);
    expect(tracker.shouldRecover(300000, true)).toBe(false);
  },
);

it('returns no deadline when the monotonic start time is not finite', () => {
  const tracker = createConditionTracker(Number.NaN, { recoveryRequiresValid: false });
  tracker.inform(interrupted(undefined, noFallback), Number.NaN);

  expect(tracker.nextDeadlineMs(false, 2, true)).toBeUndefined();
});
