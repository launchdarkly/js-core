import { internal } from '@launchdarkly/js-sdk-common';
import type { LDLogger } from '@launchdarkly/js-sdk-common';

const { failoverDelayMs, parkDelayMs } = internal;

type Initializer = internal.Initializer;
type InitializerFactory = internal.InitializerFactory;
type Synchronizer = internal.Synchronizer;
type SynchronizerFactory = internal.SynchronizerFactory;

// Park state lives in the slot, not in the synchronizer. Sources are
// recreated on every selection, so the backoff must survive them.
interface SynchronizerSlot {
  readonly factory: SynchronizerFactory;
  readonly isFDv1Fallback: boolean;
  excluded: boolean;
  parkedUntil?: number;
  parkCount: number;
}

export interface SourceManagerOptions {
  now?: () => number;
  random?: () => number;
  logger?: LDLogger;
}

export interface SourceManager {
  readonly currentName: string | undefined;
  readonly isCurrentFDv1Fallback: boolean;
  readonly eligibleCount: number;
  readonly hasFDv1Fallback: boolean;
  getNextInitializer(): Initializer | undefined;
  getNextSynchronizer(): Synchronizer | undefined;
  selectPreferredSynchronizer(): Synchronizer | undefined;
  parkCurrentSynchronizer(): number;
  resetCurrentParkCount(): void;
  earliestUnpark(): number | undefined;
  failoverDelay(): number;
  unparkExpired(): void;
  hasMorePreferredEligible(): boolean;
  fdv1Fallback(): void;
  fdv2Recovery(): void;
  closeActive(): void;
  close(): void;
}

export function createSourceManager(
  initializerFactories: InitializerFactory[],
  synchronizerFactories: SynchronizerFactory[],
  fdv1FallbackFactory: SynchronizerFactory | undefined,
  selectorGetter: () => string | undefined,
  options: SourceManagerOptions = {},
): SourceManager {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const logger = options.logger;
  const slots: SynchronizerSlot[] = [
    ...synchronizerFactories.map((factory) => ({
      factory,
      isFDv1Fallback: false,
      excluded: false,
      parkCount: 0,
    })),
    // The FDv1 fallback source is excluded until a fallback directive engages
    // it.
    ...(fdv1FallbackFactory
      ? [
          {
            factory: fdv1FallbackFactory,
            isFDv1Fallback: true,
            excluded: true,
            parkCount: 0,
          },
        ]
      : []),
  ];
  let initializerIndex = -1;
  let currentIndex = -1;
  let active: Initializer | Synchronizer | undefined;
  let activeName: string | undefined;
  let closed = false;

  function closeActive(): void {
    active?.close();
    active = undefined;
    activeName = undefined;
  }

  function unparkExpired(): void {
    slots.forEach((slot) => {
      if (slot.parkedUntil !== undefined && now() >= slot.parkedUntil) {
        slot.parkedUntil = undefined;
        if (!slot.excluded) {
          logger?.info(`Synchronizer '${slot.factory.name}' is eligible to run again.`);
        }
      }
    });
  }

  // A parked slot holds a deadline, not a timer. Every check compares against
  // now(), so unparking needs no scheduled wakeups.
  function isParked(slot: SynchronizerSlot): boolean {
    return slot.parkedUntil !== undefined && now() < slot.parkedUntil;
  }

  function isEligible(slot: SynchronizerSlot): boolean {
    return !slot.excluded && !isParked(slot);
  }

  function getNextSynchronizer(): Synchronizer | undefined {
    if (closed || slots.length === 0) {
      return undefined;
    }
    unparkExpired();
    for (let visited = 0; visited < slots.length; visited += 1) {
      const index = (currentIndex + 1 + visited) % slots.length;
      const slot = slots[index];
      if (!isEligible(slot)) {
        continue;
      }
      closeActive();
      currentIndex = index;
      activeName = slot.factory.name;
      active = slot.factory.create(selectorGetter);
      return active;
    }
    closeActive();
    currentIndex = -1;
    return undefined;
  }

  return {
    get currentName(): string | undefined {
      return activeName;
    },

    get isCurrentFDv1Fallback(): boolean {
      return slots[currentIndex]?.isFDv1Fallback ?? false;
    },

    get eligibleCount(): number {
      unparkExpired();
      return slots.filter(isEligible).length;
    },

    get hasFDv1Fallback(): boolean {
      return slots.some((slot) => slot.isFDv1Fallback);
    },

    getNextInitializer(): Initializer | undefined {
      if (closed) {
        return undefined;
      }
      initializerIndex += 1;
      const factory = initializerFactories[initializerIndex];
      if (!factory) {
        closeActive();
        return undefined;
      }
      closeActive();
      activeName = factory.name;
      active = factory.create();
      return active;
    },

    getNextSynchronizer,

    selectPreferredSynchronizer(): Synchronizer | undefined {
      currentIndex = -1;
      return getNextSynchronizer();
    },

    parkCurrentSynchronizer(): number {
      const slot = slots[currentIndex];
      if (!slot) {
        throw new Error('No current synchronizer to park.');
      }
      slot.parkCount += 1;
      const delayMs = parkDelayMs(slot.parkCount, random);
      slot.parkedUntil = now() + delayMs;
      return delayMs;
    },

    resetCurrentParkCount(): void {
      const slot = slots[currentIndex];
      if (slot) {
        slot.parkCount = 0;
      }
    },

    earliestUnpark(): number | undefined {
      unparkExpired();
      const times = slots
        .filter((slot) => !slot.excluded && isParked(slot))
        .map((slot) => slot.parkedUntil!);
      return times.length > 0 ? Math.min(...times) : undefined;
    },

    failoverDelay(): number {
      return failoverDelayMs(random);
    },

    unparkExpired,

    // Preferred sources are the slots ordered before the current one.
    hasMorePreferredEligible(): boolean {
      if (currentIndex < 0) {
        return false;
      }
      unparkExpired();
      return slots.slice(0, currentIndex).some(isEligible);
    },

    fdv1Fallback(): void {
      closeActive();
      slots.forEach((slot) => {
        slot.excluded = !slot.isFDv1Fallback;
      });
      currentIndex = -1;
    },

    fdv2Recovery(): void {
      closeActive();
      slots.forEach((slot) => {
        slot.excluded = slot.isFDv1Fallback;
      });
      currentIndex = -1;
    },

    closeActive,

    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      closeActive();
    },
  };
}
