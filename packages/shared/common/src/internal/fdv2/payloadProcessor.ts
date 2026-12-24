import { LDLogger } from '../../api';
import { DataSourceErrorKind } from '../../datasource';
import { FallbackDirective } from './fallbackDirective';
import { FDv2Event } from './proto';
import {
  createProtocolHandler,
  ObjProcessors,
  Payload,
  ProtocolErrorKind,
} from './protocolHandler';

/**
 * Errors that indicate a problem with the data or protocol flow. They are
 * returned as error results. Informational errors like UNKNOWN_EVENT are
 * intentionally excluded to preserve forward compatibility: older SDKs should
 * silently ignore new event types added to the protocol.
 */
function isActionableError(kind: ProtocolErrorKind): boolean {
  return kind === 'MISSING_PAYLOAD' || kind === 'PROTOCOL_ERROR';
}

/** The result of processing one FDv2 event. */
export type PayloadEventResult =
  | { type: 'none' }
  | { type: 'payload'; payload: Payload }
  | { type: 'goodbye'; reason: string; fallback: FallbackDirective }
  | { type: 'serverError'; id?: string; reason: string }
  | { type: 'error'; errorKind: DataSourceErrorKind; message: string };

/**
 * Parses payloads from a stream of FDv2 events by delegating to a protocol handler.
 * Each event returns the result the caller should act on. Invalid event sequences
 * may be dropped silently, but the processor will continue to operate.
 */
export interface PayloadProcessor {
  processEvent(event: FDv2Event): PayloadEventResult;
  processEvents(events: FDv2Event[]): PayloadEventResult;
}

export function createPayloadProcessor(
  objProcessors: ObjProcessors,
  logger?: LDLogger,
): PayloadProcessor {
  const handler = createProtocolHandler(objProcessors, logger);

  function processEvent(event: FDv2Event): PayloadEventResult {
    const action = handler.processEvent(event);
    switch (action.type) {
      case 'payload':
        return { type: 'payload', payload: action.payload };
      case 'error':
        if (isActionableError(action.kind)) {
          return {
            type: 'error',
            errorKind: DataSourceErrorKind.InvalidData,
            message: action.message,
          };
        }
        logger?.warn(action.message);
        return { type: 'none' };
      case 'goodbye':
        return { type: 'goodbye', reason: action.reason, fallback: action.fallback };
      case 'serverError':
        return { type: 'serverError', id: action.id, reason: action.reason };
      default:
        return { type: 'none' };
    }
  }

  return {
    processEvent,
    processEvents(events: FDv2Event[]): PayloadEventResult {
      for (const event of events) {
        const result = processEvent(event);
        if (result.type !== 'none') {
          return result;
        }
      }
      return { type: 'none' };
    },
  };
}
