import { internal, LDLogger, sleep } from '@launchdarkly/js-sdk-common';

import { FDv2Requestor } from './FDv2Requestor';
import { poll } from './PollingBase';

const { shutdown } = internal;

const SHUTDOWN = Symbol('shutdown');

/**
 * Creates a polling initializer that performs an FDv2 poll request with
 * retry logic. Retries up to 3 times on recoverable errors with a 1-second
 * delay between attempts.
 *
 * Unrecoverable errors (401, 403, etc.) are returned immediately as unexpected
 * shutdowns. A recoverable error that carries an FDv1 fallback directive is
 * also returned immediately as an unexpected shutdown, without spending any
 * retries: the server has explicitly directed the SDK off FDv2, so there is
 * nothing to gain by retrying. After exhausting retries on recoverable errors
 * that carry no directive, the result is converted to an unexpected shutdown.
 *
 * If `close()` is called during a poll or retry delay, the result will be
 * a shutdown status.
 *
 * @internal
 */
export function createPollingInitializer(
  requestor: FDv2Requestor,
  logger: LDLogger | undefined,
  selectorGetter: () => string | undefined,
): internal.Initializer {
  let shutdownResolve: ((value: typeof SHUTDOWN) => void) | undefined;
  const shutdownPromise = new Promise<typeof SHUTDOWN>((resolve) => {
    shutdownResolve = resolve;
  });

  return {
    async run(): Promise<internal.FDv2SourceResult> {
      const maxRetries = 3;
      const retryDelayMs = 1000;
      const selector = selectorGetter();
      let lastResult: internal.FDv2SourceResult | undefined;

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop
        const result = await Promise.race([shutdownPromise, poll(requestor, selector, logger)]);

        if (result === SHUTDOWN) {
          return shutdown();
        }

        if (result.type === 'changeSet') {
          return result;
        }

        // Non-retryable status (shutdown, goodbye) -> return immediately
        if (result.state !== 'interrupted') {
          return result;
        }

        // A fallback directive overrides normal retry handling, even for an
        // otherwise-recoverable error.
        if (result.fdv1Fallback) {
          return shutdown(
            result.errorInfo!,
            {
              fdv1Fallback: result.fdv1Fallback,
              fdv1FallbackTtlMs: result.fdv1FallbackTtlMs,
            },
            'unexpected',
          );
        }

        // Recoverable error: save it and retry if attempts remain
        lastResult = result;

        if (attempt < maxRetries) {
          logger?.warn(
            `Recoverable polling error (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${retryDelayMs}ms...`,
          );
          // eslint-disable-next-line no-await-in-loop
          const sleepResult = await Promise.race([shutdownPromise, sleep(retryDelayMs)]);
          if (sleepResult === SHUTDOWN) {
            return shutdown();
          }
        }
      }

      // Convert the final interruption to an unexpected shutdown.
      const status = lastResult as internal.StatusResult;
      return shutdown(
        status.errorInfo!,
        {
          fdv1Fallback: status.fdv1Fallback,
          fdv1FallbackTtlMs: status.fdv1FallbackTtlMs,
        },
        'unexpected',
      );
    },

    close(): void {
      shutdownResolve?.(SHUTDOWN);
      shutdownResolve = undefined;
    },
  };
}
