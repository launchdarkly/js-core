import type { internal } from '@launchdarkly/js-sdk-common';

type Initializer = internal.Initializer;
type InitializerFactory = internal.InitializerFactory;
type Synchronizer = internal.Synchronizer;
type SynchronizerFactory = internal.SynchronizerFactory;

interface SynchronizerSlot {
  readonly factory: SynchronizerFactory;
  readonly isFDv1Fallback: boolean;
  blocked: boolean;
}

export interface SourceManager {
  readonly currentName: string | undefined;
  readonly isCurrentFDv1Fallback: boolean;
  readonly eligibleCount: number;
  readonly hasFDv1Fallback: boolean;
  getNextInitializer(): Initializer | undefined;
  getNextSynchronizer(): Synchronizer | undefined;
  selectPreferredSynchronizer(): Synchronizer | undefined;
  blockCurrentSynchronizer(): void;
  hasMorePreferredEligible(): boolean;
  fdv1Fallback(): void;
  closeActive(): void;
  close(): void;
}

export function createSourceManager(
  initializerFactories: InitializerFactory[],
  synchronizerFactories: SynchronizerFactory[],
  fdv1FallbackFactory: SynchronizerFactory | undefined,
  selectorGetter: () => string | undefined,
): SourceManager {
  const slots: SynchronizerSlot[] = [
    ...synchronizerFactories.map((factory) => ({
      factory,
      isFDv1Fallback: false,
      blocked: false,
    })),
    ...(fdv1FallbackFactory
      ? [{ factory: fdv1FallbackFactory, isFDv1Fallback: true, blocked: true }]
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

  function getNextSynchronizer(): Synchronizer | undefined {
    if (closed || slots.length === 0) {
      return undefined;
    }
    for (let visited = 0; visited < slots.length; visited += 1) {
      const index = (currentIndex + 1 + visited) % slots.length;
      const slot = slots[index];
      if (slot.blocked) {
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
      return slots.filter((slot) => !slot.blocked).length;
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

    blockCurrentSynchronizer(): void {
      const slot = slots[currentIndex];
      if (slot) {
        slot.blocked = true;
      }
    },

    hasMorePreferredEligible(): boolean {
      if (currentIndex < 0) {
        return false;
      }
      return slots.slice(0, currentIndex).some((slot) => !slot.blocked);
    },

    fdv1Fallback(): void {
      closeActive();
      slots.forEach((slot) => {
        slot.blocked = !slot.isFDv1Fallback;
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
