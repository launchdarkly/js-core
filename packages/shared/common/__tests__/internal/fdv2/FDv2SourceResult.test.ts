import { DataSourceErrorKind } from '../../../src/datasource/DataSourceErrorKinds';
import { LDPollingError, LDStreamingError } from '../../../src/datasource/errors';
import type { FallbackDirective } from '../../../src/internal/fdv2/fallbackDirective';
import {
  changeSet,
  errorInfoFromError,
  errorInfoFromHttpError,
  errorInfoFromInvalidData,
  errorInfoFromNetworkError,
  errorInfoFromUnknown,
  goodbye,
  hasPayloadData,
  interrupted,
  shutdown,
  valid,
} from '../../../src/internal/fdv2/FDv2SourceResult';
import type { Payload } from '../../../src/internal/fdv2/protocolHandler';

const noFallback: FallbackDirective = { fdv1Fallback: false };
const payload: Payload = {
  version: 1,
  state: 'selector-1',
  type: 'full',
  updates: [],
};

it('keeps payload metadata and fallback timing on a change set', () => {
  const result = changeSet(
    payload,
    { environmentId: 'env-1' },
    { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 },
  );

  expect(result).toEqual({
    type: 'changeSet',
    payload,
    initMetadata: { environmentId: 'env-1' },
    fdv1Fallback: true,
    fdv1FallbackTtlMs: 60000,
    retryReset: false,
  });
  expect(hasPayloadData(result)).toBe(true);
});

it('retains environment and freshness metadata on a change set', () => {
  const result = changeSet(payload, undefined, noFallback, false, {
    environmentId: 'env-client',
    freshness: 12345,
  });

  expect(result).toMatchObject({
    type: 'changeSet',
    payload,
    environmentId: 'env-client',
    freshness: 12345,
    retryReset: false,
  });
});

it('does not treat an unchanged payload as initialization data', () => {
  const result = changeSet({ version: 0, type: 'none', updates: [] }, undefined, noFallback);

  expect(hasPayloadData(result)).toBe(false);
});

it('constructs valid, failure, goodbye, and shutdown results', () => {
  const errorInfo = errorInfoFromError(
    new LDPollingError(DataSourceErrorKind.NetworkError, 'offline'),
  );

  expect(valid(true)).toMatchObject({ type: 'status', state: 'valid', retryReset: true });
  expect(interrupted(errorInfo, noFallback, 'unexpected')).toMatchObject({
    type: 'status',
    state: 'interrupted',
    errorInfo,
    failureClass: 'unexpected',
  });
  expect(goodbye('server closed', noFallback)).toMatchObject({
    state: 'goodbye',
    reason: 'server closed',
  });
  expect(shutdown()).toEqual({
    type: 'status',
    state: 'shutdown',
    fdv1Fallback: false,
    retryReset: false,
  });
});

it('carries a server-directed delay on failure results when one is reported', () => {
  const errorInfo = errorInfoFromError(
    new LDPollingError(DataSourceErrorKind.ErrorResponse, 'slow down', 429),
  );

  expect(interrupted(errorInfo, noFallback, 'normal', false, 5000)).toMatchObject({
    state: 'interrupted',
    serverDirectedDelay: 5000,
  });
  expect(shutdown(errorInfo, noFallback, 'normal', 5000)).toMatchObject({
    state: 'shutdown',
    serverDirectedDelay: 5000,
  });
});

it('omits the server-directed delay when no failure reports one', () => {
  const errorInfo = errorInfoFromNetworkError('offline');

  expect(interrupted(errorInfo, noFallback, 'normal')).not.toHaveProperty('serverDirectedDelay');
  expect(shutdown(errorInfo, noFallback)).not.toHaveProperty('serverDirectedDelay');
});

it('preserves failure metadata on shutdown and keeps the graceful result shape', () => {
  const errorInfo = errorInfoFromUnknown('source failed');
  const fallback = { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 };

  expect(shutdown(errorInfo, fallback, 'unexpected')).toEqual({
    type: 'status',
    state: 'shutdown',
    errorInfo,
    fdv1Fallback: true,
    fdv1FallbackTtlMs: 60000,
    failureClass: 'unexpected',
    retryReset: false,
  });
  expect(shutdown(errorInfo, noFallback, 'unexpected', 5000)).toMatchObject({
    state: 'shutdown',
    failureClass: 'unexpected',
    serverDirectedDelay: 5000,
  });
  expect(shutdown()).toStrictEqual({
    type: 'status',
    state: 'shutdown',
    fdv1Fallback: false,
    retryReset: false,
  });
});

it('carries fallback metadata on a goodbye result, including a zero TTL', () => {
  expect(goodbye('migrate', { fdv1Fallback: true, fdv1FallbackTtlMs: 60000 })).toEqual({
    type: 'status',
    state: 'goodbye',
    reason: 'migrate',
    fdv1Fallback: true,
    fdv1FallbackTtlMs: 60000,
    retryReset: false,
  });
  expect(goodbye('migrate', { fdv1Fallback: true, fdv1FallbackTtlMs: 0 })).toEqual({
    type: 'status',
    state: 'goodbye',
    reason: 'migrate',
    fdv1Fallback: true,
    fdv1FallbackTtlMs: 0,
    retryReset: false,
  });
});

it('builds an HTTP error info with the status code', () => {
  const info = errorInfoFromHttpError(503);

  expect(info).toMatchObject({
    kind: DataSourceErrorKind.ErrorResponse,
    message: 'Unexpected status code: 503',
    statusCode: 503,
  });
  expect(typeof info.time).toBe('number');
});

it('builds an HTTP error info with an explicit message', () => {
  expect(errorInfoFromHttpError(401, 'invalid key')).toMatchObject({
    kind: DataSourceErrorKind.ErrorResponse,
    message: 'invalid key',
    statusCode: 401,
  });
});

it('builds network, invalid data, and unknown error infos', () => {
  expect(errorInfoFromNetworkError('connection reset')).toMatchObject({
    kind: DataSourceErrorKind.NetworkError,
    message: 'connection reset',
  });
  expect(errorInfoFromInvalidData('bad payload')).toMatchObject({
    kind: DataSourceErrorKind.InvalidData,
    message: 'bad payload',
  });
  expect(errorInfoFromUnknown('mystery')).toMatchObject({
    kind: DataSourceErrorKind.Unknown,
    message: 'mystery',
  });
});

it('maps a polling error to its kind and status code', () => {
  const error = new LDPollingError(DataSourceErrorKind.ErrorResponse, 'rejected', 401, false);

  expect(errorInfoFromError(error)).toMatchObject({
    kind: DataSourceErrorKind.ErrorResponse,
    message: 'rejected',
    statusCode: 401,
  });
});

it('maps a streaming error to its kind and code', () => {
  const error = new LDStreamingError(DataSourceErrorKind.NetworkError, 'dropped', 500);

  expect(errorInfoFromError(error)).toMatchObject({
    kind: DataSourceErrorKind.NetworkError,
    message: 'dropped',
    statusCode: 500,
  });
});

it('maps a plain error to an unknown error info without a status code', () => {
  const info = errorInfoFromError(new Error('boom'));

  expect(info).toMatchObject({
    kind: DataSourceErrorKind.Unknown,
    message: 'boom',
  });
  expect(info.statusCode).toBeUndefined();
});

it('maps a polling error without a status to no status code', () => {
  const info = errorInfoFromError(new LDPollingError(DataSourceErrorKind.NetworkError, 'offline'));

  expect(info.kind).toBe(DataSourceErrorKind.NetworkError);
  expect(info.statusCode).toBeUndefined();
});
