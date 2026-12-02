import { internal, monotonicNow, subsystem } from '@launchdarkly/js-sdk-common';
import type {
  ConditionConfig,
  DataSourceStatusErrorInfo,
  FDv2SourceResult,
  Initializer,
  InitializerFactory,
  LDLogger,
  SourceManager,
  Synchronizer,
  SynchronizerFactory,
} from '@launchdarkly/js-sdk-common';

import type { DataCallbackContainer } from '../createPayloadListenerFDv2';

const {
  createAsyncQueue,
  createConditionTracker,
  createSourceManager,
  createSynchronizerSlot,
  errorInfoFromError,
  errorInfoFromInvalidData,
  hasPayloadData,
  interrupted,
  NO_FALLBACK,
} = internal;

/** A delay promise that settles as elapsed or cancelled. */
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
    cancel() {
      if (handle !== undefined) {
        clearTimeout(handle);
        handle = undefined;
      }
      resolvePromise?.('cancelled');
      resolvePromise = undefined;
    },
  };
}

export interface FDv2DataSourceConfig {
  initializerFactories: InitializerFactory[];
  synchronizerFactories: SynchronizerFactory[];
  fdv1FallbackSynchronizer?: SynchronizerFactory;
  logger?: LDLogger;
  onInitializersExhausted?: () => void;
  // Called when the orchestrator stops after a directed fallback with no FDv1
  // fallback to run. The client reports this error.
  onUnrecoverableError?: (error: Error) => void;
  // Called when a source reports a terminal or unexpected error. The
  // orchestrator still moves to the next source. The client reports this error
  // without treating initialization as failed.
  onSourceError?: (error: Error) => void;
  conditions?: ConditionConfig;
  now?: () => number;
  random?: () => number;
}

export interface FDv2DataSource extends subsystem.DataSource {
  readonly initializing: boolean;

  /**
   * Starts the orchestrator.
   *
   * `selectorGetter` returns the current payload selector (basis). The caller
   * owns this value. It must update the value synchronously inside the data
   * callback for every accepted payload, including a selector-less full
   * payload.
   */
  start(
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
    selectorGetter?: () => string | undefined,
  ): void;
}

type SyncEvent = { type: 'result'; result: FDv2SourceResult } | { type: 'tick' };

// A timer delay beyond 2 ** 31 - 1 milliseconds overflows Node's timer.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

// Normalizes an unknown rejection value without letting a hostile value throw.
function asError(error: unknown): Error {
  try {
    return error instanceof Error ? error : new Error(String(error));
  } catch {
    return new Error('Unknown error');
  }
}

// Formats an unknown error for a log message without letting a hostile value throw.
function errorMessage(error: unknown): string {
  try {
    return String(error);
  } catch {
    return 'Error: Unknown error';
  }
}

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
// is where legacy streaming errors carried it. The error kind and timestamp
// are preserved for legacy consumers.
function statusErrorFromInfo(errorInfo: DataSourceStatusErrorInfo): Error {
  const error = new Error(errorInfo.message);
  if (errorInfo.statusCode !== undefined) {
    (error as any).code = errorInfo.statusCode;
  }
  (error as any).kind = errorInfo.kind;
  (error as any).time = errorInfo.time;
  return error;
}

export function createFDv2DataSource(config: FDv2DataSourceConfig): FDv2DataSource {
  const now = config.now ?? monotonicNow;
  const logger = config.logger;
  let sourceManager: SourceManager | undefined;
  let running: Promise<void> | undefined;
  let currentDelay: CancelableDelay | undefined;
  let closed = false;
  let initializing = true;
  let dataReceived = false;
  let getSelector: () => string | undefined = () => undefined;
  let activeEvents: { put(event: SyncEvent): void } | undefined;
  let directedFallback = false;
  let directedFallbackError: DataSourceStatusErrorInfo | undefined;
  let lastReportedState: subsystem.DataSourceState | undefined;
  let lastReportedErrorMessage: string | undefined;
  let lastError: DataSourceStatusErrorInfo | undefined;
  let phase: 'initializer' | 'synchronizer' = 'initializer';

  function report(
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
    state: subsystem.DataSourceState,
    errorInfo?: DataSourceStatusErrorInfo,
  ): void {
    // Consumers see each distinct status/error pair once.
    const message = errorInfo?.message;
    if (state === lastReportedState && message === lastReportedErrorMessage) {
      return;
    }
    lastReportedState = state;
    lastReportedErrorMessage = message;
    if (errorInfo) {
      lastError = errorInfo;
    }
    statusCallback(state, errorInfo && statusErrorFromInfo(errorInfo));
  }

  function hasSelector(): boolean {
    return !!getSelector();
  }

  function isStopped(manager: SourceManager): boolean {
    return closed || sourceManager !== manager;
  }

  // A consumer error callback must not stop failover or initialization.
  function invokeErrorCallback(callback: ((error: Error) => void) | undefined, error: Error): void {
    if (!callback) {
      return;
    }
    try {
      callback(error);
    } catch (callbackError) {
      logger?.error(`Error in data source error callback: ${errorMessage(callbackError)}`);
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

  function parkCurrentSynchronizer(manager: SourceManager, name: string, cause: Error): void {
    const parkDelay = manager.parkCurrentSynchronizer();
    logger?.warn(
      `Synchronizer '${name}' is backing off for ${Math.round(parkDelay / 1000)}s ` +
        `after an unexpected error (${cause.message}); it will be retried.`,
    );
  }

  function unexpectedCause(result: FDv2SourceResult): Error {
    return new Error(
      result.type === 'status' && result.errorInfo
        ? result.errorInfo.message
        : 'Synchronizer closed without a shutdown request.',
    );
  }

  // Parking lifecycle reports (a construction failure and the all-parked
  // state) are deliberate events, not repeated results, so they are exempt
  // from the status sanitizer's duplicate suppression.
  function reportLifecycle(
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
    errorInfo: DataSourceStatusErrorInfo | undefined,
  ): void {
    lastReportedState = undefined;
    lastReportedErrorMessage = undefined;
    report(statusCallback, subsystem.DataSourceState.Interrupted, errorInfo);
  }

  function applyResult(
    result: FDv2SourceResult,
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
    manager: SourceManager,
  ): subsystem.DataSourceState | undefined {
    if (isStopped(manager)) {
      return undefined;
    }
    if (result.type === 'changeSet') {
      if (result.payload.type !== 'full' && !hasSelector()) {
        // A delta or up-to-date response is only valid against an existing basis.
        report(
          statusCallback,
          subsystem.DataSourceState.Interrupted,
          errorInfoFromInvalidData('Received a delta or up-to-date response without a basis.'),
        );
        return subsystem.DataSourceState.Interrupted;
      }
      dataCallback(result.payload.type === 'full' && !!result.payload.state, callbackData(result));
      // The consumer can stop or restart this source from the data callback.
      // A replaced run owns the status from that point on.
      if (isStopped(manager)) {
        return undefined;
      }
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
    if (
      result.state === 'interrupted' ||
      result.state === 'terminal_error' ||
      (result.state === 'shutdown' && result.errorInfo !== undefined)
    ) {
      report(statusCallback, subsystem.DataSourceState.Interrupted, result.errorInfo);
      return subsystem.DataSourceState.Interrupted;
    }
    // A goodbye is a server-initiated disconnect. The source reconnects (or,
    // for polling, repolls) on its own, so it is neither an error to report
    // nor a state change; the client orchestrator ignores it for the same
    // reason.
    return undefined;
  }

  async function runInitializers(
    manager: SourceManager,
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
  ): Promise<boolean> {
    phase = 'initializer';
    while (!isStopped(manager)) {
      let initializer: Initializer | undefined;
      try {
        initializer = manager.getNextInitializer();
      } catch (error) {
        if (isStopped(manager)) {
          return false;
        }
        logger?.error(
          `Error running initializer '${manager.currentName ?? 'unknown'}': ${errorMessage(error)}`,
        );
        invokeErrorCallback(config.onSourceError, asError(error));
        continue;
      }
      if (isStopped(manager)) {
        manager.closeActive();
        return false;
      }
      if (!initializer) {
        initializing = false;
        config.onInitializersExhausted?.();
        return false;
      }
      logger?.info(`Initializer '${manager.currentName}' is starting.`);
      let result: FDv2SourceResult;
      try {
        // eslint-disable-next-line no-await-in-loop
        result = await initializer.run();
      } catch (error) {
        if (isStopped(manager)) {
          return false;
        }
        logger?.error(`Error running initializer '${manager.currentName}': ${errorMessage(error)}`);
        invokeErrorCallback(config.onSourceError, asError(error));
        continue;
      }
      if (isStopped(manager)) {
        return false;
      }
      const nonFull = result.type === 'changeSet' && result.payload.type !== 'full';
      let failureInfo: DataSourceStatusErrorInfo | undefined;
      if (nonFull) {
        // An initializer must produce a full basis. Any other payload is a
        // failed fetch, so the next initializer runs unless a directive
        // requires the FDv1 fallback.
        failureInfo = errorInfoFromInvalidData('Initializer response was not a full basis.');
        logger?.warn(`Initializer '${manager.currentName}' failed: response was not a full basis.`);
        report(statusCallback, subsystem.DataSourceState.Interrupted, failureInfo);
        if (isStopped(manager)) {
          return false;
        }
      } else {
        applyResult(result, dataCallback, statusCallback, manager);
        if (isStopped(manager)) {
          return false;
        }
        failureInfo = result.type === 'status' ? result.errorInfo : undefined;
        if (
          result.type === 'status' &&
          (result.state === 'interrupted' ||
            result.state === 'terminal_error' ||
            (result.state === 'shutdown' && result.errorInfo !== undefined))
        ) {
          logger?.warn(
            `Initializer '${manager.currentName}' failed: ${result.errorInfo?.message ?? result.reason ?? 'unknown error'}`,
          );
        }
        if (
          result.type === 'status' &&
          result.errorInfo !== undefined &&
          (result.state === 'terminal_error' ||
            result.state === 'shutdown' ||
            result.failureClass === 'unexpected') &&
          (!result.fdv1Fallback || manager.hasFDv1Fallback)
        ) {
          invokeErrorCallback(config.onSourceError, statusErrorFromInfo(result.errorInfo));
          if (isStopped(manager)) {
            return false;
          }
        }
      }
      if (result.fdv1Fallback) {
        initializing = false;
        directedFallback = true;
        directedFallbackError = failureInfo;
        // Close the initializer before the manager updates the source slots.
        manager.closeActive();
        if (isStopped(manager)) {
          return true;
        }
        manager.fdv1Fallback();
        logger?.info('Falling back to FDv1 fallback synchronizer.');
        return true;
      }
      if (nonFull) {
        continue;
      }
      if (result.type === 'changeSet' && result.payload.state) {
        initializing = false;
        logger?.info(`Initialized via '${manager.currentName}'.`);
        return false;
      }
      if (result.type === 'status' && result.state === 'shutdown') {
        // A source that shuts itself down before producing a basis is a
        // failed initializer. Continue so the exhaustion path still clears
        // the initializing state and reports it.
        if (result.errorInfo === undefined) {
          logger?.warn(`Initializer '${manager.currentName}' shut down before producing a basis.`);
        }
        continue;
      }
    }
    return false;
  }

  function reportUnrecoverable(
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
    manager: SourceManager,
  ): void {
    report(statusCallback, subsystem.DataSourceState.Interrupted, directedFallbackError);
    if (isStopped(manager)) {
      return;
    }
    const error = directedFallbackError
      ? statusErrorFromInfo(directedFallbackError)
      : new Error(
          'The server directed FDv1 fallback and no FDv1 fallback synchronizer is configured.',
        );
    invokeErrorCallback(config.onUnrecoverableError, error);
  }

  async function runSynchronizers(
    manager: SourceManager,
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
  ): Promise<void> {
    phase = 'synchronizer';
    if (config.synchronizerFactories.length === 0 && !manager.hasFDv1Fallback) {
      if (directedFallback) {
        // The server directed the SDK off FDv2 and no FDv1 fallback is
        // configured. Halt with an interrupted status and preserve the
        // originating error context.
        reportUnrecoverable(statusCallback, manager);
        return;
      }
      if (config.initializerFactories.length === 0) {
        logger?.warn(
          'The data source will not connect to LaunchDarkly for feature flag data due to no initializers or synchronizers configured.',
        );
      }
      const error = new Error(
        'All initializers exhausted and there are no available synchronizers.',
      );
      // Consumers detect this condition by error name, so the name is a
      // public compatibility contract.
      error.name = 'ExhaustedDataSources';
      statusCallback(subsystem.DataSourceState.Closed, error);
      return;
    }

    let selectPreferred = false;
    while (!isStopped(manager)) {
      manager.unparkExpired();
      let synchronizer: Synchronizer | undefined;
      try {
        synchronizer = selectPreferred
          ? manager.selectPreferredSynchronizer()
          : manager.getNextSynchronizer();
      } catch (error) {
        if (isStopped(manager)) {
          return;
        }
        const cause = asError(error);
        const name = manager.currentName ?? 'unknown';
        logger?.error(`Error running synchronizer '${name}': ${errorMessage(error)}`);
        reportLifecycle(statusCallback, errorInfoFromError(cause));
        if (isStopped(manager)) {
          return;
        }
        invokeErrorCallback(config.onSourceError, cause);
        if (isStopped(manager)) {
          return;
        }
        parkCurrentSynchronizer(manager, name, cause);
        // Construction failures use the same park and failover path as result
        // failures.
        // eslint-disable-next-line no-await-in-loop
        if (!(await wait(manager.failoverDelay()))) {
          return;
        }
        selectPreferred = false;
        continue;
      }
      selectPreferred = false;
      if (!synchronizer) {
        if (directedFallback && !manager.hasFDv1Fallback) {
          // The server directed the SDK off FDv2 and no FDv1 fallback is
          // configured. Halt with an interrupted status and preserve the
          // originating error context.
          reportUnrecoverable(statusCallback, manager);
          return;
        }
        const earliestUnpark = manager.earliestUnpark();
        if (earliestUnpark === undefined) {
          const error = new Error('All data sources exhausted without receiving data.');
          // Consumers detect this condition by error name, so the name is a
          // public compatibility contract.
          error.name = 'ExhaustedDataSources';
          statusCallback(subsystem.DataSourceState.Closed, error);
          return;
        }
        reportLifecycle(statusCallback, lastError);
        const delayMs = Math.max(earliestUnpark - now(), 0);
        logger?.warn(
          `All synchronizers are backing off; the next attempt is in ${Math.round(delayMs / 1000)}s.`,
        );
        // The wait ends at the earliest unpark or immediately on stop.
        // eslint-disable-next-line no-await-in-loop
        if (!(await wait(delayMs))) {
          return;
        }
        selectPreferred = true;
        continue;
      }

      const name = manager.currentName ?? 'unknown';
      logger?.info(`Synchronizer '${name}' is starting.`);
      const conditions = createConditionTracker(now(), config.conditions);
      // Results, ticks, and failures flow through one queue. A pending next()
      // keeps its single subscription until it settles, so a tick arriving
      // first cannot drop or duplicate the read. The timer targets the next
      // active condition deadline instead of polling on a fixed cadence.
      const events = createAsyncQueue<SyncEvent>();
      activeEvents = events;
      let conditionTimer: ReturnType<typeof setTimeout> | undefined;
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
          manager.eligibleCount,
          manager.hasMorePreferredEligible(),
        );
        if (deadline === undefined) {
          return;
        }
        const delay = Math.min(Math.max(deadline - now(), 0), MAX_TIMER_DELAY_MS);
        conditionTimer = setTimeout(() => {
          conditionTimer = undefined;
          events.put({ type: 'tick' });
        }, delay);
      };
      armConditionTimer();
      let pendingNext: Promise<FDv2SourceResult> | undefined;
      let active = true;
      let parked = false;
      let lastReported: subsystem.DataSourceState | undefined;

      try {
        while (!isStopped(manager) && active) {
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
            // The read's single subscription; the return value is unused. A
            // rejection settles as an unexpected interruption so it parks the
            // source instead of escaping the loop.
            pendingNext.then(
              (result) => events.put({ type: 'result', result }),
              (error) =>
                events.put({
                  type: 'result',
                  result: interrupted(
                    errorInfoFromError(asError(error)),
                    NO_FALLBACK,
                    'unexpected',
                  ),
                }),
            );
          }
          // eslint-disable-next-line no-await-in-loop
          const event = await events.take();
          if (isStopped(manager)) {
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
            if (active) {
              armConditionTimer();
            }
            continue;
          }

          pendingNext = undefined;
          const { result } = event;
          // A retry reset ends the parking escalation before the failure that
          // follows it on the same read sequence is classified.
          if (result.retryReset) {
            manager.resetCurrentParkCount();
          }
          const missingBasis =
            result.type === 'changeSet' && result.payload.type !== 'full' && !hasSelector();
          const reported = applyResult(result, dataCallback, statusCallback, manager);
          if (isStopped(manager)) {
            break;
          }
          const failureInfo = missingBasis
            ? errorInfoFromInvalidData('Received a delta or up-to-date response without a basis.')
            : result.type === 'status'
              ? result.errorInfo
              : undefined;
          // A rejected basis-less result is not valid, so the tracker must see
          // an interruption to start its timer.
          conditions.inform(missingBasis ? interrupted() : result, now());
          if (reported !== undefined && reported !== lastReported) {
            logger?.info(
              `Synchronizer '${name}' reported status: ${subsystem.DataSourceState[reported]}.`,
            );
            lastReported = reported;
          }

          const unexpected =
            result.type === 'status' &&
            (result.state === 'terminal_error' ||
              result.state === 'shutdown' ||
              result.failureClass === 'unexpected');

          if (
            unexpected &&
            result.type === 'status' &&
            result.errorInfo &&
            (!result.fdv1Fallback || manager.hasFDv1Fallback)
          ) {
            invokeErrorCallback(config.onSourceError, statusErrorFromInfo(result.errorInfo));
            if (isStopped(manager)) {
              break;
            }
          }

          if (result.fdv1Fallback && !manager.isCurrentFDv1Fallback) {
            directedFallback = true;
            directedFallbackError = failureInfo;
            // Close the synchronizer before the manager updates the source
            // slots.
            manager.closeActive();
            if (isStopped(manager)) {
              break;
            }
            manager.fdv1Fallback();
            logger?.info('Falling back to FDv1 fallback synchronizer.');
            active = false;
          } else if (unexpected) {
            // An unexpected failure parks the source for a bounded, escalating
            // backoff instead of retiring it permanently.
            parkCurrentSynchronizer(manager, name, unexpectedCause(result));
            parked = true;
            active = false;
          }
          // Conditions are evaluated after results as well as on ticks, so a
          // source that reports frequently cannot starve the checks.
          if (active) {
            if (conditions.shouldRecover(now(), manager.hasMorePreferredEligible())) {
              logger?.info(`Recovery condition met, moving from synchronizer '${name}'.`);
              selectPreferred = true;
              active = false;
            } else if (conditions.shouldFallback(now(), dataReceived, manager.eligibleCount)) {
              logger?.info(`Fallback condition met, falling back from synchronizer '${name}'.`);
              active = false;
            }
            if (active) {
              armConditionTimer();
            }
          }
        }
      } finally {
        clearConditionTimer();
        if (activeEvents === events) {
          activeEvents = undefined;
        }
      }
      manager.closeActive();
      if (parked) {
        // Eligibility is evaluated again when this delay ends.
        // eslint-disable-next-line no-await-in-loop
        if (!(await wait(manager.failoverDelay()))) {
          return;
        }
      }
    }
  }

  async function run(
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
    selectorGetter: () => string | undefined,
  ): Promise<void> {
    getSelector = selectorGetter;
    const manager = createSourceManager(
      config.initializerFactories,
      [
        ...config.synchronizerFactories.map((factory) => createSynchronizerSlot(factory)),
        ...(config.fdv1FallbackSynchronizer
          ? [
              createSynchronizerSlot(config.fdv1FallbackSynchronizer, {
                isFDv1Fallback: true,
              }),
            ]
          : []),
      ],
      () => getSelector(),
      { now, random: config.random, logger },
    );
    sourceManager = manager;
    try {
      report(statusCallback, subsystem.DataSourceState.Initializing);
      await runInitializers(manager, dataCallback, statusCallback);
      if (!isStopped(manager)) {
        await runSynchronizers(manager, dataCallback, statusCallback);
      }
    } catch (error) {
      const cause = asError(error);
      logger?.error(
        `Orchestration error running ${phase} '${manager.currentName ?? 'unknown'}': ${errorMessage(error)}`,
      );
      if (!isStopped(manager)) {
        report(statusCallback, subsystem.DataSourceState.Closed, errorInfoFromError(cause));
      }
    } finally {
      manager.close();
    }
  }

  return {
    get initializing(): boolean {
      return initializing;
    },

    start(dataCallback, statusCallback, selectorGetter = () => undefined): Promise<void> {
      if (running && !closed) {
        return running;
      }
      closed = false;
      initializing = true;
      dataReceived = false;
      directedFallback = false;
      directedFallbackError = undefined;
      lastReportedState = undefined;
      lastReportedErrorMessage = undefined;
      lastError = undefined;
      // Publish the tracked promise before run() executes so a reentrant
      // start() from the initial status callback returns this same run.
      let resolveRun!: () => void;
      let rejectRun!: (error: unknown) => void;
      const tracked = new Promise<void>((resolve, reject) => {
        resolveRun = resolve;
        rejectRun = reject;
      });
      running = tracked;
      const currentRun = run(dataCallback, statusCallback, selectorGetter);
      currentRun.then(
        () => {
          if (running === tracked) {
            running = undefined;
          }
          resolveRun();
        },
        (error) => {
          if (running === tracked) {
            running = undefined;
          }
          rejectRun(error);
        },
      );
      return tracked;
    },

    stop(): void {
      if (closed) {
        return;
      }
      closed = true;
      // Wake the synchronizer loop so it can exit even when a pending read
      // never settles.
      activeEvents?.put({ type: 'tick' });
      currentDelay?.cancel();
      currentDelay = undefined;
      sourceManager?.close();
    },
  };
}
