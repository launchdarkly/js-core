import { internal } from '@launchdarkly/js-sdk-common';
import type { LDLogger } from '@launchdarkly/js-sdk-common';

import { Initializer } from './Initializer';
import { MAX_SERVER_DIRECTED_DELAY_MS } from './serverDirectedDelay';
import { Synchronizer } from './Synchronizer';

const { failoverDelayMs, parkDelayMs } = internal;

/**
 * Factory that creates an {@link Initializer} instance and carries optional
 * metadata about the kind of initializer it produces.
 */
export interface InitializerFactory {
  /** Optional name of the initializer kind. Defaults to `'unknown'`. */
  readonly name?: string;

  /**
   * Create an {@link Initializer} instance.
   *
   * @param selectorGetter Returns the current selector (basis) string, or
   *   `undefined` if no selector is available.
   */
  create(selectorGetter: () => string | undefined): Initializer;

  /**
   * True if this factory produces a cache initializer. Used by the data
   * source orchestrator to distinguish cache-only data systems (where a
   * cache miss should still complete initialization) from general
   * initializer chains.
   */
  readonly isCache?: boolean;
}

/**
 * Factory that creates a {@link Synchronizer} instance and carries an
 * optional name for the synchronizer it produces.
 */
export interface SynchronizerFactory {
  /** Optional name of the synchronizer kind. Defaults to `'unknown'`. */
  readonly name?: string;

  /**
   * Create a {@link Synchronizer} instance.
   *
   * @param selectorGetter Returns the current selector (basis) string, or
   *   `undefined` if no selector is available.
   */
  create(selectorGetter: () => string | undefined): Synchronizer;
}

/**
 * State of a synchronizer slot.
 * - `'available'`: can be selected for use.
 * - `'blocked'`: has been blocked (e.g., terminal error or not yet activated).
 */
export type SynchronizerSlotState = 'available' | 'blocked';

/**
 * A slot in the synchronizer list, wrapping a factory with state metadata.
 */
export interface SynchronizerSlot {
  readonly factory: SynchronizerFactory;
  readonly isFDv1Fallback: boolean;
  state: SynchronizerSlotState;

  /**
   * Number of parks since the last explicit reset through
   * {@link SourceManager.resetCurrentParkCount}. Drives the exponential
   * park delay.
   */
  parkCount: number;

  /**
   * Time in milliseconds at which the slot becomes eligible again.
   * Undefined when the slot is not parked.
   */
  unparkTime?: number;
}

/**
 * Optional dependencies for {@link createSourceManager}. Tests inject
 * deterministic clocks and randomness through these options.
 */
export interface SourceManagerOptions {
  /** Returns the current time in milliseconds. Defaults to `Date.now`. */
  now?: () => number;

  /** Returns a random number in `[0, 1)`. Defaults to `Math.random`. */
  random?: () => number;

  /** Receives an info message when an available slot unparks. */
  logger?: LDLogger;
}

/**
 * Creates a {@link SynchronizerSlot}.
 *
 * @param factory The synchronizer factory function.
 * @param options Optional configuration.
 * @param options.isFDv1Fallback Whether this slot is the FDv1 fallback adapter.
 *   FDv1 slots start `'blocked'` by default.
 * @param options.initialState Override the initial state (defaults to
 *   `'blocked'` for FDv1 slots, `'available'` otherwise).
 */
export function createSynchronizerSlot(
  factory: SynchronizerFactory,
  options?: {
    isFDv1Fallback?: boolean;
    initialState?: SynchronizerSlotState;
  },
): SynchronizerSlot {
  const isFDv1Fallback = options?.isFDv1Fallback ?? false;
  return {
    factory,
    isFDv1Fallback,
    state: options?.initialState ?? (isFDv1Fallback ? 'blocked' : 'available'),
    parkCount: 0,
  };
}

/**
 * Manages the state of initializers and synchronizers, tracks which source
 * is active, and handles source transitions.
 *
 * A slot is eligible when it is `'available'` and has no `unparkTime`.
 * Selection scans slots in order and wraps around.
 */
export interface SourceManager {
  /** True if {@link close} has been called. */
  readonly isShutdown: boolean;

  /**
   * Name of the selected source. Survives a construction failure, so the
   * failed slot stays parkable. Undefined before the first selection and
   * after {@link closeActive} or {@link close}.
   */
  readonly currentName: string | undefined;

  /** True if the currently active synchronizer slot is an FDv1 fallback. */
  readonly isCurrentSynchronizerFDv1Fallback: boolean;

  /**
   * Get the next initializer and set it as the active source.
   * Closes the previous active source. Returns `undefined` when all
   * initializers are exhausted.
   */
  getNextInitializerAndSetActive(): Initializer | undefined;

  /**
   * Get the next eligible synchronizer and set it as the active source.
   * Closes the previous active source. Starts after the current index and
   * wraps around. Returns `undefined` when no slot is eligible.
   */
  getNextAvailableSynchronizerAndSetActive(): Synchronizer | undefined;

  /**
   * Select the preferred synchronizer. Resets the synchronizer index so the
   * scan starts from the first slot, then behaves like
   * {@link getNextAvailableSynchronizerAndSetActive}.
   */
  selectPreferredSynchronizer(): Synchronizer | undefined;

  /** Mark the current synchronizer as blocked (e.g., after terminal error). */
  blockCurrentSynchronizer(): void;

  /**
   * Park the current synchronizer and set its `unparkTime`.
   *
   * The delay is the greater of the exponential park delay for the slot
   * park count and the server-directed delay, in milliseconds. The
   * server-directed delay is capped at `MAX_SERVER_DIRECTED_DELAY_MS`.
   *
   * @param serverDirectedDelay Optional server-directed delay in milliseconds.
   * @returns The park delay in milliseconds.
   * @throws When no current synchronizer exists.
   */
  parkCurrentSynchronizer(serverDirectedDelay?: number): number;

  /**
   * Set the park count of the current slot to 0.
   * Does nothing when no synchronizer is current.
   */
  resetCurrentParkCount(): void;

  /** Reset the synchronizer index to -1 so the next call starts from the beginning. */
  resetSourceIndex(): void;

  /**
   * Return the earliest `unparkTime` in milliseconds among parked slots in
   * `'available'` state. Calls {@link unparkExpired} first. Returns
   * `undefined` when no available slot is parked.
   */
  earliestUnpark(): number | undefined;

  /** Return a jittered failover delay in milliseconds. */
  failoverDelay(): number;

  /**
   * Clear `unparkTime` for slots whose unpark time passed. Logs an info
   * message for each unparked slot in `'available'` state.
   */
  unparkExpired(): void;

  /**
   * Return true when a slot other than the current one is eligible.
   * Calls {@link unparkExpired} first.
   */
  hasOtherEligibleSynchronizer(): boolean;

  /**
   * Return true when a slot before the current one is eligible. Lazily
   * unparks expired slots when a current synchronizer exists. Returns false
   * when no synchronizer is current.
   */
  hasMorePreferredEligible(): boolean;

  /**
   * Return the number of eligible slots. Calls {@link unparkExpired} first.
   */
  getEligibleSynchronizerCount(): number;

  /** Block all non-FDv1 synchronizers and unblock FDv1 synchronizers. */
  fdv1Fallback(): void;

  /**
   * Reverses {@link fdv1Fallback}: blocks all FDv1 fallback synchronizers and
   * unblocks non-FDv1 synchronizers, then resets the synchronizer index so the
   * next selection starts from the primary FDv2 synchronizer.
   */
  fdv2Recovery(): void;

  /** True if the current synchronizer is the first available (primary). */
  isPrimeSynchronizer(): boolean;

  /** Count of synchronizers in `'available'` state. */
  getAvailableSynchronizerCount(): number;

  /** True if any synchronizer slot is marked as an FDv1 fallback. */
  hasFDv1Fallback(): boolean;

  /**
   * Close the active source and clear it. The active source is cleared before
   * `close` is invoked, and a throwing `close` is logged instead of
   * propagated, so it never aborts the selection that follows. Does not shut
   * down the manager.
   */
  closeActive(): void;

  /** Close the active source and mark the manager as shut down. */
  close(): void;
}

/**
 * Creates a {@link SourceManager} that coordinates initializer and
 * synchronizer lifecycle.
 *
 * @param initializerFactories Ordered list of initializer factories.
 * @param synchronizerSlots Ordered list of synchronizer slots with state.
 * @param selectorGetter Closure that returns the current selector string.
 * @param options Optional clock, randomness, and logger dependencies.
 */
export function createSourceManager(
  initializerFactories: InitializerFactory[],
  synchronizerSlots: SynchronizerSlot[],
  selectorGetter: () => string | undefined,
  options: SourceManagerOptions = {},
): SourceManager {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const logger = options.logger;
  let activeSource: { close(): void } | undefined;
  let activeName: string | undefined;
  let initializerIndex = -1;
  let synchronizerIndex = -1;
  let isShutdown = false;

  function closeActive(): void {
    const source = activeSource;
    const name = activeName;
    activeSource = undefined;
    activeName = undefined;
    try {
      source?.close();
    } catch (error) {
      logger?.error(`Error closing source '${name ?? 'unknown'}': ${error}`);
    }
  }

  function unparkExpired(): void {
    synchronizerSlots.forEach((slot) => {
      if (slot.unparkTime !== undefined && now() >= slot.unparkTime) {
        slot.unparkTime = undefined;
        if (slot.state === 'available') {
          logger?.info(
            `Synchronizer '${slot.factory.name ?? 'unknown'}' is eligible to run again.`,
          );
        }
      }
    });
  }

  function isEligible(slot: SynchronizerSlot): boolean {
    return slot.state === 'available' && slot.unparkTime === undefined;
  }

  function firstAvailableIndex(): number {
    return synchronizerSlots.findIndex((slot) => slot.state === 'available');
  }

  function getNextAvailableSynchronizerAndSetActive(): Synchronizer | undefined {
    if (isShutdown || synchronizerSlots.length === 0) {
      return undefined;
    }
    unparkExpired();
    for (let visited = 0; visited < synchronizerSlots.length; visited += 1) {
      synchronizerIndex = (synchronizerIndex + 1) % synchronizerSlots.length;
      const slot = synchronizerSlots[synchronizerIndex];
      if (!isEligible(slot)) {
        continue;
      }
      closeActive();
      activeName = slot.factory.name ?? 'unknown';
      const synchronizer = slot.factory.create(selectorGetter);
      activeSource = synchronizer;
      return synchronizer;
    }
    closeActive();
    synchronizerIndex = -1;
    return undefined;
  }

  return {
    get isShutdown() {
      return isShutdown;
    },
    get currentName() {
      return activeName;
    },
    get isCurrentSynchronizerFDv1Fallback() {
      return synchronizerSlots[synchronizerIndex]?.isFDv1Fallback ?? false;
    },

    getNextInitializerAndSetActive(): Initializer | undefined {
      if (isShutdown) {
        return undefined;
      }
      initializerIndex += 1;
      const factory = initializerFactories[initializerIndex];
      if (!factory) {
        closeActive();
        return undefined;
      }
      closeActive();
      activeName = factory.name ?? 'unknown';
      const initializer = factory.create(selectorGetter);
      activeSource = initializer;
      return initializer;
    },

    getNextAvailableSynchronizerAndSetActive,
    selectPreferredSynchronizer(): Synchronizer | undefined {
      synchronizerIndex = -1;
      return getNextAvailableSynchronizerAndSetActive();
    },

    blockCurrentSynchronizer(): void {
      const slot = synchronizerSlots[synchronizerIndex];
      if (slot) {
        slot.state = 'blocked';
      }
    },

    parkCurrentSynchronizer(serverDirectedDelay?: number): number {
      const slot = synchronizerSlots[synchronizerIndex];
      if (!slot) {
        throw new Error('No current synchronizer to park.');
      }
      slot.parkCount += 1;
      const parkDelay = parkDelayMs(slot.parkCount, random);
      const directedDelay = Math.min(
        Math.max(serverDirectedDelay ?? 0, 0),
        MAX_SERVER_DIRECTED_DELAY_MS,
      );
      const delayMs = Math.max(parkDelay, directedDelay);
      slot.unparkTime = now() + delayMs;
      return delayMs;
    },

    resetCurrentParkCount(): void {
      const slot = synchronizerSlots[synchronizerIndex];
      if (slot) {
        slot.parkCount = 0;
      }
    },

    resetSourceIndex(): void {
      synchronizerIndex = -1;
    },

    earliestUnpark(): number | undefined {
      unparkExpired();
      const times = synchronizerSlots
        .filter((slot) => slot.state === 'available' && slot.unparkTime !== undefined)
        .map((slot) => slot.unparkTime!);
      return times.length > 0 ? Math.min(...times) : undefined;
    },

    failoverDelay(): number {
      return failoverDelayMs(random);
    },

    unparkExpired,

    hasOtherEligibleSynchronizer(): boolean {
      unparkExpired();
      return synchronizerSlots.some(
        (slot, index) => index !== synchronizerIndex && isEligible(slot),
      );
    },

    hasMorePreferredEligible(): boolean {
      if (synchronizerIndex < 0) {
        return false;
      }
      unparkExpired();
      return synchronizerSlots.slice(0, synchronizerIndex).some(isEligible);
    },

    getEligibleSynchronizerCount(): number {
      unparkExpired();
      return synchronizerSlots.filter(isEligible).length;
    },

    fdv1Fallback(): void {
      closeActive();
      synchronizerSlots.forEach((slot) => {
        slot.state = slot.isFDv1Fallback ? 'available' : 'blocked';
      });
      synchronizerIndex = -1;
    },

    fdv2Recovery(): void {
      closeActive();
      synchronizerSlots.forEach((slot) => {
        slot.state = slot.isFDv1Fallback ? 'blocked' : 'available';
      });
      synchronizerIndex = -1;
      initializerIndex = -1;
    },

    isPrimeSynchronizer(): boolean {
      return synchronizerIndex === firstAvailableIndex();
    },

    getAvailableSynchronizerCount(): number {
      return synchronizerSlots.filter((slot) => slot.state === 'available').length;
    },

    hasFDv1Fallback(): boolean {
      return synchronizerSlots.some((slot) => slot.isFDv1Fallback);
    },

    closeActive,
    close(): void {
      if (isShutdown) {
        return;
      }
      isShutdown = true;
      closeActive();
    },
  };
}
