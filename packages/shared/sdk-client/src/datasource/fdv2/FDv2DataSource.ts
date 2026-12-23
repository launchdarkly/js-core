import {
  internal,
  LDLogger,
  MAX_TIMER_DELAY_MS,
  monotonicNow,
  type ChangeSetResult,
  type FDv2SourceResult,
  type StatusResult,
} from '@launchdarkly/js-sdk-common';

import { DataSourceStatusManager } from '../DataSourceStatusManager';

const {
  DEFAULT_FDV1_FALLBACK_TTL_MS,
  FALLBACK_TIMEOUT_MS,
  NO_FALLBACK,
  RECOVERY_TIMEOUT_MS,
  createAsyncQueue,
  createCancelableDelay,
  createConditionTracker,
  createFDv2RecoveryTimer,
  createSourceManager,
  errorInfoFromError,
  errorInfoFromUnknown,
  interrupted,
  resolveFallbackTtlMs,
} = internal;

type Initializer = internal.Initializer;
type Synchronizer = internal.Synchronizer;

function errorMessage(error: unknown): string {
  try {
    if (error instanceof Error) {
      const message = error.message;
      return typeof message === 'string' ? message : 'Unknown error';
    }
    return String(error);
  } catch {
    return 'Unknown error';
  }
}

// Normalizes an unknown rejection value without letting a hostile value throw.
function asError(error: unknown): Error {
  const normalized = new Error(errorMessage(error));
  if (error instanceof Error) {
    try {
      Object.setPrototypeOf(normalized, Object.getPrototypeOf(error));
      Object.assign(normalized, error);
    } catch {
      return new Error('Unknown error');
    }
  }
  return normalized;
}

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

  /** Returns a random number in `[0, 1)`. Defaults to `Math.random`. */
  random?: () => number;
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
  | { type: 'recovery'; source?: Promise<void> };

type ParkedEvent = 'unpark' | 'recovery' | 'closed';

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

  const random = config.random ?? Math.random;
  let currentDelay: internal.CancelableDelay | undefined;

  let initialized = false;
  let closed = false;
  let dataReceived = false;
  let failedInitializerShutdown: StatusResult | undefined;
  let initResolve: (() => void) | undefined;
  let initReject: ((err: Error) => void) | undefined;

  const recoveryTimer = createFDv2RecoveryTimer();
  let resolveClosed: (() => void) | undefined;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let activeParkedWait: { put(event: ParkedEvent): void } | undefined;
  closedPromise.then(() => {
    activeParkedWait?.put('closed');
  });

  // When every initializer is a cache initializer and there are no
  // synchronizers, the cache is the only possible data source. A cache miss
  // in that configuration must not fail initialization -- there is nowhere
  // else for data to come from, and reporting an error would be meaningless.
  const cacheOnlyDataSystem =
    initializerFactories.length > 0 &&
    initializerFactories.every((f) => f.isCache === true) &&
    synchronizerSlots.length === 0;

  // The manager owns each slot's runtime state (availability and park
  // deadlines), so it works on the configured slots directly.
  const sourceManager = createSourceManager(
    initializerFactories,
    synchronizerSlots,
    selectorGetter,
    { now: monotonicNow, random, logger },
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
    recoverable = result.fdv1Fallback ||
      recoveryTimer.promise !== undefined ||
      result.state === 'interrupted' ||
      result.state === 'shutdown',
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

  async function wait(delayMs: number): Promise<boolean> {
    if (closed) {
      return false;
    }
    const delay = createCancelableDelay(delayMs);
    currentDelay = delay;
    const outcome = await delay.promise;
    if (currentDelay === delay) {
      currentDelay = undefined;
    }
    return outcome === 'elapsed' && !closed;
  }

  function unexpectedCause(result: FDv2SourceResult): Error {
    return new Error(
      result.type === 'status' && result.errorInfo
        ? result.errorInfo.message
        : 'Synchronizer closed without a shutdown request.',
    );
  }

  function parkCurrentSynchronizer(result: FDv2SourceResult): void {
    const name = sourceManager.currentName ?? 'unknown';
    const serverDirectedDelay = result.type === 'status' ? result.serverDirectedDelay : undefined;
    const delayMs = sourceManager.parkCurrentSynchronizer(serverDirectedDelay);
    logger?.warn(
      `Synchronizer '${name}' is backing off for ${Math.round(delayMs / 1000)}s ` +
        `after an unexpected error (${unexpectedCause(result).message}); it will be retried.`,
    );
  }

  function scheduleFdv2RecoveryTtl(resolvedTtlMs: number): void {
    recoveryTimer.schedule(resolvedTtlMs);
    logger?.info(`FDv2 retry scheduled in ${Math.round(resolvedTtlMs / 1000)}s.`);
  }

  function scheduleFdv2Recovery(result: FDv2SourceResult): void {
    const supplied = result.fdv1FallbackTtlMs;
    const resolvedTtlMs =
      supplied !== undefined && supplied > 0 && supplied <= DEFAULT_FDV1_FALLBACK_TTL_MS
        ? supplied
        : resolveFallbackTtlMs(undefined, random);
    scheduleFdv2RecoveryTtl(resolvedTtlMs);
  }

  function applyFdv2Recovery(): void {
    recoveryTimer.clear();
    logger?.info('Fallback TTL elapsed, restarting FDv2 data sources.');
    sourceManager.fdv2Recovery();
  }

  function handleFdv1Fallback(result: FDv2SourceResult): boolean {
    if (!result.fdv1Fallback) {
      return false;
    }
    scheduleFdv2Recovery(result);
    if (sourceManager.isCurrentFDv1Fallback) {
      return false;
    }
    if (sourceManager.hasFDv1Fallback) {
      logger?.info('Falling back to FDv1 fallback synchronizer.');
    } else {
      statusManager.requestStateUpdate('INTERRUPTED');
    }
    sourceManager.fdv1Fallback();
    return true;
  }

  // The orchestration loops intentionally use await-in-loop for sequential
  // state machine processing, one result at a time.
  async function runInitializers(): Promise<boolean> {
    // Tracks whether any initializer reported a failure (an interruption or a
    // failed shutdown). Used below so the cache-only exhaustion branch does
    // not overwrite that error status with VALID.
    let errorReportedDuringInit = false;
    let receivedBasis = false;
    let initializerRunIndex = -1;
    const isRecoveryConfirmation = (
      result: FDv2SourceResult,
    ): result is ChangeSetResult & { payload: { type: 'none' } } =>
      initialized &&
      selectorGetter() !== undefined &&
      result.type === 'changeSet' &&
      result.payload.type === 'none' &&
      !initializerFactories[initializerRunIndex]?.isCache;

    while (!closed) {
      initializerRunIndex += 1;
      let initializer: Initializer | undefined;
      const previousName = sourceManager.currentName;
      try {
        initializer = sourceManager.getNextInitializer();
      } catch (error) {
        logger?.error(
          `Error running initializer '${sourceManager.currentName ?? previousName ?? 'unknown'}': ${errorMessage(error)}`,
        );
        continue;
      }
      if (initializer === undefined) {
        break;
      }

      const name = sourceManager.currentName ?? 'unknown';
      logger?.info(`Initializer '${name}' is starting.`);
      let result: FDv2SourceResult;
      try {
        // Initializers run serially in configuration order.
        // eslint-disable-next-line no-await-in-loop
        result = await initializer.run();
      } catch (error) {
        logger?.error(`Error running initializer '${name}': ${errorMessage(error)}`);
        continue;
      }
      if (closed) {
        return false;
      }

      if (result.type === 'changeSet' && result.payload.type !== 'none') {
        logger?.info(`Initializer '${name}' succeeded.`);
        if (result.payload.state && !initializerFactories[initializerRunIndex]?.isCache) {
          receivedBasis = true;
        }
        applyChangeSet(result);

        // Data was received. Recorded before the fallback check below so that
        // a directive arriving alongside a payload still counts as
        // initialization data; the exhaustion branch marks initialization
        // complete in that case.
        dataReceived = true;
      } else if (result.type === 'status') {
        switch (result.state) {
          case 'interrupted':
            logger?.warn(
              `Initializer '${name}' failed: ${result.errorInfo?.message ?? 'unknown error'}`,
            );
            reportStatusError(result);
            errorReportedDuringInit = true;
            break;
          case 'shutdown':
            // A failed shutdown is a failed fetch; a graceful shutdown ends
            // the initializer chain after fallback handling.
            if (result.errorInfo) {
              logger?.warn(`Initializer '${name}' failed: ${result.errorInfo.message}`);
              reportStatusError(result);
              failedInitializerShutdown = result;
              errorReportedDuringInit = true;
            }
            break;
          case 'goodbye':
            logger?.warn(`Initializer '${name}' ended with goodbye.`);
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
        return false;
      }

      if (isRecoveryConfirmation(result)) {
        // A network initializer confirmed the retained basis. Report VALID
        // without changing flags; the none change set updates freshness.
        logger?.info(`Recovery confirmed via '${name}'.`);
        applyChangeSet(result);
        markInitialized();
        return true;
      }

      if (result.type === 'changeSet' && result.payload.type !== 'none' && result.payload.state) {
        // Got basis data with a selector -- initialization is complete.
        logger?.info(`Initialized via '${name}'.`);
        markInitialized();
        return true;
      }

      // Otherwise (data with no selector, e.g. cache; or a non-fatal status)
      // continue to the next initializer.
    }

    // close() between the last loop iteration and the exhaustion branch.
    // Exit without marking initialized or emitting a spurious VALID; the
    // start() promise will be rejected by the post-orchestration handler
    // with "closed before initialization completed."
    if (closed) {
      return false;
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
    return receivedBasis;
  }

  async function runSynchronizer(
    synchronizer: Synchronizer,
    onSelectPreferred: () => void,
  ): Promise<'stop' | 'continue'> {
    const name = sourceManager.currentName ?? 'unknown';
    const wasFDv1 = sourceManager.isCurrentFDv1Fallback;
    const conditions = createConditionTracker(monotonicNow(), {
      initFallbackTimeoutMs: false,
      fallbackTimeoutMs,
      recoveryTimeoutMs,
      recoveryRequiresValid: false,
    });
    // Results, ticks, and failures flow through one queue. A pending next()
    // keeps its single subscription until it settles, so a tick arriving
    // first cannot drop or duplicate the read. The timer targets the next
    // condition or unpark deadline instead of polling on a fixed cadence.
    const events = createAsyncQueue<SyncEvent>();
    let conditionTimer: ReturnType<typeof setTimeout> | undefined;
    const clearConditionTimer = () => {
      if (conditionTimer !== undefined) {
        clearTimeout(conditionTimer);
        conditionTimer = undefined;
      }
    };
    const armConditionTimer = () => {
      clearConditionTimer();
      const conditionDeadline = conditions.nextDeadlineMs(
        dataReceived,
        sourceManager.fallbackCandidateCount,
        sourceManager.hasMorePreferredEligible(),
      );
      const unparkDeadline = sourceManager.earliestUnpark();
      const deadline =
        conditionDeadline === undefined
          ? unparkDeadline
          : unparkDeadline === undefined
            ? conditionDeadline
            : Math.min(conditionDeadline, unparkDeadline);
      if (deadline === undefined) {
        return;
      }
      const delay = Math.min(Math.max(deadline - monotonicNow(), 0), MAX_TIMER_DELAY_MS);
      conditionTimer = setTimeout(() => {
        conditionTimer = undefined;
        events.put({ type: 'tick' });
      }, delay);
    };
    if (!recoveryTimer.promise) {
      armConditionTimer();
    }
    let pendingNext: Promise<FDv2SourceResult> | undefined;
    let recoveryEventSource: Promise<void> | undefined;
    let active = true;
    let failoverAfterPark = false;
    let lastReported: 'VALID' | 'INTERRUPTED' | undefined;

    // Subscribe to a scheduled recovery deadline once, by identity. A new
    // schedule call replaces the promise, so an identity change means a new
    // deadline to watch.
    const watchRecovery = (): void => {
      const recoverySource = recoveryTimer.promise;
      if (recoverySource !== recoveryEventSource) {
        recoveryEventSource = recoverySource;
        recoverySource?.then(() => {
          events.put({ type: 'recovery', source: recoverySource });
        });
      }
    };

    const evaluateConditions = (): void => {
      if (recoveryTimer.promise) {
        return;
      }
      if (conditions.shouldRecover(monotonicNow(), sourceManager.hasMorePreferredEligible())) {
        logger?.info(`Recovery condition fired, moving from synchronizer '${name}'.`);
        onSelectPreferred();
        active = false;
      } else if (
        conditions.shouldFallback(
          monotonicNow(),
          dataReceived,
          sourceManager.fallbackCandidateCount,
        )
      ) {
        logger?.info(`Fallback condition fired, moving from synchronizer '${name}'.`);
        active = false;
      }
    };

    try {
      while (!closed && active) {
        if (!pendingNext) {
          try {
            pendingNext = synchronizer.next();
          } catch (error) {
            // A synchronizer that throws while producing its next result
            // fails as that source alone, not as the whole data source. It
            // is routed through the same unexpected-result handling as a
            // rejection.
            pendingNext = Promise.reject(asError(error));
          }
          // The read's single subscription; a rejection settles as an
          // unexpected interruption so it parks the source instead of
          // escaping the loop.
          pendingNext.then(
            (result) => events.put({ type: 'result', result }),
            (error) => {
              const failure = asError(error);
              logger?.error(`Synchronizer '${name}' read failed: ${errorMessage(failure)}`);
              events.put({
                type: 'result',
                result: interrupted(errorInfoFromError(failure), NO_FALLBACK, 'unexpected'),
              });
            },
          );
        }

        watchRecovery();
        // eslint-disable-next-line no-await-in-loop
        const event = await events.take();
        if (closed) {
          break;
        }

        if (event.type === 'tick') {
          evaluateConditions();
          if (active && !recoveryTimer.promise) {
            armConditionTimer();
          }
          continue;
        }

        if (event.type === 'recovery') {
          // A recovery event from a timer that was since cleared or replaced
          // is stale; the replacement directive or deadline governs instead.
          if (event.source && recoveryTimer.promise === event.source) {
            applyFdv2Recovery();
            onSelectPreferred();
            active = false;
          }
          continue;
        }

        pendingNext = undefined;
        const { result } = event;
        const isShutdownResult = result.type === 'status' && result.state === 'shutdown';
        // A retry reset ends the parking escalation before the failure that
        // follows it on the same read sequence is classified.
        if (result.retryReset) {
          sourceManager.resetCurrentParkCount();
        }
        if (result.type === 'status' && result.serverDirectedDelay !== undefined) {
          sourceManager.setCurrentDirectedDelay(result.serverDirectedDelay);
        } else if (
          result.type === 'changeSet' ||
          (result.type === 'status' && result.state === 'valid')
        ) {
          sourceManager.clearCurrentDirectedDelay();
        }
        conditions.inform(result, monotonicNow());

        let unexpected = false;
        let reported: 'VALID' | 'INTERRUPTED' | undefined;

        if (result.type === 'changeSet') {
          try {
            applyChangeSet(result);
          } catch (error) {
            const failure = asError(error);
            logger?.error(`Error running synchronizer '${name}': ${errorMessage(failure)}`);
            throw failure;
          }
          if (!initialized) {
            markInitialized();
          }
          reported = 'VALID';
        } else {
          switch (result.state) {
            case 'valid':
              statusManager.requestStateUpdate('VALID');
              reported = 'VALID';
              break;
            case 'interrupted':
              logger?.warn(
                `Synchronizer interrupted: ${result.errorInfo?.message ?? 'unknown error'}`,
              );
              reportStatusError(result, true);
              unexpected = result.failureClass === 'unexpected';
              reported = 'INTERRUPTED';
              break;
            case 'shutdown': {
              const failure = result.errorInfo
                ? result
                : interrupted(
                    errorInfoFromUnknown('Synchronizer shut down unexpectedly'),
                    { fdv1Fallback: false },
                    'unexpected',
                  );
              logger?.error(
                `Synchronizer shut down: ${failure.errorInfo?.message ?? 'unknown error'}`,
              );
              reportStatusError(failure, true);
              unexpected = result.errorInfo ? result.failureClass === 'unexpected' : true;
              reported = 'INTERRUPTED';
              break;
            }
            case 'goodbye':
              break;
            default:
              break;
          }
        }

        if (reported && reported !== lastReported) {
          logger?.info(`Synchronizer '${name}' reported status: ${reported}.`);
          lastReported = reported;
        }

        if (result.fdv1Fallback) {
          // A directive is honored even when the result is also an unexpected
          // failure. The source parks for the failure, and the fallback
          // engages for the directive. A repeated directive on the FDv1
          // source only refreshes the recovery deadline.
          if (unexpected) {
            parkCurrentSynchronizer(result);
          }
          if (wasFDv1) {
            scheduleFdv2Recovery(result);
            if (unexpected || isShutdownResult) {
              // A normal shutdown result also waits before FDv1 is selected
              // again, so a sticky result cannot rebuild it at zero elapsed
              // time.
              active = false;
              failoverAfterPark = !unexpected;
            }
          } else {
            handleFdv1Fallback(result);
            active = false;
          }
        } else if (unexpected) {
          // An unexpected failure parks the source for a bounded, escalating
          // backoff instead of retiring it permanently.
          parkCurrentSynchronizer(result);
          failoverAfterPark = !wasFDv1;
          active = false;
        } else if (isShutdownResult) {
          // A normal shutdown result ends only this source instance. Wait one
          // bounded failover delay before selecting the next eligible source.
          active = false;
          failoverAfterPark = true;
        }

        // Conditions are evaluated after results as well as on ticks, so a
        // source that reports frequently cannot starve the checks.
        if (active) {
          evaluateConditions();
          if (active && !recoveryTimer.promise) {
            armConditionTimer();
          }
        }
      }
    } finally {
      clearConditionTimer();
    }

    if (closed) {
      return 'stop';
    }
    sourceManager.closeActive();
    if (failoverAfterPark) {
      // Directed fallback and FDv1 parking never start another source here.
      if (!(await wait(sourceManager.failoverDelay()))) {
        return 'stop';
      }
    }
    return 'continue';
  }

  async function runSynchronizers(): Promise<void> {
    let selectPreferred = false;
    while (!closed) {
      sourceManager.unparkExpired();
      const preferred = selectPreferred;
      selectPreferred = false;
      let synchronizer: Synchronizer | undefined;
      try {
        synchronizer = preferred
          ? sourceManager.selectPreferredSynchronizer()
          : sourceManager.getNextSynchronizer();
      } catch (error) {
        const normalizedError = asError(error);
        const name = sourceManager.currentName ?? 'unknown';
        logger?.error(`Error running synchronizer '${name}': ${errorMessage(normalizedError)}`);
        const errorInfo = errorInfoFromError(normalizedError);
        statusManager.reportError(errorInfo.kind, errorInfo.message, errorInfo.statusCode, true);
        const failure = interrupted(errorInfo, { fdv1Fallback: false }, 'unexpected');
        parkCurrentSynchronizer(failure);
        if (!sourceManager.isCurrentFDv1Fallback) {
          // Construction failures use the same park and failover path as result
          // failures.
          // eslint-disable-next-line no-await-in-loop
          if (!(await wait(sourceManager.failoverDelay()))) {
            return;
          }
        }
        continue;
      }

      if (!synchronizer) {
        if (
          preferred &&
          initializerFactories.length > 0 &&
          synchronizerSlots.every((slot) => slot.isFDv1Fallback)
        ) {
          // Directed recovery with no FDv2 synchronizer reruns initializers.
          // eslint-disable-next-line no-await-in-loop
          const recovered = await runInitializers();
          if (closed) {
            return;
          }
          if (!recovered && !recoveryTimer.promise) {
            if (sourceManager.hasFDv1Fallback) {
              logger?.info('Recovery produced no data; re-engaging FDv1 fallback synchronizer.');
              sourceManager.fdv1Fallback();
            }
            scheduleFdv2RecoveryTtl(resolveFallbackTtlMs(undefined, random));
          }
          continue;
        }
        const earliestUnpark = sourceManager.earliestUnpark();
        const recoverySource = recoveryTimer.promise;
        if (earliestUnpark === undefined && sourceManager.eligibleCount > 0) {
          // A backoff expired between selection and the deadline check.
          continue;
        }
        if (earliestUnpark === undefined && recoverySource === undefined) {
          if (!initialized) {
            if (failedInitializerShutdown) {
              // No source remains to recover.
              reportStatusError(failedInitializerShutdown, false);
            }
            initReject?.(new Error('All data sources exhausted without receiving data.'));
            initResolve = undefined;
            initReject = undefined;
          }
          return;
        }

        statusManager.requestStateUpdate('INTERRUPTED');
        if (earliestUnpark !== undefined) {
          const delayMs = Math.max(earliestUnpark - monotonicNow(), 0);
          logger?.warn(
            `All synchronizers are backing off; the next attempt is in ${Math.round(delayMs / 1000)}s.`,
          );
        }

        // The earliest unpark and the directed-fallback deadline wake the
        // same queue. A timer for the next deadline puts its event on the
        // queue, so the wait ends exactly at that deadline.
        const events = createAsyncQueue<ParkedEvent>();
        activeParkedWait = events;
        const deadlineTimer =
          earliestUnpark === undefined
            ? undefined
            : setTimeout(
                () => {
                  events.put('unpark');
                },
                Math.min(Math.max(earliestUnpark - monotonicNow(), 0), MAX_TIMER_DELAY_MS),
              );
        recoverySource?.then(() => {
          events.put('recovery');
        });

        try {
          while (!closed) {
            // eslint-disable-next-line no-await-in-loop
            const event = await events.take();
            if (closed || event === 'closed') {
              return;
            }
            if (event === 'recovery') {
              if (recoveryTimer.promise === recoverySource) {
                applyFdv2Recovery();
                selectPreferred = true;
                break;
              }
              continue;
            }
            selectPreferred = true;
            break;
          }
        } finally {
          if (activeParkedWait === events) {
            activeParkedWait = undefined;
          }
          if (deadlineTimer !== undefined) {
            clearTimeout(deadlineTimer);
          }
        }
        continue;
      }

      logger?.info(`Synchronizer '${sourceManager.currentName ?? 'unknown'}' is starting.`);
      // One active source produces one outcome before the next selection.
      // eslint-disable-next-line no-await-in-loop
      const outcome = await runSynchronizer(synchronizer, () => {
        selectPreferred = true;
      });
      if (outcome === 'stop') {
        return;
      }
    }
  }

  async function runOrchestration(): Promise<void> {
    // No sources configured at all, so there is nothing to wait for.
    // Report valid immediately.
    if (initializerFactories.length === 0 && synchronizerSlots.length === 0) {
      logger?.warn(
        'LaunchDarkly client will not connect to LaunchDarkly for feature flag data due to no initializers or synchronizers configured.',
      );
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
    } finally {
      recoveryTimer.close();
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
              initReject?.(asError(err));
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
      resolveClosed?.();
      resolveClosed = undefined;
      recoveryTimer.close();
      currentDelay?.cancel();
      currentDelay = undefined;
      sourceManager.close();
    },
  };
}
