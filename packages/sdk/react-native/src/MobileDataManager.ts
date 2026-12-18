import {
  BaseDataManager,
  Configuration,
  ConnectionMode,
  Context,
  DataSourcePaths,
  FlagManager,
  internal,
  LDEmitter,
  LDHeaders,
  LDIdentifyOptions,
  makeRequestor,
  Platform,
  readFlagsFromBootstrap,
} from '@launchdarkly/js-client-sdk-common';

import { ValidatedOptions } from './options';

const logTag = '[MobileDataManager]';

/**
 * The callbacks of the identify operation that waits for a network result.
 * The manager stores them while the operation is pending.
 */
interface PendingIdentify {
  resolve: () => void;
  reject: (err: Error) => void;
  // Connections opened during the cache load must not settle the identify.
  waitingForConnection: boolean;
}

export default class MobileDataManager extends BaseDataManager {
  // Not implemented yet.
  protected networkAvailable: boolean = true;
  protected connectionMode: ConnectionMode = 'streaming';
  private _pendingIdentify?: PendingIdentify;

  constructor(
    platform: Platform,
    flagManager: FlagManager,
    credential: string,
    config: Configuration,
    private readonly _rnConfig: ValidatedOptions,
    getPollingPaths: () => DataSourcePaths,
    getStreamingPaths: () => DataSourcePaths,
    baseHeaders: LDHeaders,
    emitter: LDEmitter,
    diagnosticsManager?: internal.DiagnosticsManager,
  ) {
    super(
      platform,
      flagManager,
      credential,
      config,
      getPollingPaths,
      getStreamingPaths,
      baseHeaders,
      emitter,
      diagnosticsManager,
    );
    this.connectionMode = _rnConfig.initialConnectionMode;
  }

  private _debugLog(message: any, ...args: any[]) {
    this.logger.debug(`${logTag} ${message}`, ...args);
  }

  override async identify(
    identifyResolve: () => void,
    identifyReject: (err: Error) => void,
    context: Context,
    identifyOptions?: LDIdentifyOptions,
  ): Promise<void> {
    if (this.closed) {
      this._debugLog('Identify called after data manager was closed.');
      return;
    }
    this.context = context;

    // The update processor holds the identify callbacks. A connection mode
    // change closes that processor. Store the callbacks here so a new
    // connection can settle this identify.
    // The wrappers clear the stored state when they run. A callback from a
    // processor of an older identify must not clear the state of a newer one.
    const pendingIdentify: PendingIdentify = {
      resolve: () => {
        if (this._pendingIdentify === pendingIdentify) {
          this._pendingIdentify = undefined;
        }
        identifyResolve();
      },
      reject: (err: Error) => {
        if (this._pendingIdentify === pendingIdentify) {
          this._pendingIdentify = undefined;
        }
        identifyReject(err);
      },
      waitingForConnection: false,
    };
    this._pendingIdentify = pendingIdentify;

    // When bootstrap is provided, resolve identify immediately then fall through to connect.
    // The bootstrap path already called resolve, so this prevents duplicate resolve calls.
    let resolvedFromBootstrap = false;
    // Any supplied value must reach the parser, so malformed values are logged.
    if (identifyOptions?.bootstrap !== undefined) {
      resolvedFromBootstrap = this._finishIdentifyFromBootstrap(
        context,
        identifyOptions,
        pendingIdentify.resolve,
      );
    }

    const offline = this.connectionMode === 'offline';
    // In offline mode we do not support waiting for results.
    const waitForNetworkResults = !!identifyOptions?.waitForNetworkResults && !offline;

    const loadedFromCache = await this.flagManager.loadCached(context);
    pendingIdentify.waitingForConnection = true;
    if (loadedFromCache && !waitForNetworkResults && !resolvedFromBootstrap) {
      this._debugLog('Identify completing with cached flags');
      pendingIdentify.resolve();
    }
    if (loadedFromCache && waitForNetworkResults) {
      this._debugLog(
        'Identify - Flags loaded from cache, but identify was requested with "waitForNetworkResults"',
      );
    }

    if (this.connectionMode === 'offline') {
      if (loadedFromCache) {
        this._debugLog('Offline identify - using cached flags.');
      } else {
        this._debugLog(
          'Offline identify - no cached flags, using defaults or already loaded flags.',
        );
        if (!resolvedFromBootstrap) {
          pendingIdentify.resolve();
        }
      }
    } else {
      // Context has been validated in LDClientImpl.identify
      this._setupConnection(context, pendingIdentify.resolve, pendingIdentify.reject);
    }
  }

  private _finishIdentifyFromBootstrap(
    context: Context,
    identifyOpts: LDIdentifyOptions,
    identifyResolve: () => void,
  ): boolean {
    let { bootstrapParsed } = identifyOpts;
    if (!bootstrapParsed) {
      try {
        bootstrapParsed = readFlagsFromBootstrap(this.logger, identifyOpts.bootstrap);
      } catch (error) {
        // A malformed payload must not reject the identify. The caller
        // continues as a normal identify.
        this.logger.error('Failed to read bootstrap data.', error);
        return false;
      }
    }
    this.flagManager.setBootstrap(context, bootstrapParsed);
    this._debugLog('Identify - Initialization completed from bootstrap');

    identifyResolve();
    return true;
  }

  private _setupConnection(
    context: Context,
    identifyResolve?: () => void,
    identifyReject?: (err: Error) => void,
  ) {
    const rawContext = Context.toLDContext(context)!;

    const plainContextString = JSON.stringify(Context.toLDContext(context));
    const requestor = makeRequestor(
      plainContextString,
      this.config.serviceEndpoints,
      this.getPollingPaths(),
      this.platform.requests,
      this.platform.encoding!,
      this.baseHeaders,
      [],
      this.config.withReasons,
      this.config.useReport,
    );

    this.updateProcessor?.close();
    switch (this.connectionMode) {
      case 'streaming':
        this.createStreamingProcessor(
          rawContext,
          context,
          requestor,
          identifyResolve,
          identifyReject,
        );
        break;
      case 'polling':
        this.createPollingProcessor(
          rawContext,
          context,
          requestor,
          identifyResolve,
          identifyReject,
        );
        break;
      default:
        break;
    }
    this.updateProcessor!.start();
  }

  setNetworkAvailability(available: boolean): void {
    this.networkAvailable = available;
  }

  async setConnectionMode(mode: ConnectionMode): Promise<void> {
    if (this.closed) {
      this._debugLog('setting connection mode after data manager was closed');
      return;
    }

    if (this.connectionMode === mode) {
      this._debugLog(`setConnectionMode ignored. Mode is already '${mode}'.`);
      return;
    }

    this.connectionMode = mode;
    this._debugLog(`setConnectionMode ${mode}.`);

    switch (mode) {
      case 'offline':
        this.updateProcessor?.close();
        break;
      case 'polling':
      case 'streaming':
        if (this.context) {
          // An identify may wait for a network result from this new
          // connection. Give its callbacks to the new update processor only
          // after its cache load completes.
          const pendingIdentify = this._pendingIdentify;
          this._setupConnection(
            this.context,
            pendingIdentify?.waitingForConnection ? pendingIdentify.resolve : undefined,
            pendingIdentify?.waitingForConnection ? pendingIdentify.reject : undefined,
          );
        }

        break;
      default:
        this.logger.warn(
          `Unknown ConnectionMode: ${mode}. Only 'offline', 'streaming', and 'polling' are supported.`,
        );
        break;
    }
  }

  getConnectionMode(): ConnectionMode {
    return this.connectionMode;
  }
}
