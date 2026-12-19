import type { FDv2SourceResult } from './FDv2SourceResult';

/**
 * A consumer that stops reading must call {@link close}, even when it has not
 * read a terminal result.
 */
export interface Synchronizer {
  next(): Promise<FDv2SourceResult>;
  close(): void;
}

export interface SynchronizerFactory {
  readonly name: string;
  create(selectorGetter: () => string | undefined): Synchronizer;
}
