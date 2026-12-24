import type { SynchronizerFactory } from './Synchronizer';

/**
 * Availability of a configured synchronizer slot.
 *
 * - `available`: the source manager may select the slot.
 * - `blocked`: the source manager skips the slot.
 */
export type SynchronizerSlotState = 'available' | 'blocked';

/**
 * A synchronizer factory and its runtime availability.
 *
 * The source manager reads and updates `state` while selecting and parking
 * sources. FDv1 fallback slots start blocked unless the caller supplies an
 * initial state.
 */
export interface SynchronizerSlot {
  readonly factory: SynchronizerFactory;
  readonly isFDv1Fallback: boolean;
  state: SynchronizerSlotState;
  /** The manager's clock reading at which the slot leaves its park. */
  parkedUntil?: number;
  /** The manager's clock reading at which the slot's server-directed delay ends. */
  directedDelayUntil?: number;
  /** Unexpected failures since the last retry reset; drives the escalating delay. */
  parkCount?: number;
}

/**
 * Creates a synchronizer slot. Regular sources start available and FDv1
 * fallback sources start blocked by default.
 */
export function createSynchronizerSlot(
  factory: SynchronizerFactory,
  options?: {
    isFDv1Fallback?: boolean;
    initialState?: SynchronizerSlotState;
    parkCount?: number;
  },
): SynchronizerSlot {
  const isFDv1Fallback = options?.isFDv1Fallback ?? false;
  const state = options?.initialState ?? (isFDv1Fallback ? 'blocked' : 'available');
  const parkCount = options?.parkCount;
  return {
    factory,
    isFDv1Fallback,
    state,
    ...(parkCount !== undefined && { parkCount }),
  };
}
