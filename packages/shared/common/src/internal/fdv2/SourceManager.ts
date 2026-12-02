import type { LDLogger } from '../../api/logging/LDLogger';
import type { Initializer, InitializerFactory } from './Initializer';
import type { Synchronizer } from './Synchronizer';
import type { SynchronizerSlot } from './SynchronizerSlot';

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
  synchronizerSlots: SynchronizerSlot[],
  selectorGetter: () => string | undefined,
  logger?: LDLogger,
): SourceManager {
  const slots: SynchronizerSlot[] = [...synchronizerSlots];
  let initializerIndex = -1;
  let currentIndex = -1;
  let active: Initializer | Synchronizer | undefined;
  let activeName: string | undefined;
  let closed = false;

  function safeErrorMessage(error: unknown): string {
    try {
      if (error instanceof Error && typeof error.message === 'string') {
        return error.message;
      }
      return String(error);
    } catch {
      return 'Unknown error';
    }
  }

  function closeActive(): void {
    // Detach before calling into source code. A throwing close() must not
    // leave the source installed, or the next selection repeats the throw.
    const toClose = active;
    const name = activeName;
    active = undefined;
    activeName = undefined;
    try {
      toClose?.close();
    } catch (error) {
      logger?.warn(`Failed to close source ${name ?? 'unknown'}: ${safeErrorMessage(error)}`);
    }
  }

  function getNextSynchronizer(): Synchronizer | undefined {
    if (closed || slots.length === 0) {
      return undefined;
    }
    for (let visited = 0; visited < slots.length; visited += 1) {
      const index = (currentIndex + 1 + visited) % slots.length;
      const slot = slots[index];
      if (slot.state === 'blocked') {
        continue;
      }
      closeActive();
      currentIndex = index;
      activeName = slot.factory.name;
      active = slot.factory.create(selectorGetter);
      if (closed) {
        closeActive();
        currentIndex = -1;
        return undefined;
      }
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
      return slots.filter((slot) => slot.state !== 'blocked').length;
    },

    get hasFDv1Fallback(): boolean {
      return slots.some((slot) => slot.isFDv1Fallback);
    },

    getNextInitializer(): Initializer | undefined {
      if (closed) {
        return undefined;
      }
      // A throwing close must not skip the next configured initializer.
      closeActive();
      initializerIndex += 1;
      const factory = initializerFactories[initializerIndex];
      if (!factory) {
        return undefined;
      }
      activeName = factory.name;
      active = factory.create(selectorGetter);
      if (closed) {
        closeActive();
        return undefined;
      }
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
        slot.state = 'blocked';
      }
    },

    hasMorePreferredEligible(): boolean {
      if (currentIndex < 0) {
        return false;
      }
      return slots.slice(0, currentIndex).some((slot) => slot.state !== 'blocked');
    },

    fdv1Fallback(): void {
      slots.forEach((slot) => {
        slot.state = slot.isFDv1Fallback ? 'available' : 'blocked';
      });
      currentIndex = -1;
      closeActive();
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
