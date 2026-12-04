/**
 * This is the API reference for the Vercel LaunchDarkly SDK.
 *
 * In typical usage, you will call {@link init} once at startup time to obtain an instance of
 * {@link LDClient}, which provides access to all of the SDK's functionality.
 *
 * For more information, see the SDK reference guide.
 *
 * @packageDocumentation
 */
import type { GlobalConfigClient } from '@vercel/global-config';

import {
  BasicLogger,
  init as initEdge,
  LDClient,
  LDOptions,
} from '@launchdarkly/js-server-sdk-common-edge';

import type { EdgeProvider } from './api';
import { EdgeFeatureStore } from './api';
import createPlatformInfo from './createPlatformInfo';

export * from '@launchdarkly/js-server-sdk-common-edge';

export { EdgeFeatureStore };
export type { EdgeProvider, LDClient };

/**
 * Creates an instance of the Vercel LaunchDarkly client.
 *
 * Applications should instantiate a single instance for the lifetime of the worker.
 * The client will begin attempting to connect to the configured Vercel Global Config as
 * soon as it is created. To determine when it is ready to use, call {@link LDClient.waitForInitialization}.
 *
 * **Important:** Do **not** try to instantiate `LDClient` with its constructor
 * (`new LDClient()/new LDClientImpl()/new LDClient()`); the SDK does not currently support
 * this.
 *
 * @param sdkKey
 *  The client side SDK key. This is only used to query the Global Config,
 *  not to connect with LaunchDarkly servers.
 * @param globalConfig
 *  The Vercel Global Config client configured for LaunchDarkly.
 * @param options
 *  Optional configuration settings. The only supported option is logger.
 * @return
 *  The new {@link LDClient} instance.
 */
export const init = (sdkKey: string, globalConfig: GlobalConfigClient, options: LDOptions = {}) => {
  const logger = options.logger ?? BasicLogger.get();

  const edgeProvider: EdgeProvider = {
    get: async (rootKey: string) => {
      const json = await globalConfig.get<Record<string, any>>(rootKey);
      return json || null;
    },
  };

  return initEdge(sdkKey, createPlatformInfo(), {
    featureStore: new EdgeFeatureStore(edgeProvider, sdkKey, 'Vercel', logger),
    logger,
    ...options,
  });
};
