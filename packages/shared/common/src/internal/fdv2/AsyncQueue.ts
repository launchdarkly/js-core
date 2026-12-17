/**
 * A minimal promise-based producer/consumer queue.
 *
 * Producers call {@link put} to enqueue items. Consumers call {@link take}
 * to dequeue items. If no item is available, {@link take} returns a promise
 * that resolves when the next item is put.
 *
 * Multiple concurrent {@link take} calls are supported. Each one receives
 * a distinct item in FIFO order.
 *
 * Consecutive buffered interrupted status results coalesce only when neither
 * carries information that must remain distinct. The first result is
 * retained, and results delivered directly to waiting consumers are unchanged.
 *
 * {@link close} ends the queue with a terminal item. Buffered items drain
 * first, then pending and future takes resolve with that item, so a terminal
 * result stays available to later readers. Puts after close are ignored.
 */
export interface AsyncQueue<T> {
  /** Enqueue an item. If a consumer is waiting, it is delivered directly. */
  put(item: T): void;
  /** Dequeue the next item, or wait for one if the queue is empty. */
  take(): Promise<T>;
  /** Close the queue with a terminal item. Buffered items drain first. */
  close(item: T): void;
}

function isInterruptedResult(item: unknown): boolean {
  if (typeof item !== 'object' || item === null) {
    return false;
  }
  const candidate = item as { type?: unknown; state?: unknown };
  return candidate.type === 'status' && candidate.state === 'interrupted';
}

/**
 * Reports whether a buffered interrupted result may absorb a later one. A
 * result stays distinct when a fallback directive, retry reset, directed
 * delay, or failure-class change needs separate delivery.
 */
function canCoalesce(retained: unknown, later: unknown): boolean {
  const retainedStatus = retained as {
    fdv1Fallback?: unknown;
    failureClass?: unknown;
    serverDirectedDelay?: unknown;
  };
  const laterStatus = later as {
    fdv1Fallback?: unknown;
    failureClass?: unknown;
    retryReset?: unknown;
    serverDirectedDelay?: unknown;
  };
  return (
    retainedStatus.serverDirectedDelay === undefined &&
    laterStatus.serverDirectedDelay === undefined &&
    laterStatus.fdv1Fallback !== true &&
    laterStatus.retryReset !== true &&
    laterStatus.failureClass === retainedStatus.failureClass
  );
}

/** Creates an empty queue with no buffered results and no terminal result. */
export function createAsyncQueue<T>(): AsyncQueue<T> {
  const items: T[] = [];
  const waiters: Array<(item: T) => void> = [];
  let terminal: { value: T } | undefined;

  return {
    put(item: T): void {
      if (terminal) {
        return;
      }
      const waiter = waiters.shift();
      if (waiter) {
        waiter(item);
      } else {
        const lastItem = items[items.length - 1];
        if (
          isInterruptedResult(lastItem) &&
          isInterruptedResult(item) &&
          canCoalesce(lastItem, item)
        ) {
          return;
        }
        items.push(item);
      }
    },

    take(): Promise<T> {
      if (items.length > 0) {
        return Promise.resolve(items.shift()!);
      }
      if (terminal) {
        return Promise.resolve(terminal.value);
      }
      return new Promise<T>((resolve) => {
        waiters.push(resolve);
      });
    },

    close(item: T): void {
      if (terminal) {
        return;
      }
      terminal = { value: item };
      const pending = waiters.splice(0, waiters.length);
      pending.forEach((resolve) => {
        resolve(item);
      });
    },
  };
}
