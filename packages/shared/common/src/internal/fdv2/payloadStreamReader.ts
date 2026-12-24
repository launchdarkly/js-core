import { EventListener, EventName, LDLogger } from '../../api';
import { DataSourceErrorKind } from '../../datasource';
import { createPayloadProcessor, PayloadEventResult } from './payloadProcessor';
import { ObjProcessors } from './protocolHandler';

/**
 * Interface for an event stream.  Only allows listening to events.
 */
export interface EventStream {
  addEventListener(type: EventName, listener: EventListener): void;
}

/**
 * Attaches FDv2 event handlers to a stream and parses each event into a
 * PayloadEventResult for the caller.
 */
export function createPayloadStreamReader(
  eventStream: EventStream,
  objProcessors: ObjProcessors,
  onResult: (result: PayloadEventResult) => void,
  logger?: LDLogger,
): void {
  const payloadProcessor = createPayloadProcessor(objProcessors, logger);

  function attachHandler(stream: EventStream, eventName: string) {
    stream.addEventListener(eventName, async (event?: { data?: string }) => {
      let result: PayloadEventResult = { type: 'none' };
      if (event?.data) {
        logger?.debug(`Received ${eventName} event.  Data is ${event.data}`);
        try {
          result = payloadProcessor.processEvents([
            { event: eventName, data: JSON.parse(event.data) },
          ]);
        } catch {
          logger?.error(
            `Stream received data that was unable to be processed in "${eventName}" message`,
          );
          logger?.debug(`Data follows: ${event.data}`);
          result = {
            type: 'error',
            errorKind: DataSourceErrorKind.InvalidData,
            message: 'Malformed data in EventStream.',
          };
        }
      } else if (eventName !== 'error') {
        // Missing data is a protocol violation for every type except 'error'. A connection
        // failure also dispatches under 'error' without data, and the transport owner handles
        // it. Only a server-sent error frame carries data.
        result = {
          type: 'error',
          errorKind: DataSourceErrorKind.InvalidData,
          message: 'Event from EventStream missing data.',
        };
      }
      if (result.type !== 'none') {
        onResult(result);
      }
    });
  }

  attachHandler(eventStream, 'server-intent');
  attachHandler(eventStream, 'put-object');
  attachHandler(eventStream, 'delete-object');
  attachHandler(eventStream, 'payload-transferred');
  attachHandler(eventStream, 'goodbye');
  attachHandler(eventStream, 'error');
}
