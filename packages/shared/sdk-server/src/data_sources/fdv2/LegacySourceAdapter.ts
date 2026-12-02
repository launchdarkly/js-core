/**
 * Translates legacy callback data sources to the pull interfaces.
 *
 * The server FDv2 sources use the callback DataSource interface. They push
 * events at the moments those events occur. The orchestrator consumes
 * results one at a time through the pull interfaces. This module bridges
 * the two shapes. Each callback event becomes exactly one result. A queue
 * turns the pushed events into pulled results.
 *
 * The adapter keeps each source internals unchanged. The sources keep their
 * existing behavior and test coverage. Rewriting them as pull-native
 * sources is a larger change than this stack needs.
 *
 * Remove this module when the server sources implement the pull interfaces
 * directly.
 */

import { internal, LDFlagDeliveryFallbackError, subsystem } from '@launchdarkly/js-sdk-common';

const {
  changeSet,
  createAsyncQueue,
  errorInfoFromError,
  interrupted,
  NO_FALLBACK,
  shutdown,
  terminalError,
  valid,
} = internal;

type FDv2SourceResult = internal.FDv2SourceResult;
type Initializer = internal.Initializer;
type Synchronizer = internal.Synchronizer;

export type LegacySynchronizerKind = 'polling' | 'streaming' | 'testData';

type LegacyData = {
  initMetadata?: internal.InitMetadata;
  payload: internal.Payload;
  fallbackToFDv1?: boolean;
  fdv1FallbackTtlMs?: number;
};

function normalizedFallback(
  requested: boolean | undefined,
  ttlMs: number | undefined,
): internal.FallbackDirective {
  if (!requested) {
    return NO_FALLBACK;
  }
  return {
    fdv1Fallback: true,
    fdv1FallbackTtlMs: ttlMs ?? internal.resolveFallbackTtlMs(undefined),
  };
}

function dataFallback(data: LegacyData): internal.FallbackDirective {
  return normalizedFallback(data.fallbackToFDv1, data.fdv1FallbackTtlMs);
}

function errorFallback(error: Error): internal.FallbackDirective {
  const fallbackError = error as Error & { fdv1FallbackTtlMs?: number };
  return normalizedFallback(
    error instanceof LDFlagDeliveryFallbackError,
    fallbackError.fdv1FallbackTtlMs,
  );
}

/**
 * Wraps a callback data source as a one-shot Initializer.
 *
 * The first callback event settles run(). A close settles any pending run
 * with a shutdown result, so a cancelled run never hangs.
 *
 * @deprecated Temporary bridge over the callback DataSource interface.
 * Use a source that implements the Initializer interface directly when one
 * exists.
 */
export function createLegacyInitializer(source: subsystem.DataSource): Initializer {
  let closeResolve: ((result: FDv2SourceResult) => void) | undefined;
  let closed = false;
  let started = false;
  const closedResult = new Promise<FDv2SourceResult>((resolve) => {
    closeResolve = resolve;
  });

  return {
    run(): Promise<FDv2SourceResult> {
      if (closed) {
        return Promise.resolve(shutdown());
      }
      if (started) {
        return Promise.reject(new Error('An initializer can only run once.'));
      }
      started = true;
      const result = new Promise<FDv2SourceResult>((resolve) => {
        source.start(
          (_basis, data: LegacyData) => {
            resolve(changeSet(data.payload, data.initMetadata, dataFallback(data)));
          },
          (state, error) => {
            if (state === subsystem.DataSourceState.Interrupted) {
              resolve(
                interrupted(
                  error ? errorInfoFromError(error) : undefined,
                  error ? errorFallback(error) : NO_FALLBACK,
                ),
              );
            } else if (state === subsystem.DataSourceState.Closed) {
              resolve(
                error ? interrupted(errorInfoFromError(error), errorFallback(error)) : shutdown(),
              );
            }
          },
        );
      });
      return Promise.race([result, closedResult]);
    },

    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      source.stop();
      closeResolve?.(shutdown());
      closeResolve = undefined;
    },
  };
}

/**
 * Wraps a callback data source as a continuous Synchronizer.
 *
 * The source starts on the first next() call. A closed source is never
 * restarted by this adapter.
 *
 * @deprecated Temporary bridge over the callback DataSource interface.
 * Use a source that implements the Synchronizer interface directly when one
 * exists.
 */
export function createLegacySynchronizer(
  source: subsystem.DataSource,
  kind: LegacySynchronizerKind,
  selectorGetter: () => string | undefined = () => undefined,
): Synchronizer {
  const queue = createAsyncQueue<FDv2SourceResult>();
  let closeResolve: ((result: FDv2SourceResult) => void) | undefined;
  const closedResult = new Promise<FDv2SourceResult>((resolve) => {
    closeResolve = resolve;
  });
  let started = false;
  let closed = false;

  function start(): void {
    if (started || closed) {
      return;
    }
    started = true;
    source.start(
      (_basis, data: LegacyData) => {
        if (!closed) {
          queue.put(changeSet(data.payload, data.initMetadata, dataFallback(data)));
        }
      },
      (state, error) => {
        if (closed) {
          return;
        }
        switch (state) {
          case subsystem.DataSourceState.Valid:
            if (kind === 'polling') {
              queue.put(valid());
            }
            break;
          case subsystem.DataSourceState.Interrupted:
            queue.put(
              interrupted(
                error ? errorInfoFromError(error) : undefined,
                error ? errorFallback(error) : NO_FALLBACK,
              ),
            );
            break;
          case subsystem.DataSourceState.Closed:
            queue.put(
              error ? terminalError(errorInfoFromError(error), errorFallback(error)) : shutdown(),
            );
            break;
          default:
            break;
        }
      },
      selectorGetter,
    );
  }

  return {
    next(): Promise<FDv2SourceResult> {
      if (closed) {
        return Promise.resolve(shutdown());
      }
      start();
      return Promise.race([queue.take(), closedResult]);
    },

    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      source.stop();
      closeResolve?.(shutdown());
      closeResolve = undefined;
    },
  };
}
