import { CompositeDataSource, LDFlagDeliveryFallbackError } from '@launchdarkly/js-sdk-common';

import { DataSourceErrorKind, LDPollingError, subsystem } from '../../src';
import PollingProcessorFDv2 from '../../src/data_sources/PollingProcessorFDv2';
import Requestor from '../../src/data_sources/Requestor';
import TestLogger, { LogLevel } from '../Logger';

describe('given a polling processor', () => {
  const requestor = {
    requestAllData: jest.fn(),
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
  // on the same dataCallback so the orchestrator can engage FDv1 without losing either.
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

    // The terminal status must be the FDv1-fallback error so the orchestrator engages
    // FDv1 instead of moving on to the next FDv2 source.
    const errorCalls = statusCallback.mock.calls.filter((call: any[]) => call[1] !== undefined);
    expect(errorCalls.length).toBeGreaterThan(0);
    expect(errorCalls[errorCalls.length - 1][1]).toBeInstanceOf(LDFlagDeliveryFallbackError);

    // No LDPollingError must be reported -- that path would let the orchestrator treat
    // the failure as an ordinary error and move on to the next FDv2 source.
    statusCallback.mock.calls.forEach((call: any[]) => {
      expect(call[1]).not.toBeInstanceOf(LDPollingError);
    });
  });

  // A fallback-marked payload goes through the same all-or-nothing buffering as
  // any other payload. A trailing actionable error in the same poll must
  // suppress the payload instead of delivering it alongside the fallback signal.
  it('suppresses a fallback-marked payload when the same poll ends in an actionable error', async () => {
    const mixedEvents = {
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
    requestor.requestAllData = jest.fn((cb) =>
      cb(undefined, JSON.stringify(mixedEvents), headers, true),
    );

    const dataCallback = jest.fn();
    const statusCallback = jest.fn();
    processor.start(dataCallback, statusCallback);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(dataCallback).not.toHaveBeenCalled();
    expect(statusCallback).toHaveBeenCalledWith(
      subsystem.DataSourceState.Closed,
      expect.any(LDFlagDeliveryFallbackError),
    );
    expect(statusCallback).not.toHaveBeenCalledWith(subsystem.DataSourceState.Valid);
  });

  // A valid body that produces zero payloads (e.g. a heartbeat-only response) has no data
  // callback to carry the directive, so the fallback must be surfaced explicitly instead of
  // being silently dropped while the processor waits forever.
  it('signals fallback on a zero-payload response with the fallback directive', async () => {
    requestor.requestAllData = jest.fn((cb) => cb(undefined, '{"events":[]}', headers, true));

    const dataCallback = jest.fn();
    const statusCallback = jest.fn();
    processor.start(dataCallback, statusCallback);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(dataCallback).not.toHaveBeenCalled();
    const errorCalls = statusCallback.mock.calls.filter(
      (call: any[]) => call[0] !== subsystem.DataSourceState.Initializing,
    );
    expect(errorCalls.length).toBeGreaterThan(0);
    expect(errorCalls[0][0]).toBe(subsystem.DataSourceState.Closed);
    expect(errorCalls[0][1]).toBeInstanceOf(LDFlagDeliveryFallbackError);

    // The processor must not schedule another poll after handing off to FDv1.
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
  });

  // The FDv1 fallback source must keep its own polling cadence when a response carries a
  // repeated directive, even one that arrives on a body with no flag or segment content.
  it('keeps polling in FDv1 mode when a zero-event body carries the directive', async () => {
    jest.useFakeTimers();
    const fdv1Processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      1,
      new TestLogger(),
      true,
    );
    requestor.requestAllData = jest.fn((cb) => cb(undefined, '{"events":[]}', headers, true));

    const dataCallback = jest.fn();
    const statusCallback = jest.fn();
    fdv1Processor.start(dataCallback, statusCallback);
    await jest.advanceTimersByTimeAsync(2500);

    expect(dataCallback).toHaveBeenCalled();
    expect(requestor.requestAllData.mock.calls.length).toBeGreaterThanOrEqual(3);
    fdv1Processor.stop();
    jest.useRealTimers();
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

  it('returns a polling response through the pull synchronizer', async () => {
    requestor.requestAllData = jest.fn((cb) => cb(undefined, fdv2JsonData, headers));

    const result = await processor.next();

    expect(result).toMatchObject({
      type: 'changeSet',
      payload: { type: 'full', state: 'mockState' },
    });
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
    processor.close();
  });

  it('reports a no-change pull poll as valid when a basis was sent', async () => {
    const requestor = {
      requestAllData: jest.fn((cb) => cb(undefined, null, headers)),
    };
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
      false,
      () => 'selector-1',
    );

    const result = await processor.next();

    expect(result).toMatchObject({ state: 'valid', retryReset: false });
    processor.close();
  });

  it('reports a no-change response without a basis as a normal interruption', async () => {
    const requestor = {
      requestAllData: jest.fn((cb) => cb(undefined, null, headers)),
    };
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
    );

    const result = await processor.next();

    expect(result).toMatchObject({ state: 'interrupted', failureClass: 'normal' });
    processor.close();
  });

  it('returns the server TTL with a polling directive', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(undefined, fdv2JsonData, headers, true, {
        fdv1Fallback: true,
        fdv1FallbackTtlMs: 45000,
      }),
    );

    const result = await processor.next();

    expect(result).toMatchObject({ fdv1Fallback: true, fdv1FallbackTtlMs: 45000 });
    processor.close();
  });

  describe('with pull-mode retry scheduling', () => {
    let pullProcessor: PollingProcessorFDv2;

    afterEach(() => {
      pullProcessor.close();
      jest.useRealTimers();
    });

    it('uses normal-tier backoff with the poll cadence as a floor in pull mode', async () => {
      jest.useFakeTimers();
      const requestor = {
        requestAllData: jest.fn((cb) => cb({ status: 503 }, undefined)),
      };
      pullProcessor = new PollingProcessorFDv2(
        requestor as unknown as Requestor,
        0.1,
        new TestLogger(),
      );
      const first = await pullProcessor.next();
      expect(first).toMatchObject({ state: 'interrupted', failureClass: 'normal' });
      const second = pullProcessor.next();

      await jest.advanceTimersByTimeAsync(100);
      expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(900);
      await second;

      expect(requestor.requestAllData).toHaveBeenCalledTimes(2);
    });

    it('holds the retry back until the poll cadence elapses when the cadence exceeds the backoff', async () => {
      jest.useFakeTimers();
      const requestor = {
        requestAllData: jest.fn((cb) => cb({ status: 503 }, undefined)),
      };
      pullProcessor = new PollingProcessorFDv2(
        requestor as unknown as Requestor,
        2,
        new TestLogger(),
      );
      const first = await pullProcessor.next();
      expect(first).toMatchObject({ state: 'interrupted', failureClass: 'normal' });
      const second = pullProcessor.next();

      // The normal-tier backoff alone would retry within a second; the cadence floor of two
      // seconds must hold it back past that window.
      await jest.advanceTimersByTimeAsync(1500);
      expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1000);
      await second;

      expect(requestor.requestAllData).toHaveBeenCalledTimes(2);
    });

    it('reports one failure outcome for a poll with an actionable protocol error', async () => {
      // A payload-transferred without a preceding server-intent is an actionable
      // protocol error; the valid transfer that follows must not rescue the poll.
      const protocolErrorEvents = {
        events: [
          {
            event: 'payload-transferred',
            data: { state: 'mockState', version: 1 },
          },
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
      const requestor = {
        requestAllData: jest.fn((cb) =>
          cb(undefined, JSON.stringify(protocolErrorEvents), headers),
        ),
      };
      pullProcessor = new PollingProcessorFDv2(
        requestor as unknown as Requestor,
        longInterval,
        new TestLogger(),
      );

      const first = await pullProcessor.next();

      expect(first).toMatchObject({ type: 'status', state: 'interrupted' });

      // The same poll must not also deliver its payload or report valid.
      const second = pullProcessor.next();
      let settled = false;
      void second.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
    });
  });
});

describe('given a polling processor with a short poll duration', () => {
  const requestor = {
    requestAllData: jest.fn(),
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
});
