import { MAX_TIMER_DELAY_MS } from '@launchdarkly/js-sdk-common';

import { FDv2Requestor } from '../../../src/datasource/fdv2/FDv2Requestor';
import { createPollingSynchronizer } from '../../../src/datasource/fdv2/PollingSynchronizer';
import { makeHeaders, makeLogger, makeSuccessResponse } from './testHelpers';

const logger = makeLogger();

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
});

afterEach(() => {
  jest.useRealTimers();
});

it('returns a result from the first poll immediately', async () => {
  const requestor: FDv2Requestor = {
    poll: jest.fn().mockResolvedValue(makeSuccessResponse({ flagA: { value: true } })),
  };

  const synchronizer = createPollingSynchronizer(requestor, logger, () => undefined, 30000);

  // Flush the immediate poll
  await jest.advanceTimersByTimeAsync(0);

  const result = await synchronizer.next();
  expect(result.type).toBe('changeSet');

  synchronizer.close();
});

it('returns successive results from periodic polling', async () => {
  let callCount = 0;
  const requestor: FDv2Requestor = {
    poll: jest.fn().mockImplementation(() => {
      callCount += 1;
      return Promise.resolve(
        makeSuccessResponse({ flag: { value: callCount } }, `state-${callCount}`),
      );
    }),
  };

  const synchronizer = createPollingSynchronizer(requestor, logger, () => undefined, 1000);

  // First poll (immediate)
  await jest.advanceTimersByTimeAsync(0);
  const result1 = await synchronizer.next();
  expect(result1.type).toBe('changeSet');
  if (result1.type === 'changeSet') {
    expect(result1.payload.state).toBe('state-1');
  }

  // Second poll (after interval)
  await jest.advanceTimersByTimeAsync(1000);
  const result2 = await synchronizer.next();
  expect(result2.type).toBe('changeSet');
  if (result2.type === 'changeSet') {
    expect(result2.payload.state).toBe('state-2');
  }

  synchronizer.close();
});

it('returns shutdown on close', async () => {
  const requestor: FDv2Requestor = {
    poll: jest.fn().mockResolvedValue(makeSuccessResponse({ flagA: { value: true } })),
  };

  const synchronizer = createPollingSynchronizer(requestor, logger, () => undefined, 30000);

  // Flush the immediate poll
  await jest.advanceTimersByTimeAsync(0);

  // Consume the first result
  await synchronizer.next();

  // Close the synchronizer
  synchronizer.close();

  const result = await synchronizer.next();
  expect(result.type).toBe('status');
  if (result.type === 'status') {
    expect(result.state).toBe('shutdown');
  }
});

it('stops polling on unexpected shutdown', async () => {
  let callCount = 0;
  const requestor: FDv2Requestor = {
    poll: jest.fn().mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve(makeSuccessResponse({ flag: { value: 1 } }));
      }
      // Second call returns unrecoverable error
      return Promise.resolve({
        status: 401,
        headers: makeHeaders(),
        body: null,
      });
    }),
  };

  const synchronizer = createPollingSynchronizer(requestor, logger, () => undefined, 1000);

  // First poll (success)
  await jest.advanceTimersByTimeAsync(0);
  const result1 = await synchronizer.next();
  expect(result1.type).toBe('changeSet');

  // Second poll (unexpected shutdown) — should resolve via shutdown future
  await jest.advanceTimersByTimeAsync(1000);
  const result2 = await synchronizer.next();
  expect(result2.type).toBe('status');
  if (result2.type === 'status') {
    expect(result2.state).toBe('shutdown');
  }

  // No more polls should happen
  const pollCountBefore = (requestor.poll as jest.Mock).mock.calls.length;
  await jest.advanceTimersByTimeAsync(5000);
  const pollCountAfter = (requestor.poll as jest.Mock).mock.calls.length;
  expect(pollCountAfter).toBe(pollCountBefore);
});

it('continues polling on interrupted (recoverable) error', async () => {
  let callCount = 0;
  const requestor: FDv2Requestor = {
    poll: jest.fn().mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        // First call: recoverable error
        return Promise.resolve({
          status: 500,
          headers: makeHeaders(),
          body: null,
        });
      }
      // Second call: success
      return Promise.resolve(makeSuccessResponse({ flag: { value: 1 } }));
    }),
  };

  const synchronizer = createPollingSynchronizer(requestor, logger, () => undefined, 1000);

  // First poll (interrupted)
  await jest.advanceTimersByTimeAsync(0);
  const result1 = await synchronizer.next();
  expect(result1.type).toBe('status');
  if (result1.type === 'status') {
    expect(result1.state).toBe('interrupted');
  }

  // Second poll (success) — should still be polling
  await jest.advanceTimersByTimeAsync(1000);
  const result2 = await synchronizer.next();
  expect(result2.type).toBe('changeSet');

  synchronizer.close();
});

it('passes the selector from selectorGetter to each poll', async () => {
  let currentSelector: string | undefined = 'initial-selector';
  const requestor: FDv2Requestor = {
    poll: jest.fn().mockResolvedValue(makeSuccessResponse({ flag: { value: 1 } })),
  };

  const synchronizer = createPollingSynchronizer(requestor, logger, () => currentSelector, 1000);

  // First poll
  await jest.advanceTimersByTimeAsync(0);
  await synchronizer.next();
  expect(requestor.poll).toHaveBeenCalledWith('initial-selector');

  // Update the selector
  currentSelector = 'updated-selector';

  // Second poll
  await jest.advanceTimersByTimeAsync(1000);
  await synchronizer.next();
  expect(requestor.poll).toHaveBeenCalledWith('updated-selector');

  synchronizer.close();
});

it('handles 304 responses as changeSet with type none', async () => {
  const requestor: FDv2Requestor = {
    poll: jest.fn().mockResolvedValue({
      status: 304,
      headers: makeHeaders(),
      body: null,
    }),
  };

  const synchronizer = createPollingSynchronizer(requestor, logger, () => 'some-state', 30000);

  await jest.advanceTimersByTimeAsync(0);
  const result = await synchronizer.next();

  expect(result.type).toBe('changeSet');
  if (result.type === 'changeSet') {
    expect(result.payload.type).toBe('none');
  }

  synchronizer.close();
});

it('does not schedule another poll after an unexpected failure', async () => {
  const requestor: FDv2Requestor = {
    poll: jest.fn().mockResolvedValue({ status: 401, headers: makeHeaders(), body: null }),
  };
  const synchronizer = createPollingSynchronizer(requestor, logger, () => undefined, 1000);

  await jest.advanceTimersByTimeAsync(0);
  const result = await synchronizer.next();
  expect(result).toMatchObject({
    state: 'shutdown',
    failureClass: 'unexpected',
  });

  await jest.advanceTimersByTimeAsync(60000);
  expect(requestor.poll).toHaveBeenCalledTimes(1);
  synchronizer.close();
});

it('emits retryReset on the second consecutive valid poll only once', async () => {
  const requestor: FDv2Requestor = {
    poll: jest
      .fn()
      .mockImplementation(() => Promise.resolve(makeSuccessResponse({ flag: { value: true } }))),
  };
  const synchronizer = createPollingSynchronizer(requestor, logger, () => undefined, 1000);

  await jest.advanceTimersByTimeAsync(0);
  expect((await synchronizer.next()).retryReset).toBe(false);
  await jest.advanceTimersByTimeAsync(1000);
  expect((await synchronizer.next()).retryReset).toBe(true);
  await jest.advanceTimersByTimeAsync(1000);
  expect((await synchronizer.next()).retryReset).toBe(false);
  synchronizer.close();
});

it('applies a normal Retry-After without shortening the poll cadence', async () => {
  const requestor: FDv2Requestor = {
    poll: jest
      .fn()
      .mockResolvedValueOnce({
        status: 429,
        headers: makeHeaders({ 'retry-after': '5' }),
        body: null,
      })
      .mockResolvedValueOnce(makeSuccessResponse({ flag: { value: true } })),
  };
  const synchronizer = createPollingSynchronizer(requestor, logger, () => undefined, 1000);

  await jest.advanceTimersByTimeAsync(0);
  expect(await synchronizer.next()).toMatchObject({
    state: 'interrupted',
    failureClass: 'normal',
    serverDirectedDelay: 5000,
  });
  await jest.advanceTimersByTimeAsync(4999);
  expect(requestor.poll).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(requestor.poll).toHaveBeenCalledTimes(2);
  expect((await synchronizer.next()).type).toBe('changeSet');
  synchronizer.close();
});

it('backs off exponentially on consecutive normal failures', async () => {
  const random = jest.spyOn(Math, 'random').mockReturnValue(0);
  const requestor: FDv2Requestor = {
    poll: jest.fn().mockResolvedValue({ status: 500, headers: makeHeaders(), body: null }),
  };
  const synchronizer = createPollingSynchronizer(requestor, logger, () => undefined, 1000);

  try {
    await jest.advanceTimersByTimeAsync(0);
    expect(await synchronizer.next()).toMatchObject({ state: 'interrupted' });
    expect(requestor.poll).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(999);
    expect(requestor.poll).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(requestor.poll).toHaveBeenCalledTimes(2);
    expect(await synchronizer.next()).toMatchObject({ state: 'interrupted' });

    await jest.advanceTimersByTimeAsync(1999);
    expect(requestor.poll).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(requestor.poll).toHaveBeenCalledTimes(3);
  } finally {
    synchronizer.close();
    random.mockRestore();
  }
});

it('clamps the poll timer delay to MAX_TIMER_DELAY_MS', async () => {
  const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
  const requestor: FDv2Requestor = {
    poll: jest.fn().mockResolvedValue(makeSuccessResponse({ flag: { value: true } })),
  };
  const synchronizer = createPollingSynchronizer(
    requestor,
    logger,
    () => undefined,
    MAX_TIMER_DELAY_MS + 1000,
  );

  try {
    await jest.advanceTimersByTimeAsync(0);
    expect((await synchronizer.next()).type).toBe('changeSet');
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), MAX_TIMER_DELAY_MS);
  } finally {
    synchronizer.close();
    setTimeoutSpy.mockRestore();
  }
});

it('does not count basis-less up-to-date responses toward retryReset', async () => {
  const random = jest.spyOn(Math, 'random').mockReturnValue(0);
  const requestor: FDv2Requestor = {
    poll: jest.fn().mockResolvedValue({ status: 304, headers: makeHeaders(), body: null }),
  };
  const synchronizer = createPollingSynchronizer(requestor, logger, () => undefined, 1000);

  try {
    await jest.advanceTimersByTimeAsync(0);
    expect(await synchronizer.next()).toMatchObject({
      state: 'interrupted',
      retryReset: false,
    });

    await jest.advanceTimersByTimeAsync(1000);
    expect(await synchronizer.next()).toMatchObject({
      state: 'interrupted',
      retryReset: false,
    });
  } finally {
    synchronizer.close();
    random.mockRestore();
  }
});
