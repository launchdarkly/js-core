import {
  MAX_SERVER_DIRECTED_DELAY_MS,
  readServerDirectedDelayMs,
} from '../../../src/datasource/fdv2/serverDirectedDelay';

function headers(value: string | null) {
  return { get: (name: string) => (name === 'retry-after' ? value : null) };
}

it('reads Retry-After seconds as milliseconds', () => {
  expect(readServerDirectedDelayMs(headers('12'))).toBe(12000);
});

it('caps Retry-After at one hour', () => {
  expect(readServerDirectedDelayMs(headers('7200'))).toBe(MAX_SERVER_DIRECTED_DELAY_MS);
});

it('reads an HTTP date relative to the supplied clock', () => {
  const now = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
  expect(readServerDirectedDelayMs(headers('Wed, 21 Oct 2026 07:28:15 GMT'), () => now)).toBe(
    15000,
  );
});

it('returns zero for an HTTP date in the past', () => {
  const now = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
  expect(readServerDirectedDelayMs(headers('Wed, 21 Oct 2026 07:27:00 GMT'), () => now)).toBe(0);
});

it.each([null, '', 'soon', '-1', '1.5'])('ignores malformed Retry-After value %p', (value) => {
  expect(readServerDirectedDelayMs(headers(value))).toBeUndefined();
});
