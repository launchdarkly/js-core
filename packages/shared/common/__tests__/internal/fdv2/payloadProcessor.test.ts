import { PayloadProcessor } from '../../../src/internal/fdv2/payloadProcessor';

describe('given a payload processor with terminal-action listeners', () => {
  it('surfaces a goodbye action to the goodbye listener', () => {
    const errorHandler = jest.fn();
    const goodbyeListener = jest.fn();
    const processor = new PayloadProcessor({}, errorHandler);
    processor.addGoodbyeListener(goodbyeListener);

    processor.processEvents([{ event: 'goodbye', data: { reason: 'server shutdown' } }]);

    expect(goodbyeListener).toHaveBeenCalledWith('server shutdown', { fdv1Fallback: false });
    expect(errorHandler).not.toHaveBeenCalled();
  });

  it('surfaces a server error action to the server error listener', () => {
    const errorHandler = jest.fn();
    const serverErrorListener = jest.fn();
    const processor = new PayloadProcessor({}, errorHandler);
    processor.addServerErrorListener(serverErrorListener);

    processor.processEvents([
      { event: 'error', data: { reason: 'over rate limit', payload_id: 'p1' } },
    ]);

    expect(serverErrorListener).toHaveBeenCalledWith('p1', 'over rate limit');
    expect(errorHandler).not.toHaveBeenCalled();
  });
});

describe('given a payload processor processing one event', () => {
  it('returns none until a payload is transferred', () => {
    const payloadListener = jest.fn();
    const processor = new PayloadProcessor({ flag: (flag: any) => flag });
    processor.addPayloadListener(payloadListener);

    expect(
      processor.processEvent({
        event: 'server-intent',
        data: { payloads: [{ intentCode: 'xfer-full', id: 'p1' }] },
      }),
    ).toEqual({ type: 'none' });
    expect(
      processor.processEvent({
        event: 'put-object',
        data: { kind: 'flag', key: 'flagA', version: 1, object: { on: true } },
      }),
    ).toEqual({ type: 'none' });
    expect(
      processor.processEvent({ event: 'payload-transferred', data: { state: 's1', version: 1 } }),
    ).toEqual({ type: 'payload' });
    expect(payloadListener).toHaveBeenCalledTimes(1);
  });

  it('returns goodbye and serverError for their events', () => {
    const processor = new PayloadProcessor({});

    expect(
      processor.processEvent({ event: 'goodbye', data: { reason: 'server shutdown' } }),
    ).toEqual({ type: 'goodbye' });
    expect(
      processor.processEvent({
        event: 'error',
        data: { reason: 'over rate limit', payload_id: 'p1' },
      }),
    ).toEqual({ type: 'serverError' });
  });

  it('returns error for an actionable protocol error', () => {
    const errorHandler = jest.fn();
    const processor = new PayloadProcessor({}, errorHandler);

    expect(
      processor.processEvent({ event: 'payload-transferred', data: { state: 's1', version: 1 } }),
    ).toEqual({ type: 'error' });
    expect(errorHandler).toHaveBeenCalledTimes(1);
  });

  it('returns none for an informational error', () => {
    const errorHandler = jest.fn();
    const processor = new PayloadProcessor({}, errorHandler);

    expect(processor.processEvent({ event: 'unknown-event', data: {} })).toEqual({ type: 'none' });
    expect(errorHandler).not.toHaveBeenCalled();
  });
});
