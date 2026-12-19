import { CompositeDataSource, LDFlagDeliveryFallbackError } from '@launchdarkly/js-sdk-common';

import { DataSourceErrorKind, LDPollingError, subsystem } from '../../src';
import PollingProcessorFDv2 from '../../src/data_sources/PollingProcessorFDv2';
import Requestor from '../../src/data_sources/Requestor';
import TestLogger, { LogLevel } from '../Logger';

describe('given a polling processor', () => {
  const requestor = {
    requestAllData: jest.fn(),
    invalidateETagCache: jest.fn(),
  };
  const longInterval = 100000;
  const headers = {
    'x-ld-envid': 'envKey',
  };
  const allFDv2Events = {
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
  const fdv2JsonData = JSON.stringify(allFDv2Events);

  const allFDv1Data = {
    flags: { flagA: { version: 456 } },
    segments: { segmentA: { version: 789 } },
  };
  const fdv1JsonData = JSON.stringify(allFDv1Data);

  let processor: PollingProcessorFDv2;
  const mockDataCallback = jest.fn();
  const mockStatusCallback = jest.fn();

  beforeEach(() => {
    requestor.invalidateETagCache.mockClear();
    processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      longInterval,
      new TestLogger(),
    );
  });

  afterEach(() => {
    processor.stop();
    jest.restoreAllMocks();
  });

  it('makes no requests before being started', () => {
    expect(requestor.requestAllData).not.toHaveBeenCalled();
  });

  it('does not report a selectorless full payload as a basis', () => {
    const body = JSON.parse(fdv2JsonData);
    body.events[0].data.payloads[0] = { id: '', target: 0, intentCode: 'xfer-full' };
    body.events[2].data = { state: '', version: 0 };
    const dataCallback = jest.fn();
    const selectorlessProcessor = new PollingProcessorFDv2(
      { requestAllData: (cb: any) => cb(undefined, JSON.stringify(body)) } as Requestor,
      longInterval,
      new TestLogger(),
    );
    selectorlessProcessor.start(dataCallback, jest.fn());
    selectorlessProcessor.stop();
    expect(dataCallback).toHaveBeenCalledWith(
      false,
      expect.objectContaining({
        payload: expect.objectContaining({ type: 'full', state: '' }),
      }),
    );
  });

  it('polls immediately on start', () => {
    processor.start(mockDataCallback, mockStatusCallback);
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
    expect(mockDataCallback).not.toHaveBeenCalled();
    expect(mockStatusCallback).toHaveBeenNthCalledWith(1, subsystem.DataSourceState.Initializing);
  });

  it('calls callback on success', async () => {
    requestor.requestAllData = jest.fn((cb) => cb(undefined, fdv2JsonData, headers));
    let dataCallback;
    await new Promise<void>((resolve) => {
      dataCallback = jest.fn(() => {
        resolve();
      });

      processor.start(dataCallback, mockStatusCallback);
    });

    expect(dataCallback).toHaveBeenNthCalledWith(1, true, {
      initMetadata: {
        environmentId: 'envKey',
      },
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

  it('applies supported objects and ignores objects of unsupported kinds', () => {
    const logger = new TestLogger();
    processor = new PollingProcessorFDv2(requestor as unknown as Requestor, longInterval, logger);
    const body = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-full', id: 'mockId' }] },
        },
        {
          event: 'put-object',
          data: { kind: 'flag', key: 'flagA', version: 1, object: { key: 'flagA', version: 1 } },
        },
        {
          event: 'put-object',
          data: { kind: 'some-future-kind', key: 'futureA', version: 1, object: { foo: 1 } },
        },
        {
          event: 'delete-object',
          data: { kind: 'some-future-kind', key: 'futureB', version: 2 },
        },
        {
          event: 'put-object',
          data: { kind: 'segment', key: 'segA', version: 1, object: { key: 'segA', version: 1 } },
        },
        {
          event: 'payload-transferred',
          data: { state: 'mockState', version: 1 },
        },
      ],
    });
    requestor.requestAllData = jest.fn((cb) => cb(undefined, body, headers));
    const dataCallback = jest.fn();
    const statusCallback = jest.fn();

    // Poll a response that mixes supported and unsupported kinds.
    processor.start(dataCallback, statusCallback);

    // Only the supported objects are delivered, and the source reports valid without warnings.
    expect(dataCallback).toHaveBeenCalledTimes(1);
    expect(dataCallback.mock.calls[0][1].payload.updates).toEqual([
      { kind: 'flag', key: 'flagA', version: 1, object: { key: 'flagA', version: 1 } },
      { kind: 'segment', key: 'segA', version: 1, object: { key: 'segA', version: 1 } },
    ]);
    expect(statusCallback.mock.calls).toEqual([
      [subsystem.DataSourceState.Initializing],
      [subsystem.DataSourceState.Valid],
    ]);
    expect(logger.getCount(LogLevel.Warn)).toBe(0);
    expect(logger.getCount(LogLevel.Error)).toBe(0);
  });

  it('can process FDv1 data when configured to do so', async () => {
    processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      longInterval,
      new TestLogger(),
      true,
    );
    requestor.requestAllData = jest.fn((cb) => cb(undefined, fdv1JsonData, headers));
    let dataCallback;
    await new Promise<void>((resolve) => {
      dataCallback = jest.fn(() => {
        resolve();
      });

      processor.start(dataCallback, mockStatusCallback);
    });

    expect(dataCallback).toHaveBeenNthCalledWith(1, true, {
      initMetadata: {
        environmentId: 'envKey',
      },
      payload: {
        type: 'full',
        state: `FDv1Fallback`,
        updates: [
          {
            kind: `flag`,
            key: `flagA`,
            version: 456,
            object: { version: 456 },
          },
          {
            kind: `segment`,
            key: `segmentA`,
            version: 789,
            object: { version: 789 },
          },
        ],
        version: 1,
      },
    });
  });

  // On a 200 with the fallback header, the payload and the directive must arrive atomically
  // on the same dataCallback so CompositeDataSource can swap to FDv1 without losing either.
  it('attaches fallback marker to data callback when fallback header rides along on a 200', async () => {
    requestor.requestAllData = jest.fn((cb) => cb(undefined, fdv2JsonData, headers, true));

    let dataCallback: jest.Mock = jest.fn();
    const statusCallback = jest.fn();

    await new Promise<void>((resolve) => {
      dataCallback = jest.fn(() => {
        resolve();
      });
      processor.start(dataCallback, statusCallback);
    });

    // A single dataCallback invocation carries both the payload and the fallback marker.
    expect(dataCallback).toHaveBeenCalledTimes(1);
    expect(dataCallback).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        fallbackToFDv1: true,
        payload: expect.objectContaining({ type: 'full' }),
      }),
    );

    // No LDFlagDeliveryFallbackError on the status callback path -- the composite would
    // have disabled its handler before we got there.
    statusCallback.mock.calls.forEach((call: any[]) => {
      expect(call[1]).not.toBeInstanceOf(LDFlagDeliveryFallbackError);
    });

    // No subsequent poll should be scheduled. requestAllData was only called once.
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
  });

  // Malformed body + fallback header: the directive must be emitted before any
  // Interrupted/LDPollingError so the composite can engage FDv1 instead of retrying.
  it('emits the fallback directive before the malformed-body error so it is not dropped', async () => {
    requestor.requestAllData = jest.fn((cb) => cb(undefined, '{not json', headers, true));

    const dataCallback = jest.fn();
    const statusCallback = jest.fn();
    processor.start(dataCallback, statusCallback);

    await new Promise<void>((resolve) => setImmediate(resolve));

    // The very first non-Initializing status update carries the LDFlagDeliveryFallbackError.
    const errorCalls = statusCallback.mock.calls.filter(
      (call: any[]) => call[0] !== subsystem.DataSourceState.Initializing,
    );
    expect(errorCalls.length).toBeGreaterThan(0);
    expect(errorCalls[0][0]).toBe(subsystem.DataSourceState.Closed);
    expect(errorCalls[0][1]).toBeInstanceOf(LDFlagDeliveryFallbackError);

    // The processor must not schedule another poll.
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
  });

  // 200 + directive but the body parses to an event sequence that triggers an actionable
  // PayloadProcessor error (e.g. payload-transferred without a preceding server-intent).
  // The processor must still engage FDv1 -- the per-event error must not slip through as
  // a generic LDPollingError that the composite would treat as an ordinary failure.
  it('engages FDv1 when the PayloadProcessor reports an error and the directive is in flight', async () => {
    // payload-transferred without a server-intent is a PROTOCOL_ERROR (actionable).
    const protocolErrorEvents = {
      events: [
        {
          event: 'payload-transferred',
          data: { state: 'mockState', version: 1 },
        },
      ],
    };
    requestor.requestAllData = jest.fn((cb) =>
      cb(undefined, JSON.stringify(protocolErrorEvents), headers, true),
    );

    const dataCallback = jest.fn();
    const statusCallback = jest.fn();
    processor.start(dataCallback, statusCallback);

    await new Promise<void>((resolve) => setImmediate(resolve));

    // The terminal status emitted to the composite must be the FDv1-fallback error so that
    // CompositeDataSource engages FDv1 instead of falling through to the next FDv2 source.
    const errorCalls = statusCallback.mock.calls.filter((call: any[]) => call[1] !== undefined);
    expect(errorCalls.length).toBeGreaterThan(0);
    expect(errorCalls[errorCalls.length - 1][1]).toBeInstanceOf(LDFlagDeliveryFallbackError);

    // No LDPollingError must be reported -- that path would let the composite treat the
    // failure as an ordinary error and fall through to the next FDv2 source.
    statusCallback.mock.calls.forEach((call: any[]) => {
      expect(call[1]).not.toBeInstanceOf(LDPollingError);
    });
  });

  // Error response + directive: emit the directive and don't reschedule a poll, even
  // when the HTTP status would otherwise be recoverable.
  it('signals fallback on an error response without retrying', async () => {
    requestor.requestAllData = jest.fn((cb) => cb({ status: 500 }, undefined, headers, true));

    const statusCallback = jest.fn();
    processor.start(mockDataCallback, statusCallback);

    // Wait for the synchronous fallback emission.
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
    const lastCall = statusCallback.mock.calls[statusCallback.mock.calls.length - 1];
    expect(lastCall[0]).toBe(subsystem.DataSourceState.Closed);
    expect(lastCall[1]).toBeInstanceOf(LDFlagDeliveryFallbackError);
  });

  it('uses selectorGetter when provided', async () => {
    processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      longInterval,
      new TestLogger(),
      true,
    );
    requestor.requestAllData = jest.fn((cb) => cb(undefined, fdv2JsonData, headers));
    let dataCallback;
    await new Promise<void>((resolve) => {
      dataCallback = jest.fn(() => {
        resolve();
      });

      processor.start(dataCallback, mockStatusCallback, () => 'mockSelector');
    });

    expect(requestor.requestAllData).toHaveBeenNthCalledWith(1, expect.anything(), [
      { key: 'basis', value: 'mockSelector' },
    ]);
  });

  it('returns a polling response through the orchestrator synchronizer', async () => {
    requestor.requestAllData = jest.fn((cb) => cb(undefined, fdv2JsonData, headers));

    const result = await processor.next();

    expect(result).toMatchObject({
      type: 'changeSet',
      payload: { type: 'full', state: 'mockState' },
    });
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
    processor.close();
  });

  it('preserves the server fallback TTL through the orchestrator synchronizer', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(
        undefined,
        fdv2JsonData,
        { ...headers, 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '60' },
        true,
      ),
    );

    const result = await processor.next();

    expect(result).toMatchObject({
      type: 'changeSet',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 60000,
    });
    processor.close();
  });

  it('does not treat an empty 200 response as a successful poll', async () => {
    requestor.requestAllData = jest.fn((cb) => cb(undefined, '', headers, false, 200));

    const result = await processor.next();

    expect(result).toMatchObject({
      state: 'interrupted',
      errorInfo: expect.objectContaining({ kind: DataSourceErrorKind.InvalidData }),
    });
    processor.close();
  });

  it('classifies a network failure as a network error on the orchestrator path', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(new Error('ECONNRESET'), undefined, undefined, false),
    );

    const result = await processor.next();

    expect(result).toMatchObject({
      state: 'interrupted',
      failureClass: 'normal',
      errorInfo: expect.objectContaining({
        kind: DataSourceErrorKind.NetworkError,
        message: 'ECONNRESET',
      }),
    });
    processor.close();
  });

  it('treats a no-body response without a status as an unchanged poll', async () => {
    const shortProcessor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      0.05,
      new TestLogger(),
    );
    let callCount = 0;
    requestor.requestAllData = jest.fn((cb) => {
      callCount += 1;
      if (callCount === 1) {
        cb({ status: 500 }, undefined, headers);
      } else {
        // An older requestor supplies no status argument.
        cb(undefined, null, headers);
      }
    });

    const first = await shortProcessor.next();
    expect(first).toMatchObject({ state: 'interrupted' });

    const second = await shortProcessor.next();
    expect(second).toMatchObject({ state: 'valid' });
    shortProcessor.close();
  });

  it('returns shutdown when closed before the first read', async () => {
    requestor.requestAllData = jest.fn();

    processor.close();

    await expect(processor.next()).resolves.toMatchObject({ state: 'shutdown' });
    expect(requestor.requestAllData).not.toHaveBeenCalled();
  });

  it('reports recovery through the orchestrator synchronizer after an unchanged poll', async () => {
    const shortProcessor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      0.05,
      new TestLogger(),
    );
    let callCount = 0;
    requestor.requestAllData = jest.fn((cb) => {
      callCount += 1;
      if (callCount === 1) {
        cb({ status: 500 }, undefined, headers);
      } else {
        // A 304 has no body. It is still a successful poll.
        cb(undefined, null, headers, false, 304);
      }
    });

    const first = await shortProcessor.next();
    expect(first).toMatchObject({ state: 'interrupted' });

    const second = await shortProcessor.next();
    expect(second).toMatchObject({ state: 'valid' });
    shortProcessor.close();
  });

  it('does not report a successful poll after a payload processing error', () => {
    const badEvents = {
      events: [{ event: 'payload-transferred', data: { state: 'mockState', version: 1 } }],
    };
    requestor.requestAllData = jest.fn((cb) => cb(undefined, JSON.stringify(badEvents), headers));
    const dataCallback = jest.fn();
    const statusCallback = jest.fn();

    processor.start(dataCallback, statusCallback);

    const states = statusCallback.mock.calls.map((call) => call[0]);
    expect(states).toContain(subsystem.DataSourceState.Interrupted);
    expect(states).not.toContain(subsystem.DataSourceState.Valid);
  });

  it('drops the cached response after a payload processing error', () => {
    const badEvents = {
      events: [{ event: 'payload-transferred', data: { state: 'mockState', version: 1 } }],
    };
    requestor.requestAllData = jest.fn((cb) => cb(undefined, JSON.stringify(badEvents), headers));

    processor.start(mockDataCallback, mockStatusCallback);

    // A cached body that was never applied must not be revalidated forever.
    expect(requestor.invalidateETagCache).toHaveBeenCalledTimes(1);
  });

  it('drops the cached response after a malformed body', () => {
    requestor.requestAllData = jest.fn((cb) => cb(undefined, '{not json', headers));

    processor.start(mockDataCallback, mockStatusCallback);

    expect(requestor.invalidateETagCache).toHaveBeenCalledTimes(1);
  });

  it('drops the cached response after an empty 200 body', () => {
    requestor.requestAllData = jest.fn((cb) => cb(undefined, '', headers, false, 200));

    processor.start(mockDataCallback, mockStatusCallback);

    // An empty body was rejected, so it must not be revalidated by the next poll.
    expect(requestor.invalidateETagCache).toHaveBeenCalledTimes(1);
  });

  it('treats a response with no payload as an invalid poll', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(undefined, JSON.stringify({ events: [] }), headers),
    );

    const result = await processor.next();

    expect(result).toMatchObject({
      state: 'interrupted',
      errorInfo: expect.objectContaining({ kind: DataSourceErrorKind.InvalidData }),
    });
    expect(requestor.invalidateETagCache).toHaveBeenCalledTimes(1);
    processor.close();
  });

  it('reports only initialization for a callback-mode response with no payload', () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(undefined, JSON.stringify({ events: [] }), headers),
    );
    const dataCallback = jest.fn();
    const statusCallback = jest.fn();

    processor.start(dataCallback, statusCallback);

    expect(statusCallback.mock.calls).toEqual([[subsystem.DataSourceState.Initializing]]);
    expect(dataCallback).not.toHaveBeenCalled();
    expect(requestor.invalidateETagCache).toHaveBeenCalledTimes(1);
  });

  it('schedules the next poll from monotonic elapsed time when the wall clock moves backward', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2023-08-10T00:00:00Z'));
    try {
      let completeFirstPoll: (() => void) | undefined;
      requestor.requestAllData = jest.fn((cb) => {
        if (requestor.requestAllData.mock.calls.length === 1) {
          completeFirstPoll = () => cb(undefined, fdv2JsonData, headers);
        }
      });
      const dataCallback = jest.fn();
      const statusCallback = jest.fn();
      processor = new PollingProcessorFDv2(requestor as unknown as Requestor, 30, new TestLogger());

      processor.start(dataCallback, statusCallback);
      jest.advanceTimersByTime(1000);
      jest.setSystemTime(new Date('2023-08-09T00:00:00Z'));
      completeFirstPoll!();

      // One second of request time leaves the remainder of the 30-second interval.
      jest.advanceTimersByTime(28999);
      expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1);
      expect(requestor.requestAllData).toHaveBeenCalledTimes(2);
    } finally {
      processor.stop();
      jest.useRealTimers();
    }
  });
});

describe('given a polling processor with a short poll duration', () => {
  const requestor = {
    requestAllData: jest.fn(),
    invalidateETagCache: jest.fn(),
  };
  const shortInterval = 0.1;
  const headers = {
    'x-ld-envid': 'envKey',
  };
  const allEvents = {
    events: [
      {
        event: 'server-intent',
        data: { payloads: [{ code: 'xfer-full', id: 'mockId' }] },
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

  let testLogger: TestLogger;
  let processor: PollingProcessorFDv2;
  const mockDataCallback = jest.fn();
  const mockStatusCallback = jest.fn();

  beforeEach(() => {
    testLogger = new TestLogger();

    processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      shortInterval,
      testLogger,
    );
  });

  afterEach(() => {
    processor.stop();
    jest.resetAllMocks();
  });

  it('polls repeatedly', async () => {
    const expectedCalls = new Promise<void>((resolve) => {
      let callCount = 0;
      requestor.requestAllData = jest.fn((cb) => {
        cb(undefined, jsonData, headers);
        callCount += 1;
        if (callCount >= 5) {
          resolve();
        }
      });
    });

    processor.start(mockDataCallback, mockStatusCallback);
    await expectedCalls;
  });

  it.each<number>([400, 408, 429, 500, 503])(
    'continues polling after recoverable error',
    async (status) => {
      const expectedCalls = new Promise<void>((resolve) => {
        let callCount = 0;
        requestor.requestAllData = jest.fn((cb) => {
          cb({ status }, undefined);
          callCount += 1;
          if (callCount >= 5) {
            resolve();
          }
        });
      });

      processor.start(mockDataCallback, mockStatusCallback);
      await expectedCalls;

      expect(mockDataCallback).not.toHaveBeenCalled();
      expect(mockStatusCallback).toHaveBeenNthCalledWith(1, subsystem.DataSourceState.Initializing);
      // The processor retries on its own schedule, so the status has no error. An error would
      // tell the composite data source to restart the processor.
      expect(mockStatusCallback).toHaveBeenNthCalledWith(2, subsystem.DataSourceState.Interrupted);
      expect(requestor.requestAllData.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(testLogger.getCount(LogLevel.Error)).toBe(0);
      expect(testLogger.getCount(LogLevel.Warn)).toBeGreaterThan(2);
    },
  );

  it('continues polling after receiving invalid JSON', async () => {
    const expectedCalls = new Promise<void>((resolve) => {
      let callCount = 0;
      requestor.requestAllData = jest.fn((cb) => {
        cb(undefined, '{sad', headers);
        callCount += 1;
        if (callCount >= 5) {
          resolve();
        }
      });
    });

    processor.start(mockDataCallback, mockStatusCallback);
    await expectedCalls;

    expect(mockDataCallback).not.toHaveBeenCalled();
    expect(mockStatusCallback).toHaveBeenNthCalledWith(1, subsystem.DataSourceState.Initializing);
    expect(mockStatusCallback).toHaveBeenNthCalledWith(
      2,
      subsystem.DataSourceState.Interrupted,
      new LDPollingError(DataSourceErrorKind.ErrorResponse, `Malformed data in polling response`),
    );

    expect(requestor.requestAllData.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(testLogger.getCount(LogLevel.Error)).toBeGreaterThan(2);
  });

  it('reports Retry-After on a non-recoverable error response', () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb({ status: 401 }, undefined, { 'retry-after': '9' }),
    );
    processor.start(mockDataCallback, mockStatusCallback);

    expect(mockStatusCallback).toHaveBeenNthCalledWith(
      2,
      subsystem.DataSourceState.Closed,
      expect.objectContaining({ status: 401, serverDirectedDelay: 9000 }),
    );
  });

  it('reports Retry-After on a fallback error response', () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb({ status: 500 }, undefined, { 'x-ld-fd-fallback': 'true', 'retry-after': '7' }, true),
    );
    processor.start(mockDataCallback, mockStatusCallback);

    expect(mockStatusCallback).toHaveBeenNthCalledWith(
      2,
      subsystem.DataSourceState.Closed,
      expect.objectContaining({
        fdv1FallbackTtlMs: expect.any(Number),
        serverDirectedDelay: 7000,
      }),
    );
    expect(mockStatusCallback.mock.calls[1][1]).toBeInstanceOf(LDFlagDeliveryFallbackError);
  });

  it('reports Retry-After on a malformed polling response', () => {
    requestor.requestAllData = jest.fn((cb) => cb(undefined, '{sad', { 'retry-after': '5' }));
    processor.start(mockDataCallback, mockStatusCallback);

    expect(mockStatusCallback).toHaveBeenNthCalledWith(
      2,
      subsystem.DataSourceState.Interrupted,
      expect.objectContaining({ serverDirectedDelay: 5000 }),
    );
  });

  it.each<number | jest.DoneCallback>([401, 403])(
    'does not continue after non-recoverable error',
    (status, done) => {
      requestor.requestAllData = jest.fn((cb) =>
        cb(
          {
            status,
          },
          undefined,
        ),
      );
      processor.start(mockDataCallback, mockStatusCallback);
      expect(mockDataCallback).not.toHaveBeenCalled();
      expect(mockStatusCallback).toHaveBeenNthCalledWith(1, subsystem.DataSourceState.Initializing);
      expect(mockStatusCallback).toHaveBeenNthCalledWith(
        2,
        subsystem.DataSourceState.Closed,
        new LDPollingError(
          DataSourceErrorKind.ErrorResponse,
          status === 401
            ? `Received error ${status} (invalid SDK key) for polling request - giving up permanently`
            : `Received error ${status} for polling request - giving up permanently`,
          status as number,
          false,
        ),
      );
      setTimeout(() => {
        expect(requestor.requestAllData.mock.calls.length).toBe(1);
        expect(testLogger.getCount(LogLevel.Error)).toBe(1);
        (done as jest.DoneCallback)();
      }, 300);
    },
  );

  it('reports an interruption when polling error accessors throw', async () => {
    const error = {
      get status(): number {
        throw new Error('hostile status');
      },
      get message(): string {
        throw new Error('hostile message');
      },
    };
    requestor.requestAllData = jest.fn((cb) => cb(error, undefined, undefined));

    await expect(processor.next()).resolves.toMatchObject({
      state: 'interrupted',
      failureClass: 'normal',
    });
    processor.close();
  });

  it('keeps a typed polling error kind and directed delay without headers', async () => {
    jest.useFakeTimers();
    try {
      const error = new LDPollingError(
        DataSourceErrorKind.InvalidData,
        'bad data',
        undefined,
        true,
        12000,
      );
      requestor.requestAllData = jest.fn((cb) => cb(error, undefined, undefined));

      const pending = processor.next();
      await expect(pending).resolves.toMatchObject({
        state: 'interrupted',
        failureClass: 'normal',
        errorInfo: {
          kind: DataSourceErrorKind.InvalidData,
          message: 'bad data',
        },
        serverDirectedDelay: 12000,
      });
      expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(11999);
      expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1);
      expect(requestor.requestAllData).toHaveBeenCalledTimes(2);
    } finally {
      processor.close();
      jest.useRealTimers();
    }
  });

  it('uses a header delay when a typed polling error delay accessor throws', async () => {
    const error = new LDPollingError(DataSourceErrorKind.ErrorResponse, 'server error', 503, true);
    Object.defineProperty(error, 'serverDirectedDelay', {
      get() {
        throw new Error('hostile delay');
      },
    });
    requestor.requestAllData = jest.fn((cb) => cb(error, undefined, { 'retry-after': '12' }));

    await expect(processor.next()).resolves.toMatchObject({
      state: 'interrupted',
      failureClass: 'normal',
      errorInfo: {
        kind: DataSourceErrorKind.ErrorResponse,
        message: 'server error',
        statusCode: 503,
      },
      serverDirectedDelay: 12000,
    });
    processor.close();
  });
});

describe('given a polling synchronizer in a composite data source', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('does not poll again before the poll interval after an error response', async () => {
    const requestor = {
      requestAllData: jest.fn((cb) => cb({ status: 503 }, undefined)),
    };
    const dataSource = new CompositeDataSource(
      [],
      [() => new PollingProcessorFDv2(requestor as unknown as Requestor, 30, new TestLogger())],
      [],
    );
    const running = dataSource.start(jest.fn(), jest.fn());

    // Let the first poll fail and let less than one poll interval go by.
    await jest.advanceTimersByTimeAsync(29000);

    // The synchronizer made no request after the first one.
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);

    // Let the remainder of the poll interval go by.
    await jest.advanceTimersByTimeAsync(1000);

    // The synchronizer polls again.
    expect(requestor.requestAllData).toHaveBeenCalledTimes(2);

    await dataSource.stop();
    await running;
  });

  it('waits for a server-directed Retry-After delay before polling again', async () => {
    const requestor = {
      requestAllData: jest.fn((cb) => cb({ status: 503 }, undefined, { 'retry-after': '120' })),
    };
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
    );
    const pending = processor.next();

    await expect(pending).resolves.toMatchObject({
      state: 'interrupted',
      failureClass: 'normal',
      serverDirectedDelay: 120000,
    });
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(119999);
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(requestor.requestAllData).toHaveBeenCalledTimes(2);
    processor.close();
  });

  it('does not poll before the poll interval when Retry-After is shorter', async () => {
    const requestor = {
      requestAllData: jest.fn((cb) => cb({ status: 503 }, undefined, { 'retry-after': '2' })),
    };
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
    );
    const pending = processor.next();

    await expect(pending).resolves.toMatchObject({
      state: 'interrupted',
      serverDirectedDelay: 2000,
    });
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(29000);
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(requestor.requestAllData).toHaveBeenCalledTimes(2);
    processor.close();
  });

  it('uses the normal poll cadence after a successful response with Retry-After', async () => {
    const body = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-full', id: 'mockId' }] },
        },
        {
          event: 'payload-transferred',
          data: { state: 'mockState', version: 1 },
        },
      ],
    });
    const requestor = {
      requestAllData: jest.fn((cb) => cb(undefined, body, { 'retry-after': '120' }, false, 200)),
    };
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
    );

    await expect(processor.next()).resolves.toMatchObject({ type: 'changeSet' });
    await jest.advanceTimersByTimeAsync(29999);
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(requestor.requestAllData).toHaveBeenCalledTimes(2);
    processor.close();
  });

  it('uses Retry-After after a malformed polling response', async () => {
    const requestor = {
      requestAllData: jest.fn((cb) => cb(undefined, '{bad', { 'retry-after': '120' }, false, 200)),
      invalidateETagCache: jest.fn(),
    };
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
    );

    await expect(processor.next()).resolves.toMatchObject({ state: 'interrupted' });
    await jest.advanceTimersByTimeAsync(30000);
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(90000);
    expect(requestor.requestAllData).toHaveBeenCalledTimes(2);
    processor.close();
  });
});
