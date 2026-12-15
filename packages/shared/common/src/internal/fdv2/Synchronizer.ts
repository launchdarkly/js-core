import type { FDv2SourceResult } from './FDv2SourceResult';

/** A pull-style source. The orchestrator awaits `next()` in a loop. */
export interface Synchronizer {
  next(): Promise<FDv2SourceResult>;

  /**
   * Stops the source. Any pending `next()` must settle with a shutdown
   * result. The orchestrator's loop wakes on that settlement, so a source
   * that leaves the read pending delays shutdown until the next condition
   * tick.
   */
  close(): void;
}

/**
 * Creates sources for the orchestrator. The selector getter returns the
 * current payload selector, which a source sends so the server can skip
 * data it already delivered.
 */
export interface SynchronizerFactory {
  readonly name?: string;
  create(selectorGetter: () => string | undefined): Synchronizer;
}
