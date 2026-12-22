import { internal, MAX_TIMER_DELAY_MS, monotonicNow, subsystem } from '@launchdarkly/js-sdk-common';
import type {
  ConditionConfig,
  DataSourceStatusErrorInfo,
  FDv2SourceResult,
  Initializer,
  InitializerFactory,
  LDLogger,
  SourceManager,
  StatusResult,
  Synchronizer,
  SynchronizerFactory,
} from '@launchdarkly/js-sdk-common';

import type { DataCallbackContainer } from '../createPayloadListenerFDv2';

const {
  createAsyncQueue,
  createCancelableDelay,
  createConditionTracker,
  createFDv2RecoveryTimer,
  createSourceManager,
  createSynchronizerSlot,
  errorInfoFromError,
  errorInfoFromInvalidData,
  hasPayloadData,
  interrupted,
  NO_FALLBACK,
} = internal;

export interface FDv2DataSourceConfig {
  initializerFactories: InitializerFactory[];
  synchronizerFactories: SynchronizerFactory[];
  fdv1FallbackSynchronizer?: SynchronizerFactory;
  logger?: LDLogger;
  onInitializerPhaseComplete?: () => void;
  // Called when a source reports a terminal or unexpected error. The
  // orchestrator still moves to the next source. The client logs this error
  // without treating initialization as failed.
  onSourceError?: (error: Error) => void;
  // Called when the server directs FDv1 fallback but no FDv1 fallback is
  // configured. The source stays interrupted until recovery runs. The client
  // reports this error without treating initialization as failed.
  onFdv1FallbackError?: (error: Error) => void;
  conditions?: ConditionConfig;
  now?: () => number;
  random?: () => number;
}

export interface FDv2DataSource extends subsystem.DataSource {
  readonly inInitializerPhase: boolean;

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

type SyncEvent =
  | { type: 'result'; result: FDv2SourceResult }
  | { type: 'tick' }
  | { type: 'unpark' }
  | { type: 'recovery'; source?: Promise<void> };

// A timer delay beyond 2 ** 31 - 1 milliseconds overflows Node's timer.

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
    ...(result.acknowledge !== undefined && { acknowledge: result.acknowledge }),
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

function isInitializerFailure(status: StatusResult | undefined): status is StatusResult {
  return (
    status !== undefined &&
    (status.state === 'interrupted' ||
      (status.state === 'shutdown' && status.errorInfo !== undefined))
  );
}

export function createFDv2DataSource(config: FDv2DataSourceConfig): FDv2DataSource {
  const now = config.now ?? monotonicNow;
  const logger = config.logger;
  let recoveryTimer = createFDv2RecoveryTimer();
  let sourceManager: SourceManager | undefined;
  let running: Promise<void> | undefined;
  let currentDelay: internal.CancelableDelay | undefined;
  let closed = false;
  let inInitializerPhase = true;
  let dataReceived = false;
  let getSelector: () => string | undefined = () => undefined;
  let activeEvents: { put(event: SyncEvent): void } | undefined;
  let lastReportedState: subsystem.DataSourceState | undefined;
  let lastReportedErrorMessage: string | undefined;
  let lastError: DataSourceStatusErrorInfo | undefined;
  let phase: 'initializer' | 'synchronizer' = 'initializer';
  let recoveryDeadline: number | undefined;
  // Park counts persist across stop/start so a replacement run escalates from
  // the counts its predecessors accumulated.
  const parkCounts = new Map<internal.SynchronizerFactory, number>();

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

  function scheduleFdv2Recovery(result: FDv2SourceResult): void {
    const supplied = result.fdv1FallbackTtlMs;
    const ttlMs =
      supplied !== undefined && supplied > 0 && supplied <= internal.DEFAULT_FDV1_FALLBACK_TTL_MS
        ? supplied
        : internal.resolveFallbackTtlMs(undefined, config.random);
    // The applying layer owns the recovery-time floor. A short server TTL must
    // not restart FDv2 before the configured recovery timeout. An invalid
    // timeout takes the same default the condition tracker uses.
    const rawRecoveryTimeoutMs = config.conditions?.recoveryTimeoutMs;
    const recoveryTimeoutMs =
      typeof rawRecoveryTimeoutMs === 'number' &&
      Number.isFinite(rawRecoveryTimeoutMs) &&
      rawRecoveryTimeoutMs >= 0
        ? rawRecoveryTimeoutMs
        : internal.RECOVERY_TIMEOUT_MS;
    // The fallback TTL is already bounded. The configured recovery timeout may
    // extend the wait beyond that bound, so no outer cap follows the maximum.
    const resolvedTtlMs = Math.max(ttlMs, recoveryTimeoutMs);
    recoveryTimer.schedule(resolvedTtlMs);
    recoveryDeadline = now() + resolvedTtlMs;
    logger?.info(`FDv2 retry scheduled in ${Math.round(resolvedTtlMs / 1000)}s.`);
  }

  // Returns whether the initializer-only recovery rerun delivered a full basis.
  async function applyFdv2Recovery(
    manager: SourceManager,
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
  ): Promise<boolean> {
    recoveryTimer.clear();
    recoveryDeadline = undefined;
    logger?.info('Fallback TTL elapsed, restarting FDv2 data sources.');
    manager.fdv2Recovery();
    if (config.synchronizerFactories.length === 0 && config.initializerFactories.length > 0) {
      // With no synchronizers to restart, recovery re-runs the full
      // initialization flow instead of closing as exhausted.
      manager.resetInitializers();
      // eslint-disable-next-line no-use-before-define
      const { basisReceived } = await runInitializers(manager, dataCallback, statusCallback);
      return basisReceived;
    }
    return false;
  }

  function engageFDv1Fallback(
    manager: SourceManager,
    result: FDv2SourceResult,
    errorInfo: DataSourceStatusErrorInfo | undefined,
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
  ): void {
    scheduleFdv2Recovery(result);
    manager.fdv1Fallback();
    if (isStopped(manager)) {
      return;
    }
    if (manager.hasFDv1Fallback) {
      logger?.info('Falling back to FDv1 fallback synchronizer.');
    } else {
      // With no FDv1 fallback, synchronization stays interrupted until the
      // recovery attempt. The originating error context is still reported.
      report(statusCallback, subsystem.DataSourceState.Interrupted, errorInfo);
      if (isStopped(manager)) {
        return;
      }
      const error = errorInfo
        ? statusErrorFromInfo(errorInfo)
        : new Error(
            'The server directed FDv1 fallback and no FDv1 fallback synchronizer is configured.',
          );
      // Recovery is scheduled, so the error is recoverable. Report it without
      // failing initialization.
      invokeErrorCallback(config.onFdv1FallbackError, error);
    }
  }

  function parkCurrentSynchronizer(manager: SourceManager, serverDirectedDelayMs?: number): number {
    return manager.parkCurrentSynchronizer(serverDirectedDelayMs);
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
      if (hasPayloadData(result) || (result.payload.type === 'none' && hasSelector())) {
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
  ): Promise<{ fallbackEngaged: boolean; basisReceived: boolean }> {
    phase = 'initializer';
    let basisReceived = false;
    while (!isStopped(manager)) {
      let initializer: Initializer | undefined;
      try {
        initializer = manager.getNextInitializer();
      } catch (error) {
        if (isStopped(manager)) {
          return { fallbackEngaged: false, basisReceived };
        }
        logger?.error(
          `Error running initializer '${manager.currentName ?? 'unknown'}': ${errorMessage(error)}`,
        );
        invokeErrorCallback(config.onSourceError, asError(error));
        continue;
      }
      if (isStopped(manager)) {
        manager.closeActive();
        return { fallbackEngaged: false, basisReceived };
      }
      if (!initializer) {
        inInitializerPhase = false;
        config.onInitializerPhaseComplete?.();
        return { fallbackEngaged: false, basisReceived };
      }
      logger?.info(`Initializer '${manager.currentName}' is starting.`);
      let result: FDv2SourceResult;
      try {
        // eslint-disable-next-line no-await-in-loop
        result = await initializer.run();
      } catch (error) {
        if (isStopped(manager)) {
          return { fallbackEngaged: false, basisReceived };
        }
        logger?.error(`Error running initializer '${manager.currentName}': ${errorMessage(error)}`);
        invokeErrorCallback(config.onSourceError, asError(error));
        continue;
      }
      if (isStopped(manager)) {
        return { fallbackEngaged: false, basisReceived };
      }
      if (result.type === 'changeSet' && result.payload.type === 'full') {
        basisReceived = true;
      }
      const nonFull = result.type === 'changeSet' && result.payload.type !== 'full';
      const status = result.type === 'status' ? result : undefined;
      let failureInfo: DataSourceStatusErrorInfo | undefined;
      if (nonFull) {
        // An initializer must produce a full basis. Any other payload is a
        // failed fetch, so the next initializer runs unless a directive
        // requires the FDv1 fallback.
        failureInfo = errorInfoFromInvalidData('Initializer response was not a full basis.');
        logger?.warn(`Initializer '${manager.currentName}' failed: response was not a full basis.`);
        report(statusCallback, subsystem.DataSourceState.Interrupted, failureInfo);
        if (isStopped(manager)) {
          return { fallbackEngaged: false, basisReceived };
        }
      } else {
        applyResult(result, dataCallback, statusCallback, manager);
        if (isStopped(manager)) {
          return { fallbackEngaged: false, basisReceived };
        }
        failureInfo = status?.errorInfo;
        if (isInitializerFailure(status)) {
          logger?.warn(
            `Initializer '${manager.currentName}' failed: ${status.errorInfo?.message ?? status.reason ?? 'unknown error'}`,
          );
        }
        if (
          status?.errorInfo !== undefined &&
          (status.state === 'shutdown' || status.failureClass === 'unexpected') &&
          (!status.fdv1Fallback || manager.hasFDv1Fallback)
        ) {
          invokeErrorCallback(config.onSourceError, statusErrorFromInfo(status.errorInfo));
          if (isStopped(manager)) {
            return { fallbackEngaged: false, basisReceived };
          }
        }
      }
      if (result.fdv1Fallback) {
        inInitializerPhase = false;
        // Close the initializer before the manager updates the source slots.
        manager.closeActive();
        if (isStopped(manager)) {
          return { fallbackEngaged: true, basisReceived };
        }
        if (dataReceived) {
          config.onInitializerPhaseComplete?.();
          if (isStopped(manager)) {
            return { fallbackEngaged: true, basisReceived };
          }
        }
        engageFDv1Fallback(manager, result, failureInfo, statusCallback);
        return { fallbackEngaged: true, basisReceived };
      }
      if (nonFull) {
        continue;
      }
      if (result.type === 'changeSet' && result.payload.state) {
        inInitializerPhase = false;
        logger?.info(`Initialized via '${manager.currentName}'.`);
        return { fallbackEngaged: false, basisReceived };
      }
      if (status?.state === 'shutdown') {
        // A source that shuts itself down before producing a basis is a
        // failed initializer. Continue so the exhaustion path still clears
        // the initializer phase and reports it.
        if (status.errorInfo === undefined) {
          logger?.warn(`Initializer '${manager.currentName}' shut down before producing a basis.`);
        }
        continue;
      }
    }
    return { fallbackEngaged: false, basisReceived };
  }

  async function runSynchronizers(
    manager: SourceManager,
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
  ): Promise<void> {
    phase = 'synchronizer';
    // Local to this run, so an old stopped run cannot affect a replacement.
    let recoveredBasis = false;
    if (config.synchronizerFactories.length === 0 && recoveryDeadline === undefined) {
      if (recoveredBasis) {
        // Initializer-only data is in place; the store callback settles
        // readiness.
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
      if (recoveryDeadline !== undefined && now() >= recoveryDeadline) {
        // Restart FDv2 before selecting a source, including the FDv1 fallback.
        // eslint-disable-next-line no-await-in-loop
        const recoveryBasis = await applyFdv2Recovery(manager, dataCallback, statusCallback);
        recoveredBasis = recoveryBasis;
        selectPreferred = true;
        continue;
      }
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
        reportLifecycle(statusCallback, errorInfoFromError(cause));
        if (isStopped(manager)) {
          return;
        }
        invokeErrorCallback(config.onSourceError, cause);
        if (isStopped(manager)) {
          return;
        }
        const parkDelay = parkCurrentSynchronizer(manager);
        logger?.error(
          `Synchronizer '${name}' is backing off for ${Math.round(parkDelay / 1000)}s ` +
            `after a construction failure (${cause.message}); it will be retried.`,
        );
        // Construction failures use the same park and failover path as result
        // failures.
        if (!manager.isCurrentFDv1Fallback) {
          // Construction failures of ordinary FDv2 sources use the failover delay.
          // eslint-disable-next-line no-await-in-loop
          if (!(await wait(manager.failoverDelay()))) {
            return;
          }
        }
        selectPreferred = false;
        continue;
      }
      selectPreferred = false;
      if (isStopped(manager)) {
        manager.closeActive();
        return;
      }
      if (!synchronizer) {
        if (isStopped(manager)) {
          return;
        }
        const earliestUnpark = manager.earliestUnpark();
        const recoveryAt = recoveryDeadline;
        if (earliestUnpark === undefined && manager.eligibleCount > 0) {
          // A park expired between selection and this check.
          continue;
        }
        if (earliestUnpark === undefined && recoveryAt === undefined) {
          if (config.synchronizerFactories.length === 0 && recoveredBasis) {
            // Initializer-only data is in place; the store callback settles
            // readiness.
            return;
          }
          const error = new Error(
            dataReceived
              ? 'All data sources exhausted.'
              : 'All data sources exhausted without receiving data.',
          );
          // Consumers detect this condition by error name, so the name is a
          // public compatibility contract.
          error.name = 'ExhaustedDataSources';
          statusCallback(subsystem.DataSourceState.Closed, error);
          return;
        }

        // A deliberate re-report of the last failure. The all-parked state is
        // a distinct event the application must be able to react to, so the
        // status sanitizer's duplicate suppression does not apply to it.
        lastReportedState = undefined;
        lastReportedErrorMessage = undefined;
        report(statusCallback, subsystem.DataSourceState.Interrupted, lastError);
        // A status callback can stop and restart the data source. The old run
        // must not install waits for the replacement run.
        if (isStopped(manager)) {
          return;
        }
        let unparkDelay: internal.CancelableDelay | undefined;
        let recoveryDelay: internal.CancelableDelay | undefined;
        const waiters: Promise<SyncEvent>[] = [];
        if (earliestUnpark !== undefined) {
          const delayMs = Math.max(earliestUnpark - now(), 0);
          logger?.warn(
            `All synchronizers are backing off; the next attempt is in ${Math.round(delayMs / 1000)}s.`,
          );
          unparkDelay = createCancelableDelay(delayMs);
          currentDelay = unparkDelay;
          waiters.push(unparkDelay.promise.then((): SyncEvent => ({ type: 'unpark' })));
        }
        if (recoveryAt !== undefined) {
          // The deadline also runs as a cancelable delay so stop can interrupt a
          // recovery-only wait.
          recoveryDelay = createCancelableDelay(Math.max(recoveryAt - now(), 0));
          if (unparkDelay === undefined) {
            currentDelay = recoveryDelay;
          }
          waiters.push(recoveryDelay.promise.then((): SyncEvent => ({ type: 'recovery' })));
        }
        if (isStopped(manager)) {
          unparkDelay?.cancel();
          recoveryDelay?.cancel();
          currentDelay = undefined;
          return;
        }
        // The nearest unpark and the directed-fallback deadline race in the same loop.
        // eslint-disable-next-line no-await-in-loop
        const event = await Promise.race(waiters);
        unparkDelay?.cancel();
        recoveryDelay?.cancel();
        if (currentDelay === unparkDelay || currentDelay === recoveryDelay) {
          currentDelay = undefined;
        }
        if (isStopped(manager)) {
          return;
        }
        if (event.type === 'recovery') {
          if (recoveryDeadline !== undefined && now() < recoveryDeadline) {
            // A capped delay woke before the deadline; wait the remainder.
            selectPreferred = true;
            continue;
          }
          // eslint-disable-next-line no-await-in-loop
          const recoveryBasis = await applyFdv2Recovery(manager, dataCallback, statusCallback);
          recoveredBasis = recoveryBasis;
        }
        selectPreferred = true;
        continue;
      }

      const name = manager.currentName ?? 'unknown';
      logger?.info(`Synchronizer '${name}' is starting.`);
      const conditions = createConditionTracker(now(), config.conditions);
      const wasFDv1 = manager.isCurrentFDv1Fallback;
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
        const conditionDeadline = conditions.nextDeadlineMs(
          dataReceived,
          manager.fallbackCandidateCount,
          manager.hasMorePreferredEligible(),
        );
        const unparkDeadline = manager.earliestUnpark();
        const deadline =
          conditionDeadline === undefined
            ? unparkDeadline
            : unparkDeadline === undefined
              ? conditionDeadline
              : Math.min(conditionDeadline, unparkDeadline);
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
      let recoveryEventSource: Promise<void> | undefined;
      let active = true;
      let failoverAfterPark = false;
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
          // Subscribe to a scheduled recovery deadline once, by identity. A
          // new schedule call replaces the promise, so an identity change
          // means a new deadline to watch. Subscribe before waiting so a
          // pending deadline wakes the loop even when no condition timer fires.
          const recoverySource = recoveryTimer.promise;
          if (recoverySource !== recoveryEventSource) {
            recoveryEventSource = recoverySource;
            recoverySource?.then((): void => {
              events.put({ type: 'recovery', source: recoverySource });
            });
          }
          // eslint-disable-next-line no-await-in-loop
          const event = await events.take();
          if (isStopped(manager)) {
            break;
          }

          if (event.type === 'tick') {
            // While a recovery deadline is pending, ticks only wait it out;
            // the deadline governs the next rotation.
            if (recoveryTimer.promise) {
              continue;
            }
            if (conditions.shouldRecover(now(), manager.hasMorePreferredEligible())) {
              logger?.info(`Recovery condition met, moving from synchronizer '${name}'.`);
              selectPreferred = true;
              active = false;
            } else if (
              conditions.shouldFallback(now(), dataReceived, manager.fallbackCandidateCount)
            ) {
              logger?.info(`Fallback condition met, falling back from synchronizer '${name}'.`);
              active = false;
            }
            if (active) {
              armConditionTimer();
            }
            continue;
          }

          if (event.type === 'recovery') {
            // A recovery event from a timer that was since cleared or replaced
            // is stale; the replacement directive or deadline governs instead.
            if (event.source && recoveryTimer.promise === event.source) {
              if (recoveryDeadline !== undefined && now() < recoveryDeadline) {
                // The timer woke before the monotonic deadline; wait the rest.
                // eslint-disable-next-line no-await-in-loop
                if (!(await wait(recoveryDeadline - now()))) {
                  return;
                }
                if (isStopped(manager)) {
                  break;
                }
              }
              // eslint-disable-next-line no-await-in-loop
              const recoveryBasis = await applyFdv2Recovery(manager, dataCallback, statusCallback);
              recoveredBasis = recoveryBasis;
              selectPreferred = true;
              active = false;
            }
            continue;
          }
          if (event.type !== 'result') {
            continue;
          }

          pendingNext = undefined;
          const { result } = event;
          const status = result.type === 'status' ? result : undefined;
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
            : status?.errorInfo;
          if (status?.serverDirectedDelay !== undefined) {
            manager.setCurrentDirectedDelay(status.serverDirectedDelay);
          } else if (result.type === 'changeSet' || status?.state === 'valid') {
            manager.clearCurrentDirectedDelay();
          }
          // A rejected basis-less result is not valid, so the tracker must see
          // an interruption to start its timer.
          conditions.inform(missingBasis ? interrupted() : result, now());
          if (reported !== undefined && reported !== lastReported) {
            logger?.info(
              `Synchronizer '${name}' reported status: ${subsystem.DataSourceState[reported]}.`,
            );
            lastReported = reported;
          }

          // A synchronizer that ends on its own is treated as an unexpected
          // failure and parked, matching the reference SDKs. A directive-driven
          // shutdown uses the reported failure class.
          const unexpected =
            result.type === 'status' &&
            (result.failureClass === 'unexpected' ||
              (result.state === 'shutdown' && !result.fdv1Fallback));
          // A shutdown result always ends this source instance, whatever its
          // failure class. The error callback contract includes it.
          const isShutdownResult = result.type === 'status' && result.state === 'shutdown';
          const serverDirectedDelay =
            result.type === 'status' ? result.serverDirectedDelay : undefined;
          const errorInfo = status?.errorInfo;

          if (
            (unexpected || isShutdownResult) &&
            errorInfo !== undefined &&
            (!result.fdv1Fallback || manager.hasFDv1Fallback)
          ) {
            const error = statusErrorFromInfo(errorInfo);
            invokeErrorCallback(config.onSourceError, error);
            if (isStopped(manager)) {
              break;
            }
            if (wasFDv1) {
              // The FDv1 fallback is the last fallback. Report its failure to
              // the application even though recovery is scheduled.
              invokeErrorCallback(config.onFdv1FallbackError, error);
              if (isStopped(manager)) {
                break;
              }
            }
          }

          // A directive is honored even when the result is also an unexpected
          // failure. The source parks for the failure, and the fallback
          // engages for the directive. A repeated directive on the FDv1
          // source only refreshes the recovery deadline.
          if (result.fdv1Fallback) {
            if (unexpected) {
              const cause = unexpectedCause(result);
              const parkDelay = parkCurrentSynchronizer(manager, serverDirectedDelay);
              logger?.warn(
                `Synchronizer '${name}' is backing off for ${Math.round(parkDelay / 1000)}s ` +
                  `after an unexpected error (${cause.message}); it will be retried.`,
              );
            }

            if (wasFDv1) {
              scheduleFdv2Recovery(result);
              if (unexpected) {
                active = false;
              } else if (isShutdownResult) {
                // A shutdown FDv1 result must not be read again. Block the
                // closed slot so recovery waits for the existing deadline
                // instead of reconstructing FDv1 from a sticky result.
                manager.blockCurrentSynchronizer();
                active = false;
              }
            } else {
              // Close the synchronizer before the manager updates the source
              // slots.
              manager.closeActive();
              if (isStopped(manager)) {
                break;
              }
              engageFDv1Fallback(manager, result, failureInfo, statusCallback);
              active = false;
            }
          } else if (unexpected) {
            // An unexpected failure parks the source for a bounded, escalating
            // backoff instead of retiring it permanently.
            const cause = unexpectedCause(result);
            const parkDelay = parkCurrentSynchronizer(manager, serverDirectedDelay);
            logger?.warn(
              `Synchronizer '${name}' is backing off for ${Math.round(parkDelay / 1000)}s ` +
                `after an unexpected error (${cause.message}); it will be retried.`,
            );
            failoverAfterPark = !wasFDv1;
            active = false;
          }
          // Conditions are evaluated after results as well as on ticks, so a
          // source that reports frequently cannot starve the checks.
          if (active && !recoveryTimer.promise) {
            if (conditions.shouldRecover(now(), manager.hasMorePreferredEligible())) {
              logger?.info(`Recovery condition met, moving from synchronizer '${name}'.`);
              selectPreferred = true;
              active = false;
            } else if (
              conditions.shouldFallback(now(), dataReceived, manager.fallbackCandidateCount)
            ) {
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
      if (failoverAfterPark) {
        // Directed fallback and FDv1 parking never start another source here.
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
    // Each run owns its recovery timer. A later start must not reuse a timer
    // that stop() or an earlier run's finalizer already closed.
    const timer = createFDv2RecoveryTimer();
    recoveryTimer = timer;
    const manager = createSourceManager(
      config.initializerFactories,
      [
        ...config.synchronizerFactories.map((factory) =>
          createSynchronizerSlot(factory, { parkCount: parkCounts.get(factory) }),
        ),
        ...(config.fdv1FallbackSynchronizer
          ? [
              createSynchronizerSlot(config.fdv1FallbackSynchronizer, {
                isFDv1Fallback: true,
                parkCount: parkCounts.get(config.fdv1FallbackSynchronizer),
              }),
            ]
          : []),
      ],
      () => getSelector(),
      { now, random: config.random, logger, parkCounts },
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
      timer.close();
      manager.close();
    }
  }

  return {
    get inInitializerPhase(): boolean {
      return inInitializerPhase;
    },

    start(dataCallback, statusCallback, selectorGetter = () => undefined): Promise<void> {
      if (running && !closed) {
        return running;
      }
      closed = false;
      inInitializerPhase = true;
      dataReceived = false;
      lastReportedState = undefined;
      lastReportedErrorMessage = undefined;
      lastError = undefined;
      recoveryDeadline = undefined;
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
      recoveryTimer.close();
      recoveryDeadline = undefined;
      sourceManager?.close();
    },
  };
}
