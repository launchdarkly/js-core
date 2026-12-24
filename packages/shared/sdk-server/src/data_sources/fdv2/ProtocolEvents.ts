/**
 * Helpers for applying FDv2 protocol events in the server data sources.
 *
 * The sources parse events with the shared protocol handler directly, as the
 * client data sources do. These helpers apply a sequence of events to a
 * handler and build the FDv2 event sequence for an FDv1 full transfer.
 */

import { DataSourceErrorKind, internal, LDLogger } from '@launchdarkly/js-sdk-common';

type FDv2Event = internal.FDv2Event;
type FallbackDirective = internal.FallbackDirective;

export interface ProtocolEventHandlers {
  onPayload?: (payload: internal.Payload) => void;
  onGoodbye?: (reason: string, fallback: FallbackDirective) => void;
  onServerError?: (id: string | undefined, reason: string) => void;
  onError?: (errorKind: DataSourceErrorKind, message: string) => void;
}

export type ProtocolEventResult = 'none' | 'payload' | 'goodbye' | 'serverError' | 'error';

/**
 * Applies one event to the protocol handler and dispatches its action.
 *
 * Informational protocol errors are logged and ignored. Only actionable
 * protocol errors reach `onError`. The return value tells the caller whether
 * the event produced a result, so a caller can stop at the first one.
 */
export function processProtocolEvent(
  handler: internal.ProtocolHandler,
  event: FDv2Event,
  handlers: ProtocolEventHandlers,
  logger?: LDLogger,
): ProtocolEventResult {
  const action = handler.processEvent(event);
  switch (action.type) {
    case 'payload':
      handlers.onPayload?.(action.payload);
      return 'payload';
    case 'error':
      if (action.kind === 'MISSING_PAYLOAD' || action.kind === 'PROTOCOL_ERROR') {
        handlers.onError?.(DataSourceErrorKind.InvalidData, action.message);
        return 'error';
      }
      logger?.warn(action.message);
      return 'none';
    case 'goodbye':
      handlers.onGoodbye?.(action.reason, action.fallback);
      return 'goodbye';
    case 'serverError':
      handlers.onServerError?.(action.id, action.reason);
      return 'serverError';
    default:
      return 'none';
  }
}

/**
 * Applies each event to the protocol handler and dispatches its action.
 *
 * Informational protocol errors are logged and ignored. Only actionable
 * protocol errors reach `onError`.
 */
export function processProtocolEvents(
  handler: internal.ProtocolHandler,
  events: FDv2Event[],
  handlers: ProtocolEventHandlers,
  logger?: LDLogger,
): void {
  events.forEach((event) => processProtocolEvent(handler, event, handlers, logger));
}

const FDV1_PAYLOAD_ID = 'FDv1Fallback';

/** Builds the FDv2 event sequence that represents an FDv1 full transfer. */
export function fdv1FullTransferEvents(data: {
  flags?: { [name: string]: any };
  segments?: { [name: string]: any };
}): FDv2Event[] {
  const events: FDv2Event[] = [
    {
      event: 'server-intent',
      data: {
        payloads: [
          {
            id: FDV1_PAYLOAD_ID,
            target: 1,
            intentCode: 'xfer-full',
            reason: 'payload-missing',
          },
        ],
      },
    },
  ];

  Object.entries(data?.flags || []).forEach(([key, flag]) => {
    events.push({
      event: 'put-object',
      data: {
        kind: 'flag',
        key,
        version: flag.version || 1,
        object: flag,
      },
    });
  });

  Object.entries(data?.segments || []).forEach(([key, segment]) => {
    events.push({
      event: 'put-object',
      data: {
        kind: 'segment',
        key,
        version: segment.version || 1,
        object: segment,
      },
    });
  });

  events.push({
    event: 'payload-transferred',
    data: {
      // IMPORTANT: the selector MUST be empty or "live" data synchronizers
      // will not work as it would try to resume from a bogus state.
      state: '',
      version: 1,
      id: FDV1_PAYLOAD_ID,
    },
  });

  return events;
}
