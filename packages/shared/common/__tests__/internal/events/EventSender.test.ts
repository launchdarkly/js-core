import { Compression, Info, PlatformData, SdkData } from '../../../src/api';
import { LDDeliveryStatus, LDEventSenderResult, LDEventType } from '../../../src/api/subsystem';
import EventSender from '../../../src/internal/events/EventSender';
import { ApplicationTags, ClientContext } from '../../../src/options';
import { createBasicPlatform } from '../../createBasicPlatform';

let mockPlatform: ReturnType<typeof createBasicPlatform> & { compression?: Compression };

function runWithTimers<T>(fn: () => Promise<T>) {
  const promise = fn();
  return jest.runAllTimersAsync().then(() => promise);
}

beforeEach(() => {
  mockPlatform = createBasicPlatform();
});

const basicConfig = {
  tags: new ApplicationTags({ application: { id: 'testApplication1', version: '1.0.0' } }),
  serviceEndpoints: {
    events: 'https://events.fake.com',
    streaming: '',
    polling: '',
    analyticsEventPath: '/bulk',
    diagnosticEventPath: '/diagnostic',
    includeAuthorizationHeader: true,
  },
};
const testEventData1 = { eventId: 'test-event-data-1' };
const testEventData2 = { eventId: 'test-event-data-2' };
const info: Info = {
  platformData(): PlatformData {
    return {
      os: {
        name: 'An OS',
        version: '1.0.1',
        arch: 'An Arch',
      },
      name: 'The SDK Name',
      additional: {
        nodeVersion: '42',
      },
    };
  },
  sdkData(): SdkData {
    return {
      name: 'An SDK',
      version: '2.0.2',
      userAgentBase: 'TestUserAgent',
      wrapperName: 'Rapper',
      wrapperVersion: '1.2.3',
    };
  },
};

const analyticsHeaders = (uuid: number) => ({
  authorization: 'sdk-key',
  'content-type': 'application/json',
  'user-agent': 'TestUserAgent/2.0.2',
  'x-launchDarkly-event-schema': '4',
  'x-launchdarkly-payload-id': `${uuid}`,
  'x-launchdarkly-tags': 'application-id/testApplication1 application-version/1.0.0',
  'x-launchdarkly-wrapper': 'Rapper/1.2.3',
});

const diagnosticHeaders = {
  authorization: 'sdk-key',
  'content-type': 'application/json',
  'user-agent': 'TestUserAgent/2.0.2',
  'x-launchDarkly-event-schema': undefined,
  'x-launchdarkly-payload-id': undefined,
  'x-launchdarkly-tags': 'application-id/testApplication1 application-version/1.0.0',
  'x-launchdarkly-wrapper': 'Rapper/1.2.3',
};

describe('given an event sender', () => {
  let eventSender: EventSender;
  let mockFetch: jest.Mock;
  let mockHeadersGet: jest.Mock;
  let mockRandomUuid: jest.Mock<string>;
  let uuid: number;
  const dateNowString = '2023-08-10';
  let eventSenderResult: LDEventSenderResult;

  const setupMockFetch = (responseStatusCode: number) => {
    mockFetch = jest
      .fn()
      .mockResolvedValue({ headers: { get: mockHeadersGet }, status: responseStatusCode });
    mockPlatform.requests.fetch = mockFetch;
  };

  beforeAll(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(dateNowString));
  });

  afterAll(() => {
    jest.useRealTimers();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    mockHeadersGet = jest.fn((key) => (key === 'date' ? new Date() : undefined));
    uuid = 0;
    mockRandomUuid = jest.fn(() => {
      uuid += 1;
      return `${uuid}`;
    });
    setupMockFetch(200);
    mockPlatform.crypto.randomUUID = mockRandomUuid;

    eventSender = new EventSender(
      new ClientContext('sdk-key', basicConfig, { ...mockPlatform, info }),
      {
        authorization: 'sdk-key',
        'user-agent': 'TestUserAgent/2.0.2',
        'x-launchdarkly-tags': 'application-id/testApplication1 application-version/1.0.0',
        'x-launchdarkly-wrapper': 'Rapper/1.2.3',
      },
    );

    eventSenderResult = await runWithTimers(() =>
      eventSender.sendEventData(LDEventType.AnalyticsEvents, testEventData1),
    );
  });

  it('includes the correct headers for analytics', async () => {
    const { status, serverTime, error } = eventSenderResult;

    expect(status).toEqual(LDDeliveryStatus.Succeeded);
    expect(serverTime).toEqual(Date.now());
    expect(error).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith(`${basicConfig.serviceEndpoints.events}/bulk`, {
      body: JSON.stringify(testEventData1),
      compressBodyIfPossible: true,
      headers: analyticsHeaders(uuid),
      method: 'POST',
      keepalive: true,
    });
  });

  it('includes the payload', async () => {
    const { status: status1 } = eventSenderResult;
    const { status: status2 } = await runWithTimers(() =>
      eventSender.sendEventData(LDEventType.DiagnosticEvent, testEventData2),
    );

    expect(status1).toEqual(LDDeliveryStatus.Succeeded);
    expect(status2).toEqual(LDDeliveryStatus.Succeeded);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenNthCalledWith(1, `${basicConfig.serviceEndpoints.events}/bulk`, {
      body: JSON.stringify(testEventData1),
      compressBodyIfPossible: true,
      headers: analyticsHeaders(uuid),
      method: 'POST',
      keepalive: true,
    });
    expect(mockFetch).toHaveBeenNthCalledWith(
      2,
      `${basicConfig.serviceEndpoints.events}/diagnostic`,
      {
        body: JSON.stringify(testEventData2),
        compressBodyIfPossible: true,
        headers: diagnosticHeaders,
        method: 'POST',
        keepalive: true,
      },
    );
  });

  it('sends a unique payload for analytics events', async () => {
    // send the same request again to assert unique uuids
    await runWithTimers(() =>
      eventSender.sendEventData(LDEventType.AnalyticsEvents, testEventData1),
    );

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenNthCalledWith(
      1,
      `${basicConfig.serviceEndpoints.events}/bulk`,
      expect.objectContaining({
        headers: analyticsHeaders(1),
      }),
    );
    expect(mockFetch).toHaveBeenNthCalledWith(
      2,
      `${basicConfig.serviceEndpoints.events}/bulk`,
      expect.objectContaining({
        headers: analyticsHeaders(2),
      }),
    );
  });

  it.each([
    [true, 64 * 1024 - 1],
    [true, 64 * 1024],
    [false, 64 * 1024 + 1],
  ])('sets keepalive to %s for a plaintext body of %i code units', async (expected, size) => {
    const event = { eventId: 'x'.repeat(size - JSON.stringify({ eventId: '' }).length) };
    expect(JSON.stringify(event).length).toBe(size);

    await runWithTimers(() => eventSender.sendEventData(LDEventType.AnalyticsEvents, event));

    expect(mockFetch.mock.calls[mockFetch.mock.calls.length - 1][1].keepalive).toBe(expected);
  });

  it('retries without keepalive', async () => {
    setupMockFetch(503);
    await runWithTimers(() =>
      eventSender.sendEventData(LDEventType.AnalyticsEvents, testEventData1),
    );

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenNthCalledWith(
      1,
      `${basicConfig.serviceEndpoints.events}/bulk`,
      expect.objectContaining({ keepalive: true }),
    );
    expect(mockFetch).toHaveBeenNthCalledWith(
      2,
      `${basicConfig.serviceEndpoints.events}/bulk`,
      expect.objectContaining({ keepalive: false }),
    );
  });

  it('retries without keepalive when the first attempt throws', async () => {
    mockFetch = jest
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue({ headers: { get: mockHeadersGet }, status: 200 });
    mockPlatform.requests.fetch = mockFetch;
    const { status } = await runWithTimers(() =>
      eventSender.sendEventData(LDEventType.AnalyticsEvents, testEventData1),
    );

    expect(status).toEqual(LDDeliveryStatus.Succeeded);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenNthCalledWith(
      2,
      `${basicConfig.serviceEndpoints.events}/bulk`,
      expect.objectContaining({ keepalive: false }),
    );
  });

  it('retries diagnostic events to the diagnostic endpoint', async () => {
    setupMockFetch(503);
    await runWithTimers(() =>
      eventSender.sendEventData(LDEventType.DiagnosticEvent, testEventData2),
    );

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenNthCalledWith(
      1,
      `${basicConfig.serviceEndpoints.events}/diagnostic`,
      expect.objectContaining({ headers: diagnosticHeaders }),
    );
    expect(mockFetch).toHaveBeenNthCalledWith(
      2,
      `${basicConfig.serviceEndpoints.events}/diagnostic`,
      expect.objectContaining({ headers: diagnosticHeaders }),
    );
  });

  it('retries a failed diagnostic post on the diagnostic URI', async () => {
    mockFetch = jest
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue({ headers: { get: mockHeadersGet }, status: 200 });
    mockPlatform.requests.fetch = mockFetch;
    const { status } = await runWithTimers(() =>
      eventSender.sendEventData(LDEventType.DiagnosticEvent, testEventData2),
    );

    expect(status).toEqual(LDDeliveryStatus.Succeeded);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenNthCalledWith(
      1,
      `${basicConfig.serviceEndpoints.events}/diagnostic`,
      expect.anything(),
    );
    expect(mockFetch).toHaveBeenNthCalledWith(
      2,
      `${basicConfig.serviceEndpoints.events}/diagnostic`,
      expect.anything(),
    );
  });

  describe.each([400, 408, 429, 503])('given recoverable errors', (responseStatusCode) => {
    beforeEach(async () => {
      setupMockFetch(responseStatusCode);
      eventSenderResult = await runWithTimers(() =>
        eventSender.sendEventData(LDEventType.AnalyticsEvents, testEventData1),
      );
    });

    it(`retries - ${responseStatusCode}`, async () => {
      const { status, error } = eventSenderResult;

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(status).toEqual(LDDeliveryStatus.Failed);
      expect(error.name).toEqual('LaunchDarklyUnexpectedResponseError');
      expect(error.message).toEqual(
        `Received error ${responseStatusCode} for event posting - giving up permanently`,
      );
    });
  });

  it('given a result for too large of a payload', async () => {
    setupMockFetch(413);
    eventSenderResult = await runWithTimers(() =>
      eventSender.sendEventData(LDEventType.AnalyticsEvents, testEventData1),
    );

    const errorMessage = `Received error 413 for event posting - giving up permanently`;

    const { status, error } = eventSenderResult;

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(status).toEqual(LDDeliveryStatus.Failed);
    expect(error.name).toEqual('LaunchDarklyUnexpectedResponseError');
    expect(error.message).toEqual(errorMessage);
  });

  describe.each([401, 403])('given unrecoverable errors', (responseStatusCode) => {
    beforeEach(async () => {
      setupMockFetch(responseStatusCode);
      eventSenderResult = await runWithTimers(() =>
        eventSender.sendEventData(LDEventType.AnalyticsEvents, testEventData1),
      );
    });

    it(`does not retry - ${responseStatusCode}`, async () => {
      const errorMessage = `Received error ${
        responseStatusCode === 401 ? '401 (invalid SDK key)' : responseStatusCode
      } for event posting - giving up permanently`;

      const { status, error } = eventSenderResult;

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(status).toEqual(LDDeliveryStatus.FailedAndMustShutDown);
      expect(error.name).toEqual('LaunchDarklyUnexpectedResponseError');
      expect(error.message).toEqual(errorMessage);
    });
  });
});

describe('given a platform with compression', () => {
  let mockFetch: jest.Mock;
  let mockHeadersGet: jest.Mock;

  beforeAll(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2023-08-10'));
  });

  afterAll(() => {
    jest.useRealTimers();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockHeadersGet = jest.fn((key) => (key === 'date' ? new Date() : undefined));
    mockFetch = jest.fn().mockResolvedValue({ headers: { get: mockHeadersGet }, status: 200 });
    mockPlatform = createBasicPlatform();
    mockPlatform.requests.fetch = mockFetch;
    mockPlatform.crypto.randomUUID = jest.fn(() => '1');
  });

  function makeSender(enableCompression = true, retryWithoutCompression = false) {
    return new EventSender(
      new ClientContext(
        'sdk-key',
        { ...basicConfig, eventCompressionV2: enableCompression, retryWithoutCompression },
        { ...mockPlatform, info },
      ),
      {
        authorization: 'sdk-key',
        'user-agent': 'TestUserAgent/2.0.2',
        'x-launchdarkly-tags': 'application-id/testApplication1 application-version/1.0.0',
        'x-launchdarkly-wrapper': 'Rapper/1.2.3',
      },
    );
  }

  it('sends the compressed body with the content-encoding header', async () => {
    const compressed = new Uint8Array([1, 2, 3]);
    const gzip = jest.fn().mockResolvedValue(compressed);
    mockPlatform.compression = { gzip };
    const sender = makeSender();

    await runWithTimers(() => sender.sendEventData(LDEventType.AnalyticsEvents, testEventData1));

    expect(gzip).toHaveBeenCalledWith(JSON.stringify(testEventData1));
    expect(mockFetch).toHaveBeenCalledWith(
      `${basicConfig.serviceEndpoints.events}/bulk`,
      expect.objectContaining({
        body: compressed,
        compressBodyIfPossible: false,
        headers: expect.objectContaining({ 'content-encoding': 'gzip' }),
      }),
    );
  });

  it('does not compress when the option is not enabled', async () => {
    const gzip = jest.fn().mockResolvedValue(new Uint8Array([1, 2, 3]));
    mockPlatform.compression = { gzip };
    const sender = makeSender(false);

    await runWithTimers(() => sender.sendEventData(LDEventType.AnalyticsEvents, testEventData1));

    expect(gzip).not.toHaveBeenCalled();
    expect(mockFetch.mock.calls[0][1].body).toBe(JSON.stringify(testEventData1));
    expect(mockFetch.mock.calls[0][1].headers).not.toHaveProperty('content-encoding');
  });

  it('sends the body uncompressed when gzip is not available', async () => {
    mockPlatform.compression = {};
    const sender = makeSender();

    await runWithTimers(() => sender.sendEventData(LDEventType.AnalyticsEvents, testEventData1));

    expect(mockFetch).toHaveBeenCalledWith(
      `${basicConfig.serviceEndpoints.events}/bulk`,
      expect.objectContaining({
        body: JSON.stringify(testEventData1),
        compressBodyIfPossible: true,
      }),
    );
    expect(mockFetch.mock.calls[0][1].headers).not.toHaveProperty('content-encoding');
  });

  it('sends the body uncompressed when compression returns undefined', async () => {
    mockPlatform.compression = { gzip: jest.fn().mockResolvedValue(undefined) };
    const sender = makeSender();

    await runWithTimers(() => sender.sendEventData(LDEventType.AnalyticsEvents, testEventData1));

    expect(mockFetch).toHaveBeenCalledWith(
      `${basicConfig.serviceEndpoints.events}/bulk`,
      expect.objectContaining({
        body: JSON.stringify(testEventData1),
        compressBodyIfPossible: true,
      }),
    );
    expect(mockFetch.mock.calls[0][1].headers).not.toHaveProperty('content-encoding');
  });

  it('sends the body uncompressed when compression rejects', async () => {
    mockPlatform.compression = { gzip: jest.fn().mockRejectedValue(new Error('no gzip')) };
    const sender = makeSender();

    await runWithTimers(() => sender.sendEventData(LDEventType.AnalyticsEvents, testEventData1));

    expect(mockFetch.mock.calls[0][1].body).toBe(JSON.stringify(testEventData1));
    expect(mockFetch.mock.calls[0][1].headers).not.toHaveProperty('content-encoding');
  });

  it('sends the body uncompressed when compression throws synchronously', async () => {
    mockPlatform.compression = {
      gzip: jest.fn(() => {
        throw new Error('no gzip');
      }),
    };
    const sender = makeSender();

    await runWithTimers(() => sender.sendEventData(LDEventType.AnalyticsEvents, testEventData1));

    expect(mockFetch.mock.calls[0][1].body).toBe(JSON.stringify(testEventData1));
    expect(mockFetch.mock.calls[0][1].headers).not.toHaveProperty('content-encoding');
  });

  it('sends a plaintext retry after a failed compressed first attempt when the runtime enforces CORS', async () => {
    mockFetch = jest
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue({ headers: { get: mockHeadersGet }, status: 200 });
    mockPlatform.requests.fetch = mockFetch;
    const compressed = new Uint8Array([1, 2, 3]);
    const gzip = jest.fn().mockResolvedValue(compressed);
    mockPlatform.compression = { gzip };
    const sender = makeSender(true, true);

    const { status } = await runWithTimers(() =>
      sender.sendEventData(LDEventType.AnalyticsEvents, testEventData1),
    );

    expect(status).toEqual(LDDeliveryStatus.Succeeded);
    expect(gzip).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0][1].body).toBe(compressed);
    expect(mockFetch.mock.calls[0][1].headers['content-encoding']).toBe('gzip');
    expect(mockFetch.mock.calls[1][1].body).toBe(JSON.stringify(testEventData1));
    expect(mockFetch.mock.calls[1][1].headers).not.toHaveProperty('content-encoding');
    expect(mockFetch.mock.calls[1][1].headers['x-launchdarkly-payload-id']).toBe(
      mockFetch.mock.calls[0][1].headers['x-launchdarkly-payload-id'],
    );
  });

  it('sends a compressed retry when the runtime does not enforce CORS', async () => {
    mockFetch = jest
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue({ headers: { get: mockHeadersGet }, status: 200 });
    mockPlatform.requests.fetch = mockFetch;
    const compressed = new Uint8Array([1, 2, 3]);
    const gzip = jest.fn().mockResolvedValue(compressed);
    mockPlatform.compression = { gzip };
    const sender = makeSender(true, false);

    const { status } = await runWithTimers(() =>
      sender.sendEventData(LDEventType.AnalyticsEvents, testEventData1),
    );

    expect(status).toEqual(LDDeliveryStatus.Succeeded);
    expect(gzip).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[1][1].body).toBe(compressed);
    expect(mockFetch.mock.calls[1][1].headers['content-encoding']).toBe('gzip');
  });

  it('sends a compressed retry after a recoverable HTTP response', async () => {
    mockFetch = jest
      .fn()
      .mockResolvedValueOnce({ headers: { get: mockHeadersGet }, status: 503 })
      .mockResolvedValue({ headers: { get: mockHeadersGet }, status: 200 });
    mockPlatform.requests.fetch = mockFetch;
    const compressed = new Uint8Array([1, 2, 3]);
    const gzip = jest.fn().mockResolvedValue(compressed);
    mockPlatform.compression = { gzip };
    const sender = makeSender(true, true);

    const { status } = await runWithTimers(() =>
      sender.sendEventData(LDEventType.AnalyticsEvents, testEventData1),
    );

    expect(status).toEqual(LDDeliveryStatus.Succeeded);
    expect(gzip).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[1][1].body).toBe(compressed);
    expect(mockFetch.mock.calls[1][1].headers['content-encoding']).toBe('gzip');
  });

  it.each([
    [true, 64 * 1024 - 1],
    [true, 64 * 1024],
    [false, 64 * 1024 + 1],
  ])('sets keepalive to %s for a compressed body of %i bytes', async (expected, size) => {
    mockPlatform.compression = { gzip: jest.fn().mockResolvedValue(new Uint8Array(size)) };
    const sender = makeSender();

    await runWithTimers(() => sender.sendEventData(LDEventType.AnalyticsEvents, testEventData1));

    expect(mockFetch.mock.calls[0][1].keepalive).toBe(expected);
  });
});
