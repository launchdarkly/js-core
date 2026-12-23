import { DataSourceErrorKind } from '../../../src/datasource';
import { createPayloadProcessor } from '../../../src/internal/fdv2/payloadProcessor';

describe('given a payload processor', () => {
  it('returns the first non-none result and ignores later events', () => {
    const processor = createPayloadProcessor({});

    expect(
      processor.processEvents([
        { event: 'unknown-event', data: {} },
        { event: 'goodbye', data: { reason: 'server shutdown' } },
        null as any,
      ]),
    ).toEqual({
      type: 'goodbye',
      reason: 'server shutdown',
      fallback: { fdv1Fallback: false },
    });
  });
});

describe('given a payload processor processing one event', () => {
  it('returns none until a payload is transferred', () => {
    const processor = createPayloadProcessor({ flag: (flag: any) => flag });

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
    ).toEqual({
      type: 'payload',
      payload: {
        version: 1,
        state: 's1',
        type: 'full',
        updates: [
          {
            kind: 'flag',
            key: 'flagA',
            version: 1,
            object: { on: true },
            deleted: undefined,
          },
        ],
      },
    });
  });

  it('returns goodbye and serverError for their events', () => {
    const processor = createPayloadProcessor({});

    expect(
      processor.processEvent({ event: 'goodbye', data: { reason: 'server shutdown' } }),
    ).toEqual({
      type: 'goodbye',
      reason: 'server shutdown',
      fallback: { fdv1Fallback: false },
    });
    expect(
      processor.processEvent({
        event: 'error',
        data: { reason: 'over rate limit', payload_id: 'p1' },
      }),
    ).toEqual({ type: 'serverError', id: 'p1', reason: 'over rate limit' });
  });

  it('returns error for an actionable protocol error', () => {
    const processor = createPayloadProcessor({});

    expect(
      processor.processEvent({ event: 'payload-transferred', data: { state: 's1', version: 1 } }),
    ).toEqual({
      type: 'error',
      errorKind: DataSourceErrorKind.InvalidData,
      message: expect.stringContaining('without an intent'),
    });
  });

  it('returns none for an informational error', () => {
    const processor = createPayloadProcessor({});

    expect(processor.processEvent({ event: 'unknown-event', data: {} })).toEqual({ type: 'none' });
  });
});
