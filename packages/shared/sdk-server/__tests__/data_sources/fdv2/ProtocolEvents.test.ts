import { DataSourceErrorKind, internal } from '@launchdarkly/js-sdk-common';

import {
  fdv1FullTransferEvents,
  processProtocolEvents,
} from '../../../src/data_sources/fdv2/ProtocolEvents';
import TestLogger, { LogLevel } from '../../Logger';

function createHandler(): internal.ProtocolHandler {
  return internal.createProtocolHandler({
    flag: (flag: any) => flag,
    segment: (segment: any) => segment,
  });
}

describe('processProtocolEvents', () => {
  it('reports an actionable protocol error to the error handler', () => {
    const onError = jest.fn();
    processProtocolEvents(
      createHandler(),
      [{ event: 'payload-transferred', data: { state: 's1', version: 1 } }],
      { onError },
    );

    expect(onError).toHaveBeenCalledWith(
      DataSourceErrorKind.InvalidData,
      'A payload transferred has been received without an intent having been established.',
    );
  });

  it('logs an informational protocol error and does not call the error handler', () => {
    const logger = new TestLogger();
    const onError = jest.fn();
    processProtocolEvents(
      createHandler(),
      [{ event: 'unknown-event', data: {} }],
      { onError },
      logger,
    );

    expect(onError).not.toHaveBeenCalled();
    expect(logger.getCount(LogLevel.Warn)).toBe(1);
  });
});

describe('fdv1FullTransferEvents', () => {
  it('produces a full payload with an empty selector through the protocol handler', () => {
    const onPayload = jest.fn();
    processProtocolEvents(
      createHandler(),
      fdv1FullTransferEvents({
        flags: { flagA: { key: 'flagA', version: 2 } },
        segments: {},
      }),
      { onPayload },
    );

    expect(onPayload).toHaveBeenCalledWith({
      version: 1,
      state: '',
      type: 'full',
      updates: [{ kind: 'flag', key: 'flagA', version: 2, object: { key: 'flagA', version: 2 } }],
    });
  });
});
