import {
  createAfterConsecutiveSuccesses,
  createAfterHealthyFor,
  ResetPolicy,
} from '../../../src/datasource/retry/ResetPolicy';
import {
  createRetryState,
  forPolling,
  forStreaming,
  RetryState,
  RetryStateConfig,
} from '../../../src/datasource/retry/RetryState';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const noJitter = (): number => 0;

let now = 0;
const clock = (): number => now;

beforeEach(() => {
  now = 0;
});

function streamingState(overrides: Partial<RetryStateConfig> = {}): RetryState {
  return createRetryState({
    normalInitialDelayMs: 1000,
    normalCeilingMs: 30 * 1000,
    extendedInitialDelayMs: 5 * MINUTE,
    extendedCeilingMs: HOUR,
    resetPolicy: createAfterHealthyFor(MINUTE, clock),
    operatingCadenceMs: 0,
    random: noJitter,
    ...overrides,
  });
}

function pollingState(intervalMs: number, overrides: Partial<RetryStateConfig> = {}): RetryState {
  return createRetryState({
    normalInitialDelayMs: intervalMs,
    normalCeilingMs: intervalMs,
    extendedInitialDelayMs: Math.max(5 * MINUTE, intervalMs),
    extendedCeilingMs: Math.max(HOUR, intervalMs),
    resetPolicy: createAfterConsecutiveSuccesses(2),
    operatingCadenceMs: intervalMs,
    random: noJitter,
    ...overrides,
  });
}

it('reports the operating cadence before any outcome is recorded', () => {
  expect(streamingState().nextDelay).toEqual(0);
  expect(pollingState(30 * 1000).nextDelay).toEqual(30 * 1000);
});

it('doubles the delay on consecutive normal failures up to the normal ceiling', () => {
  const state = streamingState();
  const delays: number[] = [];
  for (let i = 0; i < 7; i += 1) {
    state.recordFailure('normal');
    delays.push(state.nextDelay);
  }
  expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
});

it('restarts the reset stretch without recording a failure', () => {
  const state = streamingState();
  state.recordFailure('normal');
  state.recordSuccess();
  now = 30 * 1000;
  state.restartHealthyInterval?.();
  now = MINUTE;
  state.recordFailure('normal');
  // Only the 30 seconds after the restart are healthy, so the state does not
  // reset and the delay keeps doubling.
  expect(state.nextDelay).toEqual(2000);
});

it('applies a due reset before restarting the healthy interval', () => {
  const state = streamingState();
  state.recordFailure('normal');
  state.recordFailure('normal');
  state.recordSuccess();
  now = MINUTE;
  state.restartHealthyInterval?.();
  state.recordFailure('normal');
  // The healthy interval was satisfied before the restart, so the failure
  // computes from a fresh sequence.
  expect(state.nextDelay).toEqual(1000);
});

it('treats a restart as a no-op for a policy without the optional method', () => {
  const policy: ResetPolicy = {
    noteHealthy(): void {},
    noteFailure(): void {},
    isSatisfied(): boolean {
      return false;
    },
  };
  const state = streamingState({ resetPolicy: policy });

  state.restartHealthyInterval?.();
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(1000);
});

it('accepts a custom implementation without restartHealthyInterval', () => {
  const custom: RetryState = {
    reset(): void {},
    get nextDelay(): number {
      return 0;
    },
    get resetSatisfied(): boolean {
      return false;
    },
    recordFailure(): void {},
    recordSuccess(): void {},
    applyServerDirectedRetry(): void {},
    setServerDirectedBase(): boolean {
      return true;
    },
  };

  // The streaming source invokes the method only when it is present.
  expect(() => custom.restartHealthyInterval?.()).not.toThrow();
});

it('moves to the extended regime on the first unexpected failure', () => {
  const state = streamingState();
  state.recordFailure('normal');
  state.recordFailure('normal');
  state.recordFailure('unexpected');
  expect(state.nextDelay).toEqual(5 * MINUTE);
});

it('keeps doubling through the extended regime up to the extended ceiling', () => {
  const state = streamingState();
  state.recordFailure('unexpected');
  const delays = [state.nextDelay];
  for (let i = 0; i < 5; i += 1) {
    state.recordFailure('normal');
    delays.push(state.nextDelay);
  }
  expect(delays).toEqual([5 * MINUTE, 10 * MINUTE, 20 * MINUTE, 40 * MINUTE, HOUR, HOUR]);
});

it('does not re-pin the initial delay on a later unexpected failure', () => {
  const state = streamingState();
  state.recordFailure('unexpected');
  expect(state.nextDelay).toEqual(5 * MINUTE);
  state.recordFailure('unexpected');
  expect(state.nextDelay).toEqual(10 * MINUTE);
});

it('does not lower the bounds when a normal failure follows an unexpected one', () => {
  const state = streamingState();
  state.recordFailure('unexpected');
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(10 * MINUTE);
});

it('resets after the component has been healthy for the reset duration', () => {
  const state = streamingState();
  state.recordFailure('unexpected');
  state.recordFailure('normal');

  now = 10 * MINUTE;
  state.recordSuccess();
  now += MINUTE + 1;
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(1000);
});

it('does not reset when the healthy stretch is shorter than the reset duration', () => {
  const state = streamingState();
  state.recordFailure('unexpected');

  now = 10 * MINUTE;
  state.recordSuccess();
  now += MINUTE - 1;
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(10 * MINUTE);
});

it('anchors the healthy stretch at the first success rather than the latest', () => {
  const state = streamingState();
  state.recordFailure('normal');
  state.recordFailure('normal');

  now = 10 * MINUTE;
  state.recordSuccess();
  now += 30 * 1000;
  state.recordSuccess();
  now += 31 * 1000;
  // 61 seconds since the first success; if repeated successes moved the
  // anchor, only 31 seconds would have elapsed and no reset would occur.
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(1000);
});

it('continues the delay progression when a success is not enough to reset', () => {
  const state = streamingState();
  state.recordFailure('normal');
  state.recordFailure('normal');
  state.recordSuccess();
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(4000);
});

it('returns to the operating cadence after a success even while the state is raised', () => {
  const state = pollingState(30 * 1000);
  state.recordFailure('unexpected');
  expect(state.nextDelay).toEqual(5 * MINUTE);
  state.recordSuccess();
  expect(state.nextDelay).toEqual(30 * 1000);
});

it('stays in the extended regime until two consecutive polls succeed', () => {
  const state = pollingState(30 * 1000);
  state.recordFailure('unexpected');
  state.recordSuccess();
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(10 * MINUTE);
});

it('resets after two consecutive successful polls', () => {
  const state = pollingState(30 * 1000);
  state.recordFailure('unexpected');
  state.recordSuccess();
  state.recordSuccess();
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(30 * 1000);
});

it('reports when the healthy streak satisfies the reset policy', () => {
  const state = pollingState(30 * 1000);
  expect(state.resetSatisfied).toBe(false);
  state.recordSuccess();
  expect(state.resetSatisfied).toBe(false);
  state.recordSuccess();
  expect(state.resetSatisfied).toBe(true);
  // The satisfied streak stays reported until a failure clears it.
  state.recordSuccess();
  expect(state.resetSatisfied).toBe(true);
  state.recordFailure('normal');
  expect(state.resetSatisfied).toBe(false);
});

it('reports a streaming reset once the healthy interval has elapsed', () => {
  const state = streamingState();
  state.recordSuccess();
  now = MINUTE - 1;
  expect(state.resetSatisfied).toBe(false);
  now = MINUTE;
  expect(state.resetSatisfied).toBe(true);
  state.recordFailure('normal');
  expect(state.resetSatisfied).toBe(false);
});

it('re-arms the extended transition after a reset', () => {
  const state = pollingState(30 * 1000);
  state.recordFailure('unexpected');
  state.recordSuccess();
  state.recordSuccess();
  state.recordFailure('unexpected');
  expect(state.nextDelay).toEqual(5 * MINUTE);
});

it('clears the reset progress when a failure lands between successes', () => {
  const state = pollingState(30 * 1000);
  state.recordFailure('unexpected');
  state.recordSuccess();
  state.recordFailure('normal');
  state.recordSuccess();
  state.recordFailure('normal');
  // Still extended: the intervening failures kept the reset from occurring.
  expect(state.nextDelay).toEqual(20 * MINUTE);
});

it('never waits less than the poll interval in the normal regime', () => {
  const state = pollingState(30 * 1000, { random: Math.random });
  for (let i = 0; i < 100; i += 1) {
    state.recordFailure('normal');
    expect(state.nextDelay).toEqual(30 * 1000);
  }
});

it('jitters the wait into the upper half of the target delay', () => {
  const delays: number[] = [];
  for (let i = 0; i < 100; i += 1) {
    const state = streamingState({ random: Math.random });
    state.recordFailure('normal');
    state.recordFailure('normal');
    // Target is 2000; the wait must be in (1000, 2000].
    expect(state.nextDelay).toBeGreaterThan(1000);
    expect(state.nextDelay).toBeLessThanOrEqual(2000);
    delays.push(state.nextDelay);
  }
  // A disabled jitter would pass the range checks with a constant value.
  expect(new Set(delays).size).toBeGreaterThan(1);
});

it('keeps the wait at or above half the target under the largest jitter draw', () => {
  // The largest double below 1 against a power-of-two target is the worst
  // case: the subtraction ties and rounds to exactly half the target, so the
  // wait interval is closed at T/2.
  const state = streamingState({ normalInitialDelayMs: 1024, random: () => 1 - 2 ** -53 });
  state.recordFailure('normal');
  state.recordFailure('normal');
  // Target is 2048; the wait lands on exactly half of it, never below.
  expect(state.nextDelay).toEqual(1024);
});

it('replaces an earlier server-directed retry time with a later one', () => {
  const state = streamingState();
  state.applyServerDirectedRetry(2500);
  state.applyServerDirectedRetry(4000);
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(4000);
});

it('does not enter the extended regime no matter how fast a connection flaps', () => {
  const state = streamingState();
  const delays: number[] = [];
  // Twenty cycles of connect, deliver briefly, and drop: never enough healthy
  // time to reset, and never anything but normal failures. The delay may climb
  // to the normal ceiling but must never reach the extended regime.
  for (let i = 0; i < 20; i += 1) {
    state.recordSuccess();
    now += 5 * 1000;
    state.recordFailure('normal');
    delays.push(state.nextDelay);
    now += 1000;
  }
  delays.forEach((delay) => expect(delay).toBeLessThanOrEqual(30 * 1000));
  expect(delays[delays.length - 1]).toEqual(30 * 1000);
});

it('applies a server-directed retry time to one failure without changing retry progression', () => {
  const state = streamingState();
  state.recordFailure('normal');
  state.recordFailure('normal');
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(4000);

  state.applyServerDirectedRetry(2500);
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(2500);

  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(16000);
});

it('applies a server-directed retry time verbatim without jitter or the normal ceiling', () => {
  const state = streamingState({ random: () => 0.75 });
  state.applyServerDirectedRetry(45000);
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(45000);
});

it('applies a positive server-directed retry time below the streaming initial delay', () => {
  const state = streamingState({ normalInitialDelayMs: 10000 });
  state.applyServerDirectedRetry(1000);
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(1000);
});

it('applies the operating cadence floor to a positive server-directed retry time', () => {
  const state = pollingState(30 * 1000);
  state.applyServerDirectedRetry(1000);
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(30 * 1000);
});

it('keeps a pending server-directed retry time across a success', () => {
  const state = streamingState();
  state.applyServerDirectedRetry(45000);
  state.recordSuccess();
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(45000);
});

it('keeps a pending server-directed retry time across a due reset', () => {
  const state = streamingState();
  state.recordFailure('normal');
  now = 10 * MINUTE;
  state.recordSuccess();
  state.applyServerDirectedRetry(45000);

  now += MINUTE + 1;
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(45000);
});

it('consumes a pending server-directed retry time once and falls back to backoff', () => {
  const state = streamingState();
  state.applyServerDirectedRetry(45000);
  state.recordSuccess();
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(45000);

  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(2000);
});

it('applies a persistent server-directed base to later failures', () => {
  const state = streamingState();
  expect(state.setServerDirectedBase(7000)).toBe(true);
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(7000);

  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(14000);

  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(28000);

  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(56000);
});

it('preserves the attempt sequence when a new persistent base arrives', () => {
  const state = streamingState();
  state.recordFailure('normal');
  state.recordFailure('normal');
  state.setServerDirectedBase(7000);
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(28000);
});

it.each([
  [400000, 400000],
  [4000000, 3600000],
])(
  'uses the one-hour directed ceiling instead of the normal ceiling for %p ms',
  (base, expected) => {
    const state = streamingState();
    state.setServerDirectedBase(base);
    state.recordFailure('normal');
    expect(state.nextDelay).toEqual(expected);
  },
);

it('keeps a persistent server-directed base across a success', () => {
  const state = streamingState();
  state.setServerDirectedBase(7000);
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(7000);

  state.recordSuccess();
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(14000);
});

it.each([Number.NaN, -1, Number.POSITIVE_INFINITY])(
  'ignores the invalid persistent server-directed base %p',
  (value) => {
    const state = streamingState();
    expect(state.setServerDirectedBase(value)).toBe(false);
    state.recordFailure('normal');
    expect(state.nextDelay).toEqual(1000);
  },
);

it('preserves the extended transition while applying a server-directed retry time', () => {
  const state = streamingState();
  state.applyServerDirectedRetry(1000);
  state.recordFailure('unexpected');
  expect(state.nextDelay).toEqual(1000);

  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(10 * MINUTE);
});

it('applies a server-directed retry time once while already extended', () => {
  const state = streamingState();
  state.recordFailure('unexpected');
  expect(state.nextDelay).toEqual(5 * MINUTE);

  state.applyServerDirectedRetry(1000);
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(1000);

  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(20 * MINUTE);
});

it.each([Number.NaN, -1, Number.POSITIVE_INFINITY])(
  'ignores the invalid server-directed retry time %p',
  (value) => {
    const state = streamingState();
    state.recordFailure('normal');
    state.recordFailure('normal');
    state.applyServerDirectedRetry(value);
    state.recordFailure('normal');
    expect(state.nextDelay).toEqual(4000);
  },
);

it('remains at the ceiling without overflowing after very many failures', () => {
  const state = streamingState();
  state.recordFailure('unexpected');
  for (let i = 0; i < 500; i += 1) {
    state.recordFailure('normal');
  }
  expect(state.nextDelay).toEqual(HOUR);
  expect(Number.isFinite(state.nextDelay)).toEqual(true);
});

it('applies a zero server-directed retry time without a floor for streaming', () => {
  const state = streamingState();
  state.applyServerDirectedRetry(0);
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(0);

  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(2000);
});

it('floors a zero server-directed retry time at the operating cadence', () => {
  const state = pollingState(30 * 1000);
  state.applyServerDirectedRetry(0);
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(30 * 1000);
});

it('binds streaming defaults through the factory', () => {
  const state = forStreaming(1000);
  expect(state.nextDelay).toEqual(0);
});

it('binds polling defaults through the factory', () => {
  const state = forPolling(30 * 1000);
  expect(state.nextDelay).toEqual(30 * 1000);
});

it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])(
  'warns and uses the default when the streaming initial delay is %p',
  (value) => {
    const warn = jest.fn();
    const logger = { error: jest.fn(), warn, info: jest.fn(), debug: jest.fn() };
    const state = forStreaming(value, logger);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/initialReconnectDelayMs/);
    state.recordFailure('normal');
    expect(state.nextDelay).toBeGreaterThan(500);
    expect(state.nextDelay).toBeLessThanOrEqual(1000);
  },
);

it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])(
  'warns and uses the default when the poll interval is %p',
  (value) => {
    const warn = jest.fn();
    const logger = { error: jest.fn(), warn, info: jest.fn(), debug: jest.fn() };
    const state = forPolling(value, logger);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(state.nextDelay).toEqual(30 * 1000);
  },
);

it('clamps waits at the normal ceiling when the configured delay exceeds it', () => {
  // A 10 minute configured delay is above the 30 second normal ceiling; the
  // ceiling wins rather than being raised to the configured value.
  const state = forStreaming(10 * MINUTE);
  state.recordFailure('normal');
  expect(state.nextDelay).toBeGreaterThan(15 * 1000);
  expect(state.nextDelay).toBeLessThanOrEqual(30 * 1000);
  state.recordFailure('normal');
  expect(state.nextDelay).toBeGreaterThan(15 * 1000);
  expect(state.nextDelay).toBeLessThanOrEqual(30 * 1000);
});

it('raises the extended bounds to a configured delay that exceeds them', () => {
  // A 2 hour configured delay is above both the 5 minute extended initial and
  // the 1 hour extended ceiling.
  const state = forStreaming(2 * HOUR);
  state.recordFailure('unexpected');
  expect(state.nextDelay).toBeGreaterThan(HOUR);
  expect(state.nextDelay).toBeLessThanOrEqual(2 * HOUR);
});

it('leaves a configured delay below the normal ceiling untouched', () => {
  const state = forStreaming(1000);
  state.recordFailure('normal');
  expect(state.nextDelay).toBeGreaterThan(500);
  expect(state.nextDelay).toBeLessThanOrEqual(1000);
});

it('defaults the operating cadence to zero for direct construction', () => {
  const state = createRetryState({
    normalInitialDelayMs: 1000,
    normalCeilingMs: 30 * 1000,
    extendedInitialDelayMs: 5 * MINUTE,
    extendedCeilingMs: HOUR,
    resetPolicy: createAfterHealthyFor(MINUTE, clock),
    random: noJitter,
  });
  expect(state.nextDelay).toEqual(0);
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(1000);
});

it('floors the extended ceiling at the extended initial delay on the transition', () => {
  const state = createRetryState({
    normalInitialDelayMs: 1000,
    normalCeilingMs: 30 * 1000,
    extendedInitialDelayMs: 10 * MINUTE,
    extendedCeilingMs: 5 * MINUTE,
    resetPolicy: createAfterHealthyFor(MINUTE, clock),
    operatingCadenceMs: 0,
    random: noJitter,
  });
  state.recordFailure('unexpected');
  expect(state.nextDelay).toEqual(10 * MINUTE);
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(10 * MINUTE);
});

it('collapses the extended regime when the poll interval exceeds its bounds', () => {
  // With a 2 hour interval the cadence floor makes every wait exactly the
  // interval: failures of either kind cannot escalate past it, and a success
  // returns to it.
  const state = forPolling(2 * HOUR);
  state.recordFailure('unexpected');
  expect(state.nextDelay).toEqual(2 * HOUR);
  state.recordFailure('normal');
  expect(state.nextDelay).toEqual(2 * HOUR);
  state.recordFailure('unexpected');
  expect(state.nextDelay).toEqual(2 * HOUR);
  state.recordSuccess();
  expect(state.nextDelay).toEqual(2 * HOUR);
});

it('does not warn for valid factory inputs', () => {
  const warn = jest.fn();
  const logger = { error: jest.fn(), warn, info: jest.fn(), debug: jest.fn() };
  forStreaming(1000, logger);
  forPolling(30 * 1000, logger);
  expect(warn).not.toHaveBeenCalled();
});
