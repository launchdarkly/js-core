import { DataSourceErrorKind, internal, LDLogger, sleep } from '@launchdarkly/js-sdk-common';

import { FDv2Requestor } from './FDv2Requestor';
import { poll } from './PollingBase';

const { interrupted, shutdown } = internal;
type FDv2SourceResult = internal.FDv2SourceResult;
type Initializer = internal.Initializer;

const SHUTDOWN = Symbol('shutdown');
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;

/**
 * Creates a polling initializer for the FDv2 data source.
 *
 * The initializer retries normal HTTP and network failures with a
 * one-second delay between attempts. It returns the last normal
 * interruption after three failed attempts. It returns changeSet
 * results, unexpected failures, FDv1 fallback directives, malformed
 * data, and other non-interrupted states without a retry. A plain
 * goodbye (one carrying no fallback directive) is retried like any
 * other interruption. Only a goodbye carrying a fallback directive
 * stops the retries.
 *
 * The `close` method stops the wait for a poll or a retry delay.
 * The initializer then returns a shutdown status.
 *
 * @internal
 */
export function createPollingInitializer(
  requestor: FDv2Requestor,
  logger: LDLogger | undefined,
  selectorGetter: () => string | undefined,
): Initializer {
  let shutdownResolve: ((value: typeof SHUTDOWN) => void) | undefined;
  const shutdownPromise = new Promise<typeof SHUTDOWN>((resolve) => {
    shutdownResolve = resolve;
  });

  return {
    async run(): Promise<FDv2SourceResult> {
      const selector = selectorGetter();

      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        // The initializer chain is sequential and each attempt must finish first.
        // eslint-disable-next-line no-await-in-loop
        const result = await Promise.race([shutdownPromise, poll(requestor, selector, logger)]);
        if (result === SHUTDOWN) {
          return shutdown();
        }
        if (result.type === 'changeSet') {
          return result;
        }
        if (
          result.fdv1Fallback ||
          result.failureClass === 'unexpected' ||
          result.errorInfo?.kind === DataSourceErrorKind.InvalidData
        ) {
          return result;
        }
        if (result.state !== 'interrupted' && result.state !== 'goodbye') {
          return result;
        }

        if (attempt === MAX_ATTEMPTS - 1) {
          return result;
        }

        logger?.warn(
          `Recoverable polling error (attempt ${attempt + 1}/${MAX_ATTEMPTS}), retrying in ${RETRY_DELAY_MS}ms...`,
        );
        // The initializer chain is sequential and each retry delay must finish first.
        // eslint-disable-next-line no-await-in-loop
        const sleepResult = await Promise.race([shutdownPromise, sleep(RETRY_DELAY_MS)]);
        if (sleepResult === SHUTDOWN) {
          return shutdown();
        }
      }

      // The final iteration returns, but TypeScript cannot prove this control flow.
      return interrupted();
    },

    close(): void {
      shutdownResolve?.(SHUTDOWN);
      shutdownResolve = undefined;
    },
  };
}
