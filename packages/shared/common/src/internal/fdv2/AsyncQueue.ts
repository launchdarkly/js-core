export interface AsyncQueue<T> {
  put(item: T): void;
  take(): Promise<T>;
  /**
   * Closes the queue with a terminal item. Buffered items are still drained
   * first. Pending and future takes then resolve with the terminal item, so a
   * terminal result stays available to later readers. Puts after close are
   * ignored.
   */
  close(item: T): void;
}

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
