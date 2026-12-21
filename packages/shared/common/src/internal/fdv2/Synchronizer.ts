import type { FDv2SourceResult } from './FDv2SourceResult';

/** A pull-style source. The orchestrator awaits `next()` in a loop. */
export interface Synchronizer {
  next(): Promise<FDv2SourceResult>;

  /**
   * Stops the source. Any pending `next()` must settle with a shutdown
   * result. A source that leaves the read pending delays shutdown until the read
   * settles.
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
  /** The source's operating cadence in milliseconds, such as its poll interval. */
  readonly operatingCadenceMs?: number;
  /** The source's normal initial retry delay in milliseconds. */
  readonly normalInitialDelayMs?: number;
  create(selectorGetter: () => string | undefined): Synchronizer;
}
