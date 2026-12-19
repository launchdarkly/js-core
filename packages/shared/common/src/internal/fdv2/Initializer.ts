import type { FDv2SourceResult } from './FDv2SourceResult';

/** A single-shot source. The orchestrator runs one per initialization. */
export interface Initializer {
  run(): Promise<FDv2SourceResult>;

  /**
   * Stops the initializer. A pending `run()` must settle with a shutdown
   * result. The orchestration loop is awaiting that run, so a source that
   * leaves it pending stalls the loop until the run settles on its own.
   */
  close(): void;
}

/**
 * Creates initializers for the orchestrator. The selector getter returns the
 * current payload selector, which a source sends so the server can skip data
 * it already delivered.
 */
export interface InitializerFactory {
  readonly name?: string;
  /** Marks a cache-backed initializer. The orchestrator uses this to detect
   * a cache-only configuration.
   */
  readonly isCache?: boolean;
  create(selectorGetter: () => string | undefined): Initializer;
}
