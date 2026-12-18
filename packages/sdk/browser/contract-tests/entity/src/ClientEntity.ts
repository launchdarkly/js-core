import {
  createClient,
  InitializerEntry,
  LDClient,
  LDLogger,
  LDOptions,
  ModeDefinition,
  SynchronizerEntry,
} from '@launchdarkly/js-client-sdk';
import { fetchBrowserEventSource } from '@launchdarkly/js-client-sdk/fetch-eventsource';
import {
  CommandParams,
  CommandType,
  CreateInstanceParams,
  makeLogger,
  SDKConfigDataInitializer,
  SDKConfigDataSynchronizer,
  SDKConfigModeDefinition,
  SDKConfigParams,
  SDKConfigPollingParams,
  ClientSideTestHook as TestHook,
  ValueType,
} from '@launchdarkly/js-contract-test-utils/client';

export const badCommandError = new Error('unsupported command');
export const malformedCommand = new Error('command was malformed');

/**
 * True when the test page was opened with `?eventsource=fetch`. A dedicated CI run opens the
 * entity with this query parameter to run the full suite against the fetch-based EventSource.
 * Other runs use the SDK defaults.
 */
export function useFetchEventSource(): boolean {
  return new URLSearchParams(window.location.search).get('eventsource') === 'fetch';
}

function translateInitializer(init: SDKConfigDataInitializer): InitializerEntry | undefined {
  if (init.polling) {
    return {
      type: 'polling',
      ...(init.polling.pollIntervalMs !== undefined && {
        pollInterval: init.polling.pollIntervalMs / 1000,
      }),
      ...(init.polling.baseUri && {
        endpoints: { pollingBaseUri: init.polling.baseUri },
      }),
    };
  }
  return undefined;
}

function translateSynchronizer(sync: SDKConfigDataSynchronizer): SynchronizerEntry | undefined {
  if (sync.streaming) {
    return {
      type: 'streaming',
      ...(sync.streaming.initialRetryDelayMs !== undefined && {
        initialReconnectDelay: sync.streaming.initialRetryDelayMs / 1000,
      }),
      ...(sync.streaming.baseUri && {
        endpoints: { streamingBaseUri: sync.streaming.baseUri },
      }),
    };
  }
  if (sync.polling) {
    return {
      type: 'polling',
      ...(sync.polling.pollIntervalMs !== undefined && {
        pollInterval: sync.polling.pollIntervalMs / 1000,
      }),
      ...(sync.polling.baseUri && {
        endpoints: { pollingBaseUri: sync.polling.baseUri },
      }),
    };
  }
  return undefined;
}

function translateModeDefinition(
  modeDef: SDKConfigModeDefinition,
  fdv1Fallback?: SDKConfigPollingParams | null,
): ModeDefinition {
  const initializers: InitializerEntry[] = (modeDef.initializers ?? [])
    .map(translateInitializer)
    .filter((x): x is InitializerEntry => x !== undefined);

  const synchronizers: SynchronizerEntry[] = (modeDef.synchronizers ?? [])
    .map(translateSynchronizer)
    .filter((x): x is SynchronizerEntry => x !== undefined);

  if (fdv1Fallback) {
    return {
      initializers,
      synchronizers,
      fdv1Fallback: {
        ...(fdv1Fallback.pollIntervalMs != null && {
          pollInterval: fdv1Fallback.pollIntervalMs / 1000,
        }),
        ...(fdv1Fallback.baseUri && {
          endpoints: { pollingBaseUri: fdv1Fallback.baseUri },
        }),
      },
    };
  }

  return { initializers, synchronizers };
}

function makeSdkConfig(options: SDKConfigParams, tag: string) {
  if (!options.clientSide) {
    throw new Error('configuration did not include clientSide options');
  }

  const isSet = (x?: unknown) => x !== null && x !== undefined;
  const maybeTime = (seconds?: number) => (isSet(seconds) ? seconds / 1000 : undefined);

  const cf: LDOptions = {
    withReasons: options.clientSide.evaluationReasons,
    logger: makeLogger(`${tag}.sdk`),
    useReport: options.clientSide.useReport ?? undefined,
  };

  // In the fetch EventSource runs, every client uses the fetch-based EventSource. The v2
  // harness run proves REPORT streaming on the FDv1 path, and the v3 run proves the usePost
  // POST streaming variants on the FDv2 path.
  if (useFetchEventSource()) {
    cf.eventSource = fetchBrowserEventSource;
  }
  if (options.clientSide.usePost) {
    cf.usePost = true;
  }

  if (options.serviceEndpoints) {
    cf.streamUri = options.serviceEndpoints.streaming;
    cf.baseUri = options.serviceEndpoints.polling;
    cf.eventsUri = options.serviceEndpoints.events;
  }

  if (options.dataSystem?.payloadFilter) {
    cf.payloadFilterKey = options.dataSystem.payloadFilter;
  }

  if (options.dataSystem) {
    const dataSystem: any = {};

    // Helper to apply endpoint overrides from a mode definition to global URIs.
    const applyEndpointOverrides = (modeDef: SDKConfigModeDefinition) => {
      (modeDef.synchronizers ?? []).forEach((sync) => {
        if (sync.streaming?.baseUri) {
          cf.streamUri = sync.streaming.baseUri;
          cf.streamInitialReconnectDelay = maybeTime(sync.streaming.initialRetryDelayMs);
        }
        if (sync.polling?.baseUri) {
          cf.baseUri = sync.polling.baseUri;
        }
      });
      (modeDef.initializers ?? []).forEach((init) => {
        if (init.polling?.baseUri) {
          cf.baseUri = init.polling.baseUri;
        }
      });
    };

    if (options.dataSystem.connectionModeConfig) {
      const connMode = options.dataSystem.connectionModeConfig;
      dataSystem.automaticModeSwitching = connMode.initialConnectionMode
        ? { type: 'manual', initialConnectionMode: connMode.initialConnectionMode }
        : false;

      if (connMode.customConnectionModes) {
        const modes = Object.values(connMode.customConnectionModes);
        if (
          connMode.initialConnectionMode === 'polling' &&
          connMode.customConnectionModes.polling?.synchronizers?.some((sync) => sync.polling) &&
          !modes.some((mode) => mode.synchronizers?.some((sync) => sync.streaming))
        ) {
          cf.streaming = false;
        }

        const { fdv1Fallback } = options.dataSystem;
        const connectionModes: Record<string, any> = {};
        Object.entries(connMode.customConnectionModes).forEach(([modeName, modeDef]) => {
          connectionModes[modeName] = translateModeDefinition(modeDef, fdv1Fallback);
          applyEndpointOverrides(modeDef);
        });
        dataSystem.connectionModes = connectionModes;
      }
    } else if (options.dataSystem.initializers || options.dataSystem.synchronizers) {
      // Top-level initializers/synchronizers (no connection modes). Wrap them
      // into a single 'streaming' connection mode for the browser SDK.
      const modeDef: SDKConfigModeDefinition = {
        initializers: options.dataSystem.initializers,
        synchronizers: options.dataSystem.synchronizers,
      };
      dataSystem.automaticModeSwitching = {
        type: 'manual',
        initialConnectionMode: 'streaming',
      };
      dataSystem.connectionModes = {
        streaming: translateModeDefinition(modeDef, options.dataSystem.fdv1Fallback),
      };
      applyEndpointOverrides(modeDef);
    }

    (cf as any).dataSystem = dataSystem;
  } else {
    if (options.polling) {
      if (options.polling.baseUri) {
        cf.baseUri = options.polling.baseUri;
      }
    }

    if (options.streaming) {
      if (options.streaming.baseUri) {
        cf.streamUri = options.streaming.baseUri;
      }
      cf.streaming = true;
      cf.streamInitialReconnectDelay = maybeTime(options.streaming.initialRetryDelayMs);
    }
  }

  if (options.events) {
    if (options.events.baseUri) {
      cf.eventsUri = options.events.baseUri;
    }
    cf.allAttributesPrivate = options.events.allAttributesPrivate;
    cf.capacity = options.events.capacity;
    cf.diagnosticOptOut = !options.events.enableDiagnostics;
    cf.flushInterval = maybeTime(options.events.flushIntervalMs);
    cf.privateAttributes = options.events.globalPrivateAttributes;
    cf.enableEventCompression = options.events.enableGzip;
  } else {
    cf.sendEvents = false;
  }

  if (options.tags) {
    cf.applicationInfo = {
      id: options.tags.applicationId,
      version: options.tags.applicationVersion,
    };
  }

  if (options.hooks) {
    cf.hooks = TestHook.forClient(options.hooks.hooks);
  }

  // The harness sends an empty string for a wrapper name or version it did not set.
  if (options.wrapper?.name) {
    cf.wrapperName = options.wrapper.name;
  }
  if (options.wrapper?.version) {
    cf.wrapperVersion = options.wrapper.version;
  }

  cf.fetchGoals = false;

  return cf;
}

function makeDefaultInitialContext() {
  return { kind: 'user', key: 'key-not-specified' };
}

export class ClientEntity {
  private readonly _listeners = new Map<string, (context: unknown, flagKeys: string[]) => void>();

  constructor(
    private readonly _client: LDClient,
    private readonly _logger: LDLogger,
  ) {}

  close() {
    this._listeners.forEach((listener) => this._client.off('change', listener));
    this._listeners.clear();
    this._client.close();
    this._logger.info('Test ended');
  }

  async doCommand(params: CommandParams) {
    this._logger.info(`Received command: ${params.command}`);
    switch (params.command) {
      case CommandType.EvaluateFlag: {
        const evaluationParams = params.evaluate;
        if (!evaluationParams) {
          throw malformedCommand;
        }
        if (evaluationParams.detail) {
          switch (evaluationParams.valueType) {
            case ValueType.Bool:
              return this._client.boolVariationDetail(
                evaluationParams.flagKey,
                evaluationParams.defaultValue as boolean,
              );
            case ValueType.Int: // Intentional fallthrough.
            case ValueType.Double:
              return this._client.numberVariationDetail(
                evaluationParams.flagKey,
                evaluationParams.defaultValue as number,
              );
            case ValueType.String:
              return this._client.stringVariationDetail(
                evaluationParams.flagKey,
                evaluationParams.defaultValue as string,
              );
            default:
              return this._client.variationDetail(
                evaluationParams.flagKey,
                evaluationParams.defaultValue,
              );
          }
        }
        switch (evaluationParams.valueType) {
          case ValueType.Bool:
            return {
              value: this._client.boolVariation(
                evaluationParams.flagKey,
                evaluationParams.defaultValue as boolean,
              ),
            };
          case ValueType.Int: // Intentional fallthrough.
          case ValueType.Double:
            return {
              value: this._client.numberVariation(
                evaluationParams.flagKey,
                evaluationParams.defaultValue as number,
              ),
            };
          case ValueType.String:
            return {
              value: this._client.stringVariation(
                evaluationParams.flagKey,
                evaluationParams.defaultValue as string,
              ),
            };
          default:
            return {
              value: this._client.variation(
                evaluationParams.flagKey,
                evaluationParams.defaultValue,
              ),
            };
        }
      }

      case CommandType.EvaluateAllFlags:
        return { state: this._client.allFlags() };

      case CommandType.IdentifyEvent: {
        const identifyParams = params.identifyEvent;
        if (!identifyParams) {
          throw malformedCommand;
        }
        await this._client.identify(identifyParams.user || identifyParams.context);
        return undefined;
      }

      case CommandType.CustomEvent: {
        const customEventParams = params.customEvent;
        if (!customEventParams) {
          throw malformedCommand;
        }
        this._client.track(
          customEventParams.eventKey,
          customEventParams.data,
          customEventParams.metricValue,
        );
        return undefined;
      }

      case CommandType.FlushEvents:
        this._client.flush();
        return undefined;

      case CommandType.RegisterFlagChangeListener: {
        const registration = params.registerFlagChangeListener;
        if (!registration) {
          throw malformedCommand;
        }
        const { listenerId, callbackUri } = registration;
        const previous = this._listeners.get(listenerId);
        if (previous) {
          this._client.off('change', previous);
        }
        const listener = (_context: unknown, flagKeys: string[]) => {
          flagKeys.forEach((flagKey) => {
            fetch(callbackUri, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ listenerId, flagKey }),
            }).catch(() => {});
          });
        };
        this._listeners.set(listenerId, listener);
        this._client.on('change', listener);
        return undefined;
      }

      case CommandType.UnregisterListener: {
        const unregistration = params.unregisterListener;
        if (!unregistration) {
          throw malformedCommand;
        }
        const { listenerId } = unregistration;
        const listener = this._listeners.get(listenerId);
        if (listener) {
          this._client.off('change', listener);
          this._listeners.delete(listenerId);
        }
        return undefined;
      }

      default:
        throw badCommandError;
    }
  }
}

export async function newSdkClientEntity(options: CreateInstanceParams) {
  const logger = makeLogger(options.tag);

  logger.info(`Creating client with configuration: ${JSON.stringify(options.configuration)}`);

  const timeout =
    options.configuration.startWaitTimeMs !== null &&
    options.configuration.startWaitTimeMs !== undefined
      ? options.configuration.startWaitTimeMs
      : 5000;
  const sdkConfig = makeSdkConfig(options.configuration, options.tag);
  const initialContext =
    options.configuration.clientSide?.initialUser ||
    options.configuration.clientSide?.initialContext ||
    makeDefaultInitialContext();
  const client = createClient(
    options.configuration.credential || 'unknown-env-id',
    initialContext,
    sdkConfig,
  );
  const bootstrap = options.configuration.clientSide?.bootstrap;
  const hash = options.configuration.clientSide?.hash;
  const { status } = await client.start({
    timeout: timeout / 1000,
    ...(bootstrap != null && { bootstrap }),
    ...(hash != null && { identifyOptions: { hash } }),
  });
  const failed = status !== 'complete';
  if (failed && !options.configuration.initCanFail) {
    client.close();
    throw new Error('client initialization failed');
  }

  return new ClientEntity(client, logger);
}
