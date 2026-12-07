import {
  allAsync,
  allSeriesAsync,
  firstSeriesAsync,
  IterationErrorHandler,
} from '../../src/evaluation/collection';

// The helpers do not guard the steps that run on the caller's stack; an exception there
// propagates to the caller as it always did. The two places where a step leaves that stack, a
// step deferred past the recursion limit and the promise chain in allAsync, route an exception to
// the optional onError so that the caller is not left waiting for a completion that never comes.

// The recursion limit in collection.ts. The recursion tests start at this depth.
const ITERATION_RECURSION_LIMIT = 50;

const SMALL = Array.from({ length: 5 }, (_, i) => i);
const LARGE = Array.from({ length: 100000 }, (_, i) => i);

// A check result that lets the iteration continue to the next item: allSeriesAsync stops at the
// first false, firstSeriesAsync at the first true.
function continuing(continueWith: boolean) {
  return (_val: number, _index: number, cb: (res: boolean) => void) => {
    cb(continueWith);
  };
}

function throwingAt(failIndex: number, continueWith: boolean) {
  return (val: number, _index: number, cb: (res: boolean) => void) => {
    if (val === failIndex) {
      throw new Error(`check ${val} failed`);
    }
    cb(continueWith);
  };
}

// Returns a check that leaves the first item pending until the test calls pending.resume. Each
// item completes with the result that resultFor gives for it. The other items complete
// synchronously.
function pausingAtFirst(pending: { resume?: () => void }, resultFor: (val: number) => boolean) {
  return (val: number, _index: number, iterCb: (res: boolean) => void) => {
    if (val === 0) {
      pending.resume = () => iterCb(resultFor(val));
      return;
    }
    iterCb(resultFor(val));
  };
}

// Starts the given number of nested iterations of one item each. The check at the deepest level
// runs deepest. Each other check completes when the iteration one level deeper completes.
function nestIterations(
  helper: typeof allSeriesAsync,
  levels: number,
  deepest: (iterCb: (res: boolean) => void) => void,
  cb: (res: boolean) => void,
  onError?: IterationErrorHandler,
) {
  const iterate = (level: number, levelCb: (res: boolean) => void) => {
    helper(
      [level],
      (_val, _index, iterCb) => {
        if (level === levels) {
          deepest(iterCb);
          return;
        }
        iterate(level + 1, iterCb);
      },
      levelCb,
      onError,
    );
  };
  iterate(1, cb);
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe.each([
  ['allSeriesAsync', allSeriesAsync, true],
  ['firstSeriesAsync', firstSeriesAsync, false],
])('%s', (_name, helper, continueWith) => {
  // When every check lets the iteration continue, the aggregate is the continuing value: true
  // for allSeriesAsync (all passed) and false for firstSeriesAsync (none passed).
  it('calls cb before it returns when every check of a large collection completes synchronously', () => {
    const cb = jest.fn();

    // Iterate more items than the stack can hold as nested calls.
    helper(LARGE, continuing(continueWith), cb);

    // The iteration completes on the caller's stack without a RangeError.
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(continueWith);
  });

  it('propagates an exception from a check to the caller and does not call cb', () => {
    const cb = jest.fn();

    // A check late in a large collection throws.
    const iterate = () => helper(LARGE, throwingAt(90000, continueWith), cb);

    // The exception reaches the caller and the iteration stops.
    expect(iterate).toThrow('check 90000 failed');
    expect(cb).not.toHaveBeenCalled();
  });

  it('checks items in order and stops at the deciding item when checks complete both synchronously and later', async () => {
    const checked: number[] = [];
    const cb = jest.fn();

    // Odd items complete from a resolved promise and even items complete synchronously. Item 7
    // decides the result.
    helper(
      Array.from({ length: 10 }, (_, i) => i),
      (val, _index, iterCb) => {
        checked.push(val);
        const res = val === 7 ? !continueWith : continueWith;
        if (val % 2 === 1) {
          Promise.resolve().then(() => iterCb(res));
        } else {
          iterCb(res);
        }
      },
      cb,
    );
    await settle();

    // Each item is checked once, in order, and no item after the deciding item is checked.
    expect(checked).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(!continueWith);
  });

  it('propagates an exception from a check to the code that resumes the iteration', () => {
    const pending: { resume?: () => void } = {};
    const cb = jest.fn();

    // The first item completes when the test resumes it, and item 3 throws.
    helper(
      SMALL,
      pausingAtFirst(pending, (val) => {
        if (val === 3) {
          throw new Error('check 3 failed');
        }
        return continueWith;
      }),
      cb,
    );

    // The exception reaches the code that completes the first item, and the iteration stops.
    expect(() => pending.resume?.()).toThrow('check 3 failed');
    expect(cb).not.toHaveBeenCalled();
  });

  it('runs a check synchronously below the recursion limit and from a microtask at the recursion limit', async () => {
    const belowCb = jest.fn();
    const atLimitCb = jest.fn();

    // The deepest check of the first nest has one fewer enclosing check than the recursion limit. The
    // deepest check of the second nest has as many enclosing checks as the recursion limit.
    nestIterations(helper, ITERATION_RECURSION_LIMIT, (iterCb) => iterCb(continueWith), belowCb);
    nestIterations(
      helper,
      ITERATION_RECURSION_LIMIT + 1,
      (iterCb) => iterCb(continueWith),
      atLimitCb,
    );

    // Only the nest below the recursion limit completes before the calls return.
    expect(belowCb).toHaveBeenCalledTimes(1);
    expect(belowCb).toHaveBeenCalledWith(continueWith);
    expect(atLimitCb).not.toHaveBeenCalled();

    // Let the deferred step run.
    await settle();

    // The nest at the recursion limit completes once with the result of the deepest check.
    expect(atLimitCb).toHaveBeenCalledTimes(1);
    expect(atLimitCb).toHaveBeenCalledWith(continueWith);
  });

  it('continues from a microtask when the completions of checks that complete later nest to the recursion limit', async () => {
    const pending: { resume?: () => void } = {};
    const cb = jest.fn();

    // The deepest check completes when the test resumes it. The completion of each level runs
    // from the completion of the level below it, so the completions nest deeper than the recursion limit.
    nestIterations(
      helper,
      ITERATION_RECURSION_LIMIT + 10,
      (iterCb) => {
        pending.resume = () => iterCb(continueWith);
      },
      cb,
    );
    await settle();
    pending.resume?.();

    // The completions stop at the recursion limit and continue from a microtask.
    expect(cb).not.toHaveBeenCalled();
    await settle();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(continueWith);
  });

  it('routes an exception from a step deferred past the recursion limit to onError', async () => {
    const onError = jest.fn();
    const cb = jest.fn();

    // The deepest check is deferred and throws.
    nestIterations(
      helper,
      ITERATION_RECURSION_LIMIT + 1,
      () => {
        throw new Error('deferred check failed');
      },
      cb,
      onError,
    );
    await settle();

    // onError receives the exception, and the iteration stops.
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0][0] as Error).message).toBe('deferred check failed');
    expect(cb).not.toHaveBeenCalled();
  });
});

describe('allAsync', () => {
  it('calls cb with true when every check passes', async () => {
    const cb = jest.fn();
    allAsync(SMALL, (_val, cb2) => cb2(true), cb, jest.fn());
    await settle();
    expect(cb).toHaveBeenCalledWith(true);
  });

  it('routes an exception from a check to onError', async () => {
    const cb = jest.fn();
    const onError = jest.fn();
    allAsync(
      SMALL,
      (val, cb2) => {
        if (val === 3) {
          throw new Error('check 3 failed');
        }
        cb2(true);
      },
      cb,
      onError,
    );
    await settle();
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0][0] as Error).message).toBe('check 3 failed');
    expect(cb).not.toHaveBeenCalled();
  });

  it('routes an exception from the completion callback to onError', async () => {
    const onError = jest.fn();
    allAsync(
      SMALL,
      (_val, cb2) => cb2(true),
      () => {
        throw new Error('completion failed');
      },
      onError,
    );
    await settle();
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0][0] as Error).message).toBe('completion failed');
  });
});
