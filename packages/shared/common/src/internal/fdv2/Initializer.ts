import type { FDv2SourceResult } from './FDv2SourceResult';

export interface Initializer {
  run(): Promise<FDv2SourceResult>;
  close(): void;
}

export interface InitializerFactory {
  readonly name: string;
  create(): Initializer;
}
