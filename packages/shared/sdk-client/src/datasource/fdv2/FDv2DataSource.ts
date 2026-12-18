import {
  internal,
  LDLogger,
  monotonicNow,
  type ChangeSetResult,
} from '@launchdarkly/js-sdk-common';

import { DataSourceStatusManager } from '../DataSourceStatusManager';

const {
  FALLBACK_TIMEOUT_MS,
  RECOVERY_TIMEOUT_MS,
  createAsyncQueue,
  createConditionTracker,
  createSourceManager,
} = internal;
type FDv2SourceResult = internal.FDv2SourceResult;
type StatusResult = internal.StatusResult;

const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * Callback invoked when the orchestrator produces a changeSet payload.
 */
export type DataCallback = (payload: internal.Payload) => void;

/**
 * Configuration for the {@link FDv2DataSource} orchestrator.
 */
export interface FDv2DataSourceConfig {
  /** Ordered list of initializer factories. */
  initializerFactories: internal.InitializerFactory[];

  /** Ordered list of synchronizer slots with state. */
  synchronizerSlots: internal.SynchronizerSlot[];

  /** Callback to deliver payloads to the consuming layer. */
  dataCallback: DataCallback;

  /** Status manager for reporting data source state transitions. */
  statusManager: DataSourceStatusManager;

  /**
   * Getter for the current selector (basis) string. The selector is managed
   * externally by the consuming layer; the orchestrator reads it via this
   * getter and passes it through to source factories.
   */
  selectorGetter: () => string | undefined;

  /** Optional logger. */
  logger?: LDLogger;

  /** Fallback condition timeout in ms (default 120s). */
  fallbackTimeoutMs?: number;

  /** Recovery condition timeout in ms (default 300s). */
  recoveryTimeoutMs?: number;
}

/**
 * The FDv2 data source orchestrator. Coordinates initializers and
 * synchronizers to provide a resilient flag data pipeline.
 */
export interface FDv2DataSource {
  /**
   * Start the orchestration loop. Returns a promise that resolves when
   * initialization is complete (first basis data received or all initializers
   * exhausted with data). The orchestration loop continues running in the
   * background after the promise resolves, driving synchronizers.
   */
  start(): Promise<void>;

  /** Close the orchestrator. Stops all active sources. */
  close(): void;
}

type SyncEvent =
  | { type: 'result'; result: FDv2SourceResult }
  | { type: 'tick' }
  | { type: 'error'; error: unknown };

/**
 * Creates an {@link FDv2DataSource} orchestrator.
 */
export function createFDv2DataSource(config: FDv2DataSourceConfig): FDv2DataSource {
  const {
    initializerFactories,
    synchronizerSlots,
    dataCallback,
    statusManager,
    selectorGetter,
    logger,
    fallbackTimeoutMs = FALLBACK_TIMEOUT_MS,
    recoveryTimeoutMs = RECOVERY_TIMEOUT_MS,
  } = config;

  let initialized = false;
  let closed = false;
  let dataReceived = false;
  let initResolve: (() => void) | undefined;
  let initReject: ((err: Error) => void) | undefined;

  // When every initializer is a cache initializer and there are no
  // synchronizers, the cache is the only possible data source. A cache miss
  // in that configuration must not fail initialization -- there is nowhere
  // else for data to come from, and reporting an error would be meaningless.
  const cacheOnlyDataSystem =
    initializerFactories.length > 0 &&
    initializerFactories.every((f) => f.isCache === true) &&
    synchronizerSlots.length === 0;

  // Pass each slot through with its configured availability, so an
  // initially-available FDv1 slot joins normal rotation.
  const sourceManager = createSourceManager(
    initializerFactories,
    synchronizerSlots.map((slot) => ({
      factory: slot.factory,
      isFDv1Fallback: slot.isFDv1Fallback,
      state: slot.state,
    })),
    selectorGetter,
    { logger },
  );

  function markInitialized() {
    if (!initialized) {
      initialized = true;
      initResolve?.();
      initResolve = undefined;
      initReject = undefined;
    }
  }

  function applyChangeSet(result: ChangeSetResult) {
    dataCallback(result.payload);
    statusManager.requestStateUpdate('VALID');
  }

  function reportStatusError(
    result: StatusResult,
    recoverable = result.state === 'interrupted' || result.state === 'shutdown',
  ) {
    if (result.errorInfo) {
      statusManager.reportError(
        result.errorInfo.kind,
        result.errorInfo.message,
        result.errorInfo.statusCode,
        recoverable,
      );
    }
  }

  function handleFdv1Fallback(result: FDv2SourceResult): boolean {
    if (sourceManager.isCurrentFDv1Fallback) {
      return false;
    }
    if (result.fdv1Fallback && sourceManager.hasFDv1Fallback) {
      sourceManager.fdv1Fallback();
      return true;
    }
    return false;
  }

  // The orchestration loops intentionally use await-in-loop for sequential
  // state machine processing, one result at a time.
  async function runInitializers(): Promise<void> {
    // Tracks whether any initializer reported interrupted/terminal_error.
    // Used below so the cache-only exhaustion branch does not overwrite
    // that error status with VALID.
    let errorReportedDuringInit = false;

    while (!closed) {
      const initializer = sourceManager.getNextInitializer();
      if (initializer === undefined) {
        break;
      }

      // eslint-disable-next-line no-await-in-loop
      const result = await initializer.run();
      if (closed) {
        return;
      }

      if (result.type === 'changeSet' && result.payload.type !== 'none') {
        applyChangeSet(result);

        // Data was received. Recorded before the fallback check below so that
        // a directive arriving alongside a payload still counts as
        // initialization data; the exhaustion branch marks initialization
        // complete in that case.
        dataReceived = true;
      } else if (result.type === 'status') {
        switch (result.state) {
          case 'interrupted':
          case 'terminal_error':
            logger?.warn(`Initializer failed: ${result.errorInfo?.message ?? 'unknown error'}`);
            reportStatusError(result);
            errorReportedDuringInit = true;
            break;
          case 'shutdown':
            if (result.errorInfo) {
              logger?.warn(`Initializer failed: ${result.errorInfo.message}`);
              reportStatusError(result);
              errorReportedDuringInit = true;
            }
            break;
          case 'goodbye':
            break;
          default:
            break;
        }
      }

      // Check for FDv1 fallback after all result handling, in one place. Any
      // result can carry the directive, including a changeSet with a 'none'
      // payload (an unchanged poll response), so the check must not be gated
      // on the result type or the payload type. No further initializers run
      // once the server has directed the SDK off FDv2; the FDv1 fallback
      // synchronizer takes over.
      if (handleFdv1Fallback(result)) {
        break;
      }

      if (result.type === 'status' && result.state === 'shutdown' && !result.errorInfo) {
        return;
      }

      if (result.type === 'changeSet' && result.payload.type !== 'none' && result.payload.state) {
        // Got basis data with a selector -- initialization is complete.
        markInitialized();
        return;
      }

      // Otherwise (data with no selector, e.g. cache; or a non-fatal status)
      // continue to the next initializer.
    }

    // close() between the last loop iteration and the exhaustion branch.
    // Exit without marking initialized or emitting a spurious VALID; the
    // start() promise will be rejected by the post-orchestration handler
    // with "closed before initialization completed."
    if (closed) {
      return;
    }

    // All initializers exhausted.
    if (cacheOnlyDataSystem) {
      // Cache-only data system with no synchronizer to produce a VALID
      // status on its own. On a cache miss with no errors, nothing else
      // has asserted VALID yet, so do it here. Skip the update if:
      //   - dataReceived (cache hit): applyChangeSet already asserted VALID.
      //   - errorReportedDuringInit: reportError set an error status that
      //     must not be silently overwritten.
      if (!dataReceived && !errorReportedDuringInit) {
        statusManager.requestStateUpdate('VALID');
      }
      markInitialized();
    } else if (dataReceived) {
      // At least one initializer delivered data. Do not overwrite any
      // error status that a subsequent failed initializer may have
      // reported -- the status will be driven by the synchronizers.
      markInitialized();
    }
  }

  async function runSynchronizers(): Promise<void> {
    let selectPreferred = false;
    while (!closed) {
      const synchronizer = selectPreferred
        ? sourceManager.selectPreferredSynchronizer()
        : sourceManager.getNextSynchronizer();
      selectPreferred = false;
      if (synchronizer === undefined) {
        if (!initialized) {
          initReject?.(new Error('All data sources exhausted without receiving data.'));
          initResolve = undefined;
          initReject = undefined;
        }
        return;
      }

      const conditions = createConditionTracker(monotonicNow(), {
        initFallbackTimeoutMs: false,
        fallbackTimeoutMs,
        recoveryTimeoutMs,
        recoveryRequiresValid: false,
      });
      const events = createAsyncQueue<SyncEvent>();
      let conditionTimer: ReturnType<typeof setTimeout> | undefined;
      let pendingNext: Promise<FDv2SourceResult> | undefined;
      let synchronizerRunning = true;

      const clearConditionTimer = () => {
        if (conditionTimer !== undefined) {
          clearTimeout(conditionTimer);
          conditionTimer = undefined;
        }
      };
      const armConditionTimer = () => {
        clearConditionTimer();
        const deadline = conditions.nextDeadlineMs(
          dataReceived,
          sourceManager.eligibleCount,
          sourceManager.hasMorePreferredEligible(),
        );
        if (deadline === undefined || !Number.isFinite(deadline)) {
          return;
        }
        const delay = Math.min(Math.max(deadline - monotonicNow(), 0), MAX_TIMER_DELAY_MS);
        if (!Number.isFinite(delay)) {
          return;
        }
        conditionTimer = setTimeout(() => {
          conditionTimer = undefined;
          events.put({ type: 'tick' });
        }, delay);
      };

      armConditionTimer();
      try {
        while (!closed && synchronizerRunning) {
          if (!pendingNext) {
            pendingNext = synchronizer.next();
            pendingNext.then(
              (result) => events.put({ type: 'result', result }),
              (error) => events.put({ type: 'error', error }),
            );
          }
          // eslint-disable-next-line no-await-in-loop
          const event = await events.take();
          if (closed) {
            return;
          }

          if (event.type === 'error') {
            throw event.error;
          }

          if (event.type === 'tick') {
            if (
              conditions.shouldRecover(monotonicNow(), sourceManager.hasMorePreferredEligible())
            ) {
              logger?.info('Recovery condition fired, resetting to primary synchronizer.');
              selectPreferred = true;
              synchronizerRunning = false;
            } else if (
              conditions.shouldFallback(monotonicNow(), dataReceived, sourceManager.eligibleCount)
            ) {
              logger?.warn('Fallback condition fired, moving to next synchronizer.');
              synchronizerRunning = false;
            }
            if (synchronizerRunning) {
              armConditionTimer();
            }
            continue;
          }

          pendingNext = undefined;
          const syncResult = event.result;
          conditions.inform(syncResult, monotonicNow());

          if (syncResult.type === 'changeSet') {
            applyChangeSet(syncResult);
            if (!initialized) {
              markInitialized();
            }
          } else if (syncResult.type === 'status') {
            switch (syncResult.state) {
              case 'interrupted':
                logger?.warn(
                  `Synchronizer interrupted: ${syncResult.errorInfo?.message ?? 'unknown error'}`,
                );
                reportStatusError(syncResult);
                break;
              case 'terminal_error':
                logger?.error(
                  `Synchronizer terminal error: ${syncResult.errorInfo?.message ?? 'unknown error'}`,
                );
                reportStatusError(syncResult);
                sourceManager.blockCurrentSynchronizer();
                synchronizerRunning = false;
                break;
              case 'valid':
                statusManager.requestStateUpdate('VALID');
                break;
              case 'shutdown':
                if (syncResult.errorInfo) {
                  logger?.error(
                    `Synchronizer stopped after failure: ${syncResult.errorInfo.message}`,
                  );
                  reportStatusError(syncResult, sourceManager.eligibleCount > 1);
                  if (syncResult.failureClass !== 'normal') {
                    sourceManager.blockCurrentSynchronizer();
                  }
                  synchronizerRunning = false;
                }
                break;
              case 'goodbye':
                break;
              default:
                break;
            }
          }

          const fallbackRequested = handleFdv1Fallback(syncResult);
          if (fallbackRequested) {
            synchronizerRunning = false;
          }
          if (
            syncResult.type === 'status' &&
            syncResult.state === 'shutdown' &&
            !syncResult.errorInfo &&
            !fallbackRequested
          ) {
            return;
          }
          if (synchronizerRunning) {
            armConditionTimer();
          }
        }
      } finally {
        clearConditionTimer();
      }
    }
  }

  async function runOrchestration(): Promise<void> {
    // No sources configured at all, so there is nothing to wait for.
    // Report valid immediately.
    if (initializerFactories.length === 0 && synchronizerSlots.length === 0) {
      statusManager.requestStateUpdate('VALID');
      markInitialized();
      return;
    }

    try {
      await runInitializers();
      if (!closed) {
        await runSynchronizers();
      }
    } catch (error) {
      sourceManager.close();
      throw error;
    }
  }

  return {
    start(): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        initResolve = resolve;
        initReject = reject;
        statusManager.requestStateUpdate('INITIALIZING');

        runOrchestration()
          .then(() => {
            // Orchestration completed without error. If the init promise was
            // never resolved (e.g., close() called during init, or all sources
            // exhausted without data and no synchronizers), resolve it now.
            // This prevents the start() promise from hanging forever.
            if (!initialized) {
              initReject?.(new Error('Data source closed before initialization completed.'));
              initResolve = undefined;
              initReject = undefined;
            }
          })
          .catch((err) => {
            if (!initialized) {
              initReject?.(err instanceof Error ? err : new Error(String(err)));
              initResolve = undefined;
              initReject = undefined;
            } else {
              logger?.error(`Orchestration error: ${err}`);
            }
          });
      });
    },

    close() {
      closed = true;
      sourceManager.close();
    },
  };
}
