/**
 * Iterate a collection and apply the specified operation. The first operation which
 * returns a value will be returned and iteration will stop.
 *
 * @param collection The collection to enumerate.
 * @param operator The operation to apply to each item.
 * @returns The result of the first successful operation.
 */
export function firstResult<T, U>(
  collection: T[] | undefined,
  operator: (val: T, index: number) => U | undefined,
): U | undefined {
  let res;
  collection?.some((item, index) => {
    res = operator(item, index);
    return !!res;
  });
  return res;
}

/**
 * Receives an exception from an iteration step that runs outside the caller's stack: a step
 * deferred to a resolved promise, or a concurrent check or completion callback in allAsync.
 * Without a handler such an exception is an unhandled rejection and the completion callback
 * never runs. Steps on the caller's stack propagate to the caller as usual.
 */
export type IterationErrorHandler = (err: unknown) => void;

/**
 * The number of nested checks, and of continuations after a check that completed later, that run
 * on one stack before the iteration continues from a microtask.
 */
export const ITERATION_RECURSION_LIMIT = 50;

// The nesting levels on the current stack.
let nestingDepth = 0;

function defer(step: () => void, onError?: IterationErrorHandler): void {
  // When we hit the recursion limit we defer execution
  // by using a resolved promise. This is similar to using setImmediate
  // but more portable.
  Promise.resolve().then(() => {
    // This step runs from the microtask queue, outside any try/catch the caller has
    // around the iteration, so an exception here goes to the caller's handler.
    try {
      step();
    } catch (err) {
      if (!onError) {
        throw err;
      }
      onError(err);
    }
  });
}

/**
 * Check the items of a collection one at a time, in order, starting at index.
 *
 * A check that completes before it returns gives control back to the loop, so the stack does not
 * grow with the number of items. A check that completes later continues the iteration from its
 * callback. An exception from a check propagates to the code that started the iteration or that
 * called the callback of the check that completed later. A check must call back with a boolean,
 * because the loop reads an undefined result as a check that is still pending.
 *
 * At the recursion limit, the iteration continues from a microtask. An exception from that step
 * goes to onError, or is an unhandled rejection without it.
 */
function seriesAsync<T>(
  collection: T[] | undefined,
  check: (val: T, index: number, cb: (res: boolean) => void) => void,
  all: boolean,
  index: number,
  cb: (res: boolean) => void,
  onError?: IterationErrorHandler,
): void {
  if (!collection) {
    cb(false);
    return;
  }
  if (nestingDepth >= ITERATION_RECURSION_LIMIT && index < collection.length) {
    defer(() => seriesAsync(collection, check, all, index, cb, onError), onError);
    return;
  }
  for (let i = index; i < collection.length; i += 1) {
    // True until check returns. A callback in that time only records the result.
    let inCheck = true;
    // The result of a check that completes before it returns. Undefined while the check is
    // pending.
    let syncResult: boolean | undefined;
    nestingDepth += 1;
    try {
      check(collection[i], i, (res) => {
        if (inCheck) {
          syncResult = res;
          return;
        }
        // eslint-disable-next-line no-use-before-define
        continueAfter(collection, check, all, i, res, cb, onError);
      });
    } finally {
      nestingDepth -= 1;
    }
    inCheck = false;
    if (syncResult === undefined) {
      // The check completes later, and its callback continues the iteration.
      return;
    }
    if (all ? !syncResult : syncResult) {
      cb(!all);
      return;
    }
  }
  cb(all);
}

/**
 * Continue the iteration after the check at index completed later with res. The continuation is
 * one nesting level, so a chain of completions that arrive later also continues from a microtask
 * at the recursion limit.
 */
function continueAfter<T>(
  collection: T[],
  check: (val: T, index: number, cb: (res: boolean) => void) => void,
  all: boolean,
  index: number,
  res: boolean,
  cb: (res: boolean) => void,
  onError?: IterationErrorHandler,
): void {
  if (nestingDepth >= ITERATION_RECURSION_LIMIT) {
    defer(() => continueAfter(collection, check, all, index, res, cb, onError), onError);
    return;
  }
  nestingDepth += 1;
  try {
    if (all ? !res : res) {
      cb(!all);
      return;
    }
    seriesAsync(collection, check, all, index + 1, cb, onError);
  } finally {
    nestingDepth -= 1;
  }
}

/**
 * Iterate a collection in series awaiting each check operation.
 * @param collection The collection to iterate.
 * @param check The check to perform for each item in the container.
 * @param cb Called with true if all items pass the check.
 * @param onError Receives an exception from a step deferred past the recursion limit.
 */
export function allSeriesAsync<T>(
  collection: T[] | undefined,
  check: (val: T, index: number, cb: (res: boolean) => void) => void,
  cb: (res: boolean) => void,
  onError?: IterationErrorHandler,
): void {
  seriesAsync(collection, check, true, 0, cb, onError);
}

/**
 * Iterate a collection in series awaiting each check operation.
 * @param collection The collection to iterate.
 * @param check The check to perform for each item in the container.
 * @param cb called with true on the first item that passes the check. False
 * means no items passed the check.
 * @param onError Receives an exception from a step deferred past the recursion limit.
 */
export function firstSeriesAsync<T>(
  collection: T[] | undefined,
  check: (val: T, index: number, cb: (res: boolean) => void) => void,
  cb: (res: boolean) => void,
  onError?: IterationErrorHandler,
): void {
  seriesAsync(collection, check, false, 0, cb, onError);
}

/**
 * Iterate a collection and execute the given check operation
 * for all items concurrently.
 * @param collection The collection to iterate.
 * @param check The check to run for each item.
 * @param cb Callback executed when all items have been checked. The callback
 * will be called with true if each item resulted in true, otherwise it will
 * be called with false.
 * @param onError Receives an exception from cb, or an exception that a check throws synchronously
 * before it calls back. When a check throws before it calls back, cb is not called. An exception
 * that a check throws synchronously after it calls back is lost. An exception that a check throws
 * asynchronously does not reach onError. Without onError, an exception that onError would receive
 * is an unhandled rejection.
 */
export function allAsync<T>(
  collection: T[] | undefined,
  check: (val: T, cb: (res: boolean) => void) => void,
  cb: (res: boolean | null | undefined) => void,
  onError?: IterationErrorHandler,
): void {
  if (!collection) {
    cb(false);
    return;
  }

  const completion = Promise.all(
    collection?.map(
      (item) =>
        new Promise((resolve) => {
          check(item, resolve);
        }),
    ),
  ).then((results) => {
    cb(results.every((success) => success));
  });
  if (onError) {
    // A throw inside a check rejects its promise and a throw inside cb rejects the chain. Either
    // would otherwise be an unhandled rejection, with cb never called.
    completion.catch(onError);
  }
}
