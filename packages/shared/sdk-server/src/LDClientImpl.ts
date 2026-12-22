import {
  cancelableTimedPromise,
  ClientContext,
  Context,
  defaultHeaders,
  errorMessage,
  internal,
  LDClientError,
  LDContext,
  LDEvaluationDetail,
  LDEvaluationDetailTyped,
  LDEvaluationReason,
  LDLogger,
  LDPluginEnvironmentMetadata,
  LDTimeoutError,
  Platform,
  safeString,
  ServiceEndpoints,
  subsystem,
  TypeValidators,
} from '@launchdarkly/js-sdk-common';

import {
  IsMigrationStage,
  LDClient,
  LDFeatureStore,
  LDFeatureStoreKindData,
  LDFlagsState,
  LDFlagsStateOptions,
  LDMigrationOpEvent,
  LDMigrationStage,
  LDMigrationVariation,
  LDOptions,
  LDOverrideSource,
  LDTransactionalFeatureStore,
} from './api';
import { Hook } from './api/integrations/Hook';
import { BigSegmentStoreMembership } from './api/interfaces';
import { LDWaitForInitializationOptions } from './api/LDWaitForInitializationOptions';
import {
  CustomDataSourceOptions,
  isCustomOptions,
  isPollingOnlyOptions,
  isStandardOptions,
  isStreamingOnlyOptions,
} from './api/options/LDDataSystemOptions';
import BigSegmentsManager from './BigSegmentsManager';
import BigSegmentStoreStatusProvider from './BigSegmentStatusProviderImpl';
import { createPluginEnvironmentMetadata } from './createPluginEnvironmentMetadata';
import { createPayloadListener } from './data_sources/createPayloadListenerFDv2';
import { createStreamListeners } from './data_sources/createStreamListeners';
import DataSourceUpdates from './data_sources/DataSourceUpdates';
import { createFDv2DataSource } from './data_sources/fdv2/FDv2DataSource';
import FileDataInitializerFDv2 from './data_sources/fileDataInitilizerFDv2';
import OneShotInitializerFDv2 from './data_sources/OneShotInitializerFDv2';
import PollingProcessor from './data_sources/PollingProcessor';
import PollingProcessorFDv2 from './data_sources/PollingProcessorFDv2';
import Requestor from './data_sources/Requestor';
import StreamingProcessor from './data_sources/StreamingProcessor';
import StreamingProcessorFDv2 from './data_sources/StreamingProcessorFDv2';
import TransactionalDataSourceUpdates from './data_sources/TransactionalDataSourceUpdates';
import createDiagnosticsInitConfig from './diagnostics/createDiagnosticsInitConfig';
import { allAsync } from './evaluation/collection';
import { Flag } from './evaluation/data/Flag';
import { markOverrideAffected } from './evaluation/data/overrideMarker';
import { Segment } from './evaluation/data/Segment';
import EvalResult from './evaluation/EvalResult';
import Evaluator from './evaluation/Evaluator';
import { Queries } from './evaluation/Queries';
import ContextDeduplicator from './events/ContextDeduplicator';
import EventFactory from './events/EventFactory';
import isExperiment from './events/isExperiment';
import FlagsStateBuilder from './FlagsStateBuilder';
import HookRunner from './hooks/HookRunner';
import MigrationOpEventToInputEvent from './MigrationOpEventConversion';
import MigrationOpTracker from './MigrationOpTracker';
import Configuration, {
  DEFAULT_POLL_INTERVAL,
  DEFAULT_STREAM_RECONNECT_DELAY,
} from './options/Configuration';
import { ServerInternalOptions } from './options/ServerInternalOptions';
import {
  createOverrideSource,
  OverrideLayer,
  OverrideSink,
  ReadStore,
  ReadStoreOverlay,
} from './overrides';
import VersionedDataKinds from './store/VersionedDataKinds';

const { ClientMessages, ErrorKinds, NullEventProcessor } = internal;
enum InitState {
  Initializing,
  Initialized,
  Failed,
}

const HIGH_TIMEOUT_THRESHOLD: number = 60;

export interface LDClientCallbacks {
  onError: (err: Error) => void;
  onFailed: (err: Error) => void;
  onReady: () => void;
  // Called whenever flags change, if there are listeners.
  onUpdate: (key: string) => void;
  // Method to check if event listeners have been registered.
  // If none are registered, then onUpdate will never be called.
  hasEventListeners: () => boolean;
}

// An update listener exception must not stop data source processing.
function safeOnUpdate(
  callbacks: LDClientCallbacks,
  logger: LDLogger | undefined,
): (key: string) => void {
  return (key) => {
    try {
      callbacks.onUpdate(key);
    } catch (err) {
      logger?.error(`update listener error: ${safeString(err)}`);
    }
  };
}

const BOOL_VARIATION_METHOD_NAME = 'LDClient.boolVariation';
const NUMBER_VARIATION_METHOD_NAME = 'LDClient.numberVariation';
const STRING_VARIATION_METHOD_NAME = 'LDClient.stringVariation';
const JSON_VARIATION_METHOD_NAME = 'LDClient.jsonVariation';
const VARIATION_METHOD_NAME = 'LDClient.variation';
const MIGRATION_VARIATION_METHOD_NAME = 'LDClient.migrationVariation';

const BOOL_VARIATION_DETAIL_METHOD_NAME = 'LDClient.boolVariationDetail';
const NUMBER_VARIATION_DETAIL_METHOD_NAME = 'LDClient.numberVariationDetail';
const STRING_VARIATION_DETAIL_METHOD_NAME = 'LDClient.stringVariationDetail';
const JSON_VARIATION_DETAIL_METHOD_NAME = 'LDClient.jsonVariationDetail';
const VARIATION_METHOD_DETAIL_NAME = 'LDClient.variationDetail';

// The state that allFlagsState gives when it cannot evaluate the flags.
function emptyInvalidState(): LDFlagsState {
  return new FlagsStateBuilder(false, false).build();
}

function constructFDv1(
  sdkKey: string,
  platform: Platform,
  config: Configuration,
  callbacks: LDClientCallbacks,
  initSuccess: () => void,
  dataSourceErrorHandler: (e: any) => void,
  hooks: Hook[],
  instanceId: string | undefined,
  userAgentHeaderName: 'user-agent' | 'x-launchdarkly-user-agent' | undefined,
  startEventProcessor: boolean,
): {
  config: Configuration;
  logger: LDLogger | undefined;
  evaluator: Evaluator;
  featureStore: LDFeatureStore;
  updateProcessor: subsystem.LDStreamProcessor | undefined;
  eventProcessor: subsystem.LDEventProcessor;
  bigSegmentsManager: BigSegmentsManager;
  hookRunner: HookRunner;
  onError: (err: Error) => void;
  onFailed: (err: Error) => void;
  onReady: () => void;
} {
  const { hasEventListeners } = callbacks;

  const hookRunner = new HookRunner(config.logger, hooks);

  if (!sdkKey && !config.offline) {
    throw new Error('You must configure the client with an SDK key');
  }
  const { logger } = config;
  const onUpdate = safeOnUpdate(callbacks, logger);
  const baseHeaders = defaultHeaders(
    sdkKey,
    platform.info,
    config.tags,
    true,
    userAgentHeaderName,
    instanceId,
  );

  const clientContext = new ClientContext(sdkKey, config, platform);
  const featureStore = config.featureStoreFactory(clientContext);

  const dataSourceUpdates = new DataSourceUpdates(featureStore, hasEventListeners, onUpdate);

  let diagnosticsManager: internal.DiagnosticsManager | undefined;
  if (config.sendEvents && !config.offline && !config.diagnosticOptOut) {
    diagnosticsManager = new internal.DiagnosticsManager(
      sdkKey,
      platform,
      createDiagnosticsInitConfig(config, platform, featureStore),
    );
  }

  let eventProcessor: subsystem.LDEventProcessor;
  if (!config.sendEvents || config.offline) {
    eventProcessor = new NullEventProcessor();
  } else {
    eventProcessor = new internal.EventProcessor(
      // Server-side SDKs redact anonymous context attributes on all inlined events (feature,
      // custom, migration op), not just feature events.
      { ...config, redactAnonymousAllEvents: true },
      clientContext,
      baseHeaders,
      new ContextDeduplicator(config),
      diagnosticsManager,
      startEventProcessor,
    );
  }

  const bigSegmentsManager = new BigSegmentsManager(
    config.bigSegments?.store?.(clientContext),
    config.bigSegments ?? {},
    config.logger,
    platform.crypto,
  );

  const queries: Queries = {
    getFlag(key: string, cb: (flag: Flag | undefined) => void): void {
      featureStore.get(VersionedDataKinds.Features, key, (item) => cb(item as Flag));
    },
    getSegment(key: string, cb: (segment: Segment | undefined) => void): void {
      featureStore.get(VersionedDataKinds.Segments, key, (item) => cb(item as Segment));
    },
    getBigSegmentsMembership(
      userKey: string,
    ): Promise<[BigSegmentStoreMembership | null, string] | undefined> {
      return bigSegmentsManager.getUserMembership(userKey);
    },
  };
  const evaluator = new Evaluator(platform, queries);

  const listeners = createStreamListeners(dataSourceUpdates, logger, {
    put: initSuccess,
  });
  const makeDefaultProcessor = () =>
    config.stream
      ? new StreamingProcessor(
          clientContext,
          '/all',
          [],
          listeners,
          baseHeaders,
          diagnosticsManager,
          dataSourceErrorHandler,
          config.streamInitialReconnectDelay,
        )
      : new PollingProcessor(
          new Requestor(config, platform.requests, baseHeaders),
          config.pollInterval,
          dataSourceUpdates,
          config.logger,
          initSuccess,
          dataSourceErrorHandler,
        );

  let updateProcessor: subsystem.LDStreamProcessor | undefined;
  if (!(config.offline || config.useLdd)) {
    updateProcessor =
      config.updateProcessorFactory?.(
        clientContext,
        dataSourceUpdates,
        initSuccess,
        dataSourceErrorHandler,
      ) ?? makeDefaultProcessor();
  }

  return {
    config,
    logger,
    evaluator,
    featureStore,
    updateProcessor,
    eventProcessor,
    bigSegmentsManager,
    hookRunner,
    onError: callbacks.onError,
    onFailed: callbacks.onFailed,
    onReady: callbacks.onReady,
  };
}

/**
 * Build a copy of {@link base} with the streaming and/or polling base URIs overridden; every
 * other field carries over unchanged.
 */
function scopedServiceEndpoints(
  base: ServiceEndpoints,
  overrides: { streaming?: string; polling?: string },
): ServiceEndpoints {
  return new ServiceEndpoints(
    overrides.streaming ?? base.streaming,
    overrides.polling ?? base.polling,
    base.events,
    base.analyticsEventPath,
    base.diagnosticEventPath,
    base.includeAuthorizationHeader,
    base.payloadFilterKey,
  );
}

const SUPPORTED_INITIALIZER_TYPES = ['file', 'polling', 'testData'];
const SUPPORTED_SYNCHRONIZER_TYPES = ['polling', 'streaming', 'testData'];

function validateCustomDataSourceEntries(
  entries: Array<{ type: string; paths?: unknown; testData?: { createFDv2Source?: unknown } }>,
  role: 'initializer' | 'synchronizer',
  supportedTypes: string[],
): void {
  entries.forEach((entry) => {
    if (!supportedTypes.includes(entry.type)) {
      throw new Error(`Unsupported ${role} type`);
    }
    if (entry.type === 'file' && (!Array.isArray(entry.paths) || entry.paths.length === 0)) {
      throw new Error('The file initializer requires a paths array with at least one path');
    }
    if (entry.type === 'testData' && typeof entry.testData?.createFDv2Source !== 'function') {
      throw new Error(`The testData ${role} requires a TestData instance`);
    }
  });
}

function validateCustomDataSource(options: CustomDataSourceOptions): void {
  const { initializers = [], synchronizers = [] } = options;
  validateCustomDataSourceEntries(initializers, 'initializer', SUPPORTED_INITIALIZER_TYPES);
  validateCustomDataSourceEntries(synchronizers, 'synchronizer', SUPPORTED_SYNCHRONIZER_TYPES);
}

function constructFDv2(
  sdkKey: string,
  platform: Platform,
  config: Configuration,
  callbacks: LDClientCallbacks,
  initSuccess: () => void,
  onDataSourceError: (e: any) => void,
  isInitialized: () => boolean,
  hooks: Hook[],
  instanceId: string | undefined,
  userAgentHeaderName: 'user-agent' | 'x-launchdarkly-user-agent' | undefined,
  startEventProcessor: boolean,
): {
  config: Configuration;
  logger: LDLogger | undefined;
  evaluator: Evaluator;
  featureStore: LDTransactionalFeatureStore;
  readStore: ReadStore;
  overrides: OverrideComponents | undefined;
  dataSource: subsystem.DataSource | undefined;
  payloadListener: ((payload: any) => void) | undefined;
  handleDataSourceError: ((e: any) => void) | undefined;
  eventProcessor: subsystem.LDEventProcessor;
  bigSegmentsManager: BigSegmentsManager;
  hookRunner: HookRunner;
  onError: (err: Error) => void;
  onFailed: (err: Error) => void;
  onReady: () => void;
} {
  const { hasEventListeners } = callbacks;

  const hookRunner = new HookRunner(config.logger, hooks);

  if (!sdkKey && !config.offline) {
    throw new Error('You must configure the client with an SDK key');
  }

  const { logger } = config;
  const onUpdate = safeOnUpdate(callbacks, logger);

  if (config.payloadFilterKey !== undefined) {
    logger?.warn(
      'Payload filtering is not supported with the FDv2 data system; the configured payload filter has no effect on FDv2 requests',
    );
  }

  const baseHeaders = defaultHeaders(
    sdkKey,
    platform.info,
    config.tags,
    true,
    userAgentHeaderName,
    instanceId,
  );

  const clientContext = new ClientContext(sdkKey, config, platform);
  const dataSystem = config.dataSystem!; // dataSystem must be defined to get into this construct function
  // The client validates the data source configuration and creates the override source before it
  // creates the store. Thus an invalid data source configuration or an invalid override
  // configuration makes client construction fail before a persistent store opens a connection.
  if (!(config.offline || dataSystem.useLdd) && isCustomOptions(dataSystem.dataSource)) {
    validateCustomDataSource(dataSystem.dataSource);
  }
  const overrideSource =
    dataSystem.overrides !== undefined && !config.offline
      ? createOverrideSource(dataSystem.overrides, clientContext)
      : undefined;
  if (dataSystem.overrides !== undefined && config.offline) {
    logger?.warn(
      'Offline mode is enabled; the override source is not started and no overrides are served',
    );
  }
  const featureStore = dataSystem.featureStoreFactory(clientContext);

  // The override layer sits at the store read boundary. Evaluation, prerequisite and segment
  // resolution, and the all-flags read go through the overlay, so an override entry wins over
  // LaunchDarkly data for its key. The data system never sees the layer's entries. It only asks
  // the layer which entries depend on a LaunchDarkly item that changed, so that those flags are
  // notified like the LaunchDarkly flags that depend on it.
  const overrideLayer = overrideSource ? new OverrideLayer() : undefined;

  const dataSourceUpdates = new TransactionalDataSourceUpdates(
    featureStore,
    hasEventListeners,
    onUpdate,
    overrideLayer,
  );

  let readStore: ReadStore = featureStore;
  let overrides: OverrideComponents | undefined;
  if (overrideSource && overrideLayer) {
    readStore = new ReadStoreOverlay(featureStore, overrideLayer);
    overrides = {
      layer: overrideLayer,
      sink: new OverrideSink(overrideLayer, featureStore, onUpdate, hasEventListeners, logger),
      source: overrideSource,
    };
  }

  let diagnosticsManager: internal.DiagnosticsManager | undefined;
  if (config.sendEvents && !config.offline && !config.diagnosticOptOut) {
    diagnosticsManager = new internal.DiagnosticsManager(
      sdkKey,
      platform,
      createDiagnosticsInitConfig(config, platform, featureStore),
    );
  }

  let eventProcessor: internal.NullEventProcessor | internal.EventProcessor;
  if (!config.sendEvents || config.offline) {
    eventProcessor = new NullEventProcessor();
  } else {
    eventProcessor = new internal.EventProcessor(
      // Server-side SDKs redact anonymous context attributes on all inlined events (feature,
      // custom, migration op), not just feature events.
      { ...config, redactAnonymousAllEvents: true },
      clientContext,
      baseHeaders,
      new ContextDeduplicator(config),
      diagnosticsManager,
      startEventProcessor,
    );
  }

  const bigSegmentsManager = new BigSegmentsManager(
    config.bigSegments?.store?.(clientContext),
    config.bigSegments ?? {},
    config.logger,
    platform.crypto,
  );

  const queries: Queries = {
    getFlag(key: string, cb: (flag: Flag | undefined) => void): void {
      readStore.get(VersionedDataKinds.Features, key, (item) => cb(item as Flag));
    },
    getSegment(key: string, cb: (segment: Segment | undefined) => void): void {
      readStore.get(VersionedDataKinds.Segments, key, (item) => cb(item as Segment));
    },
    getBigSegmentsMembership(
      userKey: string,
    ): Promise<[BigSegmentStoreMembership | null, string] | undefined> {
      return bigSegmentsManager.getUserMembership(userKey);
    },
  };
  const evaluator = new Evaluator(platform, queries);

  let dataSource: subsystem.DataSource | undefined;
  let payloadListener: ((payload: any) => void) | undefined;
  let handleDataSourceError: ((e: any) => void) | undefined;
  if (!(config.offline || config.dataSystem!.useLdd)) {
    const initializers: internal.InitializerFactory[] = [];
    const synchronizers: internal.SynchronizerFactory[] = [];
    let fdv1FallbackSynchronizer: internal.SynchronizerFactory | undefined;

    if (isCustomOptions(dataSystem.dataSource)) {
      const { initializers: initializerConfigs = [], synchronizers: synchronizerConfigs = [] } =
        dataSystem.dataSource;

      initializerConfigs.forEach((initializerConfig) => {
        switch (initializerConfig.type) {
          case 'file':
            initializers.push({
              name: 'File Data',
              create: () => new FileDataInitializerFDv2(initializerConfig, platform, config.logger),
            });
            break;
          case 'polling': {
            const pollingEndpoints = initializerConfig.baseUri
              ? scopedServiceEndpoints(config.serviceEndpoints, {
                  polling: initializerConfig.baseUri,
                })
              : undefined;
            initializers.push({
              name: 'PollingDataSourceV2',
              create: () =>
                new OneShotInitializerFDv2(
                  new Requestor(
                    config,
                    platform.requests,
                    baseHeaders,
                    '/sdk/poll',
                    config.logger,
                    pollingEndpoints,
                  ),
                  config.logger,
                ),
            });
            break;
          }
          case 'testData':
            initializers.push({
              name: 'Test Data',
              create: () => initializerConfig.testData.createFDv2Source('initializer'),
            });
            break;
          default:
            throw new Error('Unsupported initializer type');
        }
      });

      synchronizerConfigs.forEach((synchronizerConfig) => {
        switch (synchronizerConfig.type) {
          case 'streaming': {
            const { streamInitialReconnectDelay = DEFAULT_STREAM_RECONNECT_DELAY } =
              synchronizerConfig;
            const streamingEndpoints = synchronizerConfig.baseUri
              ? scopedServiceEndpoints(config.serviceEndpoints, {
                  streaming: synchronizerConfig.baseUri,
                })
              : undefined;
            synchronizers.push({
              name: 'StreamingDataSourceV2',
              normalInitialDelayMs: streamInitialReconnectDelay * 1000,
              create: (selectorGetter) =>
                new StreamingProcessorFDv2(
                  clientContext,
                  '/sdk/stream',
                  [],
                  baseHeaders,
                  diagnosticsManager,
                  streamInitialReconnectDelay,
                  streamingEndpoints,
                  selectorGetter,
                ),
            });
            break;
          }
          case 'polling': {
            const { pollInterval = DEFAULT_POLL_INTERVAL } = synchronizerConfig;
            const pollingEndpoints = synchronizerConfig.baseUri
              ? scopedServiceEndpoints(config.serviceEndpoints, {
                  polling: synchronizerConfig.baseUri,
                })
              : undefined;
            synchronizers.push({
              name: 'PollingDataSourceV2',
              operatingCadenceMs: pollInterval * 1000,
              create: (selectorGetter) =>
                new PollingProcessorFDv2(
                  new Requestor(
                    config,
                    platform.requests,
                    baseHeaders,
                    '/sdk/poll',
                    config.logger,
                    pollingEndpoints,
                  ),
                  pollInterval,
                  config.logger,
                  false,
                  selectorGetter,
                ),
            });
            break;
          }
          case 'testData':
            synchronizers.push({
              name: 'Test Data',
              create: () => synchronizerConfig.testData.createFDv2Source('synchronizer'),
            });
            break;
          default:
            throw new Error('Unsupported synchronizer type');
        }
      });
    } else {
      if (isStandardOptions(dataSystem.dataSource)) {
        initializers.push({
          name: 'PollingDataSourceV2',
          create: () =>
            new OneShotInitializerFDv2(
              new Requestor(config, platform.requests, baseHeaders, '/sdk/poll', config.logger),
              config.logger,
            ),
        });
      }

      if (
        isStandardOptions(dataSystem.dataSource) ||
        isStreamingOnlyOptions(dataSystem.dataSource)
      ) {
        const reconnectDelay = dataSystem.dataSource.streamInitialReconnectDelay;
        synchronizers.push({
          name: 'StreamingDataSourceV2',
          normalInitialDelayMs: reconnectDelay === undefined ? undefined : reconnectDelay * 1000,
          create: (selectorGetter) =>
            new StreamingProcessorFDv2(
              clientContext,
              '/sdk/stream',
              [],
              baseHeaders,
              diagnosticsManager,
              reconnectDelay,
              undefined,
              selectorGetter,
            ),
        });
      }

      if (isStandardOptions(dataSystem.dataSource) || isPollingOnlyOptions(dataSystem.dataSource)) {
        const pollingInterval = dataSystem.dataSource.pollInterval ?? DEFAULT_POLL_INTERVAL;
        synchronizers.push({
          name: 'PollingDataSourceV2',
          operatingCadenceMs: pollingInterval * 1000,
          create: (selectorGetter) =>
            new PollingProcessorFDv2(
              new Requestor(config, platform.requests, baseHeaders, '/sdk/poll', logger),
              pollingInterval,
              logger,
              false,
              selectorGetter,
            ),
        });
      }
    }

    const fdv1FallbackConfig = dataSystem.fdv1Fallback;
    if (fdv1FallbackConfig !== null) {
      const pollInterval =
        fdv1FallbackConfig?.pollInterval ?? config.pollInterval ?? DEFAULT_POLL_INTERVAL;
      const endpoints = fdv1FallbackConfig?.baseUri
        ? scopedServiceEndpoints(config.serviceEndpoints, {
            polling: fdv1FallbackConfig.baseUri,
          })
        : undefined;
      fdv1FallbackSynchronizer = {
        name: 'FDv1 Polling',
        operatingCadenceMs: pollInterval * 1000,
        create: (selectorGetter) =>
          new PollingProcessorFDv2(
            new Requestor(
              config,
              platform.requests,
              baseHeaders,
              '/sdk/latest-all',
              config.logger,
              endpoints,
            ),
            pollInterval,
            config.logger,
            true,
            selectorGetter,
          ),
      };
    }

    let memoryStoreInitialized = false;
    // A failure can arrive while a valid basis is still being written to the
    // store. Defer the failure decision until that write finishes so a basis
    // that establishes readiness is not rejected.
    let pendingFullPayloads = 0;
    let deferredDataSourceError: { error: any } | undefined;
    let deferredFdv1FallbackError: { error: any } | undefined;
    handleDataSourceError = (e: any) => {
      if (pendingFullPayloads > 0) {
        deferredDataSourceError = { error: e };
        return;
      }
      onDataSourceError(e);
    };
    const reportFdv1FallbackError = (e: any) => {
      if (isInitialized()) {
        onDataSourceError(e);
        return;
      }
      try {
        callbacks.onError(e);
      } catch (err) {
        logger?.error(`error listener error: ${safeString(err)}`);
      }
    };
    const handleFdv1FallbackError = (e: any) => {
      if (pendingFullPayloads > 0) {
        deferredFdv1FallbackError = { error: e };
        return;
      }
      reportFdv1FallbackError(e);
    };
    const orchestrator = createFDv2DataSource({
      initializerFactories: initializers,
      synchronizerFactories: synchronizers,
      fdv1FallbackSynchronizer,
      logger,
      onInitializerPhaseComplete: () => {
        if (memoryStoreInitialized) {
          initSuccess();
        }
      },
      onSourceError: (e) => {
        logger?.warn(`Data source error: ${errorMessage(e)}`);
      },
      onFdv1FallbackError: handleFdv1FallbackError,
    });
    dataSource = orchestrator;
    const applyPayload = createPayloadListener(
      dataSourceUpdates,
      logger,
      initSuccess,
      () => orchestrator.inInitializerPhase,
      () => {
        memoryStoreInitialized = true;
        pendingFullPayloads = Math.max(0, pendingFullPayloads - 1);
        if (pendingFullPayloads === 0 && deferredDataSourceError) {
          const { error } = deferredDataSourceError;
          deferredDataSourceError = undefined;
          try {
            onDataSourceError(error);
          } catch (callbackError) {
            logger?.error(`Error in data source error callback: ${errorMessage(callbackError)}`);
          }
        }
        if (pendingFullPayloads === 0 && deferredFdv1FallbackError) {
          const { error } = deferredFdv1FallbackError;
          deferredFdv1FallbackError = undefined;
          reportFdv1FallbackError(error);
        }
      },
    );
    payloadListener = (data) => {
      if (data.payload.type === 'full') {
        pendingFullPayloads += 1;
      }
      applyPayload(data);
    };
  }

  return {
    config,
    logger,
    evaluator,
    featureStore,
    readStore,
    overrides,
    dataSource,
    payloadListener,
    handleDataSourceError,
    eventProcessor,
    bigSegmentsManager,
    hookRunner,
    onError: callbacks.onError,
    onFailed: callbacks.onFailed,
    onReady: callbacks.onReady,
  };
}

/**
 * The parts of the override system that the client owns when an override source is configured.
 */
interface OverrideComponents {
  layer: OverrideLayer;
  sink: OverrideSink;
  source: LDOverrideSource;
}

/**
 * @ignore
 */
export default class LDClientImpl implements LDClient {
  private _initState: InitState = InitState.Initializing;

  // The last-known-values warning is logged once per client.
  private _lastKnownValuesWarningLogged = false;

  // The allFlagsState last-known-values warning is logged once per client.
  private _allFlagsStateLastKnownValuesWarningLogged = false;

  // The allFlagsState overrides-only warning is logged once per client.
  private _allFlagsStateOverridesOnlyWarningLogged = false;

  private _featureStore: LDFeatureStore | LDTransactionalFeatureStore;

  // The store read boundary. With an override source this is the overlay of the override layer
  // over the feature store. Otherwise it is the feature store itself.
  private _readStore: ReadStore;

  private _overrideLayer?: OverrideLayer;

  private _overrideSink?: OverrideSink;

  private _overrideSource?: LDOverrideSource;

  // Settles when the override source's initial load has completed, also when it failed, and is
  // cleared then. waitForInitialization awaits it, so that the load is part of starting the
  // client. Evaluation never waits on it: an evaluation reads the layer as it is.
  private _overridesReady?: Promise<void>;

  private _updateProcessor?: subsystem.LDStreamProcessor;

  private _dataSource?: subsystem.DataSource;

  private _eventFactoryDefault = new EventFactory(false);

  private _eventFactoryWithReasons = new EventFactory(true);

  private _eventProcessor: subsystem.LDEventProcessor;

  private _evaluator: Evaluator;

  private _initResolve?: (value: LDClient | PromiseLike<LDClient>) => void;

  private _initReject?: (err: Error) => void;

  private _rejectionReason: Error | undefined;

  private _initializedPromise?: Promise<LDClient>;

  private _logger?: LDLogger;

  private _config: Configuration;

  private _bigSegmentsManager: BigSegmentsManager;

  private _onError: (err: Error) => void;

  private _onFailed: (err: Error) => void;

  private _onReady: () => void;

  private _hookRunner: HookRunner;

  /**
   * Derived classes need to use this data to register plugins.
   */
  protected environmentMetadata: LDPluginEnvironmentMetadata;

  public get logger(): LDLogger | undefined {
    return this._logger;
  }

  /**
   * Intended for use by platform specific client implementations.
   *
   * It is not included in the main interface because it requires the use of
   * a platform event system. For node this would be an EventEmitter, for other
   * platforms it would likely be an EventTarget.
   */
  protected bigSegmentStatusProviderInternal: BigSegmentStoreStatusProvider;

  constructor(
    private _sdkKey: string,
    private _platform: Platform,
    options: LDOptions,
    callbacks: LDClientCallbacks,
    internalOptions?: ServerInternalOptions,
  ) {
    const config = new Configuration(options, internalOptions);

    // Edge SDKs run per request and flush events explicitly, so they opt out of the
    // event processor's background flush timers to avoid leaving interval timers running.
    const startEventProcessor = !internalOptions?.disableBackgroundEventFlush;

    this.environmentMetadata = createPluginEnvironmentMetadata(_platform, _sdkKey, config);

    const hooks: Hook[] = [];
    if (config.hooks) {
      hooks.push(...config.hooks);
    }
    config.getImplementationHooks(this.environmentMetadata).forEach((hook) => {
      hooks.push(hook);
    });

    if (!config.dataSystem) {
      // setup for FDv1
      ({
        config: this._config,
        logger: this._logger,
        evaluator: this._evaluator,
        featureStore: this._featureStore,
        updateProcessor: this._updateProcessor,
        eventProcessor: this._eventProcessor,
        bigSegmentsManager: this._bigSegmentsManager,
        hookRunner: this._hookRunner,
        onError: this._onError,
        onFailed: this._onFailed,
        onReady: this._onReady,
      } = constructFDv1(
        _sdkKey,
        _platform,
        config,
        callbacks,
        () => this._initSuccess(),
        (e) => this._dataSourceErrorHandler(e),
        hooks,
        internalOptions?.instanceId,
        internalOptions?.userAgentHeaderName,
        startEventProcessor,
      ));
      this._readStore = this._featureStore;

      this.bigSegmentStatusProviderInternal = this._bigSegmentsManager
        .statusProvider as BigSegmentStoreStatusProvider;

      if (this._updateProcessor) {
        this._updateProcessor.start();
      } else {
        // Deferring the start callback should allow client construction to complete before we start
        // emitting events. Allowing the client an opportunity to register events.
        setTimeout(() => this._initSuccess(), 0);
      }
    } else {
      // setup for FDv2
      let transactionalStore: LDTransactionalFeatureStore;
      let payloadListener: ((payload: any) => void) | undefined;
      let overrides: OverrideComponents | undefined;
      let handleDataSourceError: ((e: any) => void) | undefined;
      ({
        config: this._config,
        logger: this._logger,
        evaluator: this._evaluator,
        featureStore: transactionalStore,
        readStore: this._readStore,
        overrides,
        dataSource: this._dataSource,
        payloadListener,
        handleDataSourceError,
        eventProcessor: this._eventProcessor,
        bigSegmentsManager: this._bigSegmentsManager,
        hookRunner: this._hookRunner,
        onError: this._onError,
        onFailed: this._onFailed,
        onReady: this._onReady,
      } = constructFDv2(
        _sdkKey,
        _platform,
        config,
        callbacks,
        () => this._initSuccess(),
        (e) => this._dataSourceErrorHandler(e),
        () => this.initialized(),
        hooks,
        internalOptions?.instanceId,
        internalOptions?.userAgentHeaderName,
        startEventProcessor,
      ));
      this._featureStore = transactionalStore;
      this.bigSegmentStatusProviderInternal = this._bigSegmentsManager
        .statusProvider as BigSegmentStoreStatusProvider;

      if (overrides) {
        // The source starts before the data source, so an override that loads synchronously is in
        // place before the client evaluates anything. An asynchronous initial load is part of
        // starting the client: waitForInitialization resolves after it. Evaluation never waits.
        this._overrideLayer = overrides.layer;
        this._overrideSink = overrides.sink;
        this._overrideSource = overrides.source;
        this._overridesReady = this._startOverrideSource(overrides.source, overrides.sink);
      }

      if (this._dataSource) {
        let selector: string | undefined;
        let acceptedPayload = false;
        this._dataSource.start(
          (_, data) => {
            if (data.payload.type !== 'none') {
              selector = data.payload.state || undefined;
              acceptedPayload = true;
            }
            payloadListener?.(data);
          },
          (state, err) => {
            if (state === subsystem.DataSourceState.Closed && err) {
              handleDataSourceError?.(err);
            }
          },
          () => (acceptedPayload ? selector : transactionalStore.getSelector?.()),
        );
      } else {
        // Deferring the start callback should allow client construction to complete before we start
        // emitting events. Allowing the client an opportunity to register events.
        setTimeout(() => this._initSuccess(), 0);
      }
    }
  }

  initialized(): boolean {
    return this._initState === InitState.Initialized;
  }

  waitForInitialization(options?: LDWaitForInitializationOptions): Promise<LDClient> {
    // An initialization promise is only created if someone is going to use that promise.
    // If we always created an initialization promise, and there was no call waitForInitialization
    // by the time the promise was rejected, then that would result in an unhandled promise
    // rejection.

    // If there is no update processor, then there is functionally no initialization
    // so it is fine not to wait.

    if (
      options?.timeout === undefined &&
      (this._updateProcessor !== undefined || this._dataSource !== undefined)
    ) {
      this._logger?.warn(
        'The waitForInitialization function was called without a timeout specified.' +
          ' In a future version a default timeout will be applied.',
      );
    }
    if (
      options?.timeout !== undefined &&
      options?.timeout > HIGH_TIMEOUT_THRESHOLD &&
      (this._updateProcessor !== undefined || this._dataSource !== undefined)
    ) {
      this._logger?.warn(
        'The waitForInitialization function was called with a timeout greater than ' +
          `${HIGH_TIMEOUT_THRESHOLD} seconds. We recommend a timeout of less than ` +
          `${HIGH_TIMEOUT_THRESHOLD} seconds.`,
      );
    }

    // Initialization promise was created by a previous call to waitForInitialization.
    if (this._initializedPromise) {
      // This promise may already be resolved/rejected, but it doesn't hurt to wrap it in a timeout.
      return this._clientWithTimeout(
        this._withOverridesLoaded(this._initializedPromise),
        options?.timeout,
        this._logger,
      );
    }

    // Initialization completed before waitForInitialization was called, so we have completed
    // and there was no promise. So we make a resolved promise and return it.
    if (this._initState === InitState.Initialized) {
      this._initializedPromise = Promise.resolve(this);
      // Already initialized, so only the override source's initial load, if it is still in
      // progress, is left to wait for.
      return this._clientWithTimeout(
        this._withOverridesLoaded(this._initializedPromise),
        options?.timeout,
        this._logger,
      );
    }

    // Initialization failed before waitForInitialization was called, so we have completed
    // and there was no promise. So we make a rejected promise and return it.
    if (this._initState === InitState.Failed) {
      this._initializedPromise = Promise.reject(this._rejectionReason);
      // Already failed, so only the override source's initial load, if it is still in progress,
      // is left to wait for before the failure is reported.
      return this._clientWithTimeout(
        this._withOverridesLoaded(this._initializedPromise),
        options?.timeout,
        this._logger,
      );
    }

    if (!this._initializedPromise) {
      this._initializedPromise = new Promise((resolve, reject) => {
        this._initResolve = resolve;
        this._initReject = reject;
      });
    }
    return this._clientWithTimeout(
      this._withOverridesLoaded(this._initializedPromise),
      options?.timeout,
      this._logger,
    );
  }

  /**
   * Extends the initialization promise with the override source's initial load, when that load
   * is still in progress. The initial load is part of starting the client, so the start handle
   * that waitForInitialization returns settles after it, whether initialization succeeded or
   * failed: an application that handles a failed start and evaluates anyway sees the overrides
   * that were present at startup. The load never rejects this promise: a failed load is logged
   * and the client runs without overrides.
   */
  private _withOverridesLoaded(initialized: Promise<LDClient>): Promise<LDClient> {
    const overridesReady = this._overridesReady;
    if (!overridesReady) {
      return initialized;
    }
    // A rejection that arrives while the load is still in progress is handled here, so that it
    // is not reported as unhandled before the returned promise adopts it.
    initialized.catch(() => {});
    return overridesReady.then(() => initialized);
  }

  variation(
    key: string,
    context: LDContext,
    defaultValue: any,
    callback?: (err: any, res: any) => void,
  ): Promise<any> {
    return this._hookRunner
      .withEvaluationSeries(
        key,
        context,
        defaultValue,
        VARIATION_METHOD_NAME,
        () =>
          new Promise<LDEvaluationDetail>((resolve) => {
            this._evaluateIfPossible(
              key,
              context,
              defaultValue,
              this._eventFactoryDefault,
              (res) => {
                resolve(res.detail);
              },
            );
          }),
        this._featureStore.getInitMetaData?.()?.environmentId,
      )
      .then((detail) => {
        this._runCallback(VARIATION_METHOD_NAME, callback, detail.value);
        return detail.value;
      });
  }

  variationDetail(
    key: string,
    context: LDContext,
    defaultValue: any,
    callback?: (err: any, res: LDEvaluationDetail) => void,
  ): Promise<LDEvaluationDetail> {
    return this._hookRunner.withEvaluationSeries(
      key,
      context,
      defaultValue,
      VARIATION_METHOD_DETAIL_NAME,
      () =>
        new Promise<LDEvaluationDetail>((resolve) => {
          this._evaluateIfPossible(
            key,
            context,
            defaultValue,
            this._eventFactoryWithReasons,
            (res) => {
              resolve(res.detail);
              this._runCallback(VARIATION_METHOD_DETAIL_NAME, callback, res.detail);
            },
          );
        }),
      this._featureStore.getInitMetaData?.()?.environmentId,
    );
  }

  // An exception from the callback is logged, so it cannot reject the returned promise.
  private _runCallback(
    methodName: string,
    callback: ((err: any, res: any) => void) | undefined,
    value: any,
  ): void {
    try {
      callback?.(null, value);
    } catch (err) {
      this._logger?.error(`${methodName} callback threw: ${safeString(err)}`);
    }
  }

  private _typedEval<TResult>(
    key: string,
    context: LDContext,
    defaultValue: TResult,
    eventFactory: EventFactory,
    methodName: string,
    typeChecker: (value: unknown) => [boolean, string],
  ): Promise<LDEvaluationDetail> {
    return this._hookRunner.withEvaluationSeries(
      key,
      context,
      defaultValue,
      methodName,
      () =>
        new Promise<LDEvaluationDetailTyped<TResult>>((resolve) => {
          this._evaluateIfPossible(
            key,
            context,
            defaultValue,
            eventFactory,
            (res) => {
              const typedRes: LDEvaluationDetailTyped<TResult> = {
                value: res.detail.value as TResult,
                reason: res.detail.reason,
                variationIndex: res.detail.variationIndex,
              };
              resolve(typedRes);
            },
            typeChecker,
          );
        }),
      this._featureStore.getInitMetaData?.()?.environmentId,
    );
  }

  async boolVariation(key: string, context: LDContext, defaultValue: boolean): Promise<boolean> {
    return (
      await this._typedEval(
        key,
        context,
        defaultValue,
        this._eventFactoryDefault,
        BOOL_VARIATION_METHOD_NAME,
        (value) => [TypeValidators.Boolean.is(value), TypeValidators.Boolean.getType()],
      )
    ).value;
  }

  async numberVariation(key: string, context: LDContext, defaultValue: number): Promise<number> {
    return (
      await this._typedEval(
        key,
        context,
        defaultValue,
        this._eventFactoryDefault,
        NUMBER_VARIATION_METHOD_NAME,
        (value) => [TypeValidators.Number.is(value), TypeValidators.Number.getType()],
      )
    ).value;
  }

  async stringVariation(key: string, context: LDContext, defaultValue: string): Promise<string> {
    return (
      await this._typedEval(
        key,
        context,
        defaultValue,
        this._eventFactoryDefault,
        STRING_VARIATION_METHOD_NAME,
        (value) => [TypeValidators.String.is(value), TypeValidators.String.getType()],
      )
    ).value;
  }

  jsonVariation(key: string, context: LDContext, defaultValue: unknown): Promise<unknown> {
    return this._hookRunner
      .withEvaluationSeries(
        key,
        context,
        defaultValue,
        JSON_VARIATION_METHOD_NAME,
        () =>
          new Promise<LDEvaluationDetail>((resolve) => {
            this._evaluateIfPossible(
              key,
              context,
              defaultValue,
              this._eventFactoryDefault,
              (res) => {
                resolve(res.detail);
              },
            );
          }),
        this._featureStore.getInitMetaData?.()?.environmentId,
      )
      .then((detail) => detail.value);
  }

  boolVariationDetail(
    key: string,
    context: LDContext,
    defaultValue: boolean,
  ): Promise<LDEvaluationDetailTyped<boolean>> {
    return this._typedEval(
      key,
      context,
      defaultValue,
      this._eventFactoryWithReasons,
      BOOL_VARIATION_DETAIL_METHOD_NAME,
      (value) => [TypeValidators.Boolean.is(value), TypeValidators.Boolean.getType()],
    );
  }

  numberVariationDetail(
    key: string,
    context: LDContext,
    defaultValue: number,
  ): Promise<LDEvaluationDetailTyped<number>> {
    return this._typedEval(
      key,
      context,
      defaultValue,
      this._eventFactoryWithReasons,
      NUMBER_VARIATION_DETAIL_METHOD_NAME,
      (value) => [TypeValidators.Number.is(value), TypeValidators.Number.getType()],
    );
  }

  stringVariationDetail(
    key: string,
    context: LDContext,
    defaultValue: string,
  ): Promise<LDEvaluationDetailTyped<string>> {
    return this._typedEval(
      key,
      context,
      defaultValue,
      this._eventFactoryWithReasons,
      STRING_VARIATION_DETAIL_METHOD_NAME,
      (value) => [TypeValidators.String.is(value), TypeValidators.String.getType()],
    );
  }

  jsonVariationDetail(
    key: string,
    context: LDContext,
    defaultValue: unknown,
  ): Promise<LDEvaluationDetailTyped<unknown>> {
    return this._hookRunner.withEvaluationSeries(
      key,
      context,
      defaultValue,
      JSON_VARIATION_DETAIL_METHOD_NAME,
      () =>
        new Promise<LDEvaluationDetail>((resolve) => {
          this._evaluateIfPossible(
            key,
            context,
            defaultValue,
            this._eventFactoryWithReasons,
            (res) => {
              resolve(res.detail);
            },
          );
        }),
      this._featureStore.getInitMetaData?.()?.environmentId,
    );
  }

  private async _migrationVariationInternal(
    key: string,
    context: LDContext,
    defaultValue: LDMigrationStage,
  ): Promise<{ detail: LDEvaluationDetail; migration: LDMigrationVariation }> {
    const res = await new Promise<{ detail: LDEvaluationDetail; flag?: Flag }>((resolve) => {
      this._evaluateIfPossible(
        key,
        context,
        defaultValue,
        this._eventFactoryWithReasons,
        ({ detail }, flag) => {
          if (!IsMigrationStage(detail.value)) {
            const error = new Error(
              `Unrecognized MigrationState for "${key}"; returning default value.`,
            );
            this._onError(error);
            // The type mismatch replaces the reason. The evaluation read the same definitions, so
            // the new reason keeps the override-affected marking.
            const errorReason: LDEvaluationReason = {
              kind: 'ERROR',
              errorKind: ErrorKinds.WrongType,
            };
            const reason = detail.reason.overrideAffected
              ? markOverrideAffected(errorReason)
              : errorReason;
            resolve({
              detail: {
                value: defaultValue,
                reason,
              },
              flag,
            });
            return;
          }
          resolve({ detail, flag });
        },
      );
    });

    const { detail, flag } = res;
    const checkRatio = flag?.migration?.checkRatio;
    const samplingRatio = flag?.samplingRatio;

    return {
      detail,
      migration: {
        value: detail.value as LDMigrationStage,
        tracker: new MigrationOpTracker(
          key,
          context,
          defaultValue,
          detail.value,
          detail.reason,
          checkRatio,
          // Can be null for compatibility reasons.
          detail.variationIndex === null ? undefined : detail.variationIndex,
          flag?.version,
          samplingRatio,
          this._logger,
        ),
      },
    };
  }

  async migrationVariation(
    key: string,
    context: LDContext,
    defaultValue: LDMigrationStage,
  ): Promise<LDMigrationVariation> {
    const res = await this._hookRunner.withEvaluationSeriesExtraDetail(
      key,
      context,
      defaultValue,
      MIGRATION_VARIATION_METHOD_NAME,
      () => this._migrationVariationInternal(key, context, defaultValue),
      this._featureStore.getInitMetaData?.()?.environmentId,
    );

    return res.migration;
  }

  allFlagsState(
    context: LDContext,
    options?: LDFlagsStateOptions,
    callback?: (err: Error | null, res: LDFlagsState) => void,
  ): Promise<LDFlagsState> {
    const runCallback = (res: LDFlagsState) => {
      this._runCallback('allFlagsState', callback, res);
    };
    const logEvalError = (err: unknown) => {
      this._logger?.error(`Error while evaluating all flags: ${safeString(err)}`);
    };

    if (this._config.offline) {
      this._logger?.info('allFlagsState() called in offline mode. Returning empty state.');
      const allFlagState = emptyInvalidState();
      runCallback(allFlagState);
      return Promise.resolve(allFlagState);
    }

    const evalContext = Context.fromLDContext(context);
    if (!evalContext.valid) {
      this._logger?.info(`${evalContext.message ?? 'Invalid context.'}. Returning empty state.`);
      return Promise.resolve(emptyInvalidState());
    }

    return new Promise<LDFlagsState>((resolve) => {
      const evaluateAll = (valid: boolean, allFlags: LDFeatureStoreKindData) => {
        const builder = new FlagsStateBuilder(valid, !!options?.withReasons);
        const clientOnly = !!options?.clientSideOnly;
        const detailsOnlyIfTracked = !!options?.detailsOnlyForTrackedFlags;

        // The promise resolves before the callback runs, so an exception from the callback
        // cannot leave the promise pending.
        const finish = () => {
          const res = builder.build();
          resolve(res);
          runCallback(res);
        };

        // Runs one step of the check of a flag. An exception from the step is logged. The check
        // always completes, so the other flags continue and the state stays valid.
        const completeCheck = (iterCb: (res: boolean) => void, step: () => void) => {
          try {
            step();
          } catch (err) {
            logEvalError(err);
          } finally {
            iterCb(true);
          }
        };

        allAsync(
          Object.values(allFlags),
          (storeItem, iterCb) => {
            const flag = storeItem as Flag;
            // The flag is added to the state once, and its error is reported once. A later result
            // or an exception after delivery does not replace the first result.
            let added = false;
            let reported = false;
            const reportError = (message: string | undefined) => {
              if (reported) {
                return;
              }
              reported = true;
              try {
                this._onError(
                  new Error(
                    `Error for feature flag "${flag.key}" while evaluating all flags: ${message}`,
                  ),
                );
              } catch (err) {
                this._logger?.error(`allFlagsState error listener threw: ${safeString(err)}`);
              }
            };
            const addResult = (res: EvalResult) => {
              if (added) {
                return;
              }
              const requireExperimentData = isExperiment(flag, res.detail.reason);
              let trackEvents = flag.trackEvents || requireExperimentData;
              let trackReason = requireExperimentData;
              let { debugEventsUntilDate } = flag;
              if (res.overrideAffected) {
                // A consumer of this state sends individual events according to these fields. An
                // override-affected evaluation produces no individual events, so the state turns
                // them off for this flag. The flag, its value, and its reason stay.
                trackEvents = false;
                trackReason = false;
                debugEventsUntilDate = undefined;
              }
              builder.addFlag(
                flag,
                res.detail.value,
                res.detail.variationIndex ?? undefined,
                res.detail.reason,
                trackEvents,
                trackReason,
                debugEventsUntilDate,
                detailsOnlyIfTracked,
                res.prerequisites,
              );
              added = true;
              if (res.isError) {
                reportError(res.message);
              }
            };
            // When only client-side flags are requested, a store item whose client-side
            // availability cannot be read is logged and left out. It cannot stop the other flags,
            // and a server-side flag cannot enter a client-side state.
            try {
              if (clientOnly && !flag.clientSideAvailability?.usingEnvironmentId) {
                iterCb(true);
                return;
              }
            } catch (err) {
              logEvalError(err);
              iterCb(true);
              return;
            }
            // An exception that escapes the evaluation of one flag gives that flag an error result
            // when the flag has no result yet.
            try {
              this._evaluator.evaluateCb(flag, evalContext, (res) =>
                completeCheck(iterCb, () => addResult(res)),
              );
            } catch (err) {
              completeCheck(iterCb, () => {
                const message = errorMessage(err);
                if (added) {
                  reportError(message);
                } else {
                  addResult(EvalResult.forError(ErrorKinds.MalformedFlag, message));
                }
              });
            }
          },
          finish,
        );
      };
      // The read goes through the store read boundary, so it has override precedence and includes
      // flags that exist only in the override layer.
      const doEval = (valid: boolean) =>
        this._readStore.all(VersionedDataKinds.Features, (allFlags) =>
          evaluateAll(valid, allFlags),
        );

      if (this.initialized()) {
        doEval(true);
        return;
      }
      this._featureStore.initialized((storeInitialized) => {
        if (storeInitialized) {
          if (!this._allFlagsStateLastKnownValuesWarningLogged) {
            this._allFlagsStateLastKnownValuesWarningLogged = true;
            this._logger?.warn(
              'Called allFlagsState before client initialization; using last known' +
                ' values from data store. This message is logged once.',
            );
          }
          doEval(true);
          return;
        }
        // Neither the client nor the store is initialized, so no complete LaunchDarkly data
        // set is available. The state holds whatever flags the store has and is invalid.
        this._readStore.all(VersionedDataKinds.Features, (allFlags) => {
          // Overrides apply whether or not LaunchDarkly data is available, so the state is valid
          // when the override layer holds flags.
          const overrideFlags = this._overrideLayer?.all(VersionedDataKinds.Features);
          if (overrideFlags && Object.keys(overrideFlags).length > 0) {
            if (!this._allFlagsStateOverridesOnlyWarningLogged) {
              this._allFlagsStateOverridesOnlyWarningLogged = true;
              this._logger?.warn(
                'Called allFlagsState before client initialization; returning flags from the' +
                  ' override layer and the data store. This message is logged once.',
              );
            }
            evaluateAll(true, allFlags);
            return;
          }
          this._logger?.warn(
            'Called allFlagsState before client initialization. Data store not available; ' +
              'returning empty state',
          );
          evaluateAll(false, allFlags);
        });
      });
    });
  }

  secureModeHash(context: LDContext): string {
    const checkedContext = Context.fromLDContext(context);
    const key = checkedContext.valid ? checkedContext.canonicalKey : undefined;
    if (!this._platform.crypto.createHmac) {
      // This represents an error in platform implementation.
      throw new Error('Platform must implement createHmac');
    }
    const hmac = this._platform.crypto.createHmac('sha256', this._sdkKey);

    if (key === undefined) {
      throw new LDClientError('Could not generate secure mode hash for invalid context');
    }
    hmac.update(key);
    return hmac.digest('hex');
  }

  close(): void {
    // The sink stops accepting snapshots first, so a snapshot that the source supplies while or
    // after it closes neither changes the layer nor notifies the application.
    this._overrideSink?.close();
    try {
      this._overrideSource?.close();
    } catch (err) {
      // A source that fails to close does not stop the rest of the shutdown.
      this._logger?.error(`Unable to close the override source: ${err}`);
    }
    this._eventProcessor.close();
    this._updateProcessor?.close();
    this._dataSource?.stop();
    this._featureStore.close();
    this._bigSegmentsManager.close();
  }

  isOffline(): boolean {
    return this._config.offline;
  }

  track(key: string, context: LDContext, data?: any, metricValue?: number): void {
    const checkedContext = Context.fromLDContext(context);
    if (!checkedContext.valid) {
      this._logger?.warn(ClientMessages.MissingContextKeyNoEvent);
      return;
    }

    // 0 is valid, so do not truthy check the metric value
    if (metricValue !== undefined && !TypeValidators.Number.is(metricValue)) {
      this._logger?.warn(ClientMessages.invalidMetricValue(typeof metricValue));
    }

    this._eventProcessor.sendEvent(
      this._eventFactoryDefault.customEvent(key, checkedContext!, data, metricValue),
    );
  }

  trackMigration(event: LDMigrationOpEvent): void {
    const converted = MigrationOpEventToInputEvent(event);
    if (!converted) {
      return;
    }

    this._eventProcessor.sendEvent(converted);
  }

  identify(context: LDContext): void {
    const checkedContext = Context.fromLDContext(context);
    if (!checkedContext.valid) {
      this._logger?.warn(ClientMessages.MissingContextKeyNoEvent);
      return;
    }
    this._eventProcessor.sendEvent(this._eventFactoryDefault.identifyEvent(checkedContext!));
  }

  async flush(callback?: (err: Error | null, res: boolean) => void): Promise<void> {
    try {
      await this._eventProcessor.flush();
    } catch (err) {
      return callback?.(err as Error, false);
    }
    return callback?.(null, true);
  }

  addHook(hook: Hook): void {
    this._hookRunner.addHook(hook);
  }

  private _variationInternal(
    flagKey: string,
    context: LDContext,
    defaultValue: any,
    eventFactory: EventFactory,
    cb: (res: EvalResult, flag?: Flag) => void,
    typeChecker?: (value: any) => [boolean, string],
  ): void {
    if (this._config.offline) {
      this._logger?.info('Variation called in offline mode. Returning default value.');
      cb(EvalResult.forError(ErrorKinds.ClientNotReady, undefined, defaultValue));
      return;
    }
    const evalContext = Context.fromLDContext(context);
    if (!evalContext.valid) {
      this._onError(
        new LDClientError(
          `${evalContext.message ?? 'Context not valid;'} returning default value.`,
        ),
      );
      cb(EvalResult.forError(ErrorKinds.UserNotSpecified, undefined, defaultValue));
      return;
    }

    this._readStore.get(VersionedDataKinds.Features, flagKey, (item) => {
      const flag = item as Flag;
      if (!flag) {
        const error = new LDClientError(
          `Unknown feature flag "${flagKey}"; returning default value`,
        );
        this._onError(error);
        const result = EvalResult.forError(ErrorKinds.FlagNotFound, undefined, defaultValue);
        this._eventProcessor.sendEvent(
          this._eventFactoryDefault.unknownFlagEvent(flagKey, defaultValue, evalContext),
        );
        cb(result);
        return;
      }
      this._evaluator.evaluateCb(
        flag,
        evalContext,
        (evalRes) => {
          if (
            evalRes.detail.variationIndex === undefined ||
            evalRes.detail.variationIndex === null
          ) {
            this._logger?.debug('Result value is null in variation');
            evalRes.setDefault(defaultValue);
          }

          if (typeChecker) {
            const [matched, type] = typeChecker(evalRes.detail.value);
            if (!matched) {
              const errorRes = EvalResult.forError(
                ErrorKinds.WrongType,
                `Did not receive expected type (${type}) evaluating feature flag "${flagKey}"`,
                defaultValue,
              );
              if (evalRes.overrideAffected) {
                // The type mismatch replaces the reason. The evaluation read the same definitions,
                // so the new result keeps the override-affected marking.
                errorRes.detail.reason = markOverrideAffected(errorRes.detail.reason);
                errorRes.overrideAffected = true;
              }
              this._sendEvalEvent(errorRes, eventFactory, flag, evalContext, defaultValue);
              cb(errorRes, flag);
              return;
            }
          }

          this._sendEvalEvent(evalRes, eventFactory, flag, evalContext, defaultValue);
          cb(evalRes, flag);
        },
        eventFactory,
      );
    });
  }

  private _sendEvalEvent(
    evalRes: EvalResult,
    eventFactory: EventFactory,
    flag: Flag,
    evalContext: Context,
    defaultValue: any,
  ) {
    evalRes.events?.forEach((event) => {
      this._eventProcessor.sendEvent({ ...event });
    });
    // The marking is handed to the event processor as a scalar. Event generation does not read
    // the reason.
    this._eventProcessor.sendEvent(
      eventFactory.evalEventServer(
        flag,
        evalContext,
        evalRes.detail,
        defaultValue,
        undefined,
        evalRes.overrideAffected,
      ),
    );
  }

  private _evaluateIfPossible(
    flagKey: string,
    context: LDContext,
    defaultValue: any,
    eventFactory: EventFactory,
    cb: (res: EvalResult, flag?: Flag) => void,
    typeChecker?: (value: any) => [boolean, string],
  ): void {
    if (!this.initialized()) {
      if (this._overrideLayer?.get(VersionedDataKinds.Features, flagKey)) {
        // The override layer holds this flag, so it is served before the not-initialized
        // short-circuit and without asking the data store anything: with a persistent store the
        // initialization check below is I/O, and an override must not wait on it. A flag the
        // layer does not hold still gets the not-ready default when the store has no data.
        this._variationInternal(flagKey, context, defaultValue, eventFactory, cb, typeChecker);
        return;
      }
      this._featureStore.initialized((storeInitialized) => {
        if (storeInitialized) {
          if (!this._lastKnownValuesWarningLogged) {
            this._lastKnownValuesWarningLogged = true;
            this._logger?.warn(
              'Variation called before LaunchDarkly client initialization completed' +
                " (did you wait for the 'ready' event?) - using last known values from feature store." +
                ' This message is logged once.',
            );
          }
          this._variationInternal(flagKey, context, defaultValue, eventFactory, cb, typeChecker);
          return;
        }
        this._logger?.warn(
          'Variation called before LaunchDarkly client initialization completed (did you wait for the' +
            "'ready' event?) - using default value",
        );
        cb(EvalResult.forError(ErrorKinds.ClientNotReady, undefined, defaultValue));
      });
      return;
    }
    this._variationInternal(flagKey, context, defaultValue, eventFactory, cb, typeChecker);
  }

  /**
   * Starts the override source. The returned promise settles when the source's initial load has
   * completed, also when it failed, and never rejects. A failure never prevents the client from
   * operating: the layer stays as it was and the failure is logged. The load is part of starting
   * the client, so waitForInitialization awaits this promise; evaluation does not.
   */
  private _startOverrideSource(source: LDOverrideSource, sink: OverrideSink): Promise<void> {
    let started: Promise<void>;
    try {
      started = Promise.resolve(source.start(sink));
    } catch (err) {
      started = Promise.reject(err);
    }
    return started
      .catch((err) => {
        this._logger?.error(`Unable to start the override source: ${err}`);
      })
      .then(() => {
        this._overridesReady = undefined;
      });
  }

  private _reportErrorToListener(error: any) {
    try {
      this._onError(error);
    } catch (err) {
      this._logger?.error(`error listener error: ${safeString(err)}`);
    }
  }

  private _dataSourceErrorHandler(e: any) {
    const initialized = this.initialized();
    const error =
      !initialized && e.code === 401
        ? new Error('Authentication failed. Double check your SDK key.')
        : e;

    this._reportErrorToListener(error);
    try {
      this._onFailed(error);
    } catch (err) {
      this._logger?.error(`failed listener error: ${safeString(err)}`);
    }
    if (!this.initialized()) {
      this._initState = InitState.Failed;
      this._rejectionReason = error;
      this._initReject?.(error);
    }
  }

  private _initSuccess() {
    if (!this.initialized()) {
      this._initState = InitState.Initialized;
      this._initResolve?.(this);
      try {
        this._onReady();
      } catch (err) {
        this._logger?.error(`ready listener error: ${safeString(err)}`);
      }
    }
  }

  /**
   * Apply a timeout promise to a base promise. This is for use with waitForInitialization.
   * Currently it returns a LDClient. In the future it should return a status.
   *
   * The client isn't always the expected type of the consumer. It returns an LDClient interface
   * which is less capable than, for example, the node client interface.
   *
   * @param basePromise The promise to race against a timeout.
   * @param timeout The timeout in seconds.
   * @param logger A logger to log when the timeout expires.
   * @returns
   */
  private _clientWithTimeout(
    basePromise: Promise<LDClient>,
    timeout?: number,
    logger?: LDLogger,
  ): Promise<LDClient> {
    if (timeout) {
      const cancelableTimeout = cancelableTimedPromise(timeout, 'waitForInitialization');
      return Promise.race([
        basePromise.then(() => this),
        cancelableTimeout.promise.then(() => this),
      ])
        .catch((reason) => {
          if (reason instanceof LDTimeoutError) {
            logger?.error(reason.message);
          }
          throw reason;
        })
        .finally(() => cancelableTimeout.cancel());
    }
    return basePromise;
  }
}
