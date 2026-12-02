import { internal } from '@launchdarkly/js-sdk-common';

import { createConditionTracker } from '../../../src/data_sources/fdv2/Conditions';

const { changeSet, interrupted, valid } = internal;

const payload = { version: 1, state: 'selector', type: 'full' as const, updates: [] };
const noFallback = { fdv1Fallback: false };

it('falls back after ten seconds without initialization data', () => {
  const tracker = createConditionTracker(0);

  expect(tracker.shouldFallback(9999, false, 2)).toBe(false);
  expect(tracker.shouldFallback(10000, false, 2)).toBe(true);
  expect(tracker.shouldFallback(10000, true, 2)).toBe(false);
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

it('does not fall back when no other synchronizer is eligible', () => {
  const tracker = createConditionTracker(0);
  tracker.inform(interrupted(undefined, noFallback), 0);

  expect(tracker.shouldFallback(1000000, true, 1)).toBe(false);
});
