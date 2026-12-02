import type { FDv2SourceResult } from './FDv2SourceResult';

export interface Synchronizer {
  next(): Promise<FDv2SourceResult>;
  close(): void;
}

export interface SynchronizerFactory {
  readonly name: string;
  create(selectorGetter: () => string | undefined): Synchronizer;
}
