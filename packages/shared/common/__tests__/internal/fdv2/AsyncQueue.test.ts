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
