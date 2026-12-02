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
const { errorInfoFromError, errorInfoFromInvalidData, hasPayloadData, interrupted, NO_FALLBACK } =
  internal;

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
  random?: () => number;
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
  let lastError: DataSourceStatusErrorInfo | undefined;

  function report(
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
    state: subsystem.DataSourceState,
    errorInfo?: DataSourceStatusErrorInfo,
  ): void {
    statusCallback(state, errorInfo && statusErrorFromInfo(errorInfo));
    if (errorInfo) {
      lastError = errorInfo;
    }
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
      // Only a full transfer can initialize an empty store; a delta or empty
      // payload is a failed fetch and the next initializer runs.
      if (result.type === 'changeSet' && result.payload.type !== 'full') {
        if (result.fdv1Fallback) {
          // The directive is honored, but a non-full payload is never applied.
          initializing = false;
          manager.fdv1Fallback();
          logger?.info('Falling back to FDv1 fallback synchronizer.');
          return true;
        }
        logger?.warn(
          `Initializer '${manager.currentName}' did not return a full payload; treating the response as a failed fetch.`,
        );
        continue;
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
      if (result.type === 'changeSet' && result.payload.type === 'full' && !!result.payload.state) {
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
    selectorGetter: () => string | undefined,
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

    // Set after a recovery or an unpark wait so selection starts from the most
    // preferred synchronizer instead of the next slot in rotation.
    let selectPreferred = false;
    while (!closed) {
      manager.unparkExpired();
      let synchronizer: Synchronizer | undefined;
      try {
        synchronizer = selectPreferred
          ? manager.selectPreferredSynchronizer()
          : manager.getNextSynchronizer();
      } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error));
        const name = manager.currentName ?? 'unknown';
        logger?.error(`Error running synchronizer '${name}': ${cause.message}`);
        report(statusCallback, subsystem.DataSourceState.Interrupted, errorInfoFromError(cause));
        parkCurrentSynchronizer(manager, name, cause);
        // Construction failures use the same park and failover path as result failures.
        // eslint-disable-next-line no-await-in-loop
        if (!(await wait(manager.failoverDelay()))) {
          return;
        }
        selectPreferred = false;
        continue;
      }
      selectPreferred = false;
      if (!synchronizer) {
        const earliestUnpark = manager.earliestUnpark();
        if (earliestUnpark === undefined) {
          const error = new Error(
            'CompositeDataSource has exhausted all configured initializers and synchronizers.',
          );
          // Same public error shape as the no-configuration case above.
          error.name = 'ExhaustedDataSources';
          statusCallback(subsystem.DataSourceState.Closed, error);
          return;
        }

        report(statusCallback, subsystem.DataSourceState.Interrupted, lastError);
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

      // Long-lived promises are subscribed to exactly once for their lifetime.
      // The read pushes its settled events into a queue, and the loop wakes on
      // short-lived per-tick promises. Racing the read promise directly on
      // every tick would accumulate a reaction per tick.
      const eventQueue: SyncEvent[] = [];
      let eventNotify: (() => void) | undefined;
      // The waiter carries no payload. It only wakes the loop, which drains the
      // queue itself, so a waiter that loses the race to a tick cannot drop an
      // event.
      const pushEvent = (event: SyncEvent): void => {
        eventQueue.push(event);
        const notify = eventNotify;
        eventNotify = undefined;
        notify?.();
      };
      const takeEvent = (): Promise<undefined> => {
        if (eventQueue.length > 0) {
          return Promise.resolve(undefined);
        }
        return new Promise<undefined>((resolve) => {
          eventNotify = () => resolve(undefined);
        });
      };
      const dropStaleResults = (): void => {
        // Results queued while another result was being applied are stale.
        for (let i = eventQueue.length - 1; i >= 0; i -= 1) {
          if (eventQueue[i].type === 'result') {
            eventQueue.splice(i, 1);
          }
        }
      };

      let pendingNext: Promise<FDv2SourceResult> | undefined;
      let requestHasBasis = false;
      let active = true;
      let parked = false;
      let lastReported: subsystem.DataSourceState | undefined;

      while (!closed && active) {
        if (!pendingNext) {
          try {
            pendingNext = synchronizer.next();
          } catch (error) {
            // A synchronizer that throws while producing its next result fails
            // as that source alone, not as the whole data source. It is routed
            // through the same unexpected-result handling as a rejection.
            pendingNext = Promise.reject(error instanceof Error ? error : new Error(String(error)));
          }
          // The read's single subscription; the return value is unused. It is
          // attached before the selector is read so a throwing selector cannot
          // strand the rejection above with no handler.
          pendingNext.then(
            (settled): void => {
              pushEvent({ type: 'result', result: settled });
            },
            (error): void => {
              pushEvent({
                type: 'result',
                result: interrupted(
                  errorInfoFromError(error instanceof Error ? error : new Error(String(error))),
                  NO_FALLBACK,
                  'unexpected',
                ),
              });
            },
          );
          // Snapshot the basis at request time. The server picks a full
          // transfer or a delta from the basis in the request, so the response
          // is judged against this snapshot, not the basis at delivery time.
          requestHasBasis = !!selectorGetter();
        }
        const tick = createCancelableDelay(CONDITION_CHECK_INTERVAL_MS);
        currentDelay = tick;
        const tickPromise = tick.promise.then((): SyncEvent => ({ type: 'tick' }));
        // Every waiter is short-lived. Each iteration builds a fresh tick and
        // a fresh queue wake.
        const waiters: Promise<SyncEvent | undefined>[] = [tickPromise, takeEvent()];
        // One pending read stays alive across condition ticks.
        // eslint-disable-next-line no-await-in-loop
        const woken = await Promise.race(waiters);
        tick.cancel();
        if (currentDelay === tick) {
          currentDelay = undefined;
        }
        if (closed) {
          break;
        }

        // Every wake drains the queue, so an event that arrives alongside a
        // tick is still processed no matter which waiter won the race.
        let drained = false;
        while (!closed && active && eventQueue.length > 0) {
          const event = eventQueue.shift()!;
          drained = true;
          if (event.type !== 'result') {
            continue;
          }

          pendingNext = undefined;
          dropStaleResults();
          let { result } = event;
          // A request without a basis must be answered with a full transfer; a
          // delta or empty payload would be applied to data the source does not
          // hold. The server's fallback directive rides along on the rejected
          // payload and must survive the rejection.
          if (result.type === 'changeSet' && !requestHasBasis && result.payload.type !== 'full') {
            result = interrupted(
              errorInfoFromInvalidData(
                'Received a payload that was not a full transfer without a basis.',
              ),
              {
                fdv1Fallback: !!result.fdv1Fallback,
                fdv1FallbackTtlMs: result.fdv1FallbackTtlMs,
              },
            );
          }
          if (result.retryReset) {
            manager.resetCurrentParkCount();
          }
          conditions.inform(result, now());
          const reported = applyResult(result, dataCallback, statusCallback);
          if (closed) {
            break;
          }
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

          if (result.fdv1Fallback) {
            manager.fdv1Fallback();
            logger?.info('Falling back to FDv1 fallback synchronizer.');
            active = false;
          } else if (unexpected) {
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
          }
        }
        if (closed) {
          break;
        }
        // A wake that only fired the condition tick skips the checks when the
        // drain already evaluated them for a queued event.
        if (!active || drained) {
          continue;
        }
        if (woken?.type === 'tick') {
          if (conditions.shouldRecover(now(), manager.hasMorePreferredEligible())) {
            logger?.info(`Recovery condition met, moving from synchronizer '${name}'.`);
            selectPreferred = true;
            active = false;
          } else if (conditions.shouldFallback(now(), dataReceived, manager.eligibleCount)) {
            logger?.info(`Fallback condition met, falling back from synchronizer '${name}'.`);
            active = false;
          }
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
    const manager = createSourceManager(
      config.initializerFactories,
      config.synchronizerFactories,
      config.fdv1FallbackSynchronizer,
      selectorGetter,
      { now, random: config.random, logger },
    );
    sourceManager = manager;
    report(statusCallback, subsystem.DataSourceState.Initializing);
    try {
      await runInitializers(manager, dataCallback, statusCallback);
      if (!closed) {
        await runSynchronizers(manager, dataCallback, statusCallback, selectorGetter);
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
