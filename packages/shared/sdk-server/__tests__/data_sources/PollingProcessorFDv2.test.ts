import { internal, LDFlagDeliveryFallbackError } from '@launchdarkly/js-sdk-common';

import { DataSourceErrorKind, LDPollingError, subsystem } from '../../src';
import { createFDv2DataSource } from '../../src/data_sources/fdv2/FDv2DataSource';
import { GoodbyeSignal } from '../../src/data_sources/fdv2/LegacySourceAdapter';
import PollingProcessorFDv2 from '../../src/data_sources/PollingProcessorFDv2';
import Requestor from '../../src/data_sources/Requestor';
import Configuration from '../../src/options/Configuration';
import { createBasicPlatform } from '../createBasicPlatform';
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

    expect(dataCallback).toHaveBeenNthCalledWith(1, false, {
      initMetadata: {
        environmentId: 'envKey',
      },
      payload: {
        type: 'full',
        state: '',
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

  // A fallback-marked payload is the first result. A later actionable error is
  // ignored, so the directive response counts as a successful poll.
  it('delivers a fallback-marked payload and ignores a later actionable error', async () => {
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

    expect(dataCallback).toHaveBeenCalledTimes(1);
    expect(dataCallback.mock.calls[0][1]).toMatchObject({
      fallbackToFDv1: true,
      payload: { state: 'mockState', type: 'full' },
    });
    expect(dataCallback.mock.calls[0][1].countAsSuccessfulPoll).toBe(true);
    expect(statusCallback).toHaveBeenCalledTimes(1);
    expect(statusCallback).toHaveBeenCalledWith(subsystem.DataSourceState.Initializing);
  });

  it('delivers a completed payload and ignores a later goodbye and error', async () => {
    jest.useFakeTimers();
    try {
      const mixedEvents = {
        events: [
          ...allFDv2Events.events,
          { event: 'goodbye', data: { reason: 'migrate', protocolFallbackTTL: 60 } },
          // An empty payloads array is an actionable MISSING_PAYLOAD error.
          { event: 'server-intent', data: { payloads: [] } },
        ],
      };
      requestor.requestAllData = jest.fn((cb) =>
        cb(undefined, JSON.stringify(mixedEvents), headers, false),
      );
      const dataCallback = jest.fn();
      const statusCallback = jest.fn();

      processor.start(dataCallback, statusCallback);
      await jest.advanceTimersByTimeAsync(0);

      expect(dataCallback).toHaveBeenCalledTimes(1);
      expect(statusCallback).toHaveBeenLastCalledWith(subsystem.DataSourceState.Valid, undefined);
      expect(statusCallback).not.toHaveBeenCalledWith(
        subsystem.DataSourceState.Interrupted,
        expect.any(GoodbyeSignal),
      );

      // The later events are ignored, so polling continues on the normal cadence.
      await jest.advanceTimersByTimeAsync(longInterval * 1000);
      expect(requestor.requestAllData).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not deliver a payload that follows a fallback goodbye', async () => {
    const mixedEvents = {
      events: [
        { event: 'goodbye', data: { reason: 'migrate', protocolFallbackTTL: 60 } },
        ...allFDv2Events.events,
      ],
    };
    requestor.requestAllData = jest.fn((cb) =>
      cb(undefined, JSON.stringify(mixedEvents), headers, false),
    );

    const dataCallback = jest.fn();
    const statusCallback = jest.fn();
    processor.start(dataCallback, statusCallback);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(dataCallback).not.toHaveBeenCalled();
    const lastCall = statusCallback.mock.calls[statusCallback.mock.calls.length - 1];
    expect(lastCall[0]).toBe(subsystem.DataSourceState.Interrupted);
    expect(lastCall[1]).toBeInstanceOf(GoodbyeSignal);
  });

  it('schedules the next poll when an error precedes a fallback goodbye', async () => {
    jest.useFakeTimers();
    try {
      const events = {
        events: [
          // An empty payloads array is an actionable MISSING_PAYLOAD error.
          { event: 'server-intent', data: { payloads: [] } },
          { event: 'goodbye', data: { reason: 'migrate', protocolFallbackTTL: 60 } },
        ],
      };
      requestor.requestAllData = jest.fn((cb) =>
        cb(undefined, JSON.stringify(events), headers, false),
      );
      const dataCallback = jest.fn();
      const statusCallback = jest.fn();

      processor.start(dataCallback, statusCallback);
      await jest.advanceTimersByTimeAsync(0);

      expect(dataCallback).not.toHaveBeenCalled();
      expect(statusCallback).not.toHaveBeenCalledWith(
        subsystem.DataSourceState.Interrupted,
        expect.any(GoodbyeSignal),
      );

      await jest.advanceTimersByTimeAsync(longInterval * 1000);
      expect(requestor.requestAllData).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('records only one failure per poll with multiple error events', () => {
    jest.useFakeTimers();
    try {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      const events = {
        events: [
          { event: 'error', data: { id: 'first', reason: 'first error' } },
          { event: 'error', data: { id: 'second', reason: 'second error' } },
        ],
      };
      requestor.requestAllData = jest.fn((cb) => cb(undefined, JSON.stringify(events), headers));
      const processor = new PollingProcessorFDv2(
        requestor as unknown as Requestor,
        30,
        new TestLogger(),
      );
      // Put the retry state into the extended regime so a second failure changes the delay.
      // eslint-disable-next-line no-underscore-dangle
      (processor as any)._retryState.recordFailure('unexpected');

      processor.start(jest.fn(), jest.fn());

      // eslint-disable-next-line no-underscore-dangle
      expect((processor as any)._retryState.nextDelay).toBe(600000);
      processor.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('records one failure and propagates the exception when the status callback throws on a server error event', () => {
    jest.useFakeTimers();
    try {
      const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0);
      const events = {
        events: [{ event: 'error', data: { id: 'first', reason: 'over rate limit' } }],
      };
      requestor.requestAllData = jest.fn((cb) => cb(undefined, JSON.stringify(events), headers));
      const processor = new PollingProcessorFDv2(
        requestor as unknown as Requestor,
        30,
        new TestLogger(),
      );
      // Put the retry state into the extended regime so a second failure changes the delay.
      // eslint-disable-next-line no-underscore-dangle
      (processor as any)._retryState.recordFailure('unexpected');
      let interruptedCalls = 0;
      const statusCallback = jest.fn((status: any) => {
        if (status === subsystem.DataSourceState.Interrupted) {
          interruptedCalls += 1;
          if (interruptedCalls === 1) {
            throw new Error('consumer failed');
          }
        }
      });

      let thrown: unknown;
      try {
        processor.start(jest.fn(), statusCallback);
      } catch (err) {
        thrown = err;
      }
      randomSpy.mockRestore();

      expect((thrown as Error).message).toBe('consumer failed');
      // eslint-disable-next-line no-underscore-dangle
      expect((processor as any)._retryState.nextDelay).toBe(600000);
      processor.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('delivers a completed payload and ignores a later event that throws', async () => {
    const mixedEvents = {
      events: [
        ...allFDv2Events.events,
        { event: 'goodbye', data: { reason: 'migrate', protocolFallbackTTL: 60 } },
        null,
      ],
    };
    requestor.requestAllData = jest.fn((cb) =>
      cb(undefined, JSON.stringify(mixedEvents), headers, false),
    );

    const dataCallback = jest.fn();
    const statusCallback = jest.fn();
    processor.start(dataCallback, statusCallback);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(dataCallback).toHaveBeenCalledTimes(1);
    expect(statusCallback).toHaveBeenLastCalledWith(subsystem.DataSourceState.Valid, undefined);
    expect(statusCallback).not.toHaveBeenCalledWith(
      subsystem.DataSourceState.Interrupted,
      expect.any(GoodbyeSignal),
    );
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

  it('keeps polling in FDv1 mode when the fallback directive repeats', async () => {
    const shortProcessor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      0.05,
      new TestLogger(),
      true,
    );
    let callCount = 0;
    requestor.requestAllData = jest.fn((cb) => {
      callCount += 1;
      if (callCount === 1) {
        cb(undefined, fdv1JsonData, { ...headers, 'x-ld-fd-fallback': 'true' }, true);
      } else {
        cb(undefined, fdv1JsonData, headers, false);
      }
    });

    const first = await shortProcessor.next();
    expect(first).toMatchObject({ type: 'changeSet', fdv1Fallback: true });
    // The first healthy poll reports valid.
    await expect(shortProcessor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: false,
    });

    const second = await shortProcessor.next();
    expect(second).toMatchObject({ type: 'changeSet', fdv1Fallback: false });
    expect(requestor.requestAllData).toHaveBeenCalledTimes(2);
    shortProcessor.close();
  });

  it('preserves a nonrecoverable HTTP failure when the directive repeats in FDv1 mode', async () => {
    const fd1Processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      longInterval,
      new TestLogger(),
      true,
    );
    const error = new LDFlagDeliveryFallbackError(
      DataSourceErrorKind.ErrorResponse,
      'Response header indicates to fallback to FDv1.',
      401,
      60000,
    );
    requestor.requestAllData = jest.fn((cb) => cb(error, undefined, headers, true, undefined, 401));

    const result = await fd1Processor.next();

    expect(result).toMatchObject({
      type: 'status',
      state: 'shutdown',
      failureClass: 'unexpected',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 60000,
      errorInfo: expect.objectContaining({ statusCode: 401 }),
    });
    fd1Processor.close();
  });

  it('keeps the directive metadata on a recoverable error in FDv1 mode', async () => {
    const fd1Processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      longInterval,
      new TestLogger(),
      true,
    );
    const error = new LDFlagDeliveryFallbackError(
      DataSourceErrorKind.ErrorResponse,
      'Response header indicates to fallback to FDv1.',
      500,
      60000,
    );
    requestor.requestAllData = jest.fn((cb) => cb(error, undefined, headers, true, undefined, 500));

    const result = await fd1Processor.next();

    expect(result).toMatchObject({
      type: 'status',
      state: 'interrupted',
      failureClass: 'normal',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 60000,
      errorInfo: expect.objectContaining({ statusCode: 500 }),
    });
    fd1Processor.close();
  });

  it.each(['{not json', ''])(
    'keeps the directive metadata on an invalid FDv1 response body',
    async (body) => {
      const fd1Processor = new PollingProcessorFDv2(
        requestor as unknown as Requestor,
        longInterval,
        new TestLogger(),
        true,
      );
      requestor.requestAllData = jest.fn((cb) =>
        cb(
          undefined,
          body || null,
          { ...headers, 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '60' },
          true,
          { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 },
          200,
        ),
      );

      const result = await fd1Processor.next();

      expect(result).toMatchObject({
        type: 'status',
        state: 'interrupted',
        fdv1Fallback: true,
        fdv1FallbackTtlMs: 60000,
        errorInfo: expect.objectContaining({ kind: DataSourceErrorKind.InvalidData }),
      });
      fd1Processor.close();
    },
  );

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
        { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 },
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

  it('surfaces a goodbye body as a goodbye result on the orchestrator path', async () => {
    const goodbyeBody = JSON.stringify({
      events: [{ event: 'goodbye', data: { reason: 'server shutdown' } }],
    });
    requestor.requestAllData = jest.fn((cb) => cb(undefined, goodbyeBody, headers));

    const result = await processor.next();

    expect(result).toMatchObject({
      type: 'status',
      state: 'goodbye',
      reason: 'server shutdown',
    });
    processor.close();
  });

  it('reports a goodbye body with protocolFallbackTTL as a goodbye result', async () => {
    const goodbyeBody = JSON.stringify({
      events: [
        {
          event: 'goodbye',
          data: { reason: 'migrate', protocolFallbackTTL: 60 },
        },
      ],
    });
    requestor.requestAllData = jest.fn((cb) => cb(undefined, goodbyeBody, headers));

    const result = await processor.next();

    expect(result).toMatchObject({
      type: 'status',
      state: 'goodbye',
      reason: 'migrate',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 60000,
    });
    processor.close();
  });

  it('keeps the reason of a server error event on the orchestrator path', async () => {
    const errorBody = JSON.stringify({
      events: [{ event: 'error', data: { reason: 'over rate limit', payload_id: 'p1' } }],
    });
    requestor.requestAllData = jest.fn((cb) => cb(undefined, errorBody, headers));

    const result = await processor.next();

    expect(result).toMatchObject({
      type: 'status',
      state: 'interrupted',
      errorInfo: expect.objectContaining({
        kind: DataSourceErrorKind.Unknown,
        message: 'over rate limit',
      }),
    });
    processor.close();
  });

  it('routes a goodbye body with a fallback directive through the FDv1 handoff', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(
        undefined,
        JSON.stringify({
          events: [{ event: 'goodbye', data: { reason: 'server shutdown' } }],
        }),
        { ...headers, 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '60' },
        true,
        { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 },
      ),
    );

    const result = await processor.next();

    expect(result).toMatchObject({
      type: 'status',
      state: 'shutdown',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 60000,
    });
    // The FDv1 handoff ends this source; no further poll is scheduled.
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
    processor.close();
  });

  it('routes a server error event with a fallback directive through the FDv1 handoff', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(
        undefined,
        JSON.stringify({
          events: [{ event: 'error', data: { reason: 'over rate limit' } }],
        }),
        { ...headers, 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '60' },
        true,
        { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 },
      ),
    );

    const result = await processor.next();

    expect(result).toMatchObject({
      type: 'status',
      state: 'shutdown',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 60000,
    });
    // The FDv1 handoff ends this source; no further poll is scheduled.
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
    processor.close();
  });

  it('rethrows a throwing status callback on an empty ordinary goodbye response', () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(
        undefined,
        JSON.stringify({ events: [{ event: 'goodbye', data: { reason: 'server shutdown' } }] }),
        headers,
        false,
        undefined,
        200,
      ),
    );
    const consumerError = new Error('consumer failed');
    const statusCallback = jest.fn((_status: any, err: any) => {
      if (err instanceof GoodbyeSignal) {
        throw consumerError;
      }
    });

    expect(() => processor.start(jest.fn(), statusCallback)).toThrow(consumerError);
    expect(statusCallback).not.toHaveBeenCalledWith(
      subsystem.DataSourceState.Interrupted,
      expect.objectContaining({ kind: DataSourceErrorKind.InvalidData }),
    );
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
  });

  it('rethrows a throwing status callback on an empty fallback goodbye response', () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(
        undefined,
        JSON.stringify({
          events: [{ event: 'goodbye', data: { reason: 'migrate', protocolFallbackTTL: 60 } }],
        }),
        headers,
        false,
        undefined,
        200,
      ),
    );
    const consumerError = new Error('consumer failed');
    const statusCallback = jest.fn((_status: any, err: any) => {
      if (err instanceof GoodbyeSignal) {
        throw consumerError;
      }
    });

    expect(() => processor.start(jest.fn(), statusCallback)).toThrow(consumerError);
    expect(statusCallback).not.toHaveBeenCalledWith(
      subsystem.DataSourceState.Interrupted,
      expect.objectContaining({ kind: DataSourceErrorKind.InvalidData }),
    );
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
  });

  it('does not treat an empty 200 response as a successful poll', async () => {
    requestor.requestAllData = jest.fn((cb) => cb(undefined, '', headers, false, undefined, 200));

    const result = await processor.next();

    expect(result).toMatchObject({
      state: 'interrupted',
      errorInfo: expect.objectContaining({ kind: DataSourceErrorKind.InvalidData }),
    });
    processor.close();
  });

  it('classifies a body-read failure with a nonrecoverable status as unexpected', async () => {
    const error = new Error('body read failed');
    requestor.requestAllData = jest.fn((cb) =>
      cb(error, undefined, headers, false, undefined, 401),
    );

    const result = await processor.next();

    expect(result).toMatchObject({
      state: 'shutdown',
      failureClass: 'unexpected',
      errorInfo: expect.objectContaining({ statusCode: 401 }),
    });
    processor.close();
  });

  it('preserves the status on a fallback error after a body-read failure', async () => {
    const error = new Error('body read failed');
    requestor.requestAllData = jest.fn((cb) =>
      cb(error, undefined, headers, true, { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 }, 401),
    );

    const result = await processor.next();

    expect(result).toMatchObject({
      state: 'shutdown',
      failureClass: 'unexpected',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 60000,
      errorInfo: expect.objectContaining({ statusCode: 401 }),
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
      false,
      () => 'selector-1',
    );
    let callCount = 0;
    requestor.requestAllData = jest.fn((cb) => {
      callCount += 1;
      if (callCount === 1) {
        cb({ status: 500 }, undefined, headers);
      } else {
        // A requestor without a status argument takes the unchanged-poll path.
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
      false,
      () => 'selector-1',
    );
    let callCount = 0;
    requestor.requestAllData = jest.fn((cb) => {
      callCount += 1;
      if (callCount === 1) {
        cb({ status: 500 }, undefined, headers);
      } else {
        cb(undefined, null, headers, false, undefined, 304);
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
    requestor.requestAllData = jest.fn((cb) => cb(undefined, '', headers, false, undefined, 200));

    processor.start(mockDataCallback, mockStatusCallback);

    // An empty body was rejected, so it must not be revalidated by the next poll.
    expect(requestor.invalidateETagCache).toHaveBeenCalledTimes(1);
  });

  it('does not count a selector-less delta toward the retry reset', async () => {
    const shortProcessor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      0.05,
      new TestLogger(),
    );
    let callCount = 0;
    const partialBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-changes', id: 'mockId' }] },
        },
        {
          event: 'payload-transferred',
          data: { state: 'mockState', version: 1 },
        },
      ],
    });
    requestor.requestAllData = jest.fn((cb) => {
      callCount += 1;
      if (callCount === 1) {
        cb(undefined, partialBody, headers);
      } else {
        cb(undefined, fdv2JsonData, headers);
      }
    });

    const first = await shortProcessor.next();
    expect(first).toMatchObject({ type: 'changeSet', payload: { type: 'partial' } });
    await expect(shortProcessor.next()).resolves.toMatchObject({
      state: 'interrupted',
      errorInfo: expect.objectContaining({
        message: 'Received a delta or up-to-date response without a basis.',
      }),
    });
    expect(requestor.invalidateETagCache).toHaveBeenCalled();

    // The rejected poll reports no valid status, so the next valid poll does
    // not reach the retry reset threshold on its own.
    const second = await shortProcessor.next();
    expect(second).toMatchObject({ type: 'changeSet', payload: { type: 'full' } });
    await expect(shortProcessor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: false,
    });
    shortProcessor.close();
  });

  it('resets the consecutive-success streak on a selector-less delta', async () => {
    const shortProcessor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      0.05,
      new TestLogger(),
    );
    const selectorlessFullBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-full', id: 'mockId' }] },
        },
        {
          event: 'payload-transferred',
          data: { state: '', version: 1 },
        },
      ],
    });
    const partialBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-changes', id: 'mockId' }] },
        },
        {
          event: 'payload-transferred',
          data: { state: 'mockState', version: 1 },
        },
      ],
    });
    let callCount = 0;
    requestor.requestAllData = jest.fn((cb) => {
      callCount += 1;
      if (callCount === 1) {
        cb(undefined, selectorlessFullBody, headers);
      } else if (callCount === 2) {
        cb(undefined, partialBody, headers);
      } else {
        cb(undefined, fdv2JsonData, headers);
      }
    });

    await expect(shortProcessor.next()).resolves.toMatchObject({ type: 'changeSet' });
    await expect(shortProcessor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: false,
    });

    await expect(shortProcessor.next()).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'partial' },
    });
    await expect(shortProcessor.next()).resolves.toMatchObject({ state: 'interrupted' });

    await expect(shortProcessor.next()).resolves.toMatchObject({ type: 'changeSet' });
    await expect(shortProcessor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: false,
    });
    shortProcessor.close();
  });

  it('does not report a selector-less delta after a full payload in the same poller', async () => {
    let selector: string | undefined;
    const shortProcessor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      0.05,
      new TestLogger(),
      false,
      () => selector,
    );
    const partialBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-changes', id: 'mockId' }] },
        },
        {
          event: 'payload-transferred',
          data: { state: 'basis-2', version: 2 },
        },
      ],
    });
    let callCount = 0;
    requestor.requestAllData = jest.fn((cb) => {
      callCount += 1;
      cb(undefined, callCount === 1 ? fdv2JsonData : partialBody, headers);
    });

    await expect(shortProcessor.next()).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'full' },
    });
    selector = 'mockState';
    await expect(shortProcessor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: false,
    });
    await expect(shortProcessor.next()).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'partial' },
    });
    selector = 'basis-2';
    await expect(shortProcessor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: true,
    });
    shortProcessor.close();
  });

  it('clears the basis when a selector-less full payload arrives', async () => {
    let selector: string | undefined;
    const shortProcessor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      0.05,
      new TestLogger(),
      false,
      () => selector,
    );
    const selectorlessFullBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-full', id: 'mockId' }] },
        },
        {
          event: 'payload-transferred',
          data: { state: '', version: 1 },
        },
      ],
    });
    const partialBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-changes', id: 'mockId' }] },
        },
        {
          event: 'payload-transferred',
          data: { state: 'basis-3', version: 2 },
        },
      ],
    });
    let callCount = 0;
    requestor.requestAllData = jest.fn((cb) => {
      callCount += 1;
      if (callCount === 1) {
        cb(undefined, fdv2JsonData, headers);
      } else if (callCount === 2) {
        cb(undefined, selectorlessFullBody, headers);
      } else {
        cb(undefined, partialBody, headers);
      }
    });

    await expect(shortProcessor.next()).resolves.toMatchObject({ type: 'changeSet' });
    selector = 'mockState';
    await expect(shortProcessor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: false,
    });
    await expect(shortProcessor.next()).resolves.toMatchObject({ type: 'changeSet' });
    selector = undefined;
    await expect(shortProcessor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: true,
    });
    await expect(shortProcessor.next()).resolves.toMatchObject({ type: 'changeSet' });
    await expect(shortProcessor.next()).resolves.toMatchObject({ state: 'interrupted' });
    shortProcessor.close();
  });

  it('rejects a delta after a selector-less full payload clears the basis', async () => {
    let selector: string | undefined = 'stale-basis';
    const shortProcessor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      0.05,
      new TestLogger(),
      false,
      () => selector,
    );
    const selectorlessFullBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-full', id: 'mockId' }] },
        },
        {
          event: 'payload-transferred',
          data: { state: '', version: 1 },
        },
      ],
    });
    const partialBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-changes', id: 'mockId' }] },
        },
        {
          event: 'payload-transferred',
          data: { state: 'basis-3', version: 2 },
        },
      ],
    });
    let callCount = 0;
    requestor.requestAllData = jest.fn((cb) => {
      callCount += 1;
      cb(undefined, callCount === 1 ? selectorlessFullBody : partialBody, headers);
    });

    await expect(shortProcessor.next()).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'full' },
    });
    selector = undefined;
    await expect(shortProcessor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: false,
    });
    await expect(shortProcessor.next()).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'partial' },
    });
    await expect(shortProcessor.next()).resolves.toMatchObject({ state: 'interrupted' });
    expect(requestor.requestAllData).toHaveBeenLastCalledWith(expect.any(Function), []);
    shortProcessor.close();
  });

  it('advances the request basis after an accepted delta', async () => {
    let selector: string | undefined;
    const shortProcessor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      0.05,
      new TestLogger(),
      false,
      () => selector,
    );
    const partialBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-changes', id: 'mockId' }] },
        },
        {
          event: 'payload-transferred',
          data: { state: 'basis-2', version: 2 },
        },
      ],
    });
    let callCount = 0;
    requestor.requestAllData = jest.fn((cb) => {
      callCount += 1;
      cb(undefined, callCount === 1 ? fdv2JsonData : partialBody, headers);
    });

    await expect(shortProcessor.next()).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'full', state: 'mockState' },
    });
    selector = 'mockState';
    await expect(shortProcessor.next()).resolves.toMatchObject({ state: 'valid' });
    await expect(shortProcessor.next()).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'partial', state: 'basis-2' },
    });
    selector = 'basis-2';
    await expect(shortProcessor.next()).resolves.toMatchObject({ state: 'valid' });
    await expect(shortProcessor.next()).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'partial' },
    });
    expect(requestor.requestAllData).toHaveBeenLastCalledWith(expect.any(Function), [
      { key: 'basis', value: 'basis-2' },
    ]);
    shortProcessor.close();
  });

  it('advances the request basis after a delta accepted against an external basis', async () => {
    let selector: string | undefined = 'basis-1';
    const shortProcessor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      0.05,
      new TestLogger(),
      false,
      () => selector,
    );
    const partialBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-changes', id: 'mockId' }] },
        },
        {
          event: 'payload-transferred',
          data: { state: 'basis-2', version: 2 },
        },
      ],
    });
    requestor.requestAllData = jest.fn((cb) => {
      cb(undefined, partialBody, headers);
    });

    await expect(shortProcessor.next()).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'partial', state: 'basis-2' },
    });
    selector = 'basis-2';
    await expect(shortProcessor.next()).resolves.toMatchObject({ state: 'valid' });
    await expect(shortProcessor.next()).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'partial' },
    });
    expect(requestor.requestAllData).toHaveBeenLastCalledWith(expect.any(Function), [
      { key: 'basis', value: 'basis-2' },
    ]);
    shortProcessor.close();
  });

  it('emits the fallback directive when a response carries no payload', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(
        undefined,
        JSON.stringify({ events: [] }),
        { ...headers, 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '60' },
        true,
        { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 },
        200,
      ),
    );

    const result = await processor.next();

    expect(result).toMatchObject({
      type: 'status',
      state: 'shutdown',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 60000,
    });
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
    processor.close();
  });

  it('keeps the directive metadata on an FDv1 304 response', async () => {
    const fd1Processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      longInterval,
      new TestLogger(),
      true,
    );
    requestor.requestAllData = jest.fn((cb) =>
      cb(
        undefined,
        null,
        { ...headers, 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '60' },
        true,
        { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 },
        304,
      ),
    );

    const result = await fd1Processor.next();

    expect(result).toMatchObject({
      type: 'status',
      state: 'valid',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 60000,
    });
    fd1Processor.close();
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

  it('treats a 304 as a valid poll after a selectorless full response', async () => {
    jest.useFakeTimers();
    try {
      const shortProcessor = new PollingProcessorFDv2(
        requestor as unknown as Requestor,
        0.05,
        new TestLogger(),
      );
      const selectorlessBody = JSON.parse(fdv2JsonData);
      selectorlessBody.events[2].data = { state: '', version: 0 };
      let callCount = 0;
      requestor.requestAllData = jest.fn((cb) => {
        callCount += 1;
        if (callCount === 1) {
          cb(undefined, JSON.stringify(selectorlessBody), headers, false, undefined, 200);
        } else {
          cb(undefined, null, headers, false, undefined, 304);
        }
      });

      const first = await shortProcessor.next();
      expect(first.type).toBe('changeSet');
      const second = await shortProcessor.next();
      expect(second).toMatchObject({ state: 'valid' });

      await jest.advanceTimersByTimeAsync(50);
      const third = await shortProcessor.next();
      expect(third).toMatchObject({ state: 'valid' });
      expect(requestor.invalidateETagCache).not.toHaveBeenCalled();
      shortProcessor.close();
    } finally {
      jest.useRealTimers();
    }
  });

  it('treats a 304 as valid after a selectorless full payload followed by a goodbye', async () => {
    jest.useFakeTimers();
    try {
      const shortProcessor = new PollingProcessorFDv2(
        requestor as unknown as Requestor,
        0.05,
        new TestLogger(),
      );
      const selectorlessBody = JSON.parse(fdv2JsonData);
      selectorlessBody.events[2].data = { state: '', version: 0 };
      selectorlessBody.events.push({
        event: 'goodbye',
        data: { reason: 'server shutdown' },
      });
      let callCount = 0;
      requestor.requestAllData = jest.fn((cb) => {
        callCount += 1;
        if (callCount === 1) {
          cb(undefined, JSON.stringify(selectorlessBody), headers, false, undefined, 200);
        } else {
          cb(undefined, null, headers, false, undefined, 304);
        }
      });

      const first = await shortProcessor.next();
      expect(first.type).toBe('changeSet');
      const second = await shortProcessor.next();
      expect(second).toMatchObject({ state: 'valid' });

      await jest.advanceTimersByTimeAsync(1000);
      const third = await shortProcessor.next();
      expect(third).toMatchObject({ state: 'valid' });
      expect(requestor.invalidateETagCache).not.toHaveBeenCalled();
      shortProcessor.close();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not treat a 304 as valid after an empty ordinary goodbye', async () => {
    jest.useFakeTimers();
    try {
      const shortProcessor = new PollingProcessorFDv2(
        requestor as unknown as Requestor,
        0.05,
        new TestLogger(),
      );
      const emptyGoodbye = JSON.stringify({
        events: [{ event: 'goodbye', data: { reason: 'server shutdown' } }],
      });
      let callCount = 0;
      requestor.requestAllData = jest.fn((cb) => {
        callCount += 1;
        if (callCount === 1) {
          cb(undefined, emptyGoodbye, headers, false, undefined, 200);
        } else {
          cb(undefined, null, headers, false, undefined, 304);
        }
      });

      const first = await shortProcessor.next();
      expect(first).toMatchObject({ state: 'goodbye' });

      await jest.advanceTimersByTimeAsync(1000);
      const second = await shortProcessor.next();
      expect(second).toMatchObject({
        state: 'interrupted',
        errorInfo: expect.objectContaining({ kind: DataSourceErrorKind.InvalidData }),
      });
      shortProcessor.close();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not replay a payload when the consumer callback throws before a fallback goodbye', () => {
    const body = JSON.stringify({
      events: [
        ...allFDv2Events.events,
        { event: 'goodbye', data: { reason: 'migrate', protocolFallbackTTL: 60 } },
      ],
    });
    requestor.requestAllData = jest.fn((cb) => cb(undefined, body, headers, false));
    const dataCallback = jest.fn(() => {
      throw new Error('consumer failed');
    });
    const statusCallback = jest.fn();

    expect(() => processor.start(dataCallback, statusCallback)).toThrow('consumer failed');
    expect(dataCallback).toHaveBeenCalledTimes(1);
    expect(statusCallback).not.toHaveBeenCalledWith(
      subsystem.DataSourceState.Interrupted,
      expect.any(GoodbyeSignal),
    );
  });

  it('invalidates the cached response when an error status callback throws', () => {
    const events = {
      events: [{ event: 'error', data: { id: 'first', reason: 'over rate limit' } }],
    };
    requestor.requestAllData = jest.fn((cb) => cb(undefined, JSON.stringify(events), headers));
    requestor.invalidateETagCache.mockClear();
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
    );
    const statusCallback = jest.fn((status: any) => {
      if (status === subsystem.DataSourceState.Interrupted) {
        throw new Error('consumer failed');
      }
    });

    expect(() => processor.start(jest.fn(), statusCallback)).toThrow('consumer failed');
    expect(requestor.invalidateETagCache).toHaveBeenCalledTimes(1);
    processor.stop();
  });

  it('invalidates the cached response when a rejected basis-less data callback throws', () => {
    const partialBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-changes', id: 'mockId' }] },
        },
        {
          event: 'payload-transferred',
          data: { state: 'delta-state', version: 1 },
        },
      ],
    });
    requestor.requestAllData = jest.fn((cb) => cb(undefined, partialBody, headers));
    requestor.invalidateETagCache.mockClear();
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
    );
    const dataCallback = jest.fn(() => {
      throw new Error('consumer failed');
    });

    expect(() => processor.start(dataCallback, jest.fn())).toThrow('consumer failed');
    expect(requestor.invalidateETagCache).toHaveBeenCalledTimes(1);
    processor.stop();
  });

  it('does not replay a payload when the valid status callback throws', () => {
    const body = JSON.stringify({
      events: [
        ...allFDv2Events.events,
        { event: 'goodbye', data: { reason: 'migrate', protocolFallbackTTL: 60 } },
      ],
    });
    requestor.requestAllData = jest.fn((cb) => cb(undefined, body, headers, false));
    const dataCallback = jest.fn();
    const statusCallback = jest.fn((state: any) => {
      if (state === subsystem.DataSourceState.Valid) {
        throw new Error('status failed');
      }
    });

    expect(() => processor.start(dataCallback, statusCallback)).toThrow('status failed');
    expect(dataCallback).toHaveBeenCalledTimes(1);
  });

  it('does not restart polling when a valid status callback throws through the real requestor', async () => {
    jest.useFakeTimers();
    try {
      const body = JSON.stringify({
        events: [
          ...allFDv2Events.events,
          { event: 'goodbye', data: { reason: 'migrate', protocolFallbackTTL: 60 } },
        ],
      });
      const platform = createBasicPlatform();
      platform.requests.fetch = jest.fn(async () => ({
        status: 200,
        headers: new Headers(),
        text: async () => body,
      }));
      const realRequestor = new Requestor(
        new Configuration({}),
        platform.requests,
        {},
        '/sdk/poll',
        new TestLogger(),
      );
      const realProcessor = new PollingProcessorFDv2(realRequestor, 30, new TestLogger());
      const dataCallback = jest.fn();
      const statusCallback = jest.fn((state: any, _err?: any) => {
        if (state === subsystem.DataSourceState.Valid) {
          throw new Error('status failed');
        }
      });

      realProcessor.start(dataCallback, statusCallback);
      await jest.advanceTimersByTimeAsync(0);

      expect(dataCallback).toHaveBeenCalledTimes(1);
      const validCalls = statusCallback.mock.calls.filter(
        ([state]) => state === subsystem.DataSourceState.Valid,
      );
      expect(validCalls).toHaveLength(1);

      await jest.advanceTimersByTimeAsync(60000);
      expect(platform.requests.fetch).toHaveBeenCalledTimes(1);
      realProcessor.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not reuse the ETag of a goodbye response that delivered no payload', async () => {
    jest.useFakeTimers();
    try {
      const body = JSON.stringify({
        events: [
          { event: 'goodbye', data: { reason: 'server shutdown' } },
          ...allFDv2Events.events,
        ],
      });
      const platform = createBasicPlatform();
      platform.requests.fetch = jest.fn(async () => ({
        status: 200,
        headers: new Headers({ etag: 'v2' }),
        text: async () => body,
      }));
      const realRequestor = new Requestor(
        new Configuration({}),
        platform.requests,
        {},
        '/sdk/poll',
        new TestLogger(),
      );
      const realProcessor = new PollingProcessorFDv2(realRequestor, 30, new TestLogger());
      realProcessor.start(jest.fn(), jest.fn(), () => 's1');
      await jest.advanceTimersByTimeAsync(0);
      expect(platform.requests.fetch).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(31000);
      expect(platform.requests.fetch.mock.calls.length).toBeGreaterThanOrEqual(2);
      const secondOptions = platform.requests.fetch.mock.calls[1][1];
      expect(secondOptions.headers['if-none-match']).toBeUndefined();
      realProcessor.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('invalidates the cached response when a fallback goodbye ends a poll', () => {
    const body = JSON.stringify({
      events: [
        { event: 'goodbye', data: { reason: 'migrate', protocolFallbackTTL: 60 } },
        ...allFDv2Events.events,
      ],
    });
    requestor.requestAllData = jest.fn((cb) => cb(undefined, body, headers, false));
    processor.start(jest.fn(), jest.fn(), () => 's1');

    expect(requestor.invalidateETagCache).toHaveBeenCalledTimes(1);
  });

  it('ignores an ordinary goodbye after a completed payload and uses the healthy cadence', () => {
    jest.useFakeTimers();
    try {
      const body = JSON.stringify({
        events: [
          ...allFDv2Events.events,
          { event: 'goodbye', data: { reason: 'server shutdown' } },
        ],
      });
      requestor.requestAllData = jest.fn((cb) =>
        cb(undefined, body, { ...headers, 'retry-after': '2' }, false, undefined, 200),
      );
      const shortProcessor = new PollingProcessorFDv2(
        requestor as unknown as Requestor,
        0.05,
        new TestLogger(),
      );
      shortProcessor.start(mockDataCallback, mockStatusCallback);

      expect(mockDataCallback).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ payload: expect.objectContaining({ type: 'full' }) }),
      );
      expect(mockStatusCallback).toHaveBeenLastCalledWith(
        subsystem.DataSourceState.Valid,
        undefined,
      );
      expect(requestor.requestAllData).toHaveBeenCalledTimes(1);

      // The payload is a successful result, so the goodbye and its delay are ignored.
      jest.advanceTimersByTime(49);
      expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1);
      expect(requestor.requestAllData).toHaveBeenCalledTimes(2);
      shortProcessor.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('reads the fallback TTL from headers when the directive argument is omitted', async () => {
    requestor.requestAllData = jest.fn((cb) =>
      cb(
        undefined,
        null,
        { ...headers, 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '45' },
        true,
      ),
    );

    const result = await processor.next();

    expect(result).toMatchObject({
      state: 'shutdown',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 45000,
    });
    processor.close();
  });

  it('keeps the response status on a recoverable body-read failure', async () => {
    const bodyError = new Error('body read failed');
    requestor.requestAllData = jest.fn((cb) =>
      cb(bodyError, undefined, headers, false, undefined, 503),
    );

    const result = await processor.next();

    expect(result).toMatchObject({
      state: 'interrupted',
      failureClass: 'normal',
      errorInfo: expect.objectContaining({
        kind: DataSourceErrorKind.ErrorResponse,
        statusCode: 503,
      }),
    });
    processor.close();
  });

  it('reports a no-change response without a basis as a normal interruption', async () => {
    const requestor = {
      requestAllData: jest.fn((cb) => cb(undefined, null, headers)),
      invalidateETagCache: jest.fn(),
    };
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
    );

    const result = await processor.next();

    expect(result).toMatchObject({
      state: 'interrupted',
      failureClass: 'normal',
      errorInfo: expect.objectContaining({
        kind: DataSourceErrorKind.InvalidData,
        message: 'Up-to-date response received without a basis',
      }),
    });
    processor.close();
  });

  describe('with orchestrator retry scheduling', () => {
    let orchestratorProcessor: PollingProcessorFDv2;

    afterEach(() => {
      orchestratorProcessor.close();
      jest.useRealTimers();
    });

    it('uses normal-tier backoff with the poll cadence as a floor', async () => {
      jest.useFakeTimers();
      const requestor = {
        requestAllData: jest.fn((cb) => cb({ status: 503 }, undefined)),
        invalidateETagCache: jest.fn(),
      };
      orchestratorProcessor = new PollingProcessorFDv2(
        requestor as unknown as Requestor,
        0.1,
        new TestLogger(),
      );
      const first = await orchestratorProcessor.next();
      expect(first).toMatchObject({ state: 'interrupted', failureClass: 'normal' });
      const second = orchestratorProcessor.next();

      await jest.advanceTimersByTimeAsync(100);
      expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(900);
      await second;

      expect(requestor.requestAllData).toHaveBeenCalledTimes(2);
    });

    it('holds the retry until the poll cadence when the cadence exceeds the backoff', async () => {
      jest.useFakeTimers();
      const requestor = {
        requestAllData: jest.fn((cb) => cb({ status: 503 }, undefined)),
        invalidateETagCache: jest.fn(),
      };
      orchestratorProcessor = new PollingProcessorFDv2(
        requestor as unknown as Requestor,
        2,
        new TestLogger(),
      );
      const first = await orchestratorProcessor.next();
      expect(first).toMatchObject({ state: 'interrupted', failureClass: 'normal' });
      const second = orchestratorProcessor.next();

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
        invalidateETagCache: jest.fn(),
      };
      orchestratorProcessor = new PollingProcessorFDv2(
        requestor as unknown as Requestor,
        longInterval,
        new TestLogger(),
      );

      const first = await orchestratorProcessor.next();

      expect(first).toMatchObject({ type: 'status', state: 'interrupted' });

      // The same poll must not also deliver its payload or report valid.
      const second = orchestratorProcessor.next();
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
      jest.useFakeTimers();
      try {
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
        // Consecutive failures back off, so advance through the retry delays.
        await jest.advanceTimersByTimeAsync(30_000);
        await expectedCalls;

        expect(mockDataCallback).not.toHaveBeenCalled();
        expect(mockStatusCallback).toHaveBeenNthCalledWith(
          1,
          subsystem.DataSourceState.Initializing,
        );
        // The interruption carries the error detail so the orchestrator can classify it.
        expect(mockStatusCallback).toHaveBeenNthCalledWith(
          2,
          subsystem.DataSourceState.Interrupted,
          expect.any(LDPollingError),
        );
        expect(requestor.requestAllData.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(testLogger.getCount(LogLevel.Error)).toBe(0);
        expect(testLogger.getCount(LogLevel.Warn)).toBeGreaterThan(2);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it('continues polling after receiving invalid JSON', async () => {
    jest.useFakeTimers();
    try {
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
      // Consecutive failures back off, so advance through the retry delays.
      await jest.advanceTimersByTimeAsync(30_000);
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
    } finally {
      jest.useRealTimers();
    }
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
      cb({ status: 500 }, undefined, { 'x-ld-fd-fallback': 'true', 'retry-after': '7' }, true, {
        fdv1Fallback: true,
        fdv1FallbackTtlMs: 60000,
      }),
    );
    processor.start(mockDataCallback, mockStatusCallback);

    expect(mockStatusCallback).toHaveBeenNthCalledWith(
      2,
      subsystem.DataSourceState.Closed,
      expect.objectContaining({
        fdv1FallbackTtlMs: 60000,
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

describe('given a polling synchronizer in the FDv2 data source', () => {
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
    const dataSource = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [
        {
          name: 'polling',
          create: (selectorGetter) =>
            new PollingProcessorFDv2(
              requestor as unknown as Requestor,
              30,
              new TestLogger(),
              false,
              selectorGetter,
            ),
        },
      ],
      logger: new TestLogger(),
    });
    const running = dataSource.start(jest.fn(), jest.fn(), () => undefined);

    // Let the first poll fail and let less than one poll interval go by.
    await jest.advanceTimersByTimeAsync(29000);

    // The synchronizer made no request after the first one.
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);

    // Let the remainder of the poll interval go by.
    await jest.advanceTimersByTimeAsync(1000);

    // The synchronizer polls again.
    expect(requestor.requestAllData).toHaveBeenCalledTimes(2);

    dataSource.stop();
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
  it('uses Retry-After after a response with no payload', async () => {
    const requestor = {
      requestAllData: jest.fn((cb) =>
        cb(undefined, JSON.stringify({ events: [] }), { 'retry-after': '120' }, false, 200),
      ),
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

  it('uses Retry-After after a response with a missing body', async () => {
    const requestor = {
      requestAllData: jest.fn((cb) => cb(undefined, null, { 'retry-after': '120' }, false, 200)),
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

  it('uses Retry-After after a response with a missing basis', async () => {
    const partialBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-changes', id: 'mockId' }] },
        },
        {
          event: 'payload-transferred',
          data: { state: 'basis-2', version: 2 },
        },
      ],
    });
    const requestor = {
      requestAllData: jest.fn((cb) =>
        cb(undefined, partialBody, { 'retry-after': '120' }, false, 200),
      ),
      invalidateETagCache: jest.fn(),
    };
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
    );

    await expect(processor.next()).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'partial' },
    });
    await expect(processor.next()).resolves.toMatchObject({ state: 'interrupted' });
    await jest.advanceTimersByTimeAsync(30000);
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(90000);
    expect(requestor.requestAllData).toHaveBeenCalledTimes(2);
    processor.close();
  });

  it('validates an in-flight response against the request-time selector', async () => {
    const partialBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-changes', id: 'mockId' }] },
        },
        {
          event: 'payload-transferred',
          data: { state: 'basis-2', version: 2 },
        },
      ],
    });
    let selector: string | undefined = 'basis-1';
    let pendingCb: any;
    const requestor = {
      requestAllData: jest.fn((cb) => {
        pendingCb = cb;
      }),
      invalidateETagCache: jest.fn(),
    };
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
      false,
      () => selector,
    );

    const pending = processor.next();
    expect(requestor.requestAllData).toHaveBeenLastCalledWith(expect.any(Function), [
      { key: 'basis', value: 'basis-1' },
    ]);
    selector = undefined;
    pendingCb(undefined, partialBody, {}, false, 200);

    await expect(pending).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'partial', state: 'basis-2' },
    });
    await expect(processor.next()).resolves.toMatchObject({ state: 'valid' });
    processor.close();
  });

  it('ignores a delta that follows a full payload in one response', async () => {
    const body = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-full', id: 'fullId' }] },
        },
        {
          event: 'put-object',
          data: {
            kind: 'flag',
            key: 'flagA',
            version: 1,
            object: { objectFieldA: 'a' },
          },
        },
        {
          event: 'payload-transferred',
          data: { state: 'basis-1', version: 1 },
        },
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-changes', id: 'deltaId' }] },
        },
        {
          event: 'put-object',
          data: {
            kind: 'flag',
            key: 'flagA',
            version: 2,
            object: { objectFieldA: 'b' },
          },
        },
        {
          event: 'payload-transferred',
          data: { state: 'basis-2', version: 2 },
        },
      ],
    });
    const requestor = {
      requestAllData: jest.fn((cb) => cb(undefined, body, {}, false, 200)),
      invalidateETagCache: jest.fn(),
    };
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
    );

    await expect(processor.next()).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'full', state: 'basis-1' },
    });
    await expect(processor.next()).resolves.toMatchObject({ state: 'valid' });
    processor.close();
  });

  it('counts a valid poll carrying a directive toward the polling reset', async () => {
    const body = JSON.stringify({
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
            version: 1,
            object: { objectFieldA: 'a' },
          },
        },
        {
          event: 'payload-transferred',
          data: { state: 'mockState', version: 1 },
        },
      ],
    });
    const headers = { 'x-ld-envid': 'envKey' };
    let callCount = 0;
    const requestor = {
      requestAllData: jest.fn((cb) => {
        callCount += 1;
        if (callCount === 1) {
          cb(undefined, body, headers);
        } else {
          cb(undefined, body, { ...headers, 'x-ld-fd-fallback': 'true' }, true, 200);
        }
      }),
      invalidateETagCache: jest.fn(),
    };
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
    );

    await expect(processor.next()).resolves.toMatchObject({
      type: 'changeSet',
      retryReset: false,
    });
    await expect(processor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: false,
    });
    const third = processor.next();
    await jest.advanceTimersByTimeAsync(30000);
    await expect(third).resolves.toMatchObject({
      type: 'changeSet',
      retryReset: true,
      fdv1Fallback: true,
    });
    processor.close();
  });

  it('counts the first payload of a directive response and ignores a later delta', async () => {
    const ordinaryBody = JSON.stringify({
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
            version: 1,
            object: { objectFieldA: 'a' },
          },
        },
        {
          event: 'payload-transferred',
          data: { state: 'mockState', version: 1 },
        },
      ],
    });
    const fullAndDeltaBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-full', id: 'fullId' }] },
        },
        {
          event: 'put-object',
          data: {
            kind: 'flag',
            key: 'flagA',
            version: 1,
            object: { objectFieldA: 'a' },
          },
        },
        {
          event: 'payload-transferred',
          data: { state: 'basis-1', version: 1 },
        },
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-changes', id: 'deltaId' }] },
        },
        {
          event: 'put-object',
          data: {
            kind: 'flag',
            key: 'flagA',
            version: 2,
            object: { objectFieldA: 'b' },
          },
        },
        {
          event: 'payload-transferred',
          data: { state: 'basis-2', version: 2 },
        },
      ],
    });
    const headers = { 'x-ld-envid': 'envKey' };
    let callCount = 0;
    const requestor = {
      requestAllData: jest.fn((cb) => {
        callCount += 1;
        if (callCount === 1) {
          cb(undefined, ordinaryBody, headers);
        } else {
          cb(undefined, fullAndDeltaBody, { ...headers, 'x-ld-fd-fallback': 'true' }, true, 200);
        }
      }),
      invalidateETagCache: jest.fn(),
    };
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
    );

    await expect(processor.next()).resolves.toMatchObject({
      type: 'changeSet',
      retryReset: false,
    });
    await expect(processor.next()).resolves.toMatchObject({ state: 'valid' });
    const directiveFirst = processor.next();
    await jest.advanceTimersByTimeAsync(30000);
    await expect(directiveFirst).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'full', state: 'basis-1' },
      retryReset: true,
      fdv1Fallback: true,
    });
    processor.close();
  });

  it('counts a directive payload and ignores a later error', async () => {
    const ordinaryBody = JSON.stringify({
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
            version: 1,
            object: { objectFieldA: 'a' },
          },
        },
        {
          event: 'payload-transferred',
          data: { state: 'mockState', version: 1 },
        },
      ],
    });
    const failedDirectiveBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-full', id: 'fullId' }] },
        },
        {
          event: 'put-object',
          data: {
            kind: 'flag',
            key: 'flagA',
            version: 1,
            object: { objectFieldA: 'a' },
          },
        },
        {
          event: 'payload-transferred',
          data: { state: 'basis-1', version: 1 },
        },
        {
          event: 'server-intent',
          data: { payloads: [] },
        },
      ],
    });
    const headers = { 'x-ld-envid': 'envKey' };
    let callCount = 0;
    const requestor = {
      requestAllData: jest.fn((cb) => {
        callCount += 1;
        if (callCount === 1) {
          cb(undefined, ordinaryBody, headers);
        } else {
          cb(undefined, failedDirectiveBody, { ...headers, 'x-ld-fd-fallback': 'true' }, true, 200);
        }
      }),
      invalidateETagCache: jest.fn(),
    };
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
    );

    await expect(processor.next()).resolves.toMatchObject({
      type: 'changeSet',
      retryReset: false,
    });
    await expect(processor.next()).resolves.toMatchObject({ state: 'valid' });
    const failedDirective = processor.next();
    await jest.advanceTimersByTimeAsync(30000);
    await expect(failedDirective).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'full', state: 'basis-1' },
      retryReset: true,
      fdv1Fallback: true,
    });
    processor.close();
  });

  it('does not count a basis-less delta from a directive response toward the polling reset', async () => {
    const ordinaryBody = JSON.stringify({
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
            version: 1,
            object: { objectFieldA: 'a' },
          },
        },
        {
          event: 'payload-transferred',
          data: { state: 'mockState', version: 1 },
        },
      ],
    });
    const directiveDeltaBody = JSON.stringify({
      events: [
        {
          event: 'server-intent',
          data: { payloads: [{ intentCode: 'xfer-changes', id: 'deltaId' }] },
        },
        {
          event: 'put-object',
          data: {
            kind: 'flag',
            key: 'flagA',
            version: 2,
            object: { objectFieldA: 'b' },
          },
        },
        {
          event: 'payload-transferred',
          data: { state: 'basis-2', version: 2 },
        },
      ],
    });
    const headers = { 'x-ld-envid': 'envKey' };
    let callCount = 0;
    const requestor = {
      requestAllData: jest.fn((cb) => {
        callCount += 1;
        if (callCount === 1) {
          cb(undefined, ordinaryBody, headers);
        } else {
          cb(undefined, directiveDeltaBody, { ...headers, 'x-ld-fd-fallback': 'true' }, true, 200);
        }
      }),
      invalidateETagCache: jest.fn(),
    };
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      30,
      new TestLogger(),
    );

    await expect(processor.next()).resolves.toMatchObject({
      type: 'changeSet',
      retryReset: false,
    });
    await expect(processor.next()).resolves.toMatchObject({ state: 'valid' });
    const directiveDelta = processor.next();
    await jest.advanceTimersByTimeAsync(30000);
    await expect(directiveDelta).resolves.toMatchObject({
      state: 'interrupted',
      errorInfo: expect.objectContaining({
        message: 'Received a delta or up-to-date response without a basis.',
      }),
      retryReset: false,
      fdv1Fallback: true,
    });
    expect(requestor.invalidateETagCache).toHaveBeenCalled();
    processor.close();
  });

  it('engages FDv1 from a polling goodbye directive without an error report', async () => {
    const goodbyeBody = JSON.stringify({
      events: [
        {
          event: 'goodbye',
          data: { reason: 'migrate', protocolFallbackTTL: 60 },
        },
      ],
    });
    const requestor = {
      requestAllData: jest.fn((cb) => cb(undefined, goodbyeBody, {})),
      invalidateETagCache: jest.fn(),
    };
    const fdv1Create = jest.fn();
    const onSourceError = jest.fn();
    const statusCallback = jest.fn();
    const dataSource = createFDv2DataSource({
      initializerFactories: [],
      synchronizerFactories: [
        {
          name: 'polling',
          create: () =>
            new PollingProcessorFDv2(requestor as unknown as Requestor, 30, new TestLogger()),
        },
      ],
      fdv1FallbackSynchronizer: {
        name: 'fdv1',
        create: () => {
          fdv1Create();
          return {
            next: jest.fn(() => new Promise(() => {})),
            close: jest.fn(),
          };
        },
      },
      onSourceError,
      logger: new TestLogger(),
    });
    const running = dataSource.start(jest.fn(), statusCallback, () => undefined);

    await jest.advanceTimersByTimeAsync(0);

    expect(fdv1Create).toHaveBeenCalledTimes(1);
    expect(onSourceError).not.toHaveBeenCalled();
    expect(statusCallback).not.toHaveBeenCalledWith(
      subsystem.DataSourceState.Interrupted,
      expect.anything(),
    );
    expect(requestor.requestAllData).toHaveBeenCalledTimes(1);

    dataSource.stop();
    await running;
  });
});

describe('given a polling synchronizer in the FDv2 data source with recovery', () => {
  it('applies a valid payload and ignores a later in-band fallback goodbye', async () => {
    const body = JSON.stringify({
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
            version: 1,
            object: { on: true },
          },
        },
        {
          event: 'payload-transferred',
          data: { state: 'mockState', version: 1 },
        },
        { event: 'goodbye', data: { reason: 'migrate', protocolFallbackTTL: 60 } },
      ],
    });
    const requestor = {
      requestAllData: jest.fn((cb) =>
        cb(
          undefined,
          body,
          { 'x-ld-envid': 'envKey' },
          false,
          { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 },
          200,
        ),
      ),
      invalidateETagCache: jest.fn(),
    };
    const processor = new PollingProcessorFDv2(
      requestor as unknown as Requestor,
      100000,
      new TestLogger(),
    );

    const first = await processor.next();
    // The payload is the first result. The later goodbye directive is ignored.
    expect(first).toMatchObject({ type: 'changeSet' });
    expect(first.fdv1Fallback).toBeFalsy();

    const second = await processor.next();
    processor.close();

    expect(second).toMatchObject({
      type: 'status',
      state: 'valid',
      fdv1Fallback: false,
    });
  });

  it('resets the backoff after successful polls in orchestrator mode', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(0);
    try {
      const validBody = JSON.stringify({
        events: [
          {
            event: 'server-intent',
            data: { payloads: [{ intentCode: 'xfer-full', id: 'mockId' }] },
          },
          {
            event: 'put-object',
            data: { kind: 'flag', key: 'flagA', version: 1, object: { on: true } },
          },
          { event: 'payload-transferred', data: { state: 'mockState', version: 1 } },
        ],
      });
      let call = 0;
      const requestor = {
        requestAllData: jest.fn((cb) => {
          call += 1;
          if (call === 2 || call === 3) {
            cb(undefined, validBody, { 'x-ld-envid': 'envKey' }, false, undefined, 200);
          } else {
            cb({ status: 503, message: 'unavailable' }, undefined, {}, false, undefined, 503);
          }
        }),
        invalidateETagCache: jest.fn(),
      };
      const processor = new PollingProcessorFDv2(
        requestor as unknown as Requestor,
        0.1,
        new TestLogger(),
      );
      const schedule = jest.spyOn(
        processor as unknown as { _scheduleNextPoll: jest.Mock },
        '_scheduleNextPoll',
      );

      // Orchestrator mode: the adapter counts its own successes, so only the
      // processor's retry state shows whether a reset reached the scheduler.
      const advanceToNextPoll = async () => {
        const pending = processor.next();
        const settle = jest.advanceTimersByTimeAsync(0);
        // Let the scheduled poll fire at its recorded delay.
        const delay = schedule.mock.calls[schedule.mock.calls.length - 1][0];
        await jest.advanceTimersByTimeAsync(Math.max(delay, 1));
        await Promise.race([pending, settle]);
        await pending;
      };

      await advanceToNextPoll();
      // Jitter shortens the initial delay by up to half, and the 100 ms cadence
      // cannot raise it, so the first failure waits at most the initial delay.
      expect(schedule.mock.calls[0][0]).toBeLessThanOrEqual(1000);

      await advanceToNextPoll();
      expect(schedule.mock.calls[1][0]).toBeLessThanOrEqual(100);

      await advanceToNextPoll();
      expect(schedule.mock.calls[2][0]).toBeLessThanOrEqual(100);

      await advanceToNextPoll();
      // Two successful polls reset the backoff, so the next failure starts at
      // or below the initial delay again instead of escalating past it.
      expect(schedule.mock.calls[3][0]).toBeLessThanOrEqual(1000);
      processor.close();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not pass the FDv1 synthetic selector to a recovered FDv2 source', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(0);
    try {
      const directive = { fdv1Fallback: true, fdv1FallbackTtlMs: 2000 };
      const headers = { 'x-ld-envid': 'envKey' };
      const fdv1Body = JSON.stringify({ flags: { flagA: { version: 456 } }, segments: {} });
      const requestor = {
        requestAllData: jest.fn((cb) =>
          cb(undefined, fdv1Body, headers, false, { fdv1Fallback: false }),
        ),
        invalidateETagCache: jest.fn(),
      };
      const fdv1Processor = new PollingProcessorFDv2(
        requestor as unknown as Requestor,
        1,
        new TestLogger(),
        true,
      );

      let selector: string | undefined;
      const dataCallback = jest.fn((_basis: boolean, data: any) => {
        if (data.payload.type !== 'none') {
          selector = data.payload.state || undefined;
        }
      });
      const selectors: (string | undefined)[] = [];
      const primaryCreate = jest.fn((selectorGetter: () => string | undefined) => {
        selectors.push(selectorGetter());
        return {
          next:
            selectors.length === 1
              ? jest
                  .fn()
                  .mockResolvedValue(
                    internal.interrupted(
                      internal.errorInfoFromUnknown('use FDv1'),
                      directive,
                      'normal',
                    ),
                  )
              : jest.fn(() => new Promise<internal.FDv2SourceResult>(() => {})),
          close: jest.fn(),
        };
      });
      const source = createFDv2DataSource({
        initializerFactories: [],
        synchronizerFactories: [{ name: 'primary', create: primaryCreate }],
        fdv1FallbackSynchronizer: { name: 'fdv1', create: () => fdv1Processor },
        conditions: { recoveryTimeoutMs: 2000 },
        logger: new TestLogger(),
        random: () => 0,
        now: () => Date.now(),
      });

      const running = source.start(dataCallback, jest.fn(), () => selector);
      await jest.advanceTimersByTimeAsync(2000);

      expect(primaryCreate).toHaveBeenCalledTimes(2);
      expect(selectors[1]).toBeUndefined();
      source.stop();
      await running;
    } finally {
      jest.useRealTimers();
    }
  });
});
