import { createAsyncQueue } from '../../../src/internal/fdv2/AsyncQueue';
import {
  type FDv2SourceResult,
  interrupted,
  shutdown,
  valid,
} from '../../../src/internal/fdv2/FDv2SourceResult';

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

it('coalesces only consecutive buffered interrupted results', async () => {
  const queue = createAsyncQueue<FDv2SourceResult>();
  const first = interrupted();
  const recovery = valid();
  const later = interrupted();

  queue.put(first);
  queue.put(interrupted());
  queue.put(recovery);
  queue.put(later);
  queue.put(interrupted());
  queue.close(shutdown());

  await expect(queue.take()).resolves.toBe(first);
  await expect(queue.take()).resolves.toBe(recovery);
  await expect(queue.take()).resolves.toBe(later);
  await expect(queue.take()).resolves.toMatchObject({ state: 'shutdown' });
});

it('does not coalesce an interrupted result that reports a different failure class', async () => {
  const queue = createAsyncQueue<FDv2SourceResult>();
  const first = interrupted(undefined, undefined, 'normal');
  const second = interrupted(undefined, undefined, 'unexpected');

  queue.put(first);
  queue.put(second);

  await expect(queue.take()).resolves.toBe(first);
  await expect(queue.take()).resolves.toBe(second);
});

it('does not coalesce an interrupted result that reports a retry reset', async () => {
  const queue = createAsyncQueue<FDv2SourceResult>();
  const first = interrupted(undefined, undefined, 'normal');
  const reset = interrupted(undefined, undefined, 'normal', true);

  queue.put(first);
  queue.put(reset);

  await expect(queue.take()).resolves.toBe(first);
  await expect(queue.take()).resolves.toBe(reset);
});

it('does not coalesce an interrupted result that carries a fallback directive', async () => {
  const queue = createAsyncQueue<FDv2SourceResult>();
  const first = interrupted();
  const fallback = interrupted(undefined, { fdv1Fallback: true });

  queue.put(first);
  queue.put(fallback);

  await expect(queue.take()).resolves.toBe(first);
  await expect(queue.take()).resolves.toBe(fallback);
});

it('does not treat a null item as an interrupted result', async () => {
  const queue = createAsyncQueue<FDv2SourceResult | null>();
  const failure = interrupted();

  queue.put(null);
  queue.put(failure);

  await expect(queue.take()).resolves.toBeNull();
  await expect(queue.take()).resolves.toBe(failure);
});

it('does not coalesce a non-status item that reports an interrupted state', async () => {
  const queue = createAsyncQueue<FDv2SourceResult | { state: string }>();
  const notStatus = { state: 'interrupted' };
  const failure = interrupted();

  queue.put(notStatus);
  queue.put(failure);

  await expect(queue.take()).resolves.toBe(notStatus);
  await expect(queue.take()).resolves.toBe(failure);
});

it.each([
  {
    name: 'retained result',
    first: interrupted(undefined, undefined, 'normal', false, 5000),
    second: interrupted(undefined, undefined, 'normal'),
  },
  {
    name: 'later result',
    first: interrupted(undefined, undefined, 'normal'),
    second: interrupted(undefined, undefined, 'normal', false, 5000),
  },
])(
  'does not coalesce when the $name carries a server-directed delay',
  async ({ first, second }) => {
    const queue = createAsyncQueue<FDv2SourceResult>();

    queue.put(first);
    queue.put(second);

    await expect(queue.take()).resolves.toBe(first);
    await expect(queue.take()).resolves.toBe(second);
  },
);
