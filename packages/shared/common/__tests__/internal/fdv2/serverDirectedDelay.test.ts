import {
  MAX_SERVER_DIRECTED_DELAY_MS,
  readServerDirectedDelayMs,
} from '../../../src/internal/fdv2/serverDirectedDelay';

it('reads delay-seconds as milliseconds', () => {
  expect(readServerDirectedDelayMs({ 'retry-after': '5' })).toEqual(5000);
});

it('reads zero as zero', () => {
  expect(readServerDirectedDelayMs({ 'retry-after': '0' })).toEqual(0);
});

it('reads an HTTP-date relative to the current time', () => {
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  const date = new Date(now + 30 * 1000).toUTCString();
  expect(readServerDirectedDelayMs({ 'retry-after': date }, () => now)).toEqual(30000);
});

it('treats an HTTP-date in the past as zero', () => {
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  const date = new Date(now - 30 * 1000).toUTCString();
  expect(readServerDirectedDelayMs({ 'retry-after': date }, () => now)).toEqual(0);
});

it('caps a delay at one hour', () => {
  expect(readServerDirectedDelayMs({ 'retry-after': '7200' })).toEqual(
    MAX_SERVER_DIRECTED_DELAY_MS,
  );
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  const date = new Date(now + 2 * 60 * 60 * 1000).toUTCString();
  expect(readServerDirectedDelayMs({ 'retry-after': date }, () => now)).toEqual(
    MAX_SERVER_DIRECTED_DELAY_MS,
  );
});

it.each(['', '   ', 'abc', '-5', '1.5', '5 seconds'])(
  'ignores an invalid Retry-After value %p',
  (value) => {
    expect(readServerDirectedDelayMs({ 'retry-after': value })).toBeUndefined();
  },
);

it('finds a header in a plain record without case sensitivity', () => {
  expect(readServerDirectedDelayMs({ 'Retry-After': '7' })).toEqual(7000);
});

it('reads a header from a Headers-like object', () => {
  const headers = { get: (name: string) => (name === 'retry-after' ? '9' : null) };
  expect(readServerDirectedDelayMs(headers)).toEqual(9000);
});

it('ignores a missing header or a throwing getter', () => {
  expect(readServerDirectedDelayMs(undefined)).toBeUndefined();
  expect(readServerDirectedDelayMs({})).toBeUndefined();
  expect(
    readServerDirectedDelayMs({
      get(): string | null {
        throw new Error('boom');
      },
    }),
  ).toBeUndefined();
});

it('ignores a revoked header container and non-string header values', () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();

  expect(readServerDirectedDelayMs(revoked.proxy)).toBeUndefined();
  expect(
    readServerDirectedDelayMs({
      get: () => 5,
    } as any),
  ).toBeUndefined();
  expect(readServerDirectedDelayMs({ 'retry-after': 5 } as any)).toBeUndefined();
});

it('ignores a throwing get-property accessor', () => {
  const headers = Object.defineProperty({}, 'get', {
    get() {
      throw new Error('hostile headers');
    },
  });

  expect(readServerDirectedDelayMs(headers)).toBeUndefined();
});
