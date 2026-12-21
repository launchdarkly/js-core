import {
  classifyHttpStatus,
  classifyTransportFailure,
  internal,
  LDLogger,
  readServerDirectedDelayMs,
} from '@launchdarkly/js-sdk-common';

import { processFlagEval } from '../flagEvalMapper';
import { FDv2Requestor } from './FDv2Requestor';

const {
  changeSet,
  errorInfoFromHttpError,
  errorInfoFromInvalidData,
  errorInfoFromNetworkError,
  errorInfoFromUnknown,
  goodbye,
  interrupted,
  shutdown,
} = internal;
type FDv2SourceResult = internal.FDv2SourceResult;

function getEnvironmentId(headers: { get(name: string): string | null }): string | undefined {
  return headers.get('x-ld-envid') ?? undefined;
}

/**
 * Processes FDv2 events using the protocol handler directly.
 *
 * A poll response collapses every protocol action into one result that
 * carries the response's fallback directive. A payload becomes a change set.
 * A goodbye keeps its reason and the effective directive. A server error
 * becomes an interruption with the server's reason.
 * PayloadProcessor dispatches a separate callback per action. It does not
 * collapse a whole response into one result, and it does not attach response
 * metadata to the payload listener.
 */
function processEvents(
  events: internal.FDv2Event[],
  fallback: internal.FallbackDirective,
  environmentId: string | undefined,
  logger?: LDLogger,
): FDv2SourceResult {
  const handler = internal.createProtocolHandler(
    {
      'flag-eval': processFlagEval,
    },
    logger,
  );

  let earlyResult: FDv2SourceResult | undefined;

  events.forEach((event) => {
    if (earlyResult) {
      if (event?.event === 'goodbye') {
        const goodbyeDirective = internal.readGoodbyeFallbackDirective(event.data);
        if (goodbyeDirective.fdv1Fallback) {
          earlyResult = {
            ...earlyResult,
            fdv1Fallback: true,
            fdv1FallbackTtlMs: goodbyeDirective.fdv1FallbackTtlMs,
          };
        }
      }
      return;
    }

    const action = handler.processEvent(event);

    switch (action.type) {
      case 'payload':
        earlyResult = changeSet(action.payload, undefined, fallback, false, { environmentId });
        break;
      case 'goodbye': {
        const goodbyeDirective = internal.readGoodbyeFallbackDirective(event.data);
        const effectiveFallback = goodbyeDirective.fdv1Fallback ? goodbyeDirective : fallback;
        earlyResult = goodbye(action.reason, effectiveFallback);
        break;
      }
      case 'serverError': {
        const errorInfo = errorInfoFromUnknown(action.reason);
        logger?.error(`Server error during polling: ${action.reason}`);
        earlyResult = interrupted(errorInfo, fallback);
        break;
      }
      case 'error': {
        if (action.kind === 'MISSING_PAYLOAD' || action.kind === 'PROTOCOL_ERROR') {
          const errorInfo = errorInfoFromInvalidData(action.message);
          logger?.warn(`Protocol error during polling: ${action.message}`);
          earlyResult = interrupted(errorInfo, fallback, 'normal');
        } else {
          logger?.warn(action.message);
        }
        break;
      }
      default:
        break;
    }
  });

  if (earlyResult) {
    return earlyResult;
  }

  const errorInfo = errorInfoFromUnknown('Unexpected end of polling response');
  logger?.error('Unexpected end of polling response');
  return interrupted(errorInfo, fallback);
}

/**
 * Performs a single FDv2 poll request, processes the protocol response, and
 * returns an {@link FDv2SourceResult}.
 *
 * Normal failures produce interrupted results; unexpected HTTP errors produce
 * failed shutdown results.
 *
 * @internal
 */
export async function poll(
  requestor: FDv2Requestor,
  basis: string | undefined,
  logger?: LDLogger,
): Promise<FDv2SourceResult> {
  let directive: internal.FallbackDirective = { fdv1Fallback: false };
  let environmentId: string | undefined;

  try {
    const response = await requestor.poll(basis);
    directive = internal.readFallbackDirective(response.headers);
    environmentId = getEnvironmentId(response.headers);

    // A 304 means nothing changed since the last poll. It is valid only when
    // the request carried a basis.
    if (response.status === 304) {
      if (!basis) {
        return interrupted(
          errorInfoFromInvalidData('Received an up-to-date response without a basis'),
          directive,
          'normal',
        );
      }
      // Synthesize a 'none' payload so the orchestrator's changeSet path runs
      // normally without touching stored flags.
      const nonePayload: internal.Payload = {
        version: 0,
        type: 'none',
        updates: [],
      };
      return changeSet(nonePayload, undefined, directive, false, { environmentId });
    }

    if (response.status < 200 || response.status >= 300) {
      const errorInfo = errorInfoFromHttpError(response.status);
      const serverDirectedDelay = readServerDirectedDelayMs(response.headers);
      const failureClass = classifyHttpStatus(response.status);
      logger?.error(`Polling request failed with HTTP error: ${response.status}`);
      return failureClass === 'normal'
        ? interrupted(errorInfo, directive, 'normal', false, serverDirectedDelay)
        : shutdown(errorInfo, directive, 'unexpected', serverDirectedDelay);
    }

    // Successful response - process FDv2 events
    if (!response.body) {
      const errorInfo = errorInfoFromInvalidData('Empty response body');
      logger?.error('Polling request received empty response body');
      return interrupted(errorInfo, directive, 'normal');
    }

    let parsed: internal.FDv2EventsCollection;
    try {
      parsed = JSON.parse(response.body) as internal.FDv2EventsCollection;
    } catch {
      const errorInfo = errorInfoFromInvalidData('Malformed JSON data in polling response');
      logger?.error('Polling request received malformed data');
      return interrupted(errorInfo, directive, 'normal');
    }

    if (!Array.isArray(parsed.events)) {
      const errorInfo = errorInfoFromInvalidData(
        'Invalid polling response: missing or invalid events array',
      );
      logger?.error('Polling response does not contain a valid events array');
      return interrupted(errorInfo, directive, 'normal');
    }

    const result = processEvents(parsed.events, directive, environmentId, logger);
    if (!basis && result.type === 'changeSet' && result.payload.type !== 'full') {
      const effectiveFallback = result.fdv1Fallback
        ? { fdv1Fallback: true, fdv1FallbackTtlMs: result.fdv1FallbackTtlMs }
        : directive;
      return interrupted(
        errorInfoFromInvalidData('Received a delta or up-to-date response without a basis'),
        effectiveFallback,
        'normal',
      );
    }
    return result;
  } catch (err: any) {
    const message = err?.message ?? String(err);
    const status = typeof err?.status === 'number' ? err.status : undefined;
    const responseHeaders = err?.responseHeaders;
    const effectiveFallback = responseHeaders
      ? internal.readFallbackDirective(responseHeaders)
      : directive;
    const serverDirectedDelay = responseHeaders
      ? readServerDirectedDelayMs(responseHeaders)
      : undefined;
    const errorInfo =
      status !== undefined ? errorInfoFromHttpError(status) : errorInfoFromNetworkError(message);
    logger?.error(`Polling request failed: ${message}`);
    return status !== undefined && classifyHttpStatus(status) === 'unexpected'
      ? shutdown(errorInfo, effectiveFallback, 'unexpected', serverDirectedDelay)
      : interrupted(
          errorInfo,
          effectiveFallback,
          status !== undefined ? classifyHttpStatus(status) : classifyTransportFailure(),
          false,
          serverDirectedDelay,
        );
  }
}
