import type { LDLogger } from '../../api';
import { monotonicNow } from '../../utils/time';
import type { Initializer, InitializerFactory } from './Initializer';
import { failoverDelayMs, PARK_INITIAL_DELAY_MS, parkDelayMs } from './Retry';
import { normalizeServerDirectedDelayMs } from './serverDirectedDelay';
import type { Synchronizer, SynchronizerFactory } from './Synchronizer';
import type { SynchronizerSlot } from './SynchronizerSlot';

export interface SourceManagerOptions {
  /** Clock used for park deadlines. Injectable so tests can control time. */
  now?: () => number;
  /** Random source used for park and failover jitter. Injectable so tests can control randomness. */
  random?: () => number;
  /** Logger for park and unpark messages. */
  logger?: LDLogger;
  /**
   * Persisted park counts keyed by synchronizer factory. The manager writes
   * the current count on every park and reset, so a replacement manager can
   * restore the escalation state for the same factories.
   */
  parkCounts?: Map<SynchronizerFactory, number>;
}

export interface SourceManager {
  readonly currentName: string | undefined;
  readonly isCurrentFDv1Fallback: boolean;
  readonly eligibleCount: number;
  /**
   * Slots that can serve as the active or fallback source. Counts the active
   * slot even while its own directed delay holds it, so fallback conditions
   * still see an eligible alternative.
   */
  readonly fallbackCandidateCount: number;
  readonly hasFDv1Fallback: boolean;
  getNextInitializer(): Initializer | undefined;
  getNextSynchronizer(): Synchronizer | undefined;
  selectPreferredSynchronizer(): Synchronizer | undefined;
  /**
   * Parks the current synchronizer and returns the applied delay in ms. A
   * server-directed delay extends the park when the park delay is shorter. It
   * never shortens the park.
   */
  parkCurrentSynchronizer(serverDirectedDelayMs?: number): number;
  /** Holds the current synchronizer out of selection until its directed delay elapses. */
  setCurrentDirectedDelay(serverDirectedDelayMs: number): void;
  /** Clears the current synchronizer's directed delay. */
  clearCurrentDirectedDelay(): void;
  resetCurrentParkCount(): void;
  earliestUnpark(): number | undefined;
  failoverDelay(): number;
  unparkExpired(): void;
  blockCurrentSynchronizer(): void;
  hasMorePreferredEligible(): boolean;
  fdv1Fallback(): void;
  fdv2Recovery(): void;
  /** Restarts the initializer chain from the first configured initializer. */
  resetInitializers(): void;
  closeActive(): void;
  close(): void;
}

export function createSourceManager(
  initializerFactories: InitializerFactory[],
  synchronizerSlots: SynchronizerSlot[],
  selectorGetter: () => string | undefined,
  options: SourceManagerOptions = {},
): SourceManager {
  const now = options.now ?? monotonicNow;
  const random = options.random ?? Math.random;
  const logger = options.logger;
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

  function unparkExpired(): void {
    slots.forEach((slot) => {
      if (slot.parkedUntil !== undefined && now() >= slot.parkedUntil) {
        slot.parkedUntil = undefined;
        logger?.info(`Synchronizer '${slot.factory.name}' is eligible to run again.`);
      }
      if (slot.directedDelayUntil !== undefined && now() >= slot.directedDelayUntil) {
        slot.directedDelayUntil = undefined;
      }
    });
  }

  // A parked slot holds a deadline, not a timer. Every check compares against
  // now(), so unparking needs no scheduled wakeups.
  function isParked(slot: SynchronizerSlot): boolean {
    return slot.parkedUntil !== undefined && now() < slot.parkedUntil;
  }

  function isDirectedDelayed(slot: SynchronizerSlot): boolean {
    return slot.directedDelayUntil !== undefined && now() < slot.directedDelayUntil;
  }

  function isEligible(slot: SynchronizerSlot): boolean {
    return slot.state !== 'blocked' && !isParked(slot) && !isDirectedDelayed(slot);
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
      if (closed) {
        closeActive();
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
      unparkExpired();
      return slots.filter(isEligible).length;
    },

    get fallbackCandidateCount(): number {
      unparkExpired();
      return slots.filter((slot, index) => index === currentIndex || isEligible(slot)).length;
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

    parkCurrentSynchronizer(serverDirectedDelayMs?: number): number {
      const slot = slots[currentIndex];
      if (!slot) {
        throw new Error('No current synchronizer to park.');
      }
      slot.parkCount = (slot.parkCount ?? 0) + 1;
      const directedDelay = normalizeServerDirectedDelayMs(serverDirectedDelayMs ?? 0);
      // The wait must not be shorter than the source's operating cadence. A
      // non-finite or negative cadence is ignored so it cannot overflow timers
      // or disable the park.
      const cadence = slot.factory.operatingCadenceMs;
      const safeCadence =
        typeof cadence === 'number' && Number.isFinite(cadence) && cadence >= 0 ? cadence : 0;
      const normalInitialDelay = slot.factory.normalInitialDelayMs;
      const safeNormalInitialDelay =
        typeof normalInitialDelay === 'number' &&
        Number.isFinite(normalInitialDelay) &&
        normalInitialDelay >= 0
          ? normalInitialDelay
          : 0;
      const parkDelay = parkDelayMs(
        slot.parkCount,
        random,
        Math.max(PARK_INITIAL_DELAY_MS, safeCadence, safeNormalInitialDelay),
      );
      const delayMs = Math.max(parkDelay, directedDelay, safeCadence);
      slot.parkedUntil = now() + delayMs;
      options.parkCounts?.set(slot.factory, slot.parkCount);
      return delayMs;
    },

    setCurrentDirectedDelay(serverDirectedDelayMs: number): void {
      const slot = slots[currentIndex];
      if (!slot) {
        return;
      }
      const delayMs = normalizeServerDirectedDelayMs(serverDirectedDelayMs);
      slot.directedDelayUntil = delayMs > 0 ? now() + delayMs : undefined;
    },

    clearCurrentDirectedDelay(): void {
      const slot = slots[currentIndex];
      if (slot) {
        slot.directedDelayUntil = undefined;
      }
    },

    resetCurrentParkCount(): void {
      const slot = slots[currentIndex];
      if (slot) {
        slot.parkCount = 0;
        options.parkCounts?.set(slot.factory, 0);
      }
    },

    earliestUnpark(): number | undefined {
      unparkExpired();
      const times = slots
        .filter((slot) => slot.state !== 'blocked')
        .flatMap((slot) => [
          ...(isParked(slot) ? [slot.parkedUntil!] : []),
          ...(isDirectedDelayed(slot) ? [slot.directedDelayUntil!] : []),
        ]);
      return times.length > 0 ? Math.min(...times) : undefined;
    },

    failoverDelay(): number {
      return failoverDelayMs(random);
    },

    unparkExpired,

    blockCurrentSynchronizer(): void {
      const slot = slots[currentIndex];
      if (slot) {
        slot.state = 'blocked';
      }
    },

    // Preferred sources are the slots ordered before the current one.
    hasMorePreferredEligible(): boolean {
      if (currentIndex < 0) {
        return false;
      }
      unparkExpired();
      return slots.slice(0, currentIndex).some(isEligible);
    },

    fdv1Fallback(): void {
      slots.forEach((slot) => {
        slot.state = slot.isFDv1Fallback ? 'available' : 'blocked';
      });
      currentIndex = -1;
      closeActive();
    },

    fdv2Recovery(): void {
      closeActive();
      slots.forEach((slot) => {
        slot.state = slot.isFDv1Fallback ? 'blocked' : 'available';
      });
      currentIndex = -1;
      // An initializer-only configuration reruns its initializers after the
      // directed fallback TTL, so the chain starts from the beginning.
      initializerIndex = -1;
    },

    resetInitializers(): void {
      initializerIndex = -1;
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
