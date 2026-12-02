export interface AsyncQueue<T> {
  put(item: T): void;
  take(): Promise<T>;
}

export function createAsyncQueue<T>(): AsyncQueue<T> {
  const items: T[] = [];
  const waiters: Array<(item: T) => void> = [];

  return {
    put(item: T): void {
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
      return new Promise<T>((resolve) => {
        waiters.push(resolve);
      });
    },
  };
}
