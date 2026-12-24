import { createFDv2RecoveryTimer } from '../../../src/internal/fdv2/FDv2RecoveryTimer';

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

it('has no deadline before scheduling', () => {
  const timer = createFDv2RecoveryTimer();

  expect(timer.promise).toBeUndefined();
  timer.close();
});

it('resolves when the TTL elapses and stays resolved until cleared', async () => {
  const timer = createFDv2RecoveryTimer();
  timer.schedule(1000);
  const pending = timer.promise!;

  await jest.advanceTimersByTimeAsync(1000);

  await expect(pending).resolves.toBeUndefined();
  expect(timer.promise).toBe(pending);
  timer.clear();
  expect(timer.promise).toBeUndefined();
  timer.close();
});

it('replaces the deadline when a repeated directive arrives', async () => {
  const timer = createFDv2RecoveryTimer();
  timer.schedule(1000);
  const first = timer.promise!;
  let firstSettled = false;
  void first.then(() => {
    firstSettled = true;
  });
  timer.schedule(2000);

  await jest.advanceTimersByTimeAsync(1000);
  expect(firstSettled).toBe(false);
  let secondSettled = false;
  void timer.promise!.then(() => {
    secondSettled = true;
  });
  await jest.advanceTimersByTimeAsync(999);
  expect(secondSettled).toBe(false);
  await jest.advanceTimersByTimeAsync(1);
  expect(secondSettled).toBe(true);
  timer.close();
});

it('remains usable after clear', async () => {
  const timer = createFDv2RecoveryTimer();
  timer.schedule(1000);
  timer.clear();

  timer.schedule(2000);
  await jest.advanceTimersByTimeAsync(2000);

  await expect(timer.promise).resolves.toBeUndefined();
  timer.close();
});

it('does not fire early for a delay above the platform timer limit', async () => {
  const timer = createFDv2RecoveryTimer();
  const limit = 2 ** 31 - 1;
  timer.schedule(limit + 1000);
  let settled = false;
  void timer.promise!.then(() => {
    settled = true;
  });

  await jest.advanceTimersByTimeAsync(limit);
  expect(settled).toBe(false);
  await jest.advanceTimersByTimeAsync(999);
  expect(settled).toBe(false);
  await jest.advanceTimersByTimeAsync(1);
  expect(settled).toBe(true);
  timer.close();
});

it('does not follow wall-clock changes', async () => {
  const timer = createFDv2RecoveryTimer();
  timer.schedule(1000);
  let settled = false;
  void timer.promise!.then(() => {
    settled = true;
  });

  jest.setSystemTime(Date.now() - 10000);
  await jest.advanceTimersByTimeAsync(1000);

  expect(settled).toBe(true);
  timer.close();
});

it('cancels a pending deadline on close and refuses later schedules', async () => {
  const timer = createFDv2RecoveryTimer();
  timer.schedule(1000);
  let settled = false;
  void timer.promise!.then(() => {
    settled = true;
  });

  timer.close();
  timer.close();
  timer.schedule(2000);
  await jest.advanceTimersByTimeAsync(2000);

  expect(settled).toBe(false);
  expect(timer.promise).toBeUndefined();
});
