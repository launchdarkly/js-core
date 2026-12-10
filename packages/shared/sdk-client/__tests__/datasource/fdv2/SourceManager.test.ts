import {
  createSourceManager,
  createSynchronizerSlot,
  SynchronizerFactory,
  SynchronizerSlot,
} from '../../../src/datasource/fdv2/SourceManager';
import { Synchronizer } from '../../../src/datasource/fdv2/Synchronizer';
import {
  makeInitFactory,
  makeLogger,
  makeMockInitializer,
  makeMockSynchronizer,
  makeSyncFactory,
} from './orchestrationTestHelpers';

// -- createSynchronizerSlot --

it('creates an available synchronizer slot by default', () => {
  const factory: SynchronizerFactory = { create: jest.fn() };
  const slot = createSynchronizerSlot(factory);

  expect(slot.state).toBe('available');
  expect(slot.isFDv1Fallback).toBe(false);
});

it('creates a blocked synchronizer slot for FDv1 fallback', () => {
  const factory: SynchronizerFactory = { create: jest.fn() };
  const slot = createSynchronizerSlot(factory, { isFDv1Fallback: true });

  expect(slot.state).toBe('blocked');
  expect(slot.isFDv1Fallback).toBe(true);
});

it('allows overriding synchronizer slot initial state', () => {
  const factory: SynchronizerFactory = { create: jest.fn() };
  const slot = createSynchronizerSlot(factory, {
    isFDv1Fallback: true,
    initialState: 'available',
  });

  expect(slot.state).toBe('available');
  expect(slot.isFDv1Fallback).toBe(true);
});

// -- initializers --

it('iterates initializers in order', () => {
  const init1 = makeMockInitializer();
  const init2 = makeMockInitializer();
  const factory1 = makeInitFactory(init1);
  const factory2 = makeInitFactory(init2);

  const manager = createSourceManager([factory1, factory2], [], () => undefined);

  expect(manager.getNextInitializerAndSetActive()).toBe(init1);
  expect(factory1.create).toHaveBeenCalledWith(expect.any(Function));

  expect(manager.getNextInitializerAndSetActive()).toBe(init2);
  expect(factory2.create).toHaveBeenCalledWith(expect.any(Function));
});

it('returns undefined when all initializers are exhausted', () => {
  const init1 = makeMockInitializer();
  const manager = createSourceManager([makeInitFactory(init1)], [], () => undefined);

  manager.getNextInitializerAndSetActive();
  expect(manager.getNextInitializerAndSetActive()).toBeUndefined();
});

it('returns undefined immediately for empty initializer list', () => {
  const manager = createSourceManager([], [], () => undefined);
  expect(manager.getNextInitializerAndSetActive()).toBeUndefined();
});

it('closes the previous active source when getting next initializer', () => {
  const init1 = makeMockInitializer();
  const init2 = makeMockInitializer();
  const manager = createSourceManager(
    [makeInitFactory(init1), makeInitFactory(init2)],
    [],
    () => undefined,
  );

  manager.getNextInitializerAndSetActive();
  expect(init1.closed).toBe(false);

  manager.getNextInitializerAndSetActive();
  expect(init1.closed).toBe(true);
  expect(init2.closed).toBe(false);
});

it('passes selectorGetter to initializer factories', () => {
  const selectorGetter = () => 'test-selector';
  const factoryCreate = jest.fn(() => makeMockInitializer());
  const factory = { create: factoryCreate };
  const manager = createSourceManager([factory], [], selectorGetter);

  manager.getNextInitializerAndSetActive();
  expect(factoryCreate).toHaveBeenCalledWith(selectorGetter);
});

// -- synchronizers --

it('iterates available synchronizers in order', () => {
  const sync1 = makeMockSynchronizer();
  const sync2 = makeMockSynchronizer();
  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(makeSyncFactory(sync1)),
    createSynchronizerSlot(makeSyncFactory(sync2)),
  ];

  const manager = createSourceManager([], slots, () => undefined);

  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(sync1);
  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(sync2);
});

it('skips blocked synchronizers', () => {
  const sync1 = makeMockSynchronizer();
  const sync2 = makeMockSynchronizer();
  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(makeSyncFactory(sync1)),
    createSynchronizerSlot(makeSyncFactory(sync2)),
  ];
  slots[0].state = 'blocked';

  const manager = createSourceManager([], slots, () => undefined);

  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(sync2);
});

it('returns undefined when all synchronizers are blocked', () => {
  const sync1 = makeMockSynchronizer();
  const slots: SynchronizerSlot[] = [createSynchronizerSlot(makeSyncFactory(sync1))];
  slots[0].state = 'blocked';

  const manager = createSourceManager([], slots, () => undefined);

  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBeUndefined();
});

it('wraps around to find available synchronizers', () => {
  const sync1a = makeMockSynchronizer();
  const sync1b = makeMockSynchronizer();
  const factory1Create = jest.fn<Synchronizer, [() => string | undefined]>();
  factory1Create.mockReturnValueOnce(sync1a).mockReturnValueOnce(sync1b);
  const factory1: SynchronizerFactory = { create: factory1Create };
  const sync2 = makeMockSynchronizer();

  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(factory1),
    createSynchronizerSlot(makeSyncFactory(sync2)),
  ];

  const manager = createSourceManager([], slots, () => undefined);

  // Visit both
  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(sync1a);
  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(sync2);

  // Wraps back to sync1 (new instance from factory)
  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(sync1b);
});

it('wraps around and skips blocked synchronizers', () => {
  const sync1 = makeMockSynchronizer();
  const sync2a = makeMockSynchronizer();
  const sync2b = makeMockSynchronizer();
  const factory2Create = jest.fn<Synchronizer, [() => string | undefined]>();
  factory2Create.mockReturnValueOnce(sync2a).mockReturnValueOnce(sync2b);
  const factory2: SynchronizerFactory = { create: factory2Create };

  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(makeSyncFactory(sync1)),
    createSynchronizerSlot(factory2),
  ];

  const manager = createSourceManager([], slots, () => undefined);

  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(sync1);
  // Block sync1
  manager.blockCurrentSynchronizer();
  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(sync2a);
  // Wrapping: sync1 is blocked, wraps to sync2 again
  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(sync2b);
});

it('returns undefined for empty synchronizer list', () => {
  const manager = createSourceManager([], [], () => undefined);
  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBeUndefined();
});

it('closes the previous active source when getting next synchronizer', () => {
  const sync1 = makeMockSynchronizer();
  const sync2 = makeMockSynchronizer();
  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(makeSyncFactory(sync1)),
    createSynchronizerSlot(makeSyncFactory(sync2)),
  ];

  const manager = createSourceManager([], slots, () => undefined);

  manager.getNextAvailableSynchronizerAndSetActive();
  expect(sync1.closed).toBe(false);

  manager.getNextAvailableSynchronizerAndSetActive();
  expect(sync1.closed).toBe(true);
});

it('closes previous initializer when switching to synchronizer', () => {
  const init = makeMockInitializer();
  const sync = makeMockSynchronizer();
  const slots: SynchronizerSlot[] = [createSynchronizerSlot(makeSyncFactory(sync))];

  const manager = createSourceManager([makeInitFactory(init)], slots, () => undefined);

  manager.getNextInitializerAndSetActive();
  expect(init.closed).toBe(false);

  manager.getNextAvailableSynchronizerAndSetActive();
  expect(init.closed).toBe(true);
});

// -- blocking --

it('blocks the current synchronizer', () => {
  const sync1 = makeMockSynchronizer();
  const sync2 = makeMockSynchronizer();
  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(makeSyncFactory(sync1)),
    createSynchronizerSlot(makeSyncFactory(sync2)),
  ];

  const manager = createSourceManager([], slots, () => undefined);

  manager.getNextAvailableSynchronizerAndSetActive();
  manager.blockCurrentSynchronizer();

  expect(slots[0].state).toBe('blocked');
  expect(slots[1].state).toBe('available');
});

// -- resetSourceIndex --

it('resetSourceIndex allows re-iteration from the beginning', () => {
  const sync1a = makeMockSynchronizer();
  const sync1b = makeMockSynchronizer();
  const factory1Create = jest.fn<Synchronizer, [() => string | undefined]>();
  factory1Create.mockReturnValueOnce(sync1a).mockReturnValueOnce(sync1b);
  const factory1: SynchronizerFactory = { create: factory1Create };

  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(factory1),
    createSynchronizerSlot(makeSyncFactory(makeMockSynchronizer())),
  ];

  const manager = createSourceManager([], slots, () => undefined);

  // Get first synchronizer
  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(sync1a);

  // Reset and start over — should go back to slot 0
  manager.resetSourceIndex();
  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(sync1b);
});

// -- fdv1Fallback --

it('fdv1Fallback blocks all non-FDv1 and unblocks FDv1 synchronizers', () => {
  const syncNormal = makeMockSynchronizer();
  const syncFdv1 = makeMockSynchronizer();
  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(makeSyncFactory(syncNormal)),
    createSynchronizerSlot(makeSyncFactory(syncFdv1), { isFDv1Fallback: true }),
  ];

  const manager = createSourceManager([], slots, () => undefined);

  manager.fdv1Fallback();

  expect(slots[0].state).toBe('blocked');
  expect(slots[1].state).toBe('available');
});

it('fdv1Fallback resets synchronizer index so FDv1 slot is found', () => {
  const syncNormal = makeMockSynchronizer();
  const syncFdv1 = makeMockSynchronizer();
  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(makeSyncFactory(syncFdv1), { isFDv1Fallback: true }),
    createSynchronizerSlot(makeSyncFactory(syncNormal)),
  ];

  const manager = createSourceManager([], slots, () => undefined);

  // Get normal synchronizer (skips blocked FDv1)
  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(syncNormal);

  // Trigger fdv1 fallback
  manager.fdv1Fallback();
  expect(slots[0].state).toBe('available');
  expect(slots[1].state).toBe('blocked');

  // Should find FDv1 slot at index 0 thanks to index reset
  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(syncFdv1);
});

it('hasFDv1Fallback returns true when FDv1 slot exists', () => {
  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot({ create: jest.fn() }, { isFDv1Fallback: true }),
  ];

  const manager = createSourceManager([], slots, () => undefined);
  expect(manager.hasFDv1Fallback()).toBe(true);
});

it('hasFDv1Fallback returns false when no FDv1 slot exists', () => {
  const slots: SynchronizerSlot[] = [createSynchronizerSlot({ create: jest.fn() })];

  const manager = createSourceManager([], slots, () => undefined);
  expect(manager.hasFDv1Fallback()).toBe(false);
});

// -- isPrimeSynchronizer --

it('isPrimeSynchronizer returns false when no synchronizer has been selected', () => {
  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(makeSyncFactory(makeMockSynchronizer())),
  ];

  const manager = createSourceManager([], slots, () => undefined);

  expect(manager.isPrimeSynchronizer()).toBe(false);
});

it('isPrimeSynchronizer returns true for the first available synchronizer', () => {
  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(makeSyncFactory(makeMockSynchronizer())),
    createSynchronizerSlot(makeSyncFactory(makeMockSynchronizer())),
  ];

  const manager = createSourceManager([], slots, () => undefined);
  manager.getNextAvailableSynchronizerAndSetActive();

  expect(manager.isPrimeSynchronizer()).toBe(true);
});

it('isPrimeSynchronizer returns false for non-first synchronizer', () => {
  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(makeSyncFactory(makeMockSynchronizer())),
    createSynchronizerSlot(makeSyncFactory(makeMockSynchronizer())),
  ];

  const manager = createSourceManager([], slots, () => undefined);
  manager.getNextAvailableSynchronizerAndSetActive();
  manager.getNextAvailableSynchronizerAndSetActive();

  expect(manager.isPrimeSynchronizer()).toBe(false);
});

it('isPrimeSynchronizer returns true when first slot is blocked and second is first available', () => {
  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(makeSyncFactory(makeMockSynchronizer())),
    createSynchronizerSlot(makeSyncFactory(makeMockSynchronizer())),
  ];
  slots[0].state = 'blocked';

  const manager = createSourceManager([], slots, () => undefined);
  manager.getNextAvailableSynchronizerAndSetActive();

  expect(manager.isPrimeSynchronizer()).toBe(true);
});

// -- getAvailableSynchronizerCount --

it('counts available synchronizers excluding blocked ones', () => {
  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot({ create: jest.fn() }),
    createSynchronizerSlot({ create: jest.fn() }),
    createSynchronizerSlot({ create: jest.fn() }, { isFDv1Fallback: true }),
  ];

  const manager = createSourceManager([], slots, () => undefined);
  expect(manager.getAvailableSynchronizerCount()).toBe(2);
});

it('getAvailableSynchronizerCount updates when slots are blocked', () => {
  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(makeSyncFactory(makeMockSynchronizer())),
    createSynchronizerSlot(makeSyncFactory(makeMockSynchronizer())),
    createSynchronizerSlot(makeSyncFactory(makeMockSynchronizer())),
  ];

  const manager = createSourceManager([], slots, () => undefined);
  expect(manager.getAvailableSynchronizerCount()).toBe(3);

  manager.getNextAvailableSynchronizerAndSetActive();
  manager.blockCurrentSynchronizer();
  expect(manager.getAvailableSynchronizerCount()).toBe(2);

  manager.getNextAvailableSynchronizerAndSetActive();
  manager.blockCurrentSynchronizer();
  expect(manager.getAvailableSynchronizerCount()).toBe(1);

  manager.getNextAvailableSynchronizerAndSetActive();
  manager.blockCurrentSynchronizer();
  expect(manager.getAvailableSynchronizerCount()).toBe(0);
});

// -- close --

it('close closes the active source', () => {
  const sync = makeMockSynchronizer();
  const slots: SynchronizerSlot[] = [createSynchronizerSlot(makeSyncFactory(sync))];

  const manager = createSourceManager([], slots, () => undefined);
  manager.getNextAvailableSynchronizerAndSetActive();

  manager.close();
  expect(sync.closed).toBe(true);
});

it('close sets isShutdown to true', () => {
  const manager = createSourceManager([], [], () => undefined);
  expect(manager.isShutdown).toBe(false);

  manager.close();
  expect(manager.isShutdown).toBe(true);
});

it('close can be called multiple times without error', () => {
  const sync = makeMockSynchronizer();
  const slots: SynchronizerSlot[] = [createSynchronizerSlot(makeSyncFactory(sync))];

  const manager = createSourceManager([], slots, () => undefined);
  manager.getNextAvailableSynchronizerAndSetActive();

  manager.close();
  manager.close();
  manager.close();

  // Should not throw, and source should only be closed once
  expect(sync.closed).toBe(true);
});

it('close prevents further gets', () => {
  const init = makeMockInitializer();
  const sync = makeMockSynchronizer();
  const slots: SynchronizerSlot[] = [createSynchronizerSlot(makeSyncFactory(sync))];

  const manager = createSourceManager([makeInitFactory(init)], slots, () => undefined);
  manager.close();

  expect(manager.getNextInitializerAndSetActive()).toBeUndefined();
  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBeUndefined();
});

// -- fdv2Recovery and isCurrentSynchronizerFDv1Fallback --

it('fdv2Recovery blocks FDv1 slots and unblocks non-FDv1 slots', () => {
  const fdv2Factory = { create: jest.fn(() => ({ next: jest.fn(), close: jest.fn() })) };
  const fdv1Factory = { create: jest.fn(() => ({ next: jest.fn(), close: jest.fn() })) };

  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(fdv2Factory),
    createSynchronizerSlot(fdv1Factory, { isFDv1Fallback: true }),
  ];

  const sm = createSourceManager([], slots, () => undefined);

  // Engage FDv1 fallback first
  sm.fdv1Fallback();
  expect(slots[0].state).toBe('blocked');
  expect(slots[1].state).toBe('available');

  // Recover: FDv2 unblocked, FDv1 blocked
  sm.fdv2Recovery();
  expect(slots[0].state).toBe('available');
  expect(slots[1].state).toBe('blocked');
});

it('fdv2Recovery resets the synchronizer index so the next selection starts from FDv2', () => {
  const fdv2Factory = { create: jest.fn(() => ({ next: jest.fn(), close: jest.fn() })) };
  const fdv1Factory = { create: jest.fn(() => ({ next: jest.fn(), close: jest.fn() })) };

  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot(fdv2Factory),
    createSynchronizerSlot(fdv1Factory, { isFDv1Fallback: true }),
  ];

  const sm = createSourceManager([], slots, () => undefined);
  sm.fdv1Fallback();

  // Advance into the FDv1 slot
  sm.getNextAvailableSynchronizerAndSetActive();
  expect(sm.isCurrentSynchronizerFDv1Fallback).toBe(true);

  // After recovery the FDv2 slot is first
  sm.fdv2Recovery();
  const next = sm.getNextAvailableSynchronizerAndSetActive();
  expect(next).toBeDefined();
  expect(sm.isCurrentSynchronizerFDv1Fallback).toBe(false);
});

it('isCurrentSynchronizerFDv1Fallback returns false when synchronizer index is -1 (before first selection)', () => {
  const slots: SynchronizerSlot[] = [
    createSynchronizerSlot({ create: jest.fn() }, { isFDv1Fallback: true }),
  ];
  const sm = createSourceManager([], slots, () => undefined);
  // No selection made yet (index = -1)
  expect(sm.isCurrentSynchronizerFDv1Fallback).toBe(false);
});

// -- park state --

it('parks the current slot with shared delay math and preserves its count', () => {
  const first = makeMockSynchronizer();
  const slots = [createSynchronizerSlot(makeSyncFactory(first))];
  const manager = createSourceManager([], slots, () => undefined, {
    now: () => 1000,
    random: () => 0,
  });
  manager.getNextAvailableSynchronizerAndSetActive();

  expect(manager.parkCurrentSynchronizer()).toBe(300000);
  expect(slots[0]).toMatchObject({ parkCount: 1, unparkTime: 301000 });
  expect(manager.getEligibleSynchronizerCount()).toBe(0);
  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBeUndefined();
  expect(first.closed).toBe(true);
});

it('uses the greater of park delay and capped server-directed delay', () => {
  const slots = [createSynchronizerSlot(makeSyncFactory(makeMockSynchronizer()))];
  const manager = createSourceManager([], slots, () => undefined, {
    now: () => 1000,
    random: () => 0,
  });
  manager.getNextAvailableSynchronizerAndSetActive();

  expect(manager.parkCurrentSynchronizer(400000)).toBe(400000);
  expect(slots[0].unparkTime).toBe(401000);

  expect(manager.parkCurrentSynchronizer(7200000)).toBe(3600000);
  expect(slots[0].unparkTime).toBe(3601000);
});

it('unparks lazily and starts a fresh source without an extra backoff', () => {
  let now = 0;
  const first = makeMockSynchronizer();
  const second = makeMockSynchronizer();
  const factory = {
    name: 'primary',
    create: jest.fn().mockReturnValueOnce(first).mockReturnValueOnce(second),
  };
  const slots = [createSynchronizerSlot(factory)];
  const logger = makeLogger();
  const manager = createSourceManager([], slots, () => undefined, {
    now: () => now,
    random: () => 0,
    logger,
  });
  manager.getNextAvailableSynchronizerAndSetActive();
  manager.parkCurrentSynchronizer();

  now = 300000;
  manager.unparkExpired();
  expect(slots[0]).toMatchObject({ parkCount: 1, unparkTime: undefined });
  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(second);
  expect(logger.info).toHaveBeenCalledWith("Synchronizer 'primary' is eligible to run again.");
});

it('selects the next eligible slot with wrap-around and can select the preferred slot', () => {
  const sources = [makeMockSynchronizer(), makeMockSynchronizer(), makeMockSynchronizer()];
  const slots = sources.map((source) => createSynchronizerSlot(makeSyncFactory(source)));
  const manager = createSourceManager([], slots, () => undefined, { random: () => 0 });

  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(sources[0]);
  manager.parkCurrentSynchronizer();
  expect(manager.getNextAvailableSynchronizerAndSetActive()).toBe(sources[1]);
  expect(manager.hasMorePreferredEligible()).toBe(false);
  expect(manager.selectPreferredSynchronizer()).toBe(sources[1]);
});

it('keeps the failed construction slot current so it can be parked', () => {
  const factory = {
    name: 'broken',
    create: jest.fn(() => {
      throw new Error('build failed');
    }),
  };
  const slots = [createSynchronizerSlot(factory)];
  const manager = createSourceManager([], slots, () => undefined, {
    now: () => 0,
    random: () => 0,
  });

  expect(() => manager.getNextAvailableSynchronizerAndSetActive()).toThrow('build failed');
  expect(manager.currentName).toBe('broken');
  expect(manager.parkCurrentSynchronizer()).toBe(300000);
  expect(slots[0].parkCount).toBe(1);
});

it('keeps unpark deadlines running while directed fallback blocks FDv2', () => {
  let now = 0;
  const fdv2 = makeMockSynchronizer();
  const fdv1 = makeMockSynchronizer();
  const slots = [
    createSynchronizerSlot(makeSyncFactory(fdv2)),
    createSynchronizerSlot(makeSyncFactory(fdv1), { isFDv1Fallback: true }),
  ];
  const manager = createSourceManager([], slots, () => undefined, {
    now: () => now,
    random: () => 0,
  });
  manager.getNextAvailableSynchronizerAndSetActive();
  manager.parkCurrentSynchronizer();
  manager.fdv1Fallback();

  now = 300000;
  manager.unparkExpired();
  manager.fdv2Recovery();
  expect(slots[0].unparkTime).toBeUndefined();
  expect(manager.getEligibleSynchronizerCount()).toBe(1);
});
