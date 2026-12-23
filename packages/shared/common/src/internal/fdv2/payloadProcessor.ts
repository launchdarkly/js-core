import { LDLogger } from '../../api';
import { DataSourceErrorKind } from '../../datasource';
import { FallbackDirective } from './fallbackDirective';
import { FDv2Event } from './proto';
import {
  createProtocolHandler,
  ObjProcessors,
  PayloadListener,
  ProtocolErrorKind,
} from './protocolHandler';

/**
 * Errors that indicate a problem with the data or protocol flow and should
 * be reported to the error handler. Informational errors like UNKNOWN_EVENT
 * are intentionally excluded to preserve forward compatibility — older SDKs
 * should silently ignore new event types added to the protocol.
 */
function isActionableError(kind: ProtocolErrorKind): boolean {
  return kind === 'MISSING_PAYLOAD' || kind === 'PROTOCOL_ERROR';
}

/** A server-initiated disconnect was received. */
export type GoodbyeListener = (reason: string, fallback: FallbackDirective) => void;

/** A server-side application error was received. */
export type ServerErrorListener = (id: string | undefined, reason: string) => void;

/** The result of processing one FDv2 event. */
export type PayloadEventResult =
  | { type: 'none' }
  | { type: 'payload' }
  | { type: 'goodbye' }
  | { type: 'serverError' }
  | { type: 'error' };

/**
 * Parses payloads from a stream of FDv2 events by delegating to a protocol handler.
 * Sends completed payloads to registered listeners.
 * Invalid event sequences may be dropped silently, but the processor will continue to operate.
 */
export class PayloadProcessor {
  private _listeners: PayloadListener[] = [];
  private _goodbyeListeners: GoodbyeListener[] = [];
  private _serverErrorListeners: ServerErrorListener[] = [];
  private readonly _handler;

  constructor(
    objProcessors: ObjProcessors,
    private readonly _errorHandler?: (errorKind: DataSourceErrorKind, message: string) => void,
    private readonly _logger?: LDLogger,
  ) {
    this._handler = createProtocolHandler(objProcessors, _logger);
  }

  addPayloadListener(listener: PayloadListener) {
    this._listeners.push(listener);
  }

  removePayloadListener(listener: PayloadListener) {
    const index = this._listeners.indexOf(listener, 0);
    if (index > -1) {
      this._listeners.splice(index, 1);
    }
  }

  addGoodbyeListener(listener: GoodbyeListener) {
    this._goodbyeListeners.push(listener);
  }

  addServerErrorListener(listener: ServerErrorListener) {
    this._serverErrorListeners.push(listener);
  }

  processEvent(event: FDv2Event): PayloadEventResult {
    const action = this._handler.processEvent(event);
    switch (action.type) {
      case 'payload':
        this._listeners.forEach((it) => it(action.payload));
        return { type: 'payload' };
      case 'error':
        if (isActionableError(action.kind)) {
          this._errorHandler?.(DataSourceErrorKind.InvalidData, action.message);
          return { type: 'error' };
        }
        this._logger?.warn(action.message);
        return { type: 'none' };
      case 'goodbye':
        this._goodbyeListeners.forEach((it) => it(action.reason, action.fallback));
        return { type: 'goodbye' };
      case 'serverError':
        this._serverErrorListeners.forEach((it) => it(action.id, action.reason));
        return { type: 'serverError' };
      default:
        return { type: 'none' };
    }
  }

  processEvents(events: FDv2Event[]) {
    events.forEach((event) => this.processEvent(event));
  }
}
