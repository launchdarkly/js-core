import { internal, subsystem } from '@launchdarkly/js-sdk-common';
import type { LDLogger } from '@launchdarkly/js-sdk-common';

import type { DataCallbackContainer } from '../createPayloadListenerFDv2';
import {
  CONDITION_CHECK_INTERVAL_MS,
  createCancelableDelay,
  createConditionTracker,
} from './Conditions';
import type { CancelableDelay, ConditionConfig } from './Conditions';
import { createSourceManager } from './SourceManager';
import type { SourceManager } from './SourceManager';
const { errorInfoFromError, hasPayloadData } = internal;

type FDv2SourceResult = internal.FDv2SourceResult;
type DataSourceStatusErrorInfo = internal.DataSourceStatusErrorInfo;
type Initializer = internal.Initializer;
type InitializerFactory = internal.InitializerFactory;
type Synchronizer = internal.Synchronizer;
type SynchronizerFactory = internal.SynchronizerFactory;

export interface FDv2DataSourceConfig {
  initializerFactories: InitializerFactory[];
  synchronizerFactories: SynchronizerFactory[];
  fdv1FallbackSynchronizer?: SynchronizerFactory;
  logger?: LDLogger;
  onInitializersExhausted?: () => void;
  conditions?: ConditionConfig;
  now?: () => number;
}

export interface FDv2DataSource extends subsystem.DataSource {
  readonly initializing: boolean;
}

type SyncEvent = { type: 'result'; result: FDv2SourceResult } | { type: 'tick' };

function callbackData(result: internal.ChangeSetResult): DataCallbackContainer {
  return {
    initMetadata: result.initMetadata,
    payload: result.payload,
    ...(result.fdv1Fallback && {
      fallbackToFDv1: true,
      fdv1FallbackTtlMs: result.fdv1FallbackTtlMs,
    }),
  };
}

// The status callback surface is Error-based, so structured error info is
// converted back at the boundary. The status code is carried on `code`, which
// is where legacy streaming errors carried it.
function statusErrorFromInfo(errorInfo: DataSourceStatusErrorInfo): Error {
  const error = new Error(errorInfo.message);
  if (errorInfo.statusCode !== undefined) {
    (error as any).code = errorInfo.statusCode;
  }
  return error;
}

export function createFDv2DataSource(config: FDv2DataSourceConfig): FDv2DataSource {
  const now = config.now ?? Date.now;
  const logger = config.logger;
  let sourceManager: SourceManager | undefined;
  let running: Promise<void> | undefined;
  let currentDelay: CancelableDelay | undefined;
  let closed = false;
  let initializing = true;
  let dataReceived = false;

  function report(
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
    state: subsystem.DataSourceState,
    errorInfo?: DataSourceStatusErrorInfo,
  ): void {
    statusCallback(state, errorInfo && statusErrorFromInfo(errorInfo));
  }

  function applyResult(
    result: FDv2SourceResult,
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
  ): subsystem.DataSourceState | undefined {
    if (result.type === 'changeSet') {
      dataCallback(result.payload.type === 'full' && !!result.payload.state, callbackData(result));
      if (hasPayloadData(result)) {
        dataReceived = true;
      }
      report(statusCallback, subsystem.DataSourceState.Valid);
      return subsystem.DataSourceState.Valid;
    }
    if (result.state === 'valid') {
      report(statusCallback, subsystem.DataSourceState.Valid);
      return subsystem.DataSourceState.Valid;
    }
    if (result.state === 'interrupted' || result.state === 'terminal_error') {
      report(statusCallback, subsystem.DataSourceState.Interrupted, result.errorInfo);
      return subsystem.DataSourceState.Interrupted;
    }
    return undefined;
  }

  async function runInitializers(
    manager: SourceManager,
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
  ): Promise<boolean> {
    while (!closed) {
      let initializer: Initializer | undefined;
      try {
        initializer = manager.getNextInitializer();
      } catch (error) {
        logger?.error(`Error running initializer '${manager.currentName ?? 'unknown'}': ${error}`);
        continue;
      }
      if (!initializer) {
        initializing = false;
        config.onInitializersExhausted?.();
        return false;
      }
      logger?.info(`Initializer '${manager.currentName}' is starting.`);
      let result: FDv2SourceResult;
      try {
        // Initializers run serially in configuration order.
        // eslint-disable-next-line no-await-in-loop
        result = await initializer.run();
      } catch (error) {
        logger?.error(`Error running initializer '${manager.currentName}': ${error}`);
        continue;
      }
      if (closed) {
        return false;
      }
      applyResult(result, dataCallback, statusCallback);
      if (
        result.type === 'status' &&
        (result.state === 'interrupted' || result.state === 'terminal_error')
      ) {
        logger?.warn(
          `Initializer '${manager.currentName}' failed: ${result.errorInfo?.message ?? result.reason ?? 'unknown error'}`,
        );
      }
      if (result.fdv1Fallback) {
        initializing = false;
        manager.fdv1Fallback();
        logger?.info('Falling back to FDv1 fallback synchronizer.');
        return true;
      }
      if (result.type === 'changeSet' && result.payload.state) {
        initializing = false;
        logger?.info(`Initialized via '${manager.currentName}'.`);
        return false;
      }
      if (result.type === 'status' && result.state === 'shutdown') {
        return false;
      }
    }
    return false;
  }

  async function runSynchronizers(
    manager: SourceManager,
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
  ): Promise<void> {
    if (config.synchronizerFactories.length === 0 && !manager.hasFDv1Fallback) {
      if (config.initializerFactories.length === 0) {
        logger?.warn(
          'The data source will not connect to LaunchDarkly for feature flag data due to no initializers or synchronizers configured.',
        );
      }
      const error = new Error(
        'CompositeDataSource has exhausted all configured initializers and synchronizers.',
      );
      // Consumers detect this condition by error name, so the name is kept
      // from the previous orchestrator.
      error.name = 'ExhaustedDataSources';
      statusCallback(subsystem.DataSourceState.Closed, error);
      return;
    }

    let selectPreferred = false;
    while (!closed) {
      let synchronizer: Synchronizer | undefined;
      try {
        synchronizer = selectPreferred
          ? manager.selectPreferredSynchronizer()
          : manager.getNextSynchronizer();
      } catch (error) {
        logger?.error(`Error running synchronizer '${manager.currentName}': ${error}`);
        manager.blockCurrentSynchronizer();
        selectPreferred = false;
        continue;
      }
      selectPreferred = false;
      if (!synchronizer) {
        const error = new Error('All data sources exhausted without receiving data.');
        // Consumers detect this condition by error name, so the name is kept
        // from the previous orchestrator.
        error.name = 'ExhaustedDataSources';
        statusCallback(subsystem.DataSourceState.Closed, error);
        return;
      }

      const name = manager.currentName ?? 'unknown';
      logger?.info(`Synchronizer '${name}' is starting.`);
      const conditions = createConditionTracker(now(), config.conditions);
      let pendingNext: Promise<FDv2SourceResult> | undefined;
      let active = true;
      let lastReported: subsystem.DataSourceState | undefined;

      while (!closed && active) {
        pendingNext ??= synchronizer.next();
        const tick = createCancelableDelay(CONDITION_CHECK_INTERVAL_MS);
        currentDelay = tick;
        const resultPromise = pendingNext.then((result): SyncEvent => ({ type: 'result', result }));
        const tickPromise = tick.promise.then((): SyncEvent => ({ type: 'tick' }));
        // One pending read stays alive across condition ticks.
        // eslint-disable-next-line no-await-in-loop
        const event = await Promise.race([resultPromise, tickPromise]);
        tick.cancel();
        if (currentDelay === tick) {
          currentDelay = undefined;
        }
        if (closed) {
          break;
        }

        if (event.type === 'tick') {
          if (conditions.shouldRecover(now(), manager.hasMorePreferredEligible())) {
            logger?.info(`Recovery condition met, moving from synchronizer '${name}'.`);
            selectPreferred = true;
            active = false;
          } else if (conditions.shouldFallback(now(), dataReceived, manager.eligibleCount)) {
            logger?.info(`Fallback condition met, falling back from synchronizer '${name}'.`);
            active = false;
          }
          continue;
        }

        pendingNext = undefined;
        const { result } = event;
        conditions.inform(result, now());
        const reported = applyResult(result, dataCallback, statusCallback);
        if (reported !== undefined && reported !== lastReported) {
          logger?.info(
            `Synchronizer '${name}' reported status: ${subsystem.DataSourceState[reported]}.`,
          );
          lastReported = reported;
        }

        if (result.fdv1Fallback) {
          manager.fdv1Fallback();
          logger?.info('Falling back to FDv1 fallback synchronizer.');
          active = false;
        } else if (result.type === 'status' && result.state === 'terminal_error') {
          manager.blockCurrentSynchronizer();
          active = false;
        } else if (result.type === 'status' && result.state === 'shutdown') {
          manager.blockCurrentSynchronizer();
          active = false;
        }
      }
      manager.closeActive();
    }
  }

  async function run(
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
    selectorGetter: () => string | undefined,
  ): Promise<void> {
    const manager = createSourceManager(
      config.initializerFactories,
      config.synchronizerFactories,
      config.fdv1FallbackSynchronizer,
      selectorGetter,
    );
    sourceManager = manager;
    report(statusCallback, subsystem.DataSourceState.Initializing);
    try {
      await runInitializers(manager, dataCallback, statusCallback);
      if (!closed) {
        await runSynchronizers(manager, dataCallback, statusCallback);
      }
    } catch (error) {
      const cause = error instanceof Error ? error : new Error(String(error));
      logger?.error(
        `Orchestration error running synchronizer '${manager.currentName ?? 'unknown'}': ${cause}`,
      );
      report(statusCallback, subsystem.DataSourceState.Closed, errorInfoFromError(cause));
    } finally {
      manager.close();
    }
  }

  return {
    get initializing(): boolean {
      return initializing;
    },

    start(dataCallback, statusCallback, selectorGetter = () => undefined): Promise<void> {
      if (running) {
        return running;
      }
      closed = false;
      running = run(dataCallback, statusCallback, selectorGetter);
      return running;
    },

    stop(): void {
      if (closed) {
        return;
      }
      closed = true;
      currentDelay?.cancel();
      currentDelay = undefined;
      sourceManager?.close();
    },
  };
}
