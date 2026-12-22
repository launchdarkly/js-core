import { internal, MAX_TIMER_DELAY_MS } from '@launchdarkly/js-sdk-common';

import { createFDv1PollingSynchronizer } from '../../../src/datasource/fdv2/FDv1PollingSynchronizer';
import { LDRequestError, Requestor } from '../../../src/datasource/Requestor';
import { makeHeaders, makeLogger } from './testHelpers';

const logger = makeLogger();

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
});

afterEach(() => {
  jest.useRealTimers();
});

function makeFDv1Requestor(response: string): Requestor {
  return {
    requestPayload: jest.fn().mockResolvedValue(response),
  };
}

function makeFDv1Flags(flags: Record<string, { value: any; version?: number }>) {
  const result: Record<string, any> = {};
  Object.entries(flags).forEach(([key, flag]) => {
    result[key] = { version: flag.version ?? 1, value: flag.value };
  });
  return JSON.stringify(result);
}

it('does not poll until the first call to next', async () => {
  const requestor = makeFDv1Requestor(makeFDv1Flags({ flagA: { value: true } }));
  const sync = createFDv1PollingSynchronizer(requestor, 30000, logger);

  // Advance time — should not have polled yet
  await jest.advanceTimersByTimeAsync(0);
  expect(requestor.requestPayload).not.toHaveBeenCalled();

  // First next() triggers the poll
  const nextPromise = sync.next();
  await jest.advanceTimersByTimeAsync(0);

  const result = await nextPromise;
  expect(requestor.requestPayload).toHaveBeenCalledTimes(1);
  expect(result.type).toBe('changeSet');

  sync.close();
});

it('produces a changeSet with full payload from a successful poll', async () => {
  const flags = { flagA: { value: 'yes', version: 5 }, flagB: { value: 42, version: 3 } };
  const requestor = makeFDv1Requestor(makeFDv1Flags(flags));
  const sync = createFDv1PollingSynchronizer(requestor, 30000, logger);

  const nextPromise = sync.next();
  await jest.advanceTimersByTimeAsync(0);

  const result = await nextPromise;
  expect(result.type).toBe('changeSet');
  if (result.type === 'changeSet') {
    expect(result.payload.type).toBe('full');
    expect(result.payload.version).toBe(1);
    expect(result.payload.updates).toHaveLength(2);

    const flagAUpdate = result.payload.updates.find((u) => u.key === 'flagA');
    expect(flagAUpdate).toEqual({
      kind: 'flag-eval',
      key: 'flagA',
      version: 5,
      object: { version: 5, value: 'yes' },
    });

    const flagBUpdate = result.payload.updates.find((u) => u.key === 'flagB');
    expect(flagBUpdate).toEqual({
      kind: 'flag-eval',
      key: 'flagB',
      version: 3,
      object: { version: 3, value: 42 },
    });
  }

  sync.close();
});

it('produces payloads without a selector', async () => {
  const requestor = makeFDv1Requestor(makeFDv1Flags({ flag: { value: true } }));
  const sync = createFDv1PollingSynchronizer(requestor, 30000, logger);

  const nextPromise = sync.next();
  await jest.advanceTimersByTimeAsync(0);

  const result = await nextPromise;
  expect(result.type).toBe('changeSet');
  if (result.type === 'changeSet') {
    expect(result.payload.state).toBeUndefined();
  }

  sync.close();
});

it('produces results with fdv1Fallback set to false', async () => {
  const requestor = makeFDv1Requestor(makeFDv1Flags({ flag: { value: true } }));
  const sync = createFDv1PollingSynchronizer(requestor, 30000, logger);

  const nextPromise = sync.next();
  await jest.advanceTimersByTimeAsync(0);

  const result = await nextPromise;
  expect(result.fdv1Fallback).toBe(false);

  sync.close();
});

it('returns shutdown when close is called', async () => {
  const requestor = makeFDv1Requestor(makeFDv1Flags({ flag: { value: true } }));
  const sync = createFDv1PollingSynchronizer(requestor, 30000, logger);

  // Start and consume the first result
  const firstPromise = sync.next();
  await jest.advanceTimersByTimeAsync(0);
  await firstPromise;

  // Close, then next should return shutdown
  sync.close();
  const result = await sync.next();
  expect(result.type).toBe('status');
  if (result.type === 'status') {
    expect(result.state).toBe('shutdown');
  }
});

it('does not start polling when close is called before next', async () => {
  const requestor = makeFDv1Requestor(makeFDv1Flags({ flag: { value: true } }));
  const sync = createFDv1PollingSynchronizer(requestor, 30000, logger);

  sync.close();

  const result = await sync.next();
  expect(result.type).toBe('status');
  if (result.type === 'status') {
    expect(result.state).toBe('shutdown');
  }
  expect(requestor.requestPayload).not.toHaveBeenCalled();
});

it('produces interrupted on a recoverable HTTP error and continues polling', async () => {
  let callCount = 0;
  const requestor: Requestor = {
    requestPayload: jest.fn().mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.reject(new LDRequestError('Server error', 503));
      }
      return Promise.resolve(makeFDv1Flags({ flag: { value: 'recovered' } }));
    }),
  };

  const sync = createFDv1PollingSynchronizer(requestor, 1000, logger);

  // First poll — recoverable error
  const firstPromise = sync.next();
  await jest.advanceTimersByTimeAsync(0);
  const result1 = await firstPromise;
  expect(result1.type).toBe('status');
  if (result1.type === 'status') {
    expect(result1.state).toBe('interrupted');
    expect(result1.fdv1Fallback).toBe(false);
  }

  // Second poll — success after interval
  await jest.advanceTimersByTimeAsync(1000);
  const result2 = await sync.next();
  expect(result2.type).toBe('changeSet');

  sync.close();
});

it('produces unexpected shutdown on an unrecoverable HTTP error and stops polling', async () => {
  const requestor: Requestor = {
    requestPayload: jest.fn().mockRejectedValue(new LDRequestError('Unauthorized', 401)),
  };

  const sync = createFDv1PollingSynchronizer(requestor, 1000, logger);

  const nextPromise = sync.next();
  await jest.advanceTimersByTimeAsync(0);
  const result = await nextPromise;

  expect(result.type).toBe('status');
  if (result.type === 'status') {
    expect(result.state).toBe('shutdown');
    expect(result.fdv1Fallback).toBe(false);
  }

  // No more polls should happen
  const callCount = (requestor.requestPayload as jest.Mock).mock.calls.length;
  await jest.advanceTimersByTimeAsync(5000);
  expect((requestor.requestPayload as jest.Mock).mock.calls.length).toBe(callCount);
});

it('produces interrupted on invalid JSON and continues polling', async () => {
  let callCount = 0;
  const requestor: Requestor = {
    requestPayload: jest.fn().mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve('not valid json!!!');
      }
      return Promise.resolve(makeFDv1Flags({ flag: { value: true } }));
    }),
  };

  const sync = createFDv1PollingSynchronizer(requestor, 1000, logger);

  // First poll — invalid JSON
  const firstPromise = sync.next();
  await jest.advanceTimersByTimeAsync(0);
  const result1 = await firstPromise;
  expect(result1.type).toBe('status');
  if (result1.type === 'status') {
    expect(result1.state).toBe('interrupted');
  }

  // Second poll — valid response
  await jest.advanceTimersByTimeAsync(1000);
  const result2 = await sync.next();
  expect(result2.type).toBe('changeSet');

  sync.close();
});

it('produces interrupted on non-object JSON and continues polling', async () => {
  let callCount = 0;
  const requestor: Requestor = {
    requestPayload: jest.fn().mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve('null');
      }
      return Promise.resolve(makeFDv1Flags({ flag: { value: true } }));
    }),
  };

  const sync = createFDv1PollingSynchronizer(requestor, 1000, logger);

  // First poll — valid JSON but not an object
  const firstPromise = sync.next();
  await jest.advanceTimersByTimeAsync(0);
  const result1 = await firstPromise;
  expect(result1.type).toBe('status');
  if (result1.type === 'status') {
    expect(result1.state).toBe('interrupted');
    expect(result1.errorInfo?.kind).toBe('INVALID_DATA');
  }

  // Second poll — valid response
  await jest.advanceTimersByTimeAsync(1000);
  const result2 = await sync.next();
  expect(result2.type).toBe('changeSet');

  sync.close();
});

it('polls at the configured interval', async () => {
  let callCount = 0;
  const requestor: Requestor = {
    requestPayload: jest.fn().mockImplementation(() => {
      callCount += 1;
      return Promise.resolve(makeFDv1Flags({ flag: { value: callCount } }));
    }),
  };

  const sync = createFDv1PollingSynchronizer(requestor, 5000, logger);

  // First poll (immediate on first next())
  const firstPromise = sync.next();
  await jest.advanceTimersByTimeAsync(0);
  await firstPromise;
  expect(requestor.requestPayload).toHaveBeenCalledTimes(1);

  // Not yet time for second poll
  await jest.advanceTimersByTimeAsync(3000);
  expect(requestor.requestPayload).toHaveBeenCalledTimes(1);

  // Second poll after interval
  await jest.advanceTimersByTimeAsync(2000);
  const result2 = await sync.next();
  expect(requestor.requestPayload).toHaveBeenCalledTimes(2);
  expect(result2.type).toBe('changeSet');

  sync.close();
});

it('returns successive results from periodic polling', async () => {
  let callCount = 0;
  const requestor: Requestor = {
    requestPayload: jest.fn().mockImplementation(() => {
      callCount += 1;
      return Promise.resolve(
        JSON.stringify({ [`flag${callCount}`]: { version: callCount, value: callCount } }),
      );
    }),
  };

  const sync = createFDv1PollingSynchronizer(requestor, 1000, logger);

  // First poll
  const firstPromise = sync.next();
  await jest.advanceTimersByTimeAsync(0);
  const result1 = await firstPromise;
  expect(result1.type).toBe('changeSet');
  if (result1.type === 'changeSet') {
    expect(result1.payload.updates[0].key).toBe('flag1');
  }

  // Second poll
  await jest.advanceTimersByTimeAsync(1000);
  const result2 = await sync.next();
  expect(result2.type).toBe('changeSet');
  if (result2.type === 'changeSet') {
    expect(result2.payload.updates[0].key).toBe('flag2');
  }

  sync.close();
});

it('produces a network error as interrupted when requestor throws without status', async () => {
  let callCount = 0;
  const requestor: Requestor = {
    requestPayload: jest.fn().mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.reject(new LDRequestError('Network failure'));
      }
      return Promise.resolve(makeFDv1Flags({ flag: { value: true } }));
    }),
  };

  const sync = createFDv1PollingSynchronizer(requestor, 1000, logger);

  const firstPromise = sync.next();
  await jest.advanceTimersByTimeAsync(0);
  const result = await firstPromise;

  expect(result.type).toBe('status');
  if (result.type === 'status') {
    expect(result.state).toBe('interrupted');
    expect(result.errorInfo?.kind).toBe('NETWORK_ERROR');
  }

  sync.close();
});

it('stops after an unexpected FDv1 failure', async () => {
  const requestor: Requestor = {
    requestPayload: jest.fn().mockRejectedValue(new LDRequestError('unauthorized', 401)),
  };
  const synchronizer = createFDv1PollingSynchronizer(requestor, 1000, logger);

  const pending = synchronizer.next();
  await jest.advanceTimersByTimeAsync(0);
  expect(await pending).toMatchObject({ state: 'shutdown', failureClass: 'unexpected' });
  await jest.advanceTimersByTimeAsync(60000);
  expect(requestor.requestPayload).toHaveBeenCalledTimes(1);
  synchronizer.close();
});

it('emits retryReset on the second consecutive valid FDv1 poll', async () => {
  const requestor = makeFDv1Requestor(makeFDv1Flags({ flag: { value: true } }));
  const synchronizer = createFDv1PollingSynchronizer(requestor, 1000, logger);

  const first = synchronizer.next();
  await jest.advanceTimersByTimeAsync(0);
  expect((await first).retryReset).toBe(false);
  const second = synchronizer.next();
  await jest.advanceTimersByTimeAsync(1000);
  expect((await second).retryReset).toBe(true);
  synchronizer.close();
});

it('applies Retry-After to a normal FDv1 failure', async () => {
  const requestor: Requestor = {
    requestPayload: jest
      .fn()
      .mockRejectedValueOnce(
        new LDRequestError('limited', 429, makeHeaders({ 'retry-after': '5' })),
      )
      .mockResolvedValueOnce(makeFDv1Flags({ flag: { value: true } })),
  };
  const synchronizer = createFDv1PollingSynchronizer(requestor, 1000, logger);

  const first = synchronizer.next();
  await jest.advanceTimersByTimeAsync(0);
  expect(await first).toMatchObject({
    state: 'interrupted',
    failureClass: 'normal',
    serverDirectedDelay: 5000,
  });
  const second = synchronizer.next();
  await jest.advanceTimersByTimeAsync(4999);
  expect(requestor.requestPayload).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(requestor.requestPayload).toHaveBeenCalledTimes(2);
  expect((await second).type).toBe('changeSet');
  synchronizer.close();
});

it('stamps a fallback directive from a successful poll onto the changeSet', async () => {
  const requestor: Requestor = {
    requestPayload: jest.fn(),
    requestPayloadWithHeaders: jest.fn().mockResolvedValue({
      body: makeFDv1Flags({ flag: { value: true } }),
      headers: makeHeaders({ 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '3600' }),
    }),
  };
  const synchronizer = createFDv1PollingSynchronizer(requestor, 30000, logger);

  const nextPromise = synchronizer.next();
  await jest.advanceTimersByTimeAsync(0);
  const result = await nextPromise;

  expect(result.type).toBe('changeSet');
  if (result.type === 'changeSet') {
    expect(result.fdv1Fallback).toBe(true);
    expect(result.fdv1FallbackTtlMs).toBe(3600000);
  }

  synchronizer.close();
});

it('keeps NO_FALLBACK on a successful poll without a directive header', async () => {
  const requestor: Requestor = {
    requestPayload: jest.fn(),
    requestPayloadWithHeaders: jest.fn().mockResolvedValue({
      body: makeFDv1Flags({ flag: { value: true } }),
      headers: makeHeaders(),
    }),
  };
  const synchronizer = createFDv1PollingSynchronizer(requestor, 30000, logger);

  const nextPromise = synchronizer.next();
  await jest.advanceTimersByTimeAsync(0);
  const result = await nextPromise;

  expect(result.fdv1Fallback).toBe(false);
  expect(result.fdv1FallbackTtlMs).toBeUndefined();

  synchronizer.close();
});

it('stamps a fallback directive from an error response onto the interruption', async () => {
  const requestor: Requestor = {
    requestPayload: jest
      .fn()
      .mockRejectedValueOnce(
        new LDRequestError('limited', 429, makeHeaders({ 'x-ld-fd-fallback': 'true' })),
      )
      .mockResolvedValueOnce(makeFDv1Flags({ flag: { value: true } })),
  };
  const synchronizer = createFDv1PollingSynchronizer(requestor, 1000, logger);

  const first = synchronizer.next();
  await jest.advanceTimersByTimeAsync(0);
  const result = await first;

  expect(result.type).toBe('status');
  if (result.type === 'status') {
    expect(result.state).toBe('interrupted');
    expect(result.fdv1Fallback).toBe(true);
    expect(result.fdv1FallbackTtlMs).toBeGreaterThanOrEqual(
      internal.DEFAULT_FDV1_FALLBACK_TTL_MS / 2,
    );
    expect(result.fdv1FallbackTtlMs).toBeLessThanOrEqual(internal.DEFAULT_FDV1_FALLBACK_TTL_MS);
  }

  synchronizer.close();
});

it('clamps the poll timer delay to MAX_TIMER_DELAY_MS', async () => {
  const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
  const requestor = makeFDv1Requestor(makeFDv1Flags({ flag: { value: true } }));
  const synchronizer = createFDv1PollingSynchronizer(requestor, MAX_TIMER_DELAY_MS + 1000, logger);

  try {
    const first = synchronizer.next();
    await jest.advanceTimersByTimeAsync(0);
    expect((await first).type).toBe('changeSet');
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), MAX_TIMER_DELAY_MS);
  } finally {
    synchronizer.close();
    setTimeoutSpy.mockRestore();
  }
});

it('backs off exponentially on consecutive normal FDv1 failures', async () => {
  const random = jest.spyOn(Math, 'random').mockReturnValue(0);
  const requestor: Requestor = {
    requestPayload: jest.fn().mockRejectedValue(new LDRequestError('Server error', 503)),
  };
  const synchronizer = createFDv1PollingSynchronizer(requestor, 1000, logger);

  try {
    const first = synchronizer.next();
    await jest.advanceTimersByTimeAsync(0);
    expect(await first).toMatchObject({ state: 'interrupted' });
    expect(requestor.requestPayload).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(999);
    expect(requestor.requestPayload).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(requestor.requestPayload).toHaveBeenCalledTimes(2);
    expect(await synchronizer.next()).toMatchObject({ state: 'interrupted' });

    await jest.advanceTimersByTimeAsync(1999);
    expect(requestor.requestPayload).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(requestor.requestPayload).toHaveBeenCalledTimes(3);
  } finally {
    synchronizer.close();
    random.mockRestore();
  }
});
