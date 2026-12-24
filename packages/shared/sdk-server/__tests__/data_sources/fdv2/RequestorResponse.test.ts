import { resolveRequestorResponse } from '../../../src/data_sources/fdv2/RequestorResponse';

const fallbackHeaders = {
  'x-ld-fd-fallback': 'true',
  'x-ld-fd-fallback-ttl': '45',
};

it('resolves a numeric fifth argument as the HTTP status and reads the header directive', () => {
  const result = resolveRequestorResponse(fallbackHeaders, true, 200);

  expect(result).toEqual({
    fallbackDirective: { fdv1Fallback: true, fdv1FallbackTtlMs: 45000 },
    status: 200,
  });
});

it('reads the header directive when the fifth argument is omitted', () => {
  const result = resolveRequestorResponse(fallbackHeaders, true, undefined, 503);

  expect(result).toEqual({
    fallbackDirective: { fdv1Fallback: true, fdv1FallbackTtlMs: 45000 },
    status: 503,
  });
});

it('preserves a parsed directive and its separate HTTP status', () => {
  const fallbackDirective = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };

  const result = resolveRequestorResponse({}, true, fallbackDirective, 200);

  expect(result.fallbackDirective).toBe(fallbackDirective);
  expect(result.status).toBe(200);
});
