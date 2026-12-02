import { internal } from '@launchdarkly/js-sdk-common';

import { createSourceManager } from '../../../src/data_sources/fdv2/SourceManager';

const { shutdown } = internal;
type InitializerFactory = internal.InitializerFactory;
type SynchronizerFactory = internal.SynchronizerFactory;

function initializerFactory(name: string): InitializerFactory {
  return {
    name,
    create: () => ({ run: jest.fn().mockResolvedValue(shutdown()), close: jest.fn() }),
  };
}

function synchronizerFactory(name: string): SynchronizerFactory {
  return {
    name,
    create: () => ({ next: jest.fn().mockResolvedValue(shutdown()), close: jest.fn() }),
  };
}

it('runs initializers in configuration order', () => {
  const manager = createSourceManager(
    [initializerFactory('first'), initializerFactory('second')],
    [],
    undefined,
    () => undefined,
  );

  expect(manager.getNextInitializer()).toBeDefined();
  expect(manager.currentName).toBe('first');
  expect(manager.getNextInitializer()).toBeDefined();
  expect(manager.currentName).toBe('second');
  expect(manager.getNextInitializer()).toBeUndefined();
  manager.close();
});

it('wraps synchronizer selection around the preference list', () => {
  const manager = createSourceManager(
    [],
    [synchronizerFactory('primary'), synchronizerFactory('fallback')],
    undefined,
    () => undefined,
  );

  expect(manager.getNextSynchronizer()).toBeDefined();
  expect(manager.currentName).toBe('primary');
  expect(manager.getNextSynchronizer()).toBeDefined();
  expect(manager.currentName).toBe('fallback');
  expect(manager.getNextSynchronizer()).toBeDefined();
  expect(manager.currentName).toBe('primary');
  manager.close();
});

it('selects only FDv1 after a directive', () => {
  const manager = createSourceManager(
    [],
    [synchronizerFactory('primary')],
    synchronizerFactory('fdv1'),
    () => undefined,
  );

  manager.fdv1Fallback();
  expect(manager.getNextSynchronizer()).toBeDefined();

  expect(manager.currentName).toBe('fdv1');
  expect(manager.isCurrentFDv1Fallback).toBe(true);
  manager.close();
});

it('closes the active source before selecting another', () => {
  const close = jest.fn();
  const factory: SynchronizerFactory = {
    name: 'primary',
    create: () => ({ next: jest.fn(), close }),
  };
  const manager = createSourceManager([], [factory], undefined, () => undefined);
  manager.getNextSynchronizer();

  manager.close();

  expect(close).toHaveBeenCalledTimes(1);
});

it('parks only the current slot and selects the next eligible slot', () => {
  const nowMs = 0;
  const manager = createSourceManager(
    [],
    [synchronizerFactory('primary'), synchronizerFactory('fallback')],
    undefined,
    () => undefined,
    { now: () => nowMs, random: () => 0 },
  );
  manager.getNextSynchronizer();

  expect(manager.parkCurrentSynchronizer()).toBe(300000);
  expect(manager.eligibleCount).toBe(1);
  expect(manager.getNextSynchronizer()).toBeDefined();
  expect(manager.currentName).toBe('fallback');
  manager.close();
});

it('waits for the earliest unpark and reports the unparked source', () => {
  let nowMs = 0;
  const info = jest.fn();
  const manager = createSourceManager(
    [],
    [synchronizerFactory('primary'), synchronizerFactory('fallback')],
    undefined,
    () => undefined,
    {
      now: () => nowMs,
      random: () => 0,
      logger: { error: jest.fn(), warn: jest.fn(), info, debug: jest.fn() },
    },
  );
  manager.getNextSynchronizer();
  manager.parkCurrentSynchronizer();
  manager.getNextSynchronizer();
  manager.parkCurrentSynchronizer();

  expect(manager.getNextSynchronizer()).toBeUndefined();
  expect(manager.earliestUnpark()).toBe(300000);
  nowMs = 300000;
  manager.unparkExpired();

  expect(info).toHaveBeenCalledWith("Synchronizer 'primary' is eligible to run again.");
  expect(manager.selectPreferredSynchronizer()).toBeDefined();
  expect(manager.currentName).toBe('primary');
  manager.close();
});

it('preserves park escalation across source reconstruction', () => {
  let nowMs = 0;
  const manager = createSourceManager(
    [],
    [synchronizerFactory('primary'), synchronizerFactory('fallback')],
    undefined,
    () => undefined,
    { now: () => nowMs, random: () => 0 },
  );
  manager.getNextSynchronizer();
  manager.parkCurrentSynchronizer();
  manager.getNextSynchronizer();
  nowMs = 300000;
  manager.selectPreferredSynchronizer();

  expect(manager.currentName).toBe('primary');
  expect(manager.parkCurrentSynchronizer()).toBe(600000);
  manager.close();
});

it('resets only the current slot park count', () => {
  let nowMs = 0;
  const manager = createSourceManager(
    [],
    [synchronizerFactory('primary'), synchronizerFactory('fallback')],
    undefined,
    () => undefined,
    { now: () => nowMs, random: () => 0 },
  );
  manager.getNextSynchronizer();
  manager.parkCurrentSynchronizer();
  nowMs = 300000;
  manager.selectPreferredSynchronizer();
  manager.resetCurrentParkCount();

  expect(manager.parkCurrentSynchronizer()).toBe(300000);
  manager.close();
});

it('uses the jittered failover delay', () => {
  const manager = createSourceManager(
    [],
    [synchronizerFactory('primary')],
    undefined,
    () => undefined,
    { random: () => 0.5 },
  );

  expect(manager.failoverDelay()).toBe(750);
  manager.close();
});

it('allows an FDv2 park to elapse during directed fallback', () => {
  let nowMs = 0;
  const manager = createSourceManager(
    [],
    [synchronizerFactory('primary')],
    synchronizerFactory('fdv1'),
    () => undefined,
    { now: () => nowMs, random: () => 0 },
  );
  manager.getNextSynchronizer();
  manager.parkCurrentSynchronizer();
  manager.fdv1Fallback();
  nowMs = 300000;

  manager.fdv2Recovery();
  expect(manager.selectPreferredSynchronizer()).toBeDefined();

  expect(manager.currentName).toBe('primary');
  manager.close();
});

it('keeps a still-parked FDv2 source parked after the TTL recovery', () => {
  let nowMs = 0;
  const manager = createSourceManager(
    [],
    [synchronizerFactory('primary')],
    synchronizerFactory('fdv1'),
    () => undefined,
    { now: () => nowMs, random: () => 0 },
  );
  manager.getNextSynchronizer();
  manager.parkCurrentSynchronizer();
  manager.fdv1Fallback();
  nowMs = 60000;

  manager.fdv2Recovery();

  expect(manager.getNextSynchronizer()).toBeUndefined();
  expect(manager.earliestUnpark()).toBe(300000);
  manager.close();
});

it('restores FDv2 preference order without resetting park counts', () => {
  let nowMs = 0;
  const manager = createSourceManager(
    [],
    [synchronizerFactory('primary'), synchronizerFactory('fallback')],
    synchronizerFactory('fdv1'),
    () => undefined,
    { now: () => nowMs, random: () => 0 },
  );
  manager.getNextSynchronizer();
  manager.parkCurrentSynchronizer();
  manager.fdv1Fallback();
  nowMs = 300000;
  manager.fdv2Recovery();
  manager.selectPreferredSynchronizer();

  expect(manager.parkCurrentSynchronizer()).toBe(600000);
  manager.close();
});
