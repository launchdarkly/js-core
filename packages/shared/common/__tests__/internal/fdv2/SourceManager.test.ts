import { shutdown } from '../../../src/internal/fdv2/FDv2SourceResult';
import type { InitializerFactory } from '../../../src/internal/fdv2/Initializer';
import { createSourceManager } from '../../../src/internal/fdv2/SourceManager';
import type { SynchronizerFactory } from '../../../src/internal/fdv2/Synchronizer';
import { createSynchronizerSlot } from '../../../src/internal/fdv2/SynchronizerSlot';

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

it('runs initializers in configuration order and passes the selector getter', () => {
  const selectorGetter = () => 'selector';
  const first = initializerFactory('first');
  const firstCreate = jest.spyOn(first, 'create');
  const manager = createSourceManager([first, initializerFactory('second')], [], selectorGetter);

  expect(manager.getNextInitializer()).toBeDefined();
  expect(manager.currentName).toBe('first');
  expect(firstCreate).toHaveBeenCalledWith(selectorGetter);
  expect(manager.getNextInitializer()).toBeDefined();
  expect(manager.currentName).toBe('second');
  expect(manager.getNextInitializer()).toBeUndefined();
  manager.close();
});

it('closes the previous initializer before selecting the next', () => {
  const firstClose = jest.fn();
  const first: InitializerFactory = {
    name: 'first',
    create: () => ({ run: jest.fn(), close: firstClose }),
  };
  const manager = createSourceManager([first, initializerFactory('second')], [], () => undefined);

  manager.getNextInitializer();
  manager.getNextInitializer();

  expect(firstClose).toHaveBeenCalledTimes(1);
  manager.close();
});

it('wraps synchronizer selection around the preference list', () => {
  const manager = createSourceManager(
    [],
    [
      { factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' },
      { factory: synchronizerFactory('fallback'), isFDv1Fallback: false, state: 'available' },
    ],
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

it('selects the preferred eligible synchronizer on recovery', () => {
  const manager = createSourceManager(
    [],
    [
      { factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' },
      { factory: synchronizerFactory('fallback'), isFDv1Fallback: false, state: 'available' },
    ],
    () => undefined,
  );

  manager.getNextSynchronizer();
  manager.getNextSynchronizer();
  expect(manager.hasMorePreferredEligible()).toBe(true);

  expect(manager.selectPreferredSynchronizer()).toBeDefined();
  expect(manager.currentName).toBe('primary');
  expect(manager.hasMorePreferredEligible()).toBe(false);
  manager.close();
});

it('skips a blocked synchronizer and updates the eligible count', () => {
  const manager = createSourceManager(
    [],
    [
      { factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' },
      { factory: synchronizerFactory('fallback'), isFDv1Fallback: false, state: 'available' },
    ],
    () => undefined,
  );

  expect(manager.eligibleCount).toBe(2);
  manager.getNextSynchronizer();
  manager.blockCurrentSynchronizer();

  expect(manager.eligibleCount).toBe(1);
  expect(manager.getNextSynchronizer()).toBeDefined();
  expect(manager.currentName).toBe('fallback');
  expect(manager.hasMorePreferredEligible()).toBe(false);
  manager.close();
});

it('returns undefined when every synchronizer is blocked', () => {
  const close = jest.fn();
  const manager = createSourceManager(
    [],
    [
      {
        factory: {
          name: 'primary',
          create: () => ({ next: jest.fn(), close }),
        },
        isFDv1Fallback: false,
        state: 'available',
      },
    ],
    () => undefined,
  );

  manager.getNextSynchronizer();
  manager.blockCurrentSynchronizer();

  expect(manager.getNextSynchronizer()).toBeUndefined();
  expect(manager.currentName).toBeUndefined();
  expect(manager.eligibleCount).toBe(0);
  expect(close).toHaveBeenCalledTimes(1);
  manager.close();
});

it('selects only FDv1 after a directive', () => {
  const manager = createSourceManager(
    [],
    [
      { factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' },
      { factory: synchronizerFactory('fallback'), isFDv1Fallback: false, state: 'available' },
      { factory: synchronizerFactory('fdv1'), isFDv1Fallback: true, state: 'blocked' },
    ],
    () => undefined,
  );

  expect(manager.hasFDv1Fallback).toBe(true);
  manager.fdv1Fallback();

  expect(manager.getNextSynchronizer()).toBeDefined();
  expect(manager.currentName).toBe('fdv1');
  expect(manager.isCurrentFDv1Fallback).toBe(true);
  expect(manager.eligibleCount).toBe(1);
  manager.close();
});

it('rotates an initially-unblocked FDv1 slot with the other synchronizers', () => {
  const manager = createSourceManager(
    [],
    [
      { factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' },
      { factory: synchronizerFactory('fdv1'), isFDv1Fallback: true, state: 'available' },
    ],
    () => undefined,
  );

  manager.getNextSynchronizer();
  expect(manager.currentName).toBe('primary');
  manager.getNextSynchronizer();
  expect(manager.currentName).toBe('fdv1');

  manager.fdv1Fallback();
  expect(manager.getNextSynchronizer()).toBeDefined();
  expect(manager.currentName).toBe('fdv1');
  expect(manager.eligibleCount).toBe(1);
  manager.close();
});

it('keeps every configured FDv1 slot for fallback', () => {
  const manager = createSourceManager(
    [],
    [
      { factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' },
      { factory: synchronizerFactory('fdv1-a'), isFDv1Fallback: true, state: 'blocked' },
      { factory: synchronizerFactory('fdv1-b'), isFDv1Fallback: true, state: 'blocked' },
    ],
    () => undefined,
  );

  manager.fdv1Fallback();
  expect(manager.eligibleCount).toBe(2);
  expect(manager.hasFDv1Fallback).toBe(true);
  manager.close();
});

it('reports when no FDv1 fallback is configured', () => {
  const manager = createSourceManager(
    [],
    [{ factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' }],
    () => undefined,
  );

  expect(manager.hasFDv1Fallback).toBe(false);
  expect(manager.isCurrentFDv1Fallback).toBe(false);
  manager.close();
});

it('closes the active source once and prevents further selection', () => {
  const close = jest.fn();
  const factory: SynchronizerFactory = {
    name: 'primary',
    create: () => ({ next: jest.fn(), close }),
  };
  const manager = createSourceManager(
    [],
    [{ factory, isFDv1Fallback: false, state: 'available' }],
    () => undefined,
  );
  manager.getNextSynchronizer();

  manager.close();
  manager.close();

  expect(close).toHaveBeenCalledTimes(1);
  expect(manager.getNextSynchronizer()).toBeUndefined();
  expect(manager.getNextInitializer()).toBeUndefined();
});

it('detaches the active source before a throwing close', () => {
  const logger = {
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  };
  const throwing: SynchronizerFactory = {
    name: 'throwing',
    create: () => ({
      next: jest.fn(),
      close: jest.fn(() => {
        throw new Error('close failed');
      }),
    }),
  };
  const manager = createSourceManager(
    [],
    [
      { factory: throwing, isFDv1Fallback: false, state: 'available' },
      { factory: synchronizerFactory('fallback'), isFDv1Fallback: false, state: 'available' },
    ],
    () => undefined,
    { logger },
  );
  manager.getNextSynchronizer();

  expect(() => manager.getNextSynchronizer()).not.toThrow();
  expect(manager.currentName).toBe('fallback');
  expect(logger.warn).toHaveBeenCalledWith('Failed to close source throwing: close failed');
  manager.close();
});

it('applies the FDv1 slot state before a throwing active close', () => {
  const logger = {
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  };
  const throwing: SynchronizerFactory = {
    name: 'primary',
    create: () => ({
      next: jest.fn(),
      close: jest.fn(() => {
        throw new Error('close failed');
      }),
    }),
  };
  const manager = createSourceManager(
    [],
    [
      { factory: throwing, isFDv1Fallback: false, state: 'available' },
      {
        factory: synchronizerFactory('fdv1'),
        isFDv1Fallback: true,
        state: 'blocked',
      },
    ],
    () => undefined,
    { logger },
  );
  manager.getNextSynchronizer();

  expect(() => manager.fdv1Fallback()).not.toThrow();

  expect(manager.eligibleCount).toBe(1);
  expect(manager.getNextSynchronizer()).toBeDefined();
  expect(manager.currentName).toBe('fdv1');
  expect(manager.isCurrentFDv1Fallback).toBe(true);
  expect(logger.warn).toHaveBeenCalledWith('Failed to close source primary: close failed');
  manager.close();
});

it('clears the active reference even when close throws during shutdown', () => {
  const logger = {
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  };
  const throwingClose = jest.fn(() => {
    throw new Error('close failed');
  });
  const factory: SynchronizerFactory = {
    name: 'primary',
    create: () => ({ next: jest.fn(), close: throwingClose }),
  };
  const manager = createSourceManager(
    [],
    [{ factory, isFDv1Fallback: false, state: 'available' }],
    () => undefined,
    { logger },
  );
  manager.getNextSynchronizer();

  expect(() => manager.close()).not.toThrow();

  // The reference is already detached, so a repeated close does not call it
  // again and no source remains selected.
  expect(() => manager.close()).not.toThrow();
  expect(throwingClose).toHaveBeenCalledTimes(1);
  expect(manager.currentName).toBeUndefined();
  expect(logger.warn).toHaveBeenCalledWith('Failed to close source primary: close failed');
});

it('handles empty source lists', () => {
  const manager = createSourceManager([], [], () => undefined);

  expect(manager.getNextInitializer()).toBeUndefined();
  expect(manager.getNextSynchronizer()).toBeUndefined();
  expect(manager.eligibleCount).toBe(0);
  expect(manager.hasMorePreferredEligible()).toBe(false);
  expect(manager.currentName).toBeUndefined();
  manager.close();
});

it('closes the active initializer when the first synchronizer is selected', () => {
  const initializerClose = jest.fn();
  const initializer: InitializerFactory = {
    name: 'initializer',
    create: () => ({ run: jest.fn(), close: initializerClose }),
  };
  const manager = createSourceManager(
    [initializer],
    [{ factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' }],
    () => undefined,
  );

  manager.getNextInitializer();
  manager.getNextSynchronizer();

  expect(initializerClose).toHaveBeenCalledTimes(1);
  manager.close();
});

it('reports no more-preferred source before any selection', () => {
  const manager = createSourceManager(
    [],
    [
      { factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' },
      { factory: synchronizerFactory('fallback'), isFDv1Fallback: false, state: 'available' },
    ],
    () => undefined,
  );

  expect(manager.hasMorePreferredEligible()).toBe(false);
  manager.close();
});

it('closes an initializer created after the manager closes during construction', () => {
  let manager: ReturnType<typeof createSourceManager>;
  const close = jest.fn();
  const factory: InitializerFactory = {
    name: 'first',
    create: () => {
      manager.close();
      return { run: jest.fn(), close };
    },
  };
  manager = createSourceManager([factory], [], () => undefined);

  expect(manager.getNextInitializer()).toBeUndefined();
  expect(close).toHaveBeenCalledTimes(1);
});

it('closes a synchronizer created after the manager closes during construction', () => {
  const close = jest.fn();
  const manager = createSourceManager(
    [],
    [
      {
        factory: {
          name: 'primary',
          create: () => {
            manager.close();
            return { next: jest.fn(), close };
          },
        },
        isFDv1Fallback: false,
        state: 'available',
      },
    ],
    () => undefined,
  );

  expect(manager.getNextSynchronizer()).toBeUndefined();
  expect(close).toHaveBeenCalledTimes(1);
});

it('parks only the current slot and selects the next eligible slot', () => {
  const manager = createSourceManager(
    [],
    [
      { factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' },
      { factory: synchronizerFactory('fallback'), isFDv1Fallback: false, state: 'available' },
    ],
    () => undefined,
    { now: () => 0, random: () => 0 },
  );
  manager.getNextSynchronizer();

  expect(manager.parkCurrentSynchronizer()).toBe(300000);
  expect(manager.eligibleCount).toBe(1);
  expect(manager.getNextSynchronizer()).toBeDefined();
  expect(manager.currentName).toBe('fallback');
  manager.close();
});

it('extends a park to a longer server-directed delay', () => {
  const nowMs = 0;
  const manager = createSourceManager(
    [],
    [{ factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' }],
    () => undefined,
    { now: () => nowMs, random: () => 0 },
  );
  manager.getNextSynchronizer();

  expect(manager.parkCurrentSynchronizer(600000)).toBe(600000);
  expect(manager.earliestUnpark()).toBe(600000);
  manager.close();
});

it('caps a server-directed park delay at one hour', () => {
  const manager = createSourceManager(
    [],
    [{ factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' }],
    () => undefined,
    { now: () => 0, random: () => 0 },
  );
  manager.getNextSynchronizer();

  expect(manager.parkCurrentSynchronizer(2 * 60 * 60 * 1000)).toBe(3600000);
  manager.close();
});

it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
  'ignores a non-finite server-directed delay %p',
  (delay) => {
    const manager = createSourceManager(
      [],
      [{ factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' }],
      () => undefined,
      { now: () => 0, random: () => 0 },
    );
    manager.getNextSynchronizer();

    expect(manager.parkCurrentSynchronizer(delay)).toBe(300000);
    manager.close();
  },
);

it('keeps the park delay when the server-directed delay is shorter', () => {
  const manager = createSourceManager(
    [],
    [{ factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' }],
    () => undefined,
    { now: () => 0, random: () => 0 },
  );
  manager.getNextSynchronizer();

  expect(manager.parkCurrentSynchronizer(1000)).toBe(300000);
  manager.close();
});

it('records park counts in the caller-supplied map', () => {
  const factory = synchronizerFactory('primary');
  const parkCounts = new Map<any, number>();
  const manager = createSourceManager(
    [],
    [{ factory, isFDv1Fallback: false, state: 'available' }],
    () => undefined,
    { now: () => 0, random: () => 0, parkCounts },
  );
  manager.getNextSynchronizer();

  manager.parkCurrentSynchronizer();
  expect(parkCounts.get(factory)).toBe(1);
  manager.parkCurrentSynchronizer();
  expect(parkCounts.get(factory)).toBe(2);
  manager.resetCurrentParkCount();
  expect(parkCounts.get(factory)).toBe(0);
  manager.close();
});

it('ignores a non-finite operating cadence', () => {
  const nanFactory = {
    ...synchronizerFactory('primary'),
    operatingCadenceMs: Number.NaN,
  };
  const manager = createSourceManager([], [createSynchronizerSlot(nanFactory)], () => undefined, {
    now: () => 0,
    random: () => 0,
  });
  manager.getNextSynchronizer();
  expect(manager.parkCurrentSynchronizer()).toBe(300000);
  manager.close();

  const infiniteFactory = {
    ...synchronizerFactory('primary'),
    operatingCadenceMs: Number.POSITIVE_INFINITY,
  };
  const infinite = createSourceManager(
    [],
    [createSynchronizerSlot(infiniteFactory)],
    () => undefined,
    { now: () => 0, random: () => 0 },
  );
  infinite.getNextSynchronizer();
  expect(infinite.parkCurrentSynchronizer()).toBe(300000);
  infinite.close();
});

it('restores an escalated park count into a new slot', () => {
  const factory = synchronizerFactory('primary');
  const parkCounts = new Map<any, number>([[factory, 1]]);
  const manager = createSourceManager(
    [],
    [createSynchronizerSlot(factory, { parkCount: parkCounts.get(factory) })],
    () => undefined,
    { now: () => 0, random: () => 0 },
  );
  manager.getNextSynchronizer();

  expect(manager.parkCurrentSynchronizer()).toBe(600000);
  manager.close();
});

it('does not floor the park delay at the synchronizer operating cadence', () => {
  const factory = {
    ...synchronizerFactory('primary'),
    operatingCadenceMs: 600000,
  };
  const manager = createSourceManager(
    [],
    [{ factory, isFDv1Fallback: false, state: 'available' }],
    () => undefined,
    { now: () => 0, random: () => 0 },
  );
  manager.getNextSynchronizer();

  expect(manager.parkCurrentSynchronizer()).toBe(300000);
  expect(manager.earliestUnpark()).toBe(300000);
  manager.close();
});

it('escalates the park delay on later parks', () => {
  const factory = {
    ...synchronizerFactory('primary'),
    operatingCadenceMs: 600000,
  };
  const manager = createSourceManager(
    [],
    [{ factory, isFDv1Fallback: false, state: 'available' }],
    () => undefined,
    { now: () => 0, random: () => 0.5 },
  );
  manager.getNextSynchronizer();

  expect(manager.parkCurrentSynchronizer()).toBe(225000);
  expect(manager.parkCurrentSynchronizer()).toBe(450000);
  manager.close();
});

it('does not floor the park delay at the configured initial reconnect delay', () => {
  const factory = {
    ...synchronizerFactory('primary'),
    initialReconnectDelayMs: 600000,
  };
  const manager = createSourceManager(
    [],
    [{ factory, isFDv1Fallback: false, state: 'available' }],
    () => undefined,
    { now: () => 0, random: () => 0 },
  );
  manager.getNextSynchronizer();

  expect(manager.parkCurrentSynchronizer()).toBe(300000);
  expect(manager.parkCurrentSynchronizer()).toBe(600000);
  manager.close();
});

it('waits for the earliest unpark and reports the unparked source', () => {
  let nowMs = 0;
  const info = jest.fn();
  const slowerFallback = {
    ...synchronizerFactory('fallback'),
    operatingCadenceMs: 600000,
  };
  const manager = createSourceManager(
    [],
    [
      { factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' },
      {
        factory: synchronizerFactory('fallback'),
        isFDv1Fallback: false,
        state: 'available',
        parkCount: 1,
      },
    ],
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
  expect(manager.earliestUnpark()).toBe(600000);
  expect(manager.selectPreferredSynchronizer()).toBeDefined();
  expect(manager.currentName).toBe('primary');
  manager.close();
});

it('preserves park escalation when returning to a preferred source', () => {
  let nowMs = 0;
  const manager = createSourceManager(
    [],
    [
      { factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' },
      { factory: synchronizerFactory('fallback'), isFDv1Fallback: false, state: 'available' },
    ],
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
    [
      { factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' },
      { factory: synchronizerFactory('fallback'), isFDv1Fallback: false, state: 'available' },
    ],
    () => undefined,
    { now: () => nowMs, random: () => 0 },
  );
  manager.getNextSynchronizer();
  manager.parkCurrentSynchronizer();
  nowMs = 300000;
  manager.getNextSynchronizer();
  manager.parkCurrentSynchronizer();
  nowMs = 600000;

  manager.resetCurrentParkCount();
  manager.selectPreferredSynchronizer();

  expect(manager.currentName).toBe('primary');
  expect(manager.parkCurrentSynchronizer()).toBe(600000);
  manager.close();
});

it('uses the jittered failover delay', () => {
  const manager = createSourceManager(
    [],
    [{ factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' }],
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
    [
      {
        factory: synchronizerFactory('primary'),
        isFDv1Fallback: false,
        state: 'available' as const,
      },
      { factory: synchronizerFactory('fdv1'), isFDv1Fallback: true, state: 'blocked' as const },
    ],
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
    [
      {
        factory: synchronizerFactory('primary'),
        isFDv1Fallback: false,
        state: 'available' as const,
      },
      { factory: synchronizerFactory('fdv1'), isFDv1Fallback: true, state: 'blocked' as const },
    ],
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

it('holds a synchronizer out of selection until its directed delay elapses', () => {
  let nowMs = 0;
  const manager = createSourceManager(
    [],
    [{ factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' }],
    () => undefined,
    { now: () => nowMs, random: () => 0 },
  );
  manager.getNextSynchronizer();
  manager.setCurrentDirectedDelay(5000);
  manager.closeActive();

  expect(manager.getNextSynchronizer()).toBeUndefined();
  expect(manager.earliestUnpark()).toBe(5000);

  nowMs = 5000;
  expect(manager.getNextSynchronizer()).toBeDefined();
  manager.close();
});

it('logs when a blocked synchronizer leaves its park', () => {
  let nowMs = 0;
  const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
  const manager = createSourceManager(
    [],
    [{ factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' }],
    () => undefined,
    { now: () => nowMs, random: () => 0, logger },
  );
  manager.getNextSynchronizer();
  manager.parkCurrentSynchronizer();
  manager.blockCurrentSynchronizer();
  nowMs = 300000;

  manager.unparkExpired();

  expect(logger.info).toHaveBeenCalledWith("Synchronizer 'primary' is eligible to run again.");
  manager.close();
});

it('replaces a directed delay with a zero or invalid value', () => {
  let nowMs = 0;
  const manager = createSourceManager(
    [],
    [{ factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' }],
    () => undefined,
    { now: () => nowMs, random: () => 0 },
  );
  manager.getNextSynchronizer();
  manager.setCurrentDirectedDelay(5000);
  expect(manager.earliestUnpark()).toBe(5000);

  nowMs = 1000;
  manager.setCurrentDirectedDelay(0);
  expect(manager.earliestUnpark()).toBeUndefined();

  manager.setCurrentDirectedDelay(5000);
  expect(manager.earliestUnpark()).toBe(6000);
  nowMs = 2000;
  manager.setCurrentDirectedDelay(Number.NaN);
  expect(manager.earliestUnpark()).toBeUndefined();

  manager.setCurrentDirectedDelay(5000);
  expect(manager.earliestUnpark()).toBe(7000);
  nowMs = 3000;
  manager.setCurrentDirectedDelay(Number.POSITIVE_INFINITY);
  expect(manager.earliestUnpark()).toBeUndefined();

  manager.closeActive();
  expect(manager.getNextSynchronizer()).toBeDefined();
  manager.close();
});

it('counts a held active source as a fallback candidate', () => {
  const nowMs = 0;
  const manager = createSourceManager(
    [],
    [
      { factory: synchronizerFactory('primary'), isFDv1Fallback: false, state: 'available' },
      { factory: synchronizerFactory('secondary'), isFDv1Fallback: false, state: 'available' },
    ],
    () => undefined,
    { now: () => nowMs, random: () => 0 },
  );
  manager.getNextSynchronizer();
  manager.setCurrentDirectedDelay(5000);

  expect(manager.eligibleCount).toBe(1);
  expect(manager.fallbackCandidateCount).toBe(2);
  manager.close();
});

it('restores FDv2 preference order without resetting park counts', () => {
  let nowMs = 0;
  const manager = createSourceManager(
    [],
    [
      {
        factory: synchronizerFactory('primary'),
        isFDv1Fallback: false,
        state: 'available' as const,
      },
      {
        factory: synchronizerFactory('fallback'),
        isFDv1Fallback: false,
        state: 'available' as const,
      },
      { factory: synchronizerFactory('fdv1'), isFDv1Fallback: true, state: 'blocked' as const },
    ],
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
