import { EventListener, EventName, LDLogger } from '../../api';
import { DataSourceErrorKind } from '../../datasource';
import { GoodbyeListener, PayloadProcessor } from './payloadProcessor';
import { ObjProcessors, PayloadListener } from './protocolHandler';

/**
 * Interface for an event stream.  Only allows listening to events.
 */
export interface EventStream {
  addEventListener(type: EventName, listener: EventListener): void;
}

/**
 * A FDv2 PayloadStreamReader can be used to parse payloads from a stream of FDv2 events.  See {@link PayloadProcessor}
 * for more details.
 */
export class PayloadStreamReader {
  private _payloadProcessor: PayloadProcessor;

  /**
   * Creates a PayloadStreamReader
   *
   * @param eventStream event stream of FDv2 events
   * @param _objProcessors defines object processors for each object kind.
   * @param _errorHandler that will be called with parsing errors as they are encountered
   * @param _logger for logging
   */
  constructor(
    eventStream: EventStream,
    _objProcessors: ObjProcessors,
    private readonly _errorHandler?: (errorKind: DataSourceErrorKind, message: string) => void,
    private readonly _logger?: LDLogger,
  ) {
    this._attachHandler(eventStream, 'server-intent');
    this._attachHandler(eventStream, 'put-object');
    this._attachHandler(eventStream, 'delete-object');
    this._attachHandler(eventStream, 'payload-transferred');
    this._attachHandler(eventStream, 'goodbye');
    this._attachHandler(eventStream, 'error');
    this._payloadProcessor = new PayloadProcessor(_objProcessors, _errorHandler, _logger);
  }

  addPayloadListener(listener: PayloadListener) {
    this._payloadProcessor.addPayloadListener(listener);
  }

  removePayloadListener(listener: PayloadListener) {
    this._payloadProcessor.removePayloadListener(listener);
  }

  addGoodbyeListener(listener: GoodbyeListener) {
    this._payloadProcessor.addGoodbyeListener(listener);
  }

  private _attachHandler(stream: EventStream, eventName: string) {
    stream.addEventListener(eventName, async (event?: { data?: string }) => {
      if (event?.data) {
        this._logger?.debug(`Received ${eventName} event.  Data is ${event.data}`);
        try {
          this._payloadProcessor.processEvents([
            { event: eventName, data: JSON.parse(event.data) },
          ]);
        } catch {
          this._logger?.error(
            `Stream received data that was unable to be processed in "${eventName}" message`,
          );
          this._logger?.debug(`Data follows: ${event.data}`);
          this._errorHandler?.(DataSourceErrorKind.InvalidData, 'Malformed data in EventStream.');
        }
      } else if (eventName !== 'error') {
        // Missing data is a protocol violation for every type except 'error'. A connection
        // failure also dispatches under 'error' without data, and the transport owner handles
        // it. Only a server-sent error frame carries data.
        this._errorHandler?.(
          DataSourceErrorKind.InvalidData,
          'Event from EventStream missing data.',
        );
      }
    });
  }
}
