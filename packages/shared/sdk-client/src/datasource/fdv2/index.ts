import { internal } from '@launchdarkly/js-sdk-common';

export type AsyncQueue<T> = internal.AsyncQueue<T>;
export const { createAsyncQueue } = internal;

export type { CacheInitializerConfig } from './CacheInitializer';
export { createCacheInitializerFactory } from './CacheInitializer';

export type { FDv2PollResponse, FDv2Requestor } from './FDv2Requestor';
export { makeFDv2Requestor } from './FDv2Requestor';

export type ChangeSetResult = internal.ChangeSetResult;
export type FDv2SourceResult = internal.FDv2SourceResult;
export type SourceState = internal.SourceState;
export type StatusResult = internal.StatusResult;
export type Initializer = internal.Initializer;
export type Synchronizer = internal.Synchronizer;

export const {
  changeSet,
  errorInfoFromHttpError,
  errorInfoFromInvalidData,
  errorInfoFromNetworkError,
  errorInfoFromUnknown,
  goodbye,
  interrupted,
  shutdown,
  terminalError,
} = internal;

export { calculatePollDelay } from './calculatePollDelay';
export { poll } from './PollingBase';
export { createPollingInitializer } from './PollingInitializer';
export { createFDv1PollingSynchronizer } from './FDv1PollingSynchronizer';
export { createPollingSynchronizer } from './PollingSynchronizer';

export type { PingHandler, StreamingFDv2Base } from './StreamingFDv2Base';
export { createStreamingBase } from './StreamingFDv2Base';
export { createStreamingInitializer } from './StreamingInitializerFDv2';
export { createStreamingSynchronizer } from './StreamingSynchronizerFDv2';
