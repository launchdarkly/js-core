import { createAsyncQueue } from '../../../src/internal/fdv2/AsyncQueue';

it('delivers buffered items in FIFO order', async () => {
  const queue = createAsyncQueue<number>();
  queue.put(1);
  queue.put(2);

  await expect(queue.take()).resolves.toBe(1);
  await expect(queue.take()).resolves.toBe(2);
});

it('delivers an item to a pending consumer', async () => {
  const queue = createAsyncQueue<string>();
  const pending = queue.take();

  queue.put('ready');

  await expect(pending).resolves.toBe('ready');
});

it('resolves a pending take with the terminal item on close', async () => {
  const queue = createAsyncQueue<string>();
  const pending = queue.take();

  queue.close('done');

  await expect(pending).resolves.toBe('done');
});

it('keeps the terminal item available to later takes', async () => {
  const queue = createAsyncQueue<string>();
  queue.close('done');

  await expect(queue.take()).resolves.toBe('done');
  await expect(queue.take()).resolves.toBe('done');
});

it('drains buffered items before the terminal item', async () => {
  const queue = createAsyncQueue<number>();
  queue.put(1);
  queue.close(0);

  await expect(queue.take()).resolves.toBe(1);
  await expect(queue.take()).resolves.toBe(0);
});

it('ignores puts after close', async () => {
  const queue = createAsyncQueue<number>();
  queue.close(0);
  queue.put(1);

  await expect(queue.take()).resolves.toBe(0);
});
