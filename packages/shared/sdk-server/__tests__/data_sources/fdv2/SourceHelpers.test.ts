import { DataSourceErrorKind, LDPollingError, LDStreamingError } from '@launchdarkly/js-sdk-common';

import {
  asPollingError,
  asStreamingError,
  failureClassOf,
  readFallbackTtlMs,
  snapshotHttpError,
} from '../../../src/data_sources/fdv2/SourceHelpers';

it('does not throw when normalizing a hostile error value', () => {
  const hostile = {
    get message(): string {
      throw new Error('hostile');
    },
  };

  expect(() => asPollingError(hostile)).not.toThrow();
  expect(asPollingError(hostile).kind).toBe(DataSourceErrorKind.Unknown);
  expect(() => asStreamingError(hostile)).not.toThrow();
  expect(asStreamingError(hostile).kind).toBe(DataSourceErrorKind.Unknown);
});

it('normalizes a revoked proxy without throwing', () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();

  expect(() => asPollingError(revoked.proxy)).not.toThrow();
  expect(asPollingError(revoked.proxy).kind).toBe(DataSourceErrorKind.Unknown);
  expect(() => asStreamingError(revoked.proxy)).not.toThrow();
  expect(asStreamingError(revoked.proxy).kind).toBe(DataSourceErrorKind.Unknown);
});

it('snapshots accessible transport fields when another accessor throws', () => {
  const headers = { 'retry-after': '5' };
  const error = {
    get message(): string {
      throw new Error('hostile message');
    },
    status: 503,
    headers,
  };

  expect(snapshotHttpError(error)).toEqual({
    message: 'unknown error',
    status: 503,
    headers,
  });
});

it('snapshots a revoked proxy without throwing', () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();

  expect(snapshotHttpError(revoked.proxy)).toEqual({ message: 'unknown error' });
});

it('ignores fallback TTL headers that throw during enumeration or reads', () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();

  expect(readFallbackTtlMs(revoked.proxy as Record<string, string>)).toBeUndefined();
});

it('classifies an interrupted unrecognized error as a normal failure', () => {
  expect(failureClassOf(new Error('unrecognized'))).toBe('normal');
});

it('classifies a terminal unrecognized error as unexpected', () => {
  expect(failureClassOf(new Error('unrecognized'), true)).toBe('unexpected');
});

it('classifies a terminal transport failure as normal', () => {
  expect(failureClassOf(new LDPollingError(DataSourceErrorKind.NetworkError, 'reset'), true)).toBe(
    'normal',
  );
});

it('classifies a terminal non-recoverable status as unexpected', () => {
  expect(
    failureClassOf(
      new LDPollingError(DataSourceErrorKind.ErrorResponse, 'rejected', 401, false),
      true,
    ),
  ).toBe('unexpected');
});

it('classifies a non-recoverable streaming status as unexpected', () => {
  expect(
    failureClassOf(new LDStreamingError(DataSourceErrorKind.ErrorResponse, 'rejected', 403), true),
  ).toBe('unexpected');
});
