import { DataSourceErrorKind, internal, ServiceEndpoints } from '@launchdarkly/js-sdk-common';

import { makeFDv2Requestor } from '../../../src/datasource/fdv2/FDv2Requestor';
import { poll } from '../../../src/datasource/fdv2/PollingBase';
import {
  makeErrorRequestor,
  makeFDv2Body,
  makeFullPayloadBody,
  makeHeaders,
  makeLogger,
  makeRequestor,
} from './testHelpers';

const logger = makeLogger();

beforeEach(() => {
  jest.clearAllMocks();
});

describe('given a successful FDv2 response', () => {
  it('returns a changeSet result with parsed flag data', async () => {
    const body = makeFullPayloadBody({ flagA: { value: true, trackEvents: false } });
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders(),
      body,
    });

    const result = await poll(requestor, undefined, logger);

    expect(result.type).toBe('changeSet');
    if (result.type === 'changeSet') {
      expect(result.payload.type).toBe('full');
      expect(result.payload.updates).toHaveLength(1);
      expect(result.payload.updates[0].key).toBe('flagA');
      expect(result.payload.updates[0].object).toEqual({
        value: true,
        trackEvents: false,
      });
      expect(result.payload.state).toBe('test-state');
    }
  });

  it('includes the basis parameter when provided', async () => {
    const body = makeFullPayloadBody({ flagA: { value: true } });
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders(),
      body,
    });

    await poll(requestor, 'my-basis', logger);

    expect(requestor.poll).toHaveBeenCalledWith('my-basis');
  });
});

describe('given a 304 Not Modified response', () => {
  it('returns a changeSet with type none', async () => {
    const requestor = makeRequestor({
      status: 304,
      headers: makeHeaders(),
      body: null,
    });

    const result = await poll(requestor, 'some-basis', logger);

    expect(result.type).toBe('changeSet');
    if (result.type === 'changeSet') {
      expect(result.payload.type).toBe('none');
      expect(result.payload.updates).toEqual([]);
    }
  });

  it('returns interrupted when the request had no basis', async () => {
    const requestor = makeRequestor({
      status: 304,
      headers: makeHeaders(),
      body: null,
    });

    const result = await poll(requestor, undefined, logger);

    expect(result).toMatchObject({
      type: 'status',
      state: 'interrupted',
      failureClass: 'normal',
      errorInfo: { kind: 'INVALID_DATA' },
    });
  });
});

describe('given a network error', () => {
  it('returns interrupted for synchronizer mode', async () => {
    const requestor = makeErrorRequestor(new Error('connection reset'));

    const result = await poll(requestor, undefined, logger);

    expect(result.type).toBe('status');
    if (result.type === 'status') {
      expect(result.state).toBe('interrupted');
      expect(result.errorInfo?.kind).toBe(DataSourceErrorKind.NetworkError);
      expect(result.errorInfo?.message).toBe('connection reset');
    }
  });
});

describe('given an unrecoverable HTTP error', () => {
  it('returns unexpected shutdown for 401', async () => {
    const requestor = makeRequestor({
      status: 401,
      headers: makeHeaders(),
      body: null,
    });

    const result = await poll(requestor, undefined, logger);

    expect(result.type).toBe('status');
    if (result.type === 'status') {
      expect(result.state).toBe('shutdown');
      expect(result.errorInfo?.statusCode).toBe(401);
    }
  });

  it('returns unexpected shutdown for 403', async () => {
    const requestor = makeRequestor({
      status: 403,
      headers: makeHeaders(),
      body: null,
    });

    const result = await poll(requestor, undefined, logger);

    if (result.type === 'status') {
      expect(result.state).toBe('shutdown');
    }
  });
});

describe('given a recoverable HTTP error', () => {
  it('returns interrupted for synchronizer mode on 500', async () => {
    const requestor = makeRequestor({
      status: 500,
      headers: makeHeaders(),
      body: null,
    });

    const result = await poll(requestor, undefined, logger);

    expect(result.type).toBe('status');
    if (result.type === 'status') {
      expect(result.state).toBe('interrupted');
      expect(result.errorInfo?.statusCode).toBe(500);
    }
  });

  it('returns interrupted for synchronizer mode on 408', async () => {
    const requestor = makeRequestor({
      status: 408,
      headers: makeHeaders(),
      body: null,
    });

    const result = await poll(requestor, undefined, logger);

    if (result.type === 'status') {
      expect(result.state).toBe('interrupted');
    }
  });
});

describe('given x-ld-fd-fallback header', () => {
  it('sets fdv1Fallback to true when header is true', async () => {
    const body = makeFullPayloadBody({ flagA: { value: true } });
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders({ 'x-ld-fd-fallback': 'true' }),
      body,
    });

    const result = await poll(requestor, undefined, logger);

    expect(result.fdv1Fallback).toBe(true);
  });

  it('sets fdv1Fallback to false when header is absent', async () => {
    const body = makeFullPayloadBody({ flagA: { value: true } });
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders(),
      body,
    });

    const result = await poll(requestor, undefined, logger);

    expect(result.fdv1Fallback).toBe(false);
  });

  it('sets fdv1Fallback on error responses too', async () => {
    const requestor = makeRequestor({
      status: 500,
      headers: makeHeaders({ 'x-ld-fd-fallback': 'true' }),
      body: null,
    });

    const result = await poll(requestor, undefined, logger);

    expect(result.fdv1Fallback).toBe(true);
  });
});

describe('given x-ld-envid header', () => {
  it('includes environmentId in changeSet result', async () => {
    const body = makeFullPayloadBody({ flagA: { value: true } });
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders({ 'x-ld-envid': 'env-abc-123' }),
      body,
    });

    const result = await poll(requestor, undefined, logger);

    if (result.type === 'changeSet') {
      expect(result.environmentId).toBe('env-abc-123');
    }
  });

  it('includes environmentId in 304 result', async () => {
    const requestor = makeRequestor({
      status: 304,
      headers: makeHeaders({ 'x-ld-envid': 'env-abc-123' }),
      body: null,
    });

    const result = await poll(requestor, undefined, logger);

    if (result.type === 'changeSet') {
      expect(result.environmentId).toBe('env-abc-123');
    }
  });
});

describe('given malformed JSON response', () => {
  it('returns interrupted for synchronizer mode', async () => {
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders(),
      body: '{invalid json',
    });

    const result = await poll(requestor, undefined, logger);

    if (result.type === 'status') {
      expect(result.state).toBe('interrupted');
      expect(result.errorInfo?.kind).toBe(DataSourceErrorKind.InvalidData);
    }
  });
});

describe('given valid JSON without an events array', () => {
  it('returns InvalidData rather than NetworkError', async () => {
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders(),
      body: '{"notEvents": true}',
    });

    const result = await poll(requestor, undefined, logger);

    expect(result.type).toBe('status');
    if (result.type === 'status') {
      expect(result.state).toBe('interrupted');
      expect(result.errorInfo?.kind).toBe(DataSourceErrorKind.InvalidData);
      expect(result.errorInfo?.message).toContain('missing or invalid events array');
    }
  });
});

describe('given an empty response body', () => {
  it('returns an error result', async () => {
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders(),
      body: null,
    });

    const result = await poll(requestor, undefined, logger);

    expect(result.type).toBe('status');
    if (result.type === 'status') {
      expect(result.errorInfo?.kind).toBe(DataSourceErrorKind.InvalidData);
    }
  });
});

describe('given a goodbye event in the response', () => {
  it('returns a goodbye result', async () => {
    const body = makeFDv2Body([
      {
        event: 'server-intent',
        data: {
          payloads: [{ id: 'test', target: 1, intentCode: 'xfer-full', reason: 'test' }],
        },
      },
      {
        event: 'goodbye',
        data: { reason: 'server-shutdown' },
      },
    ]);
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders(),
      body,
    });

    const result = await poll(requestor, undefined, logger);

    expect(result.type).toBe('status');
    if (result.type === 'status') {
      expect(result.state).toBe('goodbye');
      expect(result.reason).toBe('server-shutdown');
    }
  });

  it('returns goodbye with the fallback directive when the response header signals fallback', async () => {
    const body = makeFDv2Body([{ event: 'goodbye', data: { reason: 'bye' } }]);
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders({ 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '45' }),
      body,
    });

    const result = await poll(requestor, undefined, logger);

    expect(result.type).toBe('status');
    if (result.type !== 'status') return;
    expect(result.state).toBe('goodbye');
    expect(result.failureClass).toBeUndefined();
    expect(result.fdv1Fallback).toBe(true);
    expect((result as any).fdv1FallbackTtlMs).toBe(45000);
  });
});

describe('given a server error event in the response', () => {
  it('returns interrupted for synchronizer mode', async () => {
    const body = makeFDv2Body([
      {
        event: 'server-intent',
        data: {
          payloads: [{ id: 'test', target: 1, intentCode: 'xfer-full', reason: 'test' }],
        },
      },
      {
        event: 'error',
        data: { payload_id: 'test', reason: 'internal server error' },
      },
    ]);
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders(),
      body,
    });

    const result = await poll(requestor, undefined, logger);

    expect(result.type).toBe('status');
    if (result.type === 'status') {
      expect(result.state).toBe('interrupted');
    }
  });
});

describe('given a response with no payload-transferred event', () => {
  it('returns an error when events produce no result', async () => {
    const body = makeFDv2Body([
      {
        event: 'server-intent',
        data: {
          payloads: [{ id: 'test', target: 1, intentCode: 'xfer-full', reason: 'test' }],
        },
      },
      // Missing put-object and payload-transferred events
    ]);
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders(),
      body,
    });

    const result = await poll(requestor, undefined, logger);

    expect(result.type).toBe('status');
    if (result.type === 'status') {
      expect(result.errorInfo?.message).toBe('Unexpected end of polling response');
    }
  });
});

describe('given an intent with code none', () => {
  it('returns a changeSet with type none', async () => {
    const body = makeFDv2Body([
      {
        event: 'server-intent',
        data: {
          payloads: [{ id: 'test-payload', target: 1, intentCode: 'none', reason: 'up-to-date' }],
        },
      },
    ]);
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders(),
      body,
    });

    const result = await poll(requestor, 'some-basis', logger);

    expect(result.type).toBe('changeSet');
    if (result.type === 'changeSet') {
      expect(result.payload.type).toBe('none');
    }
  });

  it('returns interrupted when the request had no basis', async () => {
    const body = makeFDv2Body([
      {
        event: 'server-intent',
        data: {
          payloads: [{ id: 'test-payload', target: 1, intentCode: 'none', reason: 'up-to-date' }],
        },
      },
    ]);
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders(),
      body,
    });

    const result = await poll(requestor, undefined, logger);

    expect(result).toMatchObject({
      type: 'status',
      state: 'interrupted',
      failureClass: 'normal',
      errorInfo: { kind: 'INVALID_DATA' },
    });
  });

  it('ignores a trailing goodbye directive after a no-basis interruption', async () => {
    const body = makeFDv2Body([
      {
        event: 'server-intent',
        data: {
          payloads: [{ id: 'test-payload', target: 1, intentCode: 'none', reason: 'up-to-date' }],
        },
      },
      {
        event: 'goodbye',
        data: { reason: 'migrate', protocolFallbackTTL: 60 },
      },
    ]);
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders(),
      body,
    });

    const result = await poll(requestor, undefined, logger);

    expect(result).toMatchObject({
      type: 'status',
      state: 'interrupted',
      failureClass: 'normal',
      fdv1Fallback: false,
    });
    expect(result.fdv1FallbackTtlMs).toBeUndefined();
  });
});

describe('given a partial (changes) transfer', () => {
  it('returns a changeSet with type partial', async () => {
    const body = makeFDv2Body([
      {
        event: 'server-intent',
        data: {
          payloads: [
            { id: 'test-payload', target: 2, intentCode: 'xfer-changes', reason: 'update' },
          ],
        },
      },
      {
        event: 'put-object',
        data: {
          kind: 'flag-eval',
          key: 'updatedFlag',
          version: 5,
          object: { value: 'new-value', trackEvents: true },
        },
      },
      {
        event: 'payload-transferred',
        data: { state: 'new-state', version: 2, id: 'test-payload' },
      },
    ]);
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders(),
      body,
    });

    const result = await poll(requestor, 'old-state', logger);

    expect(result.type).toBe('changeSet');
    if (result.type === 'changeSet') {
      expect(result.payload.type).toBe('partial');
      expect(result.payload.updates).toHaveLength(1);
      expect(result.payload.updates[0].key).toBe('updatedFlag');
      expect(result.payload.state).toBe('new-state');
    }
  });
});

describe('given a delete-object event', () => {
  it('includes the delete in the changeset updates', async () => {
    const body = makeFDv2Body([
      {
        event: 'server-intent',
        data: {
          payloads: [
            { id: 'test-payload', target: 2, intentCode: 'xfer-changes', reason: 'delete' },
          ],
        },
      },
      {
        event: 'delete-object',
        data: {
          kind: 'flag-eval',
          key: 'deletedFlag',
          version: 3,
        },
      },
      {
        event: 'payload-transferred',
        data: { state: 'new-state', version: 2, id: 'test-payload' },
      },
    ]);
    const requestor = makeRequestor({
      status: 200,
      headers: makeHeaders(),
      body,
    });

    const result = await poll(requestor, 'old-state', logger);

    expect(result.type).toBe('changeSet');
    if (result.type === 'changeSet') {
      expect(result.payload.updates).toHaveLength(1);
      expect(result.payload.updates[0].key).toBe('deletedFlag');
      expect(result.payload.updates[0].deleted).toBe(true);
    }
  });
});

it('reads TTL in seconds and converts to ms on a changeSet', async () => {
  const body = makeFullPayloadBody({ flagA: { value: true } });
  const requestor = makeRequestor({
    status: 200,
    headers: makeHeaders({ 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '60' }),
    body,
  });

  const result = await poll(requestor, undefined, logger);

  expect(result.fdv1Fallback).toBe(true);
  expect((result as any).fdv1FallbackTtlMs).toBe(60000);
});

it('applies the default TTL for a TTL of "0"', async () => {
  const body = makeFullPayloadBody({ flagA: { value: true } });
  const requestor = makeRequestor({
    status: 200,
    headers: makeHeaders({ 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '0' }),
    body,
  });

  const result = await poll(requestor, undefined, logger);

  expect(result.fdv1Fallback).toBe(true);
  expect((result as any).fdv1FallbackTtlMs).toBeGreaterThanOrEqual(
    internal.DEFAULT_FDV1_FALLBACK_TTL_MS / 2,
  );
  expect((result as any).fdv1FallbackTtlMs).toBeLessThanOrEqual(
    internal.DEFAULT_FDV1_FALLBACK_TTL_MS,
  );
});

it('applies the default TTL when the ttl header is absent but fallback is true', async () => {
  const body = makeFullPayloadBody({ flagA: { value: true } });
  const requestor = makeRequestor({
    status: 200,
    headers: makeHeaders({ 'x-ld-fd-fallback': 'true' }),
    body,
  });

  const result = await poll(requestor, undefined, logger);

  expect(result.fdv1Fallback).toBe(true);
  expect((result as any).fdv1FallbackTtlMs).toBeGreaterThanOrEqual(
    internal.DEFAULT_FDV1_FALLBACK_TTL_MS / 2,
  );
  expect((result as any).fdv1FallbackTtlMs).toBeLessThanOrEqual(
    internal.DEFAULT_FDV1_FALLBACK_TTL_MS,
  );
});

it('stamps TTL on a non-success error response', async () => {
  const requestor = makeRequestor({
    status: 503,
    headers: makeHeaders({ 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '30' }),
    body: null,
  });

  const result = await poll(requestor, undefined, logger);

  expect(result.fdv1Fallback).toBe(true);
  expect((result as any).fdv1FallbackTtlMs).toBe(30000);
});

it('classifies a normal HTTP failure and forwards its server-directed delay', async () => {
  const requestor = makeRequestor({
    status: 429,
    headers: makeHeaders({ 'retry-after': '12' }),
    body: null,
  });

  const result = await poll(requestor, undefined, logger);

  expect(result).toMatchObject({
    type: 'status',
    state: 'interrupted',
    failureClass: 'normal',
    serverDirectedDelay: 12000,
  });
});

it('classifies an unexpected HTTP failure and caps its server-directed delay', async () => {
  const requestor = makeRequestor({
    status: 401,
    headers: makeHeaders({ 'retry-after': '7200' }),
    body: null,
  });

  const result = await poll(requestor, undefined, logger);

  expect(result).toMatchObject({
    type: 'status',
    state: 'shutdown',
    failureClass: 'unexpected',
    serverDirectedDelay: 3600000,
  });
});

it('returns goodbye with the directive for a polling goodbye with protocolFallbackTTL', async () => {
  const requestor = makeRequestor({
    status: 200,
    headers: makeHeaders(),
    body: makeFDv2Body([
      { event: 'goodbye', data: { reason: 'use FDv1', protocolFallbackTTL: 60 } },
    ]),
  });

  const result = await poll(requestor, undefined, logger);

  expect(result).toMatchObject({
    type: 'status',
    state: 'goodbye',
    fdv1Fallback: true,
    fdv1FallbackTtlMs: 60000,
  });
  expect((result as any).failureClass).toBeUndefined();
});

it('ignores a trailing goodbye directive after a payload', async () => {
  const events = JSON.parse(makeFullPayloadBody({ flagA: { value: true } })).events;
  events.push({ event: 'goodbye', data: { reason: 'use FDv1', protocolFallbackTTL: 60 } });
  const requestor = makeRequestor({
    status: 200,
    headers: makeHeaders(),
    body: JSON.stringify({ events }),
  });

  const result = await poll(requestor, undefined, logger);

  expect(result).toMatchObject({
    type: 'changeSet',
    payload: { type: 'full' },
    fdv1Fallback: false,
  });
  expect(result.fdv1FallbackTtlMs).toBeUndefined();
});

it('uses the in-band TTL instead of the opening header TTL', async () => {
  const requestor = makeRequestor({
    status: 200,
    headers: makeHeaders({ 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '45' }),
    body: makeFDv2Body([
      { event: 'goodbye', data: { reason: 'use FDv1', protocolFallbackTTL: 60 } },
    ]),
  });

  const result = await poll(requestor, undefined, logger);

  expect(result.fdv1FallbackTtlMs).toBe(60000);
});

it('ignores a trailing goodbye directive after a server error', async () => {
  const requestor = makeRequestor({
    status: 200,
    headers: makeHeaders(),
    body: makeFDv2Body([
      { event: 'error', data: { payload_id: 'p1', reason: 'server failed' } },
      { event: 'goodbye', data: { reason: 'use FDv1', protocolFallbackTTL: 60 } },
    ]),
  });

  const result = await poll(requestor, undefined, logger);

  expect(result).toMatchObject({
    type: 'status',
    state: 'interrupted',
    fdv1Fallback: false,
  });
  expect(result.fdv1FallbackTtlMs).toBeUndefined();
});

it('retains a preceding payload when a trailing goodbye has no directive', async () => {
  const events = JSON.parse(makeFullPayloadBody({ flagA: { value: true } })).events;
  events.push({ event: 'goodbye', data: null });
  const requestor = makeRequestor({
    status: 200,
    headers: makeHeaders(),
    body: JSON.stringify({ events }),
  });

  const result = await poll(requestor, undefined, logger);

  expect(result).toMatchObject({
    type: 'changeSet',
    payload: { type: 'full' },
    fdv1Fallback: false,
  });
});

it('preserves status and fallback headers when an FDv2 body read fails', async () => {
  const headers = makeHeaders({
    'x-ld-fd-fallback': 'true',
    'x-ld-fd-fallback-ttl': '30',
    'retry-after': '5',
  });
  const requests = {
    fetch: jest.fn().mockResolvedValue({
      status: 401,
      headers,
      text: jest.fn().mockRejectedValue(new Error('body read failed')),
    }),
  };
  const endpoints = new ServiceEndpoints(
    'https://stream',
    'https://poll',
    'https://events',
    '/bulk',
    '/diagnostic',
    true,
    undefined,
  );
  const requestor = makeFDv2Requestor(
    '{}',
    endpoints,
    { pathGet: () => '/flags', pathPost: () => '/flags', pathReport: () => '/flags' } as any,
    requests as any,
    { btoa: (value: string) => value } as any,
  );

  const result = await poll(requestor, undefined, logger);

  expect(result).toMatchObject({
    type: 'status',
    state: 'shutdown',
    failureClass: 'unexpected',
    fdv1Fallback: true,
    fdv1FallbackTtlMs: 30000,
  });
});
