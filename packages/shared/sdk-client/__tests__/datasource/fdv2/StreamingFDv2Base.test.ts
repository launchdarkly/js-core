import { LDLogger } from '@launchdarkly/js-sdk-common';

import { PingHandler } from '../../../src/datasource/fdv2/StreamingFDv2Base';
import {
  createBase,
  createMockEventSource,
  createMockLogger,
  createMockRequests,
  sendFullTransfer,
  serviceEndpoints,
  simulateErrorFilter,
  simulateEvent,
} from './streamingTestHelpers';

let logger: LDLogger;

beforeEach(() => {
  logger = createMockLogger();
});

afterEach(() => {
  jest.useRealTimers();
});

it('creates EventSource with correct URI and options', () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);

  const base = createBase(mockRequests, logger, {
    streamUriPath: '/sdk/stream/eval/ctx',
    parameters: [{ key: 'withReasons', value: 'true' }],
  });
  base.start();

  expect(mockRequests.createEventSource).toHaveBeenCalledWith(
    `${serviceEndpoints.streaming}/sdk/stream/eval/ctx?withReasons=true`,
    expect.objectContaining({
      initialRetryDelayMillis: 1000,
      readTimeoutMillis: 300000,
      retryResetIntervalMillis: 60000,
      errorFilter: expect.any(Function),
    }),
  );
});

it('does not send a content-type header or method for the default GET request', () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  const initDict = mockRequests.createEventSource.mock.calls[0][1];
  expect(initDict.method).toBeUndefined();
  expect(initDict.headers).not.toHaveProperty('content-type');
});

it('sends a POST request with the context body and a content-type header when configured', () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger, {
    method: 'POST',
    body: '{"kind":"user","key":"test-user"}',
  });
  base.start();

  expect(mockRequests.createEventSource).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      method: 'POST',
      body: '{"kind":"user","key":"test-user"}',
      headers: expect.objectContaining({ 'content-type': 'application/json' }),
    }),
  );
});

it('produces a changeSet result for a full transfer', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  sendFullTransfer(mockEventSource, [{ key: 'my-flag', version: 5, value: 'green' }]);

  const result = await base.takeResult();
  expect(result.type).toBe('changeSet');
  if (result.type !== 'changeSet') return;

  expect(result.payload.type).toBe('full');
  expect(result.payload.updates).toHaveLength(1);
  expect(result.payload.updates[0].key).toBe('my-flag');
  expect(result.payload.updates[0].object.value).toBe('green');
  expect(result.fdv1Fallback).toBe(false);

  base.close();
});

it('produces a partial changeSet for incremental updates', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  sendFullTransfer(mockEventSource, [{ key: 'flag-a', version: 1, value: true }]);
  await base.takeResult();

  simulateEvent(mockEventSource, 'put-object', {
    kind: 'flag-eval',
    key: 'flag-a',
    version: 2,
    object: { value: false, trackEvents: true },
  });
  simulateEvent(mockEventSource, 'delete-object', {
    kind: 'flag-eval',
    key: 'flag-b',
    version: 3,
  });
  simulateEvent(mockEventSource, 'payload-transferred', {
    state: '(p:test:2)',
    version: 2,
  });

  const result = await base.takeResult();
  expect(result.type).toBe('changeSet');
  if (result.type !== 'changeSet') return;

  expect(result.payload.type).toBe('partial');
  expect(result.payload.updates).toHaveLength(2);
  expect(result.payload.updates[0]).toMatchObject({ key: 'flag-a', version: 2 });
  expect(result.payload.updates[1]).toMatchObject({ key: 'flag-b', version: 3, deleted: true });

  base.close();
});

it('produces a changeSet with type none for intent code none', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger, { selectorGetter: () => '(p:test:1)' });
  base.start();

  simulateEvent(mockEventSource, 'server-intent', {
    payloads: [{ intentCode: 'none', id: 'p1', target: 1, reason: 'up-to-date' }],
  });

  const result = await base.takeResult();
  expect(result.type).toBe('changeSet');
  if (result.type !== 'changeSet') return;

  expect(result.payload.type).toBe('none');
  expect(result.payload.updates).toHaveLength(0);

  base.close();
});

it('interrupts on an up-to-date response when the request had no basis', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  simulateEvent(mockEventSource, 'server-intent', {
    payloads: [{ intentCode: 'none', id: 'p1', target: 1, reason: 'up-to-date' }],
  });

  const result = await base.takeResult();
  expect(result).toMatchObject({
    type: 'status',
    state: 'interrupted',
    failureClass: 'normal',
    errorInfo: { kind: 'INVALID_DATA' },
  });

  base.close();
});

it('does not treat a full transfer with an empty selector as a basis', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  sendFullTransfer(mockEventSource, [{ key: 'flag-a', version: 1, value: true }], 'p1', 1, '');
  expect((await base.takeResult()).type).toBe('changeSet');

  simulateEvent(mockEventSource, 'server-intent', {
    payloads: [{ intentCode: 'xfer-changes', id: 'p2', target: 2, reason: 'update' }],
  });
  simulateEvent(mockEventSource, 'put-object', {
    kind: 'flag-eval',
    key: 'flag-a',
    version: 2,
    object: { value: false, trackEvents: false },
  });
  simulateEvent(mockEventSource, 'payload-transferred', { state: 'p2', version: 2 });

  expect(await base.takeResult()).toMatchObject({
    type: 'status',
    state: 'interrupted',
    failureClass: 'normal',
    errorInfo: { kind: 'INVALID_DATA' },
  });

  base.close();
});

it('closes and reconnects after a basis-less streaming response', async () => {
  jest.useFakeTimers();
  try {
    const mockEventSource = createMockEventSource();
    const mockRequests = createMockRequests(mockEventSource);
    const base = createBase(mockRequests, logger);
    base.start();

    simulateEvent(mockEventSource, 'server-intent', {
      payloads: [{ intentCode: 'none', id: 'p1', target: 1, reason: 'up-to-date' }],
    });
    expect(await base.takeResult()).toMatchObject({
      type: 'status',
      state: 'interrupted',
      failureClass: 'normal',
    });

    await jest.advanceTimersByTimeAsync(30 * 1000);

    expect(mockEventSource.close).toHaveBeenCalled();
    expect(mockRequests.createEventSource).toHaveBeenCalledTimes(2);
    base.close();
  } finally {
    jest.useRealTimers();
  }
});

it('produces a goodbye status result', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  simulateEvent(mockEventSource, 'goodbye', {
    reason: 'server restarting',
  });

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;

  expect(result.state).toBe('goodbye');
  expect(result.reason).toBe('server restarting');

  base.close();
});

it('ignores heart-beat events without queuing results', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  simulateEvent(mockEventSource, 'heart-beat', {});

  sendFullTransfer(mockEventSource, [{ key: 'flag', version: 1, value: true }]);

  const result = await base.takeResult();
  expect(result.type).toBe('changeSet');

  base.close();
});

it('silently ignores unrecognized object kinds', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  simulateEvent(mockEventSource, 'server-intent', {
    payloads: [{ intentCode: 'xfer-full', id: 'p1', target: 1, reason: 'test' }],
  });
  simulateEvent(mockEventSource, 'put-object', {
    kind: 'flag-eval',
    key: 'known',
    version: 1,
    object: { value: true, trackEvents: false },
  });
  simulateEvent(mockEventSource, 'put-object', {
    kind: 'unknown_kind',
    key: 'mystery',
    version: 1,
    object: { data: 'ignored' },
  });
  simulateEvent(mockEventSource, 'delete-object', {
    kind: 'unknown_kind',
    key: 'mystery-deleted',
    version: 2,
  });
  simulateEvent(mockEventSource, 'payload-transferred', { state: '(p:p1:1)', version: 1 });

  const result = await base.takeResult();
  expect(result.type).toBe('changeSet');
  if (result.type !== 'changeSet') return;

  expect(result.payload.updates).toHaveLength(1);
  expect(result.payload.updates[0].key).toBe('known');
  expect(logger.warn).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();

  base.close();
});

it('produces interrupted status for malformed JSON in event data', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  const { calls } = mockEventSource.addEventListener.mock;
  const listener = calls.find((c: any[]) => c[0] === 'server-intent')?.[1];
  listener({ data: 'not-valid-json{{{' });

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;

  expect(result.state).toBe('interrupted');
  expect(result.errorInfo?.message).toContain('Malformed JSON');

  base.close();
});

describe.each([408, 429, 500, 503])('given recoverable HTTP error %d', (status) => {
  it('retries and produces interrupted status', async () => {
    const mockEventSource = createMockEventSource();
    const mockRequests = createMockRequests(mockEventSource);
    const base = createBase(mockRequests, logger);
    base.start();

    const willRetry = simulateErrorFilter(mockRequests, {
      status,
      message: `Error ${status}`,
    });

    expect(willRetry).toBe(true);

    const result = await base.takeResult();
    expect(result.type).toBe('status');
    if (result.type !== 'status') return;

    expect(result.state).toBe('interrupted');
    expect(result.errorInfo?.kind).toBe('ERROR_RESPONSE');
    expect(result.errorInfo?.statusCode).toBe(status);
    expect(result.failureClass).toBe('normal');

    base.close();
  });
});

describe.each([401, 403])('given irrecoverable HTTP error %d', (status) => {
  it('stops and produces shutdown status', async () => {
    const mockEventSource = createMockEventSource();
    const mockRequests = createMockRequests(mockEventSource);
    const base = createBase(mockRequests, logger);
    base.start();

    const willRetry = simulateErrorFilter(mockRequests, {
      status,
      message: `Error ${status}`,
    });

    expect(willRetry).toBe(false);

    const result = await base.takeResult();
    expect(result.type).toBe('status');
    if (result.type !== 'status') return;

    expect(result.state).toBe('shutdown');
    expect(result.errorInfo?.statusCode).toBe(status);
    expect(result.failureClass).toBe('unexpected');

    base.close();
  });
});

it('detects x-ld-fd-fallback header and sets fdv1Fallback', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  const willRetry = simulateErrorFilter(mockRequests, {
    status: 200,
    message: 'fallback',
    headers: { 'x-ld-fd-fallback': 'true' },
  });

  expect(willRetry).toBe(false);

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;

  // A 200 classifies as a normal failure, so the directive must surface on an
  // interrupted result, not a terminal one (the orchestrator performs the
  // directed fallback transition either way).
  expect(result.state).toBe('interrupted');
  expect(result.failureClass).toBe('normal');
  expect(result.fdv1Fallback).toBe(true);

  base.close();
});

it('resets protocol handler on reconnection (onopen)', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  simulateEvent(mockEventSource, 'server-intent', {
    payloads: [{ intentCode: 'xfer-full', id: 'p1', target: 1, reason: 'test' }],
  });
  simulateEvent(mockEventSource, 'put-object', {
    kind: 'flag-eval',
    key: 'flag-a',
    version: 1,
    object: { value: true, trackEvents: false },
  });

  mockEventSource.onopen();

  sendFullTransfer(mockEventSource, [{ key: 'flag-b', version: 2, value: 'blue' }]);

  const result = await base.takeResult();
  expect(result.type).toBe('changeSet');
  if (result.type !== 'changeSet') return;

  expect(result.payload.updates).toHaveLength(1);
  expect(result.payload.updates[0].key).toBe('flag-b');

  base.close();
});

it('handles ping events by calling ping handler and queuing the result', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);

  const pingResult = {
    type: 'changeSet' as const,
    payload: {
      id: 'p1',
      version: 1,
      state: '(p:p1:1)',
      type: 'full' as const,
      updates: [
        { kind: 'flag-eval', key: 'ping-flag', version: 1, object: { value: 'from-ping' } },
      ],
    },
    fdv1Fallback: false,
  };

  const pingHandler: PingHandler = {
    handlePing: jest.fn().mockResolvedValue(pingResult),
  };

  const base = createBase(mockRequests, logger, { pingHandler });
  base.start();

  const { calls } = mockEventSource.addEventListener.mock;
  const pingListener = calls.find((c: any[]) => c[0] === 'ping')?.[1];
  expect(pingListener).toBeDefined();
  await pingListener();

  const result = await base.takeResult();
  expect(result).toEqual(pingResult);

  base.close();
});

it('produces interrupted status when ping handler throws', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);

  const pingHandler: PingHandler = {
    handlePing: jest.fn().mockRejectedValue(new Error('network error')),
  };

  const base = createBase(mockRequests, logger, { pingHandler });
  base.start();

  const { calls } = mockEventSource.addEventListener.mock;
  const pingListener = calls.find((c: any[]) => c[0] === 'ping')?.[1];
  await pingListener();

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;

  expect(result.state).toBe('interrupted');
  expect(result.errorInfo?.message).toContain('network error');

  base.close();
});

it('warns when ping event received without handler', () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  const { calls } = mockEventSource.addEventListener.mock;
  const pingListener = calls.find((c: any[]) => c[0] === 'ping')?.[1];
  pingListener();

  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no ping handler'));

  base.close();
});

it('skips events received after close', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();
  base.close();

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('shutdown');

  simulateEvent(mockEventSource, 'server-intent', {
    payloads: [{ intentCode: 'xfer-full', id: 'p1', target: 1, reason: 'test' }],
  });

  expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('after processor was closed'));
});

it('produces results in order', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  sendFullTransfer(mockEventSource, [{ key: 'flag-1', version: 1, value: 'first' }]);

  simulateEvent(mockEventSource, 'goodbye', {
    reason: 'bye',
  });

  const r1 = await base.takeResult();
  expect(r1.type).toBe('changeSet');

  const r2 = await base.takeResult();
  expect(r2.type).toBe('status');
  if (r2.type === 'status') {
    expect(r2.state).toBe('goodbye');
  }

  base.close();
});

it('includes basis parameter in stream URI when selectorGetter returns a value', () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);

  const base = createBase(mockRequests, logger, {
    streamUriPath: '/sdk/stream/eval/ctx',
    parameters: [{ key: 'auth', value: 'my-key' }],
    selectorGetter: () => '(p:test:1)',
  });
  base.start();

  const uri = mockRequests.createEventSource.mock.calls[0][0];
  expect(uri).toContain(`basis=${encodeURIComponent('(p:test:1)')}`);
  expect(uri).toContain('auth=my-key');

  base.close();
});

it('does not include basis parameter when selectorGetter returns undefined', () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);

  const base = createBase(mockRequests, logger, {
    streamUriPath: '/sdk/stream/eval/ctx',
    parameters: [{ key: 'auth', value: 'my-key' }],
    selectorGetter: () => undefined,
  });
  base.start();

  const uri = mockRequests.createEventSource.mock.calls[0][0];
  expect(uri).not.toContain('basis');
  expect(uri).toContain('auth=my-key');

  base.close();
});

it('does not include basis parameter when no selectorGetter is provided', () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);

  const base = createBase(mockRequests, logger, {
    streamUriPath: '/sdk/stream/eval/ctx',
    parameters: [{ key: 'auth', value: 'my-key' }],
  });
  base.start();

  const uri = mockRequests.createEventSource.mock.calls[0][0];
  expect(uri).not.toContain('basis');

  base.close();
});

it('close is idempotent', () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  base.close();
  base.close();

  expect(mockEventSource.close).toHaveBeenCalledTimes(1);
});

it('start after close is a no-op', () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.close();
  base.start();

  expect(mockRequests.createEventSource).not.toHaveBeenCalled();
});

it('calling start twice does not create a second EventSource', () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);

  base.start();
  base.start();

  expect(mockRequests.createEventSource).toHaveBeenCalledTimes(1);

  base.close();
});

it('reads x-ld-fd-fallback-ttl on the error path', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  const willRetry = simulateErrorFilter(mockRequests, {
    status: 200,
    message: 'fallback',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '60' },
  });
  expect(willRetry).toBe(false);

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('interrupted');
  expect(result.failureClass).toBe('normal');
  expect(result.fdv1Fallback).toBe(true);
  expect((result as any).fdv1FallbackTtlMs).toBe(60000);

  base.close();
});

it('emits interrupted-normal, not shutdown, for a directive on a normal HTTP error', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // 503 is a normal failure; the extra park a shutdown result causes is
  // only allowed for unexpected failures, so the directive must surface on an
  // interrupted result with the TTL intact.
  const willRetry = simulateErrorFilter(mockRequests, {
    status: 503,
    message: 'Service Unavailable',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '30' },
  });

  expect(willRetry).toBe(false);

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;

  expect(result.state).toBe('interrupted');
  expect(result.failureClass).toBe('normal');
  expect(result.fdv1Fallback).toBe(true);
  expect((result as any).fdv1FallbackTtlMs).toBe(30000);
  expect(result.errorInfo?.statusCode).toBe(503);

  base.close();
});

it('defers the open fallback directive to the next changeSet', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '90' },
  });

  sendFullTransfer(mockEventSource, [{ key: 'flag-a', version: 1, value: 'green' }]);

  const result = await base.takeResult();
  expect(result.type).toBe('changeSet');
  if (result.type !== 'changeSet') return;
  expect(result.fdv1Fallback).toBe(true);
  expect((result as any).fdv1FallbackTtlMs).toBe(90000);

  base.close();
});

it('emits goodbye for a goodbye with protocolFallbackTTL', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  simulateEvent(mockEventSource, 'goodbye', {
    reason: 'falling back',
    protocolFallbackTTL: 60,
  });

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('goodbye');
  expect(result.failureClass).toBeUndefined();
  expect(result.fdv1Fallback).toBe(true);
  expect((result as any).fdv1FallbackTtlMs).toBe(60000);

  base.close();
});

it('emits goodbye when a deferred open directive is pending', async () => {
  // When onopen sets pendingFallback but the goodbye event has no protocolFallbackTTL,
  // the pending directive applies to the goodbye result with the deferred TTL.
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // Open with fallback headers (defers the directive)
  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '45' },
  });

  // Goodbye fires before any payload; the pending directive applies to it.
  simulateEvent(mockEventSource, 'goodbye', { reason: 'bye' });

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('goodbye');
  expect(result.failureClass).toBeUndefined();
  expect(result.fdv1Fallback).toBe(true);
  expect(result.fdv1FallbackTtlMs).toBe(45000);

  base.close();
});

it('prefers the in-band goodbye directive TTL over a pending onopen-deferred TTL', async () => {
  // When onopen defers a fallback directive AND the goodbye event itself carries
  // its own protocolFallbackTTL, the in-band directive wins: it uses its own TTL
  // (not the pending one) and still clears the pending state.
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // Open with fallback headers (defers a directive with TTL 45s)
  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '45' },
  });

  // Goodbye fires with its own, different TTL (60s) before any payload
  simulateEvent(mockEventSource, 'goodbye', {
    reason: 'falling back',
    protocolFallbackTTL: 60,
  });

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('goodbye');
  expect(result.failureClass).toBeUndefined();
  expect(result.fdv1Fallback).toBe(true);
  expect(result.fdv1FallbackTtlMs).toBe(60000);

  base.close();
});

it('clears a pending fallback directive when onopen fires without the fallback header', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // First open carries fallback headers, arming the deferred directive
  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '60' },
  });

  // Reconnect without fallback header; must clear the stale directive
  mockEventSource.onopen({ type: 'open', headers: {} });

  // A payload arriving after the clean reconnect must NOT carry fdv1Fallback=true
  sendFullTransfer(mockEventSource, [{ key: 'flag-a', version: 1, value: 'blue' }]);

  const result = await base.takeResult();
  expect(result.type).toBe('changeSet');
  if (result.type !== 'changeSet') return;
  expect(result.fdv1Fallback).toBe(false);
  expect(result.fdv1FallbackTtlMs).toBeUndefined();

  base.close();
});

it('clears a committed fallback after a clean reconnect on the same source', async () => {
  // Once a changeSet has been stamped with fdv1Fallback=true, that state is
  // committed (not just pending). A later onopen on the SAME source with no
  // fallback header must clear the committed flag too, not only the pending
  // one, so a stray reconnect racing ahead of the orchestrator's shutdown
  // doesn't keep stamping fresh results as fallback.
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // First open carries the fallback header; applied to the next changeSet.
  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '60' },
  });
  sendFullTransfer(mockEventSource, [{ key: 'flag-a', version: 1, value: 'blue' }]);

  const fallbackResult = await base.takeResult();
  expect(fallbackResult.type).toBe('changeSet');
  if (fallbackResult.type !== 'changeSet') return;
  expect(fallbackResult.fdv1Fallback).toBe(true);

  // Reconnect cleanly on the same source, with no fallback header this time.
  mockEventSource.onopen({ type: 'open', headers: {} });
  sendFullTransfer(mockEventSource, [{ key: 'flag-b', version: 1, value: 'green' }]);

  const cleanResult = await base.takeResult();
  expect(cleanResult.type).toBe('changeSet');
  if (cleanResult.type !== 'changeSet') return;
  expect(cleanResult.fdv1Fallback).toBe(false);
  expect(cleanResult.fdv1FallbackTtlMs).toBeUndefined();

  base.close();
});

it('close resets the pending fallback directive', async () => {
  // Calling close() must clear pendingFallback/pendingFallbackTtlMs so a
  // subsequently re-created source does not inherit stale state.
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // Arm the deferred directive
  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '30' },
  });

  // Close before any payload arrives; the shutdown result must NOT carry TTL
  base.close();
  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('shutdown');
  expect(result.fdv1FallbackTtlMs).toBeUndefined();
});

it('surfaces a deferred fallback directive on the serverError path', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // Arm the deferred directive at open.
  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '75' },
  });

  // A server-side FDv2 'error' event arrives before any payload/goodbye.
  simulateEvent(mockEventSource, 'error', { reason: 'server error', payload_id: 'p1' });

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('interrupted');
  expect(result.fdv1Fallback).toBe(true);
  expect(result.fdv1FallbackTtlMs).toBe(75000);

  base.close();
});

it('surfaces a deferred fallback directive on the protocol error path', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '75' },
  });

  // A server-intent with no payloads yields a MISSING_PAYLOAD protocol error
  // before any payload/goodbye.
  simulateEvent(mockEventSource, 'server-intent', { payloads: [] });

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('interrupted');
  expect(result.fdv1Fallback).toBe(true);
  expect(result.fdv1FallbackTtlMs).toBe(75000);

  base.close();
});

it('surfaces a deferred fallback directive on the malformed-JSON path', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '75' },
  });

  // Invoke a registered listener directly with unparseable data.
  const { calls } = mockEventSource.addEventListener.mock;
  const listener = calls.find((c: any[]) => c[0] === 'server-intent')?.[1];
  listener({ data: 'not-valid-json{{{' });

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('interrupted');
  expect(result.errorInfo?.message).toContain('Malformed JSON');
  expect(result.fdv1Fallback).toBe(true);
  expect(result.fdv1FallbackTtlMs).toBe(75000);

  base.close();
});

it('surfaces a deferred fallback directive on the network-error path', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '75' },
  });

  // Network error with no numeric status routes through es.onerror
  // (a numeric status would be handled by the error filter instead).
  mockEventSource.onerror({ message: 'IO Error' });

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('interrupted');
  expect(result.fdv1Fallback).toBe(true);
  expect(result.fdv1FallbackTtlMs).toBe(75000);

  base.close();
});

it('does not misreport a server-sent FDv2 error frame as a network failure', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  const payload = { reason: 'server error', payload_id: 'p1' };
  // The mock dispatches an 'error' frame to the assigned onerror slot and to every listener
  // registered for that type, like the real transport.
  simulateEvent(mockEventSource, 'error', payload);

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('interrupted');
  expect(result.errorInfo?.kind).not.toBe('NETWORK_ERROR');

  // No second, spurious result should ever be queued for this one frame.
  const raced = await Promise.race([
    base.takeResult().then(() => 'second-result'),
    new Promise((resolve) => setTimeout(() => resolve('no-second-result'), 50)),
  ]);
  expect(raced).toBe('no-second-result');

  base.close();
});

it('merges a deferred fallback directive into a successful ping-triggered poll result', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const pingHandler: PingHandler = {
    handlePing: jest.fn().mockResolvedValue({
      type: 'changeSet',
      payload: { events: [], selector: undefined },
      fdv1Fallback: false,
    }),
  };
  const base = createBase(mockRequests, logger, { pingHandler });
  base.start();

  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '75' },
  });

  const { calls } = mockEventSource.addEventListener.mock;
  const pingListener = calls.find((c: any[]) => c[0] === 'ping')?.[1];
  await pingListener();

  const result = await base.takeResult();
  expect(result.fdv1Fallback).toBe(true);
  expect(result.fdv1FallbackTtlMs).toBe(75000);

  base.close();
});

it('backfills the deferred TTL into a ping-triggered poll result that already signals fallback without one', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const pingHandler: PingHandler = {
    handlePing: jest.fn().mockResolvedValue({
      type: 'changeSet',
      payload: { events: [], selector: undefined },
      fdv1Fallback: true,
    }),
  };
  const base = createBase(mockRequests, logger, { pingHandler });
  base.start();

  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '75' },
  });

  const { calls } = mockEventSource.addEventListener.mock;
  const pingListener = calls.find((c: any[]) => c[0] === 'ping')?.[1];
  await pingListener();

  const result = await base.takeResult();
  expect(result.fdv1Fallback).toBe(true);
  expect(result.fdv1FallbackTtlMs).toBe(75000);

  base.close();
});

it('does not mutate the ping handler result object when applying a deferred fallback', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const pingResult = {
    type: 'changeSet' as const,
    payload: { events: [], selector: undefined },
    fdv1Fallback: false,
  };
  const pingHandler: PingHandler = {
    handlePing: jest.fn().mockResolvedValue(pingResult),
  };
  const base = createBase(mockRequests, logger, { pingHandler });
  base.start();

  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '75' },
  });

  const { calls } = mockEventSource.addEventListener.mock;
  const pingListener = calls.find((c: any[]) => c[0] === 'ping')?.[1];
  await pingListener();

  const result = await base.takeResult();
  // The queued result carries the deferred fallback...
  expect(result.fdv1Fallback).toBe(true);
  expect(result.fdv1FallbackTtlMs).toBe(75000);
  // ...but the object handed back by the ping handler is left untouched.
  expect(pingResult.fdv1Fallback).toBe(false);
  expect((pingResult as any).fdv1FallbackTtlMs).toBeUndefined();

  base.close();
});

it('surfaces a deferred fallback directive when a ping-triggered poll throws', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const pingHandler: PingHandler = {
    handlePing: jest.fn().mockRejectedValue(new Error('poll failed')),
  };
  const base = createBase(mockRequests, logger, { pingHandler });
  base.start();

  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '75' },
  });

  const { calls } = mockEventSource.addEventListener.mock;
  const pingListener = calls.find((c: any[]) => c[0] === 'ping')?.[1];
  await pingListener();

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('interrupted');
  expect(result.fdv1Fallback).toBe(true);
  expect(result.fdv1FallbackTtlMs).toBe(75000);

  base.close();
});

it('surfaces a deferred fallback directive on a non-retryable errorFilter error', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // Arm a directive at onopen (a prior successful connection observed the header).
  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '75' },
  });

  // A later reconnect attempt fails with a non-retryable status that does NOT
  // carry its own fallback header.
  const willRetry = simulateErrorFilter(mockRequests, {
    status: 401,
    message: 'Error 401',
  });
  expect(willRetry).toBe(false);

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('shutdown');
  expect(result.fdv1Fallback).toBe(true);
  expect(result.fdv1FallbackTtlMs).toBe(75000);

  base.close();
});

it('surfaces a deferred fallback directive on a retryable errorFilter error', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // Arm a directive at onopen (a prior successful connection observed the header).
  mockEventSource.onopen({
    type: 'open',
    headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '75' },
  });

  // A later reconnect attempt fails with a retryable status that does NOT
  // carry its own fallback header.
  const willRetry = simulateErrorFilter(mockRequests, {
    status: 500,
    message: 'Error 500',
  });
  expect(willRetry).toBe(true);

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('interrupted');
  expect(result.fdv1Fallback).toBe(true);
  expect(result.fdv1FallbackTtlMs).toBe(75000);

  base.close();
});

it('reports one interruption when the transport runs the error filter and onerror for one status-less failure', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // The shared eventsource transport classifies a failure through the error
  // filter and can dispatch the same event to onerror.
  const err = { message: 'network unreachable' };
  const willRetry = simulateErrorFilter(mockRequests, err);
  expect(willRetry).toBe(true);
  mockEventSource.onerror(err);

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('interrupted');
  expect(result.errorInfo?.kind).toBe('NETWORK_ERROR');
  expect(result.errorInfo?.message).toContain('network unreachable');

  const raced = await Promise.race([
    base.takeResult().then(() => 'second-result'),
    new Promise((resolve) => setTimeout(() => resolve('no-second-result'), 50)),
  ]);
  expect(raced).toBe('no-second-result');

  base.close();
});

it('still reports a status-less onerror failure after an earlier filter-classified failure', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // The filter classifies this status-bearing failure, and onerror receives
  // the same event but defers to the filter.
  const statusErr = { status: 500, message: 'Error 500' };
  expect(simulateErrorFilter(mockRequests, statusErr)).toBe(true);
  mockEventSource.onerror(statusErr);

  const first = await base.takeResult();
  expect(first.type).toBe('status');
  if (first.type !== 'status') return;
  expect(first.state).toBe('interrupted');

  // A native EventSource failure carries no status and reaches only onerror.
  // It must still report after the filter-classified failure above.
  mockEventSource.onerror({ message: 'IO Error' });

  const second = await base.takeResult();
  expect(second.type).toBe('status');
  if (second.type !== 'status') return;
  expect(second.state).toBe('interrupted');
  expect(second.errorInfo?.kind).toBe('NETWORK_ERROR');

  base.close();
});

it('still reports an onerror-only failure after a filter call with no matching onerror dispatch', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // Some transports run the error filter for a failure they never dispatch to
  // onerror, for example a clean server close.
  expect(simulateErrorFilter(mockRequests, { message: 'stream ended' })).toBe(true);

  const first = await base.takeResult();
  expect(first.type).toBe('status');
  if (first.type !== 'status') return;
  expect(first.state).toBe('interrupted');

  // A later failure that reaches only onerror must still be reported.
  mockEventSource.onerror({ message: 'connection setup failed' });

  const second = await base.takeResult();
  expect(second.type).toBe('status');
  if (second.type !== 'status') return;
  expect(second.state).toBe('interrupted');
  expect(second.errorInfo?.kind).toBe('NETWORK_ERROR');
  expect(second.errorInfo?.message).toContain('connection setup failed');

  base.close();
});

it('maps an empty transport failure message to IO Error', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // The shared transport defaults a missing error message to an empty string.
  expect(simulateErrorFilter(mockRequests, { message: '' })).toBe(true);

  const first = await base.takeResult();
  expect(first.type).toBe('status');
  if (first.type !== 'status') return;
  expect(first.state).toBe('interrupted');
  expect(first.errorInfo?.message).toBe('IO Error');

  // A new object, so the identity dedup does not suppress this result.
  mockEventSource.onerror({ message: '' });

  const second = await base.takeResult();
  expect(second.type).toBe('status');
  if (second.type !== 'status') return;
  expect(second.state).toBe('interrupted');
  expect(second.errorInfo?.message).toBe('IO Error');

  base.close();
});

it('forwards a normal Retry-After and returns it from the retry strategy', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  expect(
    simulateErrorFilter(mockRequests, {
      status: 429,
      message: 'limited',
      headers: { 'retry-after': '5' },
    }),
  ).toBe(true);
  expect(await base.takeResult()).toMatchObject({
    state: 'interrupted',
    failureClass: 'normal',
    serverDirectedDelay: 5000,
  });
  const options = mockRequests.createEventSource.mock.calls[0][1];
  expect(options.retryDelayStrategy.nextRetryDelay(0)).toBe(5000);
  base.close();
});

it('retains an SSE retry base and doubles it after later failures', async () => {
  const random = jest.spyOn(Math, 'random').mockReturnValue(0);
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();
  const options = mockRequests.createEventSource.mock.calls[0][1];

  try {
    options.retryDelayStrategy.setBaseDelay(7000);

    expect(simulateErrorFilter(mockRequests, { status: 503, message: 'unavailable' })).toBe(true);
    expect(await base.takeResult()).toMatchObject({
      state: 'interrupted',
      serverDirectedDelay: 7000,
    });
    expect(options.retryDelayStrategy.nextRetryDelay(0)).toBe(7000);

    expect(simulateErrorFilter(mockRequests, { status: 503, message: 'unavailable' })).toBe(true);
    expect(await base.takeResult()).toMatchObject({
      state: 'interrupted',
      serverDirectedDelay: 7000,
    });
    expect(options.retryDelayStrategy.nextRetryDelay(0)).toBe(14000);
  } finally {
    base.close();
    random.mockRestore();
  }
});

it('keeps the retained SSE retry base when a later value is invalid', async () => {
  const random = jest.spyOn(Math, 'random').mockReturnValue(0);
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();
  const options = mockRequests.createEventSource.mock.calls[0][1];
  options.retryDelayStrategy.setBaseDelay(7000);
  options.retryDelayStrategy.setBaseDelay(Number.NaN);

  try {
    expect(simulateErrorFilter(mockRequests, { status: 503, message: 'unavailable' })).toBe(true);
    expect(await base.takeResult()).toMatchObject({
      state: 'interrupted',
      serverDirectedDelay: 7000,
    });
    expect(options.retryDelayStrategy.nextRetryDelay(0)).toBe(7000);
  } finally {
    base.close();
    random.mockRestore();
  }
});

it('honors an SSE retry above the normal backoff ceiling on a normal failure', async () => {
  const random = jest.spyOn(Math, 'random').mockReturnValue(0);
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();
  const options = mockRequests.createEventSource.mock.calls[0][1];
  options.retryDelayStrategy.setBaseDelay(400000);

  try {
    expect(simulateErrorFilter(mockRequests, { status: 503, message: 'unavailable' })).toBe(true);
    expect(await base.takeResult()).toMatchObject({
      state: 'interrupted',
      serverDirectedDelay: 400000,
    });
    expect(options.retryDelayStrategy.nextRetryDelay(0)).toBe(400000);
  } finally {
    base.close();
    random.mockRestore();
  }
});

it('prefers an HTTP Retry-After header over the retained SSE retry base', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();
  const options = mockRequests.createEventSource.mock.calls[0][1];
  options.retryDelayStrategy.setBaseDelay(7000);

  expect(
    simulateErrorFilter(mockRequests, {
      status: 503,
      message: 'unavailable',
      headers: { 'retry-after': '12' },
    }),
  ).toBe(true);
  expect(await base.takeResult()).toMatchObject({
    state: 'interrupted',
    serverDirectedDelay: 12000,
  });
  expect(options.retryDelayStrategy.nextRetryDelay(0)).toBe(12000);

  base.close();
});

it('forwards an SSE retry value on an unexpected failure to extend the park', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();
  const options = mockRequests.createEventSource.mock.calls[0][1];
  options.retryDelayStrategy.setBaseDelay(400000);

  expect(simulateErrorFilter(mockRequests, { status: 401, message: 'unauthorized' })).toBe(false);
  expect(await base.takeResult()).toMatchObject({
    state: 'shutdown',
    failureClass: 'unexpected',
    serverDirectedDelay: 400000,
  });

  base.close();
});

it('emits a payload-free retryReset after 60 seconds of valid stream health', async () => {
  jest.useFakeTimers();
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();
  sendFullTransfer(mockEventSource, [{ key: 'flag', version: 1, value: true }]);
  expect((await base.takeResult()).type).toBe('changeSet');

  const pending = base.takeResult();
  const observer = jest.fn();
  pending.then(observer);
  await jest.advanceTimersByTimeAsync(59999);
  expect(observer).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(await pending).toMatchObject({
    type: 'status',
    state: 'valid',
    retryReset: true,
  });
  base.close();
});

it('does not anchor stream health on a heartbeat', async () => {
  jest.useFakeTimers();
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();
  simulateEvent(mockEventSource, 'heart-beat', {});
  await jest.advanceTimersByTimeAsync(60000);

  sendFullTransfer(mockEventSource, [{ key: 'flag', version: 1, value: true }]);
  expect((await base.takeResult()).type).toBe('changeSet');
  base.close();
});

it('restarts the healthy retry interval on goodbye', async () => {
  jest.useFakeTimers();
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // Advance the retry sequence with two failures before the healthy stream.
  expect(simulateErrorFilter(mockRequests, { status: 500, message: 'fail-1' })).toBe(true);
  await base.takeResult();
  expect(simulateErrorFilter(mockRequests, { status: 500, message: 'fail-2' })).toBe(true);
  await base.takeResult();

  sendFullTransfer(mockEventSource, [{ key: 'flag', version: 1, value: true }]);
  expect((await base.takeResult()).type).toBe('changeSet');

  await jest.advanceTimersByTimeAsync(50000);
  simulateEvent(mockEventSource, 'goodbye', { reason: 'bye' });
  expect((await base.takeResult()).type).toBe('status');

  // More than 60 seconds after the valid payload, but only 11 seconds after
  // goodbye. The healthy interval must start from the goodbye.
  await jest.advanceTimersByTimeAsync(11000);
  expect(simulateErrorFilter(mockRequests, { status: 500, message: 'fail-3' })).toBe(true);
  await base.takeResult();

  const options = mockRequests.createEventSource.mock.calls[0][1];
  const delay = options.retryDelayStrategy.nextRetryDelay(0);
  expect(delay).toBeGreaterThan(2000);
  expect(delay).toBeLessThanOrEqual(4000);
  base.close();
});

it('records an RN HTTP failure once when onerror with xhrStatus precedes the filter', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // The React Native transport dispatches a distinct error object carrying
  // xhrStatus to onerror BEFORE running the filter with the real HTTP status.
  mockEventSource.onerror({ type: 'error', message: 'Error 500', xhrStatus: 500, xhrState: 4 });

  expect(simulateErrorFilter(mockRequests, { status: 500, message: 'Error 500' })).toBe(true);

  // The filter's result is the only one queued for the failure.
  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('interrupted');
  expect(result.errorInfo?.kind).toBe('ERROR_RESPONSE');
  expect(result.errorInfo?.statusCode).toBe(500);

  const raced = await Promise.race([
    base.takeResult().then(() => 'second-result'),
    new Promise((resolve) => setTimeout(() => resolve('no-second-result'), 50)),
  ]);
  expect(raced).toBe('no-second-result');

  // One recording means the first retry uses the first backoff target (initial
  // delay 1000, halved by jitter). A second recording would exceed it.
  const options = mockRequests.createEventSource.mock.calls[0][1];
  const delay = options.retryDelayStrategy.nextRetryDelay(0);
  expect(delay).toBeGreaterThan(500);
  expect(delay).toBeLessThanOrEqual(1000);

  base.close();
});

it('records an RN status-less failure once when onerror with xhrStatus 0 precedes the filter', async () => {
  const mockEventSource = createMockEventSource();
  const mockRequests = createMockRequests(mockEventSource);
  const base = createBase(mockRequests, logger);
  base.start();

  // A React Native network failure dispatches xhrStatus 0 to onerror and is
  // then followed by a filter call with status 0.
  mockEventSource.onerror({ type: 'error', message: '', xhrStatus: 0, xhrState: 4 });

  expect(simulateErrorFilter(mockRequests, { status: 0, message: '' })).toBe(true);

  const result = await base.takeResult();
  expect(result.type).toBe('status');
  if (result.type !== 'status') return;
  expect(result.state).toBe('interrupted');
  expect(result.errorInfo?.kind).toBe('NETWORK_ERROR');

  const raced = await Promise.race([
    base.takeResult().then(() => 'second-result'),
    new Promise((resolve) => setTimeout(() => resolve('no-second-result'), 50)),
  ]);
  expect(raced).toBe('no-second-result');

  const options = mockRequests.createEventSource.mock.calls[0][1];
  const delay = options.retryDelayStrategy.nextRetryDelay(0);
  expect(delay).toBeGreaterThan(500);
  expect(delay).toBeLessThanOrEqual(1000);

  base.close();
});
