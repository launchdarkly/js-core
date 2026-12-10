import { internal, LDLogger } from '@launchdarkly/js-sdk-common';

import { DataSourceStatusManager } from '../DataSourceStatusManager';
import {
  ChangeSetResult,
  errorInfoFromError,
  errorInfoFromUnknown,
  FDv2SourceResult,
  interrupted,
  StatusResult,
} from './FDv2SourceResult';
import { Initializer } from './Initializer';
import { createSourceManager, InitializerFactory, SynchronizerSlot } from './SourceManager';
import { Synchronizer } from './Synchronizer';

/**
 * Callback invoked when the orchestrator produces a changeSet payload.
 */
export type DataCallback = (payload: internal.Payload) => void;

/**
 * Configuration for the {@link FDv2DataSource} orchestrator.
 */
export interface FDv2DataSourceConfig {
  /** Ordered list of initializer factories. */
  initializerFactories: InitializerFactory[];

  /** Ordered list of synchronizer slots with state. */
  synchronizerSlots: SynchronizerSlot[];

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

  /** Returns the current time in milliseconds. Defaults to `Date.now`. */
  now?: () => number;

  /** Returns a random number in `[0, 1)`. Defaults to `Math.random`. */
  random?: () => number;

  /** Overrides the jittered failover delay between synchronizer parks. */
  failoverDelayOverrideMs?: number;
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

const DEFAULT_FALLBACK_TIMEOUT_MS = 120000;
const DEFAULT_RECOVERY_TIMEOUT_MS = 300000;

type SynchronizerOutcome = 'advance' | 'parked' | 'recover' | 'stop';
type SyncEvent =
  | { type: 'result'; result: FDv2SourceResult }
  | { type: 'recovery'; source: Promise<void> };

interface CancelableDelay {
  readonly promise: Promise<'elapsed' | 'cancelled'>;
  cancel(): void;
}

function createCancelableDelay(delayMs: number): CancelableDelay {
  let handle: ReturnType<typeof setTimeout> | undefined;
  let resolvePromise: ((value: 'elapsed' | 'cancelled') => void) | undefined;
  const promise = new Promise<'elapsed' | 'cancelled'>((resolve) => {
    resolvePromise = resolve;
    handle = setTimeout(() => {
      handle = undefined;
      resolve('elapsed');
    }, delayMs);
  });
  return {
    promise,
    cancel(): void {
      if (handle !== undefined) {
        clearTimeout(handle);
        handle = undefined;
      }
      resolvePromise?.('cancelled');
      resolvePromise = undefined;
    },
  };
}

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
    fallbackTimeoutMs = DEFAULT_FALLBACK_TIMEOUT_MS,
    recoveryTimeoutMs = DEFAULT_RECOVERY_TIMEOUT_MS,
  } = config;

  const now = config.now ?? Date.now;
  const random = config.random ?? Math.random;
  let currentDelay: CancelableDelay | undefined;

  let initialized = false;
  let closed = false;
  const recoveryTimer = internal.createFDv2RecoveryTimer();
  let resolveClosed: (() => void) | undefined;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const closedEvent = closedPromise.then(() => 'closed' as const);
  let dataReceived = false;
  let initResolve: (() => void) | undefined;
  let initReject: ((err: Error) => void) | undefined;

  // When every initializer is a cache initializer and there are no
  // synchronizers, the cache is the only possible data source. A cache miss
  // must not fail initialization in that configuration; reporting an error
  // would be meaningless.
  const cacheOnlyDataSystem =
    initializerFactories.length > 0 &&
    initializerFactories.every((f) => f.isCache === true) &&
    synchronizerSlots.length === 0;

  const sourceManager = createSourceManager(
    initializerFactories,
    synchronizerSlots,
    selectorGetter,
    { now, random, logger },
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
      result.state === 'interrupted',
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

  function scheduleFdv2Recovery(result: FDv2SourceResult): void {
    const supplied = result.fdv1FallbackTtlMs;
    const ttlMs =
      supplied !== undefined && supplied > 0 && supplied <= internal.DEFAULT_FDV1_FALLBACK_TTL_MS
        ? supplied
        : internal.resolveFallbackTtlMs(undefined, random);
    recoveryTimer.schedule(ttlMs);
    logger?.info(`FDv2 retry scheduled in ${Math.round(ttlMs / 1000)}s.`);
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
    if (sourceManager.isCurrentSynchronizerFDv1Fallback) {
      return false;
    }
    if (sourceManager.hasFDv1Fallback()) {
      logger?.info('Falling back to FDv1 fallback synchronizer.');
    } else {
      statusManager.requestStateUpdate('INTERRUPTED');
    }
    sourceManager.fdv1Fallback();
    return true;
  }

  // The orchestration loops deliberately await in-loop; the state machine
  // processes one result at a time.
  async function runInitializers(): Promise<void> {
    // Tracks whether any initializer reported interrupted/terminal_error.
    // Used below so the cache-only exhaustion branch does not overwrite
    // that error status with VALID.
    let errorReportedDuringInit = false;

    while (!closed) {
      let initializer: Initializer | undefined;
      try {
        initializer = sourceManager.getNextInitializerAndSetActive();
      } catch (error) {
        logger?.error(
          `Error running initializer '${sourceManager.currentName ?? 'unknown'}': ${error}`,
        );
        continue;
      }
      if (initializer === undefined) {
        break;
      }

      logger?.info(`Initializer '${sourceManager.currentName ?? 'unknown'}' is starting.`);
      let result: FDv2SourceResult;
      try {
        // Initializers run serially in configuration order.
        // eslint-disable-next-line no-await-in-loop
        result = await initializer.run();
      } catch (error) {
        logger?.error(
          `Error running initializer '${sourceManager.currentName ?? 'unknown'}': ${error}`,
        );
        continue;
      }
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
            logger?.warn(
              `Initializer '${sourceManager.currentName ?? 'unknown'}' failed: ${result.errorInfo?.message ?? 'unknown error'}`,
            );
            reportStatusError(result);
            errorReportedDuringInit = true;
            break;
          case 'shutdown':
            return;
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

      if (result.type === 'changeSet' && result.payload.type !== 'none' && result.payload.state) {
        // Got basis data with a selector -- initialization is complete.
        logger?.info(`Initialized via '${sourceManager.currentName ?? 'unknown'}'.`);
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

  async function runSynchronizer(synchronizer: Synchronizer): Promise<SynchronizerOutcome> {
    const name = sourceManager.currentName ?? 'unknown';
    const wasFDv1 = sourceManager.isCurrentSynchronizerFDv1Fallback;
    let interruptedSince: number | undefined;
    let validSince: number | undefined;
    // Set when a heuristic deadline is reached but its transition cannot fire
    // (no eligible synchronizer to move to). The flag suppresses only the
    // wakeup for that deadline, never the condition check, so a later result
    // or unpark can still trigger the transition.
    let fallbackDeadlineHandled = false;
    let recoveryDeadlineHandled = false;
    let recoveryEventSource: Promise<void> | undefined;
    let pendingNext: Promise<FDv2SourceResult> | undefined;
    let active = true;
    let lastReported: 'VALID' | 'INTERRUPTED' | undefined;
    const eventQueue: SyncEvent[] = [];
    let eventNotify: (() => void) | undefined;

    const pushEvent = (event: SyncEvent): void => {
      eventQueue.push(event);
      const notify = eventNotify;
      eventNotify = undefined;
      notify?.();
    };
    const takeEvent = (): Promise<void> => {
      if (eventQueue.length > 0) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        eventNotify = () => resolve();
      });
    };
    const markValid = (): void => {
      interruptedSince = undefined;
      fallbackDeadlineHandled = false;
      if (validSince === undefined) {
        validSince = now();
        recoveryDeadlineHandled = false;
      }
    };
    const markInterrupted = (): void => {
      if (interruptedSince === undefined) {
        interruptedSince = now();
        fallbackDeadlineHandled = false;
      }
      validSince = undefined;
      recoveryDeadlineHandled = false;
    };
    const evaluateConditions = (): SynchronizerOutcome | undefined => {
      if (recoveryTimer.promise) {
        return undefined;
      }
      sourceManager.unparkExpired();
      if (validSince !== undefined && now() - validSince >= recoveryTimeoutMs) {
        if (sourceManager.hasMorePreferredEligible()) {
          logger?.info(`Recovery condition fired, moving from synchronizer '${name}'.`);
          return 'recover';
        }
        recoveryDeadlineHandled = true;
      }
      if (interruptedSince !== undefined && now() - interruptedSince >= fallbackTimeoutMs) {
        if (sourceManager.hasOtherEligibleSynchronizer()) {
          logger?.warn(`Fallback condition fired, moving from synchronizer '${name}'.`);
          return 'advance';
        }
        fallbackDeadlineHandled = true;
      }
      return undefined;
    };

    while (!closed && active) {
      if (!pendingNext) {
        try {
          pendingNext = synchronizer.next();
        } catch (error) {
          pendingNext = Promise.reject(error);
        }
        pendingNext.then(
          (result) => pushEvent({ type: 'result', result }),
          (error) => {
            const cause = error instanceof Error ? error : new Error(String(error));
            logger?.error(`Error running synchronizer '${name}': ${cause.message}`);
            pushEvent({
              type: 'result',
              result: interrupted(errorInfoFromError(cause), { fdv1Fallback: false }, 'unexpected'),
            });
          },
        );
      }

      sourceManager.unparkExpired();
      const recoverySource = recoveryTimer.promise;
      if (recoverySource !== recoveryEventSource) {
        recoveryEventSource = recoverySource;
        recoverySource?.then(() => {
          if (active && !closed) {
            pushEvent({ type: 'recovery', source: recoverySource });
          }
        });
      }
      // While a directed fallback recovery is pending, the heuristic
      // deadlines must not wake the loop. evaluateConditions suppresses their
      // transitions anyway, and an expired one would otherwise spin on
      // zero-delay timers.
      const heuristicDeadlines = [
        interruptedSince !== undefined && !fallbackDeadlineHandled
          ? interruptedSince + fallbackTimeoutMs
          : undefined,
        validSince !== undefined && !recoveryDeadlineHandled
          ? validSince + recoveryTimeoutMs
          : undefined,
      ];
      const deadlines = [
        ...(recoveryTimer.promise ? [] : heuristicDeadlines),
        sourceManager.earliestUnpark(),
      ].filter((value): value is number => value !== undefined);
      const wakeAt = deadlines.length > 0 ? Math.min(...deadlines) : undefined;
      const delay =
        wakeAt === undefined ? undefined : createCancelableDelay(Math.max(wakeAt - now(), 0));
      currentDelay = delay;
      const waiters: Promise<unknown>[] = [takeEvent()];
      if (delay) {
        waiters.push(delay.promise);
      }
      // Each deadline wait is new; the pending read has one subscription.
      // eslint-disable-next-line no-await-in-loop
      await Promise.race(waiters);
      delay?.cancel();
      if (currentDelay === delay) {
        currentDelay = undefined;
      }
      if (closed) {
        return 'stop';
      }

      while (!closed && active && eventQueue.length > 0) {
        const event = eventQueue.shift()!;
        if (event.type === 'recovery') {
          if (recoveryTimer.promise === event.source) {
            applyFdv2Recovery();
            active = false;
            return 'recover';
          }
          continue;
        }
        pendingNext = undefined;
        for (let index = eventQueue.length - 1; index >= 0; index -= 1) {
          if (eventQueue[index].type === 'result') {
            eventQueue.splice(index, 1);
          }
        }
        const { result } = event;
        if (result.retryReset) {
          sourceManager.resetCurrentParkCount();
        }

        let unexpected = false;
        let reported: 'VALID' | 'INTERRUPTED' | undefined;
        if (result.type === 'changeSet') {
          applyChangeSet(result);
          markValid();
          reported = 'VALID';
          markInitialized();
        } else {
          switch (result.state) {
            case 'valid':
              statusManager.requestStateUpdate('VALID');
              markValid();
              reported = 'VALID';
              break;
            case 'interrupted':
              logger?.warn(
                `Synchronizer interrupted: ${result.errorInfo?.message ?? 'unknown error'}`,
              );
              reportStatusError(result, true);
              markInterrupted();
              unexpected = result.failureClass === 'unexpected';
              reported = 'INTERRUPTED';
              break;
            case 'terminal_error':
              logger?.error(
                `Synchronizer terminal error: ${result.errorInfo?.message ?? 'unknown error'}`,
              );
              reportStatusError(result, true);
              unexpected = true;
              reported = 'INTERRUPTED';
              break;
            case 'shutdown': {
              const failure = interrupted(
                result.errorInfo ?? errorInfoFromUnknown('Synchronizer shut down unexpectedly'),
                { fdv1Fallback: false },
                'unexpected',
              );
              reportStatusError(failure, true);
              unexpected = true;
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

        if (unexpected) {
          parkCurrentSynchronizer(result);
        }
        const directed = result.fdv1Fallback && handleFdv1Fallback(result);
        if (unexpected) {
          active = false;
          return directed || wasFDv1 ? 'advance' : 'parked';
        }
        if (directed) {
          active = false;
          return 'advance';
        }
        const conditionOutcome = evaluateConditions();
        if (conditionOutcome) {
          active = false;
          return conditionOutcome;
        }
      }

      const conditionOutcome = evaluateConditions();
      if (conditionOutcome) {
        active = false;
        return conditionOutcome;
      }
    }
    return 'stop';
  }

  async function runSynchronizers(): Promise<void> {
    let selectPreferred = false;
    while (!closed) {
      const preferred = selectPreferred;
      selectPreferred = false;
      let synchronizer: Synchronizer | undefined;
      try {
        synchronizer = preferred
          ? sourceManager.selectPreferredSynchronizer()
          : sourceManager.getNextAvailableSynchronizerAndSetActive();
      } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error));
        const errorInfo = errorInfoFromError(cause);
        logger?.error(
          `Error running synchronizer '${sourceManager.currentName ?? 'unknown'}': ${cause.message}`,
        );
        statusManager.reportError(errorInfo.kind, errorInfo.message, errorInfo.statusCode, true);
        const failure = interrupted(errorInfo, { fdv1Fallback: false }, 'unexpected');
        parkCurrentSynchronizer(failure);
        if (!sourceManager.isCurrentSynchronizerFDv1Fallback) {
          // Construction failure follows the same failover path as a run failure.
          // eslint-disable-next-line no-await-in-loop
          if (!(await wait(config.failoverDelayOverrideMs ?? sourceManager.failoverDelay()))) {
            return;
          }
        }
        continue;
      }

      if (!synchronizer) {
        if (!initialized) {
          initReject?.(new Error('All data sources exhausted without receiving data.'));
          initResolve = undefined;
          initReject = undefined;
        }
        const earliestUnpark = sourceManager.earliestUnpark();
        const recoverySource = recoveryTimer.promise;
        if (earliestUnpark === undefined && recoverySource === undefined) {
          return;
        }

        statusManager.requestStateUpdate('INTERRUPTED');
        let unparkDelay: CancelableDelay | undefined;
        const waiters: Promise<'closed' | 'unpark' | 'recovery'>[] = [closedEvent];
        if (earliestUnpark !== undefined) {
          const delayMs = Math.max(earliestUnpark - now(), 0);
          logger?.warn(
            `All synchronizers are backing off; the next attempt is in ${Math.round(delayMs / 1000)}s.`,
          );
          unparkDelay = createCancelableDelay(delayMs);
          currentDelay = unparkDelay;
          waiters.push(unparkDelay.promise.then(() => 'unpark' as const));
        }
        if (recoverySource) {
          waiters.push(recoverySource.then(() => 'recovery' as const));
        }

        // eslint-disable-next-line no-await-in-loop
        const event = await Promise.race(waiters);
        unparkDelay?.cancel();
        if (currentDelay === unparkDelay) {
          currentDelay = undefined;
        }
        if (closed || event === 'closed') {
          return;
        }
        selectPreferred = true;
        if (event === 'recovery' && recoveryTimer.promise === recoverySource) {
          applyFdv2Recovery();
          if (synchronizerSlots.length === 0) {
            // eslint-disable-next-line no-await-in-loop
            await runInitializers();
          }
        }
        continue;
      }

      logger?.info(`Synchronizer '${sourceManager.currentName ?? 'unknown'}' is starting.`);
      // One active source produces one outcome before the next selection.
      // eslint-disable-next-line no-await-in-loop
      const outcome = await runSynchronizer(synchronizer);
      sourceManager.closeActive();
      if (outcome === 'stop') {
        return;
      }
      if (outcome === 'recover') {
        selectPreferred = true;
      }
      if (outcome === 'parked') {
        // Failover applies only after an ordinary FDv2 park.
        // eslint-disable-next-line no-await-in-loop
        if (!(await wait(config.failoverDelayOverrideMs ?? sourceManager.failoverDelay()))) {
          return;
        }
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
            // never settled (e.g., close() called during init, or all sources
            // exhausted without data and no synchronizers), reject it now so
            // the start() promise cannot hang forever.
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
      resolveClosed?.();
      resolveClosed = undefined;
      recoveryTimer.close();
      currentDelay?.cancel();
      currentDelay = undefined;
      sourceManager.close();
    },
  };
}
