import { LDFlagDeliveryFallbackError } from '@launchdarkly/js-sdk-common';

import { DataSourceErrorKind, LDPollingError, subsystem } from '../../src';
import OneShotInitializerFDv2 from '../../src/data_sources/OneShotInitializerFDv2';
import Requestor from '../../src/data_sources/Requestor';
import TestLogger from '../Logger';

describe('given a one shot initializer', () => {
  const requestor = {
    requestAllData: jest.fn(),
  };
  const allEvents = {
    events: [
      {
        event: 'server-intent',
        data: { payloads: [{ intentCode: 'xfer-full', id: 'mockId' }] },
      },
      {
        event: 'put-object',
        data: {
          kind: 'flag',
          key: 'flagA',
          version: 123,
          object: { objectFieldA: 'objectValueA' },
        },
      },
      {
        event: 'payload-transferred',
        data: { state: 'mockState', version: 1 },
      },
    ],
  };
  const jsonData = JSON.stringify(allEvents);

  let initializer: OneShotInitializerFDv2;
  const mockDataCallback = jest.fn();
  const mockStatusCallback = jest.fn();
  let testLogger: TestLogger;

  beforeEach(() => {
    testLogger = new TestLogger();
    initializer = new OneShotInitializerFDv2(requestor as unknown as Requestor, testLogger);
  });

  afterEach(() => {
    initializer.stop();
    jest.restoreAllMocks();
  });

  it('makes no requests before being started', () => {
    expect(requestor.requestAllData).not.toHaveBeenCalled();
  });

  it('polls immediately on start', () => {
    initializer.start(mockDataCallback, mockStatusCallback);
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
    expect(mockDataCallback).not.toHaveBeenCalled();
    expect(mockStatusCallback).toHaveBeenNthCalledWith(1, subsystem.DataSourceState.Initializing);
  });

  it('calls callback on success', () => {
    requestor.requestAllData = jest.fn((cb) => cb(undefined, jsonData));
    initializer.start(mockDataCallback, mockStatusCallback);
    expect(mockDataCallback).toHaveBeenNthCalledWith(1, true, {
      initMetadata: undefined,
      payload: {
        type: 'full',
        state: `mockState`,
        updates: [
          {
            kind: `flag`,
            key: `flagA`,
            version: 123,
            object: { objectFieldA: 'objectValueA' },
          },
        ],
        version: 1,
      },
    });
  });

  it('does not report a selectorless full payload as a basis', () => {
    const body = JSON.parse(jsonData);
    body.events[0].data.payloads[0] = { id: '', target: 0, intentCode: 'xfer-full' };
    body.events[2].data = { state: '', version: 0 };
    requestor.requestAllData = jest.fn((cb) => cb(undefined, JSON.stringify(body)));
    initializer.start(mockDataCallback, mockStatusCallback);
    expect(mockDataCallback).toHaveBeenCalledWith(
      false,
      expect.objectContaining({
        payload: expect.objectContaining({ type: 'full', state: '' }),
      }),
    );
  });

  // On a 200 + directive, the payload and the directive must arrive atomically on the same
  // dataCallback so the composite can swap to FDv1 without losing either.
  it('applies the payload and signals fallback atomically on a 200 + directive', () => {
    const dataCb = jest.fn();
    const statusCb = jest.fn();
    requestor.requestAllData = jest.fn((cb) => cb(undefined, jsonData, undefined, true));
    initializer.start(dataCb, statusCb);

    // A single dataCallback invocation carries both the payload and the fallback marker.
    expect(dataCb).toHaveBeenCalledTimes(1);
    expect(dataCb).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        fallbackToFDv1: true,
        payload: expect.objectContaining({
          type: 'full',
          state: 'mockState',
        }),
      }),
    );

    // No LDFlagDeliveryFallbackError must be emitted via status callback when the
    // directive rides along on a payload -- the composite would have already disabled
    // its callback handler by the time we tried to emit it.
    statusCb.mock.calls.forEach((call: any[]) => {
      expect(call[1]).not.toBeInstanceOf(LDFlagDeliveryFallbackError);
    });
  });

  // Error response + directive: there is no payload to apply, but the directive must still
  // engage FDv1 instead of being treated as an ordinary error.
  it('signals fallback when an error response carries the fallback directive', () => {
    const dataCb = jest.fn();
    const statusCb = jest.fn();
    requestor.requestAllData = jest.fn((cb) =>
      cb({ status: 500, message: 'Internal Server Error' }, undefined, undefined, true),
    );
    initializer.start(dataCb, statusCb);

    expect(dataCb).not.toHaveBeenCalled();
    const lastCall = statusCb.mock.calls[statusCb.mock.calls.length - 1];
    expect(lastCall[0]).toBe(subsystem.DataSourceState.Closed);
    expect(lastCall[1]).toBeInstanceOf(LDFlagDeliveryFallbackError);
  });

  // 200 + directive but the body parses to an event sequence that triggers an actionable
  // PayloadProcessor error. The initializer must still engage FDv1 -- the per-event error
  // must not slip through as a generic LDPollingError.
  it('engages FDv1 when the PayloadProcessor reports an error and the directive is in flight', () => {
    const dataCb = jest.fn();
    const statusCb = jest.fn();
    // payload-transferred without a server-intent triggers PROTOCOL_ERROR (actionable).
    const protocolErrorEvents = {
      events: [
        {
          event: 'payload-transferred',
          data: { state: 'mockState', version: 1 },
        },
      ],
    };
    requestor.requestAllData = jest.fn((cb) =>
      cb(undefined, JSON.stringify(protocolErrorEvents), undefined, true),
    );
    initializer.start(dataCb, statusCb);

    // The terminal status emitted to the composite must be the FDv1-fallback error.
    const errorCalls = statusCb.mock.calls.filter((call: any[]) => call[1] !== undefined);
    expect(errorCalls.length).toBeGreaterThan(0);
    expect(errorCalls[errorCalls.length - 1][1]).toBeInstanceOf(LDFlagDeliveryFallbackError);
    statusCb.mock.calls.forEach((call: any[]) => {
      expect(call[1]).not.toBeInstanceOf(LDPollingError);
    });
  });

  // Malformed body + directive: the parse failure must not suppress the directive.
  it('still signals fallback when the body cannot be parsed', () => {
    const dataCb = jest.fn();
    const statusCb = jest.fn();
    requestor.requestAllData = jest.fn((cb) => cb(undefined, '{not json', undefined, true));
    initializer.start(dataCb, statusCb);

    expect(dataCb).not.toHaveBeenCalled();
    const lastCall = statusCb.mock.calls[statusCb.mock.calls.length - 1];
    expect(lastCall[0]).toBe(subsystem.DataSourceState.Closed);
    expect(lastCall[1]).toBeInstanceOf(LDFlagDeliveryFallbackError);
  });

  it('forwards Retry-After from an error response', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb({ status: 503 }, undefined, { 'retry-after': '15' }),
    );

    const result = await initializer.run();

    expect(result).toMatchObject({
      state: 'shutdown',
      failureClass: 'normal',
      serverDirectedDelay: 15000,
      errorInfo: expect.objectContaining({ statusCode: 503 }),
    });
  });

  it('forwards Retry-After from a fallback error response', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb({ status: 500 }, undefined, { 'retry-after': '20' }, true),
    );

    const result = await initializer.run();

    expect(result).toMatchObject({
      state: 'shutdown',
      fdv1Fallback: true,
      serverDirectedDelay: 20000,
    });
  });

  it('reports Retry-After on a malformed response', () => {
    const statusCb = jest.fn();
    requestor.requestAllData = jest.fn((cb) => cb(undefined, '{not json', { 'retry-after': '4' }));
    initializer.start(jest.fn(), statusCb);

    const lastCall = statusCb.mock.calls[statusCb.mock.calls.length - 1];
    expect(lastCall[0]).toBe(subsystem.DataSourceState.Closed);
    expect(lastCall[1]).toBeInstanceOf(LDPollingError);
    expect(lastCall[1].serverDirectedDelay).toEqual(4000);
  });

  // A result-producing event ends processing. A trailing actionable error after a
  // completed full payload is ignored, so the full payload is still applied.
  it('applies a completed full payload when a trailing event is an actionable error', async () => {
    const trailingErrorEvents = {
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-full', id: 'mockId' }] },
        },
        {
          event: 'put-object',
          data: {
            kind: 'flag',
            key: 'flagA',
            version: 123,
            object: { objectFieldA: 'objectValueA' },
          },
        },
        {
          event: 'payload-transferred',
          data: { state: 'mockState', version: 1 },
        },
        // An empty payloads array is an actionable MISSING_PAYLOAD error.
        {
          event: 'server-intent',
          data: { payloads: [] },
        },
      ],
    };
    requestor.requestAllData = jest.fn((cb) => cb(undefined, JSON.stringify(trailingErrorEvents)));

    const result = await initializer.run();

    expect(result).toMatchObject({
      type: 'changeSet',
      payload: { type: 'full', state: 'mockState' },
    });
    initializer.close();
  });

  it('applies a completed full payload and ignores a later event that throws', async () => {
    const trailingInvalidEvent = {
      events: [...allEvents.events, null],
    };
    requestor.requestAllData = jest.fn((cb) => cb(undefined, JSON.stringify(trailingInvalidEvent)));

    const result = await initializer.run();

    expect(result).toMatchObject({
      type: 'changeSet',
      payload: { type: 'full', state: 'mockState' },
    });
    initializer.close();
  });

  it('reports interrupted without applying data when an error precedes the payload', () => {
    const errorFirstEvents = {
      events: [
        // An empty payloads array is an actionable MISSING_PAYLOAD error.
        {
          event: 'server-intent',
          data: { payloads: [] },
        },
        null,
        {
          event: 'put-object',
          data: {
            kind: 'flag',
            key: 'flagA',
            version: 123,
            object: { objectFieldA: 'objectValueA' },
          },
        },
        {
          event: 'payload-transferred',
          data: { state: 'mockState', version: 1 },
        },
      ],
    };
    requestor.requestAllData = jest.fn((cb) => cb(undefined, JSON.stringify(errorFirstEvents)));
    const dataCallback = jest.fn();
    const statusCallback = jest.fn();

    initializer.start(dataCallback, statusCallback);

    expect(dataCallback).not.toHaveBeenCalled();
    expect(statusCallback).toHaveBeenLastCalledWith(
      subsystem.DataSourceState.Interrupted,
      expect.any(LDPollingError),
    );
    initializer.close();
  });

  it('applies a payload when a goodbye precedes it', async () => {
    const goodbyeFirstEvents = {
      events: [
        { event: 'goodbye', data: { reason: 'migrate', protocolFallbackTTL: 60 } },
        ...allEvents.events,
      ],
    };
    requestor.requestAllData = jest.fn((cb) => cb(undefined, JSON.stringify(goodbyeFirstEvents)));

    const result = await initializer.run();

    expect(result).toMatchObject({
      type: 'changeSet',
      payload: { type: 'full', state: 'mockState' },
    });
    initializer.close();
  });

  it('does not apply a payload that follows a server error', () => {
    const errorFirstEvents = {
      events: [
        { event: 'error', data: { id: 'payload-1', reason: 'server failed' } },
        null,
        ...allEvents.events,
      ],
    };
    requestor.requestAllData = jest.fn((cb) => cb(undefined, JSON.stringify(errorFirstEvents)));
    const dataCallback = jest.fn();
    const statusCallback = jest.fn();

    initializer.start(dataCallback, statusCallback);

    expect(dataCallback).not.toHaveBeenCalled();
    expect(statusCallback).toHaveBeenLastCalledWith(
      subsystem.DataSourceState.Interrupted,
      expect.objectContaining({ message: 'server failed' }),
    );
    initializer.close();
  });

  it('returns the fetched payload from the orchestrator initializer', async () => {
    requestor.requestAllData = jest.fn((cb) => cb(undefined, jsonData));

    const result = await initializer.run();

    expect(result).toMatchObject({
      type: 'changeSet',
      payload: { type: 'full', state: 'mockState' },
      fdv1Fallback: false,
    });
    initializer.close();
  });

  it('emits the fallback directive once for repeated errors', () => {
    const body = JSON.stringify({
      events: [
        { event: 'payload-transferred', data: { state: 'a', version: 1 } },
        { event: 'payload-transferred', data: { state: 'b', version: 2 } },
      ],
    });
    requestor.requestAllData = jest.fn((cb) =>
      cb(undefined, body, { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '60' }, true, {
        fdv1Fallback: true,
        fdv1FallbackTtlMs: 60000,
      }),
    );
    const statusCallback = jest.fn();
    initializer.start(jest.fn(), statusCallback);

    const closedCalls = statusCallback.mock.calls.filter(
      (call) => call[0] === subsystem.DataSourceState.Closed,
    );
    expect(closedCalls).toHaveLength(1);
    expect(closedCalls[0][1]).toBeInstanceOf(LDFlagDeliveryFallbackError);
  });

  it('emits the fallback directive when a response carries no payload', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(
        undefined,
        JSON.stringify({ events: [] }),
        { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '60' },
        true,
        { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 },
      ),
    );

    const result = await initializer.run();

    expect(result).toMatchObject({
      type: 'status',
      state: 'shutdown',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 60000,
    });
  });

  it('keeps the HTTP status on a fallback error from the requestor', async () => {
    const error = new LDFlagDeliveryFallbackError(
      DataSourceErrorKind.ErrorResponse,
      'fallback',
      401,
      60000,
    );
    requestor.requestAllData = jest.fn((cb) =>
      cb(error, undefined, {}, true, { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 }, 401),
    );

    const result = await initializer.run();

    expect(result).toMatchObject({
      state: 'shutdown',
      failureClass: 'unexpected',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 60000,
      errorInfo: expect.objectContaining({ statusCode: 401, message: 'fallback' }),
    });
  });

  it('classifies a statusless failure as a network error', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(new Error('ECONNRESET'), undefined, undefined, false),
    );

    const result = await initializer.run();

    expect(result).toMatchObject({
      state: 'shutdown',
      errorInfo: expect.objectContaining({ kind: DataSourceErrorKind.NetworkError }),
    });
  });

  it('returns shutdown when closed before the first run', async () => {
    requestor.requestAllData = jest.fn();

    initializer.close();

    await expect(initializer.run()).resolves.toMatchObject({ state: 'shutdown' });
    expect(requestor.requestAllData).not.toHaveBeenCalled();
  });

  it('reads the server TTL from headers with the prior requestor callback signature', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(
        undefined,
        jsonData,
        { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '45' },
        true,
        200,
      ),
    );

    const result = await initializer.run();

    expect(result).toMatchObject({ fdv1Fallback: true, fdv1FallbackTtlMs: 45000 });
    initializer.close();
  });

  it('reads the server TTL from headers when the directive argument is omitted', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(undefined, jsonData, { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '45' }, true),
    );

    const result = await initializer.run();

    expect(result).toMatchObject({
      type: 'changeSet',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 45000,
    });
    initializer.close();
  });

  it('keeps the response status from a legacy numeric fifth argument', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(new Error('body read failed'), undefined, undefined, false, 401),
    );

    const result = await initializer.run();

    expect(result).toMatchObject({
      state: 'shutdown',
      failureClass: 'unexpected',
      errorInfo: expect.objectContaining({
        kind: DataSourceErrorKind.ErrorResponse,
        statusCode: 401,
      }),
    });
    initializer.close();
  });

  it('keeps the response status from a legacy numeric fifth argument on a fallback error', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(new Error('body read failed'), undefined, { 'x-ld-fd-fallback': 'true' }, true, 401),
    );

    const result = await initializer.run();

    expect(result).toMatchObject({
      state: 'shutdown',
      failureClass: 'unexpected',
      fdv1Fallback: true,
      errorInfo: expect.objectContaining({ statusCode: 401 }),
    });
    initializer.close();
  });

  it('keeps the response status on a body-read failure', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(new Error('body read failed'), undefined, undefined, false, undefined, 401),
    );

    const result = await initializer.run();

    expect(result).toMatchObject({
      state: 'shutdown',
      failureClass: 'unexpected',
      errorInfo: expect.objectContaining({
        kind: DataSourceErrorKind.ErrorResponse,
        statusCode: 401,
      }),
    });
    initializer.close();
  });

  it('returns the server TTL with a payload directive', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(undefined, jsonData, undefined, true, {
        fdv1Fallback: true,
        fdv1FallbackTtlMs: 60000,
      }),
    );

    const result = await initializer.run();

    expect(result).toMatchObject({ fdv1Fallback: true, fdv1FallbackTtlMs: 60000 });
    initializer.close();
  });
  it('propagates a throwing data callback instead of reporting malformed data', () => {
    const statusCb = jest.fn();
    const dataCb = jest.fn(() => {
      throw new Error('consumer failed');
    });
    requestor.requestAllData = jest.fn((cb) => cb(undefined, jsonData, undefined, true));

    expect(() => initializer.start(dataCb, statusCb)).toThrow('consumer failed');
    statusCb.mock.calls.forEach((call: any[]) => {
      expect(call[0]).not.toBe(subsystem.DataSourceState.Closed);
    });
  });

  it('propagates a throwing valid status callback', () => {
    requestor.requestAllData = jest.fn((cb) => cb(undefined, jsonData));
    const statusCb = jest.fn((state: any) => {
      if (state === subsystem.DataSourceState.Valid) {
        throw new Error('status failed');
      }
    });

    expect(() => initializer.start(jest.fn(), statusCb)).toThrow('status failed');
  });

  it('ignores a second requestor callback after a consumer callback throws', () => {
    const statusCb = jest.fn();
    const dataCb = jest.fn(() => {
      throw new Error('consumer failed');
    });
    requestor.requestAllData = jest.fn((cb) => {
      try {
        cb(undefined, jsonData);
      } catch {
        cb(new Error('transport failure'));
      }
    });

    expect(() => initializer.start(dataCb, statusCb)).not.toThrow();
    expect(dataCb).toHaveBeenCalledTimes(1);
    const closedCalls = statusCb.mock.calls.filter(
      ([state]) => state === subsystem.DataSourceState.Closed,
    );
    expect(closedCalls).toHaveLength(0);
  });
});
