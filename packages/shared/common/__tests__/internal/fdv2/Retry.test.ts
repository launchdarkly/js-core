import { failoverDelayMs, parkDelayMs } from '../../../src/internal/fdv2/Retry';

it.each([
  [1, 300000],
  [2, 600000],
  [3, 1200000],
  [4, 2400000],
  [5, 3600000],
  [1000, 3600000],
])('computes park count %i without overflow', (count, expected) => {
  expect(parkDelayMs(count, () => 0)).toBe(expected);
});

it('subtracts uniform jitter of up to half the park delay', () => {
  expect(parkDelayMs(1, () => 0.5)).toBe(225000);
  const maximumJitter = parkDelayMs(1, () => 0.999999);

  expect(maximumJitter).toBeGreaterThan(150000);
  expect(maximumJitter).toBeLessThan(300000);
});

it('jitters failover between half and one second', () => {
  expect(failoverDelayMs(() => 0)).toBe(1000);
  expect(failoverDelayMs(() => 0.5)).toBe(750);
  expect(failoverDelayMs(() => 0.999999)).toBeGreaterThan(500);
});

it('rejects a park count below one', () => {
  expect(() => parkDelayMs(0, () => 0)).toThrow('parkCount must be at least 1');
});
