import {
  DataSourceErrorKind,
  defaultHeaders,
  Info,
  internal,
  LDFlagDeliveryFallbackError,
  LDLogger,
  LDStreamingError,
  ServiceEndpoints,
  subsystem,
} from '@launchdarkly/js-sdk-common';

import StreamingProcessorFDv2 from '../../src/data_sources/StreamingProcessorFDv2';
import { createBasicPlatform } from '../createBasicPlatform';

let logger: LDLogger;

const serviceEndpoints = {
  events: '',
  polling: '',
  streaming: 'https://mockstream.ld.com',
  diagnosticEventPath: '/diagnostic',
  analyticsEventPath: '/bulk',
  includeAuthorizationHeader: true,
};

function getBasicConfiguration(inLogger: LDLogger) {
  return {
    sdkKey: 'testSdkKey',
    serviceEndpoints,
    logger: inLogger,
  };
}

const dateNowString = '2023-08-10';
const sdkKey = 'my-sdk-key';
const openHeaders = {
  'x-ld-envid': 'envKey',
};
const events = {
  'server-intent': {
    data: '{"payloads": [{"intentCode": "xfer-full", "id": "mockId"}]}',
  },
  'put-object': {
    data: '{"kind": "flag", "key": "flagA", "version": 123, "object": {"objectFieldA": "objectValueA"}}',
  },
  'payload-transferred': {
    data: '{"state": "mockState", "version": 1}',
  },
};

let basicPlatform: any;

beforeEach(() => {
  basicPlatform = createBasicPlatform();
  logger = {
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  };
});

type MockListener = (event?: { data?: any }) => void;

const createMockEventSource = (streamUri: string = '', options: any = {}) => {
  // Live registry of the addEventListener registrations. The on* slots are independent of it:
  // assigning a slot never adds to or removes from the registry. Existing tests key off
  // `addEventListener.mock.calls` by position to find the PayloadStreamReader's registrations.
  const registry = new Map<string, MockListener[]>();

  const addEventListener = jest.fn((type: string, listener: any) => {
    const current = registry.get(type) ?? [];
    current.push(listener);
    registry.set(type, current);
  });

  let assignedOnOpen: any;
  let assignedOnClose: any;
  let assignedOnError: any;
  let assignedOnRetrying: any;
  let closed = false;

  // Returns the slot that a dispatch of `type` invokes. There is no entry for 'closed':
  // onclose runs only from close(), never as part of a 'closed' dispatch.
  const slotFor = (type: string): any => {
    switch (type) {
      case 'open':
        return assignedOnOpen;
      case 'error':
        return assignedOnError;
      case 'retrying':
        return assignedOnRetrying;
      default:
        return undefined;
    }
  };

  return {
    streamUri,
    options,
    addEventListener,
    // close() invokes the onclose slot once, then dispatches 'closed' to the registered
    // listeners, and does nothing on a later call.
    close: jest.fn(() => {
      if (closed) {
        return;
      }
      closed = true;
      try {
        assignedOnClose?.();
      } finally {
        registry
          .get('closed')
          ?.slice()
          .forEach((listener) => listener());
      }
    }),
    listenersFor(type: string): MockListener[] {
      return registry.get(type) ?? [];
    },
    dispatch(type: string, event?: { data?: any }) {
      // The matching on* slot runs first, then the addEventListener listeners.
      slotFor(type)?.(event);
      registry
        .get(type)
        ?.slice()
        .forEach((listener) => listener(event));
    },
    get onopen(): any {
      return assignedOnOpen;
    },
    set onopen(listener: any) {
      assignedOnOpen = listener;
    },
    get onclose(): any {
      return assignedOnClose;
    },
    set onclose(listener: any) {
      assignedOnClose = listener;
    },
    get onerror(): any {
      return assignedOnError;
    },
    set onerror(listener: any) {
      assignedOnError = listener;
    },
    get onretrying(): any {
      return assignedOnRetrying;
    },
    set onretrying(listener: any) {
      assignedOnRetrying = listener;
    },
  };
};

describe('given a stream processor with mock event source', () => {
  let info: Info;
  let streamingProcessor: StreamingProcessorFDv2;
  let diagnosticsManager: internal.DiagnosticsManager;
  let mockEventSource: any;
  let mockDataCallback: jest.Mock;
  let mockStatusCallback: jest.Mock;
  let simulateOpen: () => void;
  let simulateEvents: (e?: any) => void;
  let simulateError: (e: { status: number; message: string }) => boolean;

  beforeAll(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(dateNowString));
  });

  afterAll(() => {
    jest.useRealTimers();
  });

  beforeEach(() => {
    info = basicPlatform.info;

    basicPlatform.requests = {
      createEventSource: jest.fn((streamUri: string, options: any) => {
        mockEventSource = createMockEventSource(streamUri, options);
        return mockEventSource;
      }),
    } as any;
    simulateOpen = () => {
      mockEventSource.onopen({
        headers: openHeaders,
      });
    };
    simulateEvents = (e: any = events) => {
      // positions in these call arrays match order of handler attachment in payloadStreamReader
      mockEventSource.addEventListener.mock.calls[0][1](e['server-intent']); // server intent listener
      mockEventSource.addEventListener.mock.calls[1][1](e['put-object']); // put listener
      mockEventSource.addEventListener.mock.calls[3][1](e['payload-transferred']); // payload transferred listener
    };
    simulateError = (e: { status: number; message: string }): boolean =>
      mockEventSource.options.errorFilter(e);

    diagnosticsManager = new internal.DiagnosticsManager(sdkKey, basicPlatform, {});
    streamingProcessor = new StreamingProcessorFDv2(
      {
        basicConfiguration: getBasicConfiguration(logger),
        platform: basicPlatform,
      },
      '/all',
      [],
      {
        authorization: 'my-sdk-key',
        'user-agent': 'TestUserAgent/2.0.2',
        'x-launchdarkly-wrapper': 'Rapper/1.2.3',
      },
      diagnosticsManager,
    );

    jest.spyOn(streamingProcessor, 'stop');

    mockDataCallback = jest.fn();
    mockStatusCallback = jest.fn();
    streamingProcessor.start(mockDataCallback, mockStatusCallback);
  });

  afterEach(() => {
    streamingProcessor.close();
    jest.resetAllMocks();
  });

  it('uses expected uri and eventSource init args', () => {
    expect(basicPlatform.requests.createEventSource).toBeCalledWith(
      `${serviceEndpoints.streaming}/all`,
      {
        errorFilter: expect.any(Function),
        headers: defaultHeaders(sdkKey, info, undefined),
        initialRetryDelayMillis: 1000,
        readTimeoutMillis: 300000,
        retryResetIntervalMillis: 60000,
        urlBuilder: expect.any(Function),
      },
    );
  });

  it('does not report a selectorless full payload as a basis', () => {
    simulateEvents({
      ...events,
      'server-intent': { data: '{"payloads":[{"id":"","target":0,"intentCode":"xfer-full"}]}' },
      'payload-transferred': { data: '{"state":"","version":0}' },
    });
    expect(mockDataCallback).toHaveBeenCalledWith(
      false,
      expect.objectContaining({
        payload: expect.objectContaining({ type: 'full', state: '' }),
      }),
    );
  });

  it('uses selector when provided', () => {
    streamingProcessor = new StreamingProcessorFDv2(
      {
        basicConfiguration: getBasicConfiguration(logger),
        platform: basicPlatform,
      },
      '/all',
      [],
      {
        authorization: 'my-sdk-key',
        'user-agent': 'TestUserAgent/2.0.2',
        'x-launchdarkly-wrapper': 'Rapper/1.2.3',
      },
      diagnosticsManager,
      22,
    );
    streamingProcessor.start(jest.fn(), jest.fn(), () => 'mockSelector');

    expect(basicPlatform.requests.createEventSource).toHaveBeenLastCalledWith(
      `${serviceEndpoints.streaming}/all?basis=mockSelector`,
      expect.anything(),
    );
  });

  it('uses the latest selector as the basis when the stream reconnects', () => {
    let selector: string | undefined = 'initial';
    streamingProcessor = new StreamingProcessorFDv2(
      {
        basicConfiguration: getBasicConfiguration(logger),
        platform: basicPlatform,
      },
      '/all',
      [],
      {
        authorization: 'my-sdk-key',
        'user-agent': 'TestUserAgent/2.0.2',
        'x-launchdarkly-wrapper': 'Rapper/1.2.3',
      },
      diagnosticsManager,
    );
    streamingProcessor.start(jest.fn(), jest.fn(), () => selector);

    // The store gets a new selector while the stream is open.
    selector = 'after-update';

    // The URL for the next connection carries the new selector.
    expect(mockEventSource.options.urlBuilder()).toEqual(
      `${serviceEndpoints.streaming}/all?basis=after-update`,
    );
  });

  it('sets streamInitialReconnectDelay correctly', () => {
    streamingProcessor = new StreamingProcessorFDv2(
      {
        basicConfiguration: getBasicConfiguration(logger),
        platform: basicPlatform,
      },
      '/all',
      [],
      {
        authorization: 'my-sdk-key',
        'user-agent': 'TestUserAgent/2.0.2',
        'x-launchdarkly-wrapper': 'Rapper/1.2.3',
      },
      diagnosticsManager,
      22,
    );
    streamingProcessor.start(jest.fn(), jest.fn());

    expect(basicPlatform.requests.createEventSource).toHaveBeenLastCalledWith(
      `${serviceEndpoints.streaming}/all`,
      {
        errorFilter: expect.any(Function),
        headers: defaultHeaders(sdkKey, info, undefined),
        initialRetryDelayMillis: 22000,
        readTimeoutMillis: 300000,
        retryResetIntervalMillis: 60000,
        urlBuilder: expect.any(Function),
      },
    );
  });

  it('prefers a per-source serviceEndpoints override over the clientContext streaming endpoint', () => {
    const override = new ServiceEndpoints('https://override.stream.com', '');
    const processor = new StreamingProcessorFDv2(
      {
        basicConfiguration: getBasicConfiguration(logger),
        platform: basicPlatform,
      },
      '/all',
      [],
      {
        authorization: 'my-sdk-key',
        'user-agent': 'TestUserAgent/2.0.2',
        'x-launchdarkly-wrapper': 'Rapper/1.2.3',
      },
      diagnosticsManager,
      1,
      override,
    );
    processor.start(jest.fn(), jest.fn());

    expect(basicPlatform.requests.createEventSource).toHaveBeenLastCalledWith(
      'https://override.stream.com/all',
      expect.anything(),
    );
    processor.close();
  });

  it('adds listeners', () => {
    expect(mockEventSource.addEventListener).toHaveBeenNthCalledWith(
      1,
      'server-intent',
      expect.any(Function),
    );
    expect(mockEventSource.addEventListener).toHaveBeenNthCalledWith(
      2,
      'put-object',
      expect.any(Function),
    );
    expect(mockEventSource.addEventListener).toHaveBeenNthCalledWith(
      3,
      'delete-object',
      expect.any(Function),
    );
    expect(mockEventSource.addEventListener).toHaveBeenNthCalledWith(
      4,
      'payload-transferred',
      expect.any(Function),
    );
    expect(mockEventSource.addEventListener).toHaveBeenNthCalledWith(
      5,
      'goodbye',
      expect.any(Function),
    );
    expect(mockEventSource.addEventListener).toHaveBeenNthCalledWith(
      6,
      'error',
      expect.any(Function),
    );
  });

  it('executes payload listener', () => {
    simulateOpen();
    simulateEvents();
    expect(mockDataCallback).toHaveBeenNthCalledWith(1, true, {
      initMetadata: {
        environmentId: 'envKey',
      },
      payload: {
        type: 'full',
        state: `mockState`,
        updates: [
          {
            kind: `flag`,
            key: `flagA`,
            version: 123,
            object: { objectFieldA: 'objectValueA' },
          },
        ],
        version: 1,
      },
    });
  });

  // When the connection-open response carries `x-ld-fd-fallback`, the next payload and
  // the directive must arrive atomically on the same dataCallback so the composite can
  // swap to FDv1 without losing either.
  it('attaches fallback marker to data callback when fallback header rides along on open', () => {
    mockEventSource.onopen({
      headers: { ...openHeaders, 'x-ld-fd-fallback': 'true' },
    });
    simulateEvents();

    // A single dataCallback invocation carries both the payload and the fallback marker.
    expect(mockDataCallback).toHaveBeenCalledTimes(1);
    expect(mockDataCallback).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        fallbackToFDv1: true,
        payload: expect.objectContaining({ type: 'full' }),
      }),
    );

    // No LDFlagDeliveryFallbackError on the status callback path -- the composite would
    // have disabled its handler before we got there.
    mockStatusCallback.mock.calls.forEach((call: any[]) => {
      expect(call[1]).not.toBeInstanceOf(LDFlagDeliveryFallbackError);
    });

    // The processor must close the underlying stream so it doesn't keep consuming FDv2.
    expect(mockEventSource.close).toBeCalled();
  });

  it('passes error to callback if json data is malformed', async () => {
    simulateEvents({
      'server-intent': {
        data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
      },
    });

    expect(mockStatusCallback).toHaveBeenNthCalledWith(
      2,
      subsystem.DataSourceState.Interrupted,
      new LDStreamingError(DataSourceErrorKind.InvalidData, 'Malformed data in EventStream.'),
    );
  });

  // Connection opened with the directive but a subsequent event triggers a parse error
  // before any payload is emitted. The processor must engage FDv1 (LDFlagDeliveryFallbackError
  // on Closed) rather than report an ordinary LDStreamingError that the composite would
  // treat as a recoverable failure.
  it('engages FDv1 when a parse error fires while the directive is in flight', () => {
    mockEventSource.onopen({
      headers: { ...openHeaders, 'x-ld-fd-fallback': 'true' },
    });
    simulateEvents({
      'server-intent': {
        data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
      },
    });

    const lastCall = mockStatusCallback.mock.calls[mockStatusCallback.mock.calls.length - 1];
    expect(lastCall[0]).toBe(subsystem.DataSourceState.Closed);
    expect(lastCall[1]).toBeInstanceOf(LDFlagDeliveryFallbackError);
    // No LDStreamingError must be reported -- that path would let the composite treat the
    // failure as an ordinary error.
    mockStatusCallback.mock.calls.forEach((call: any[]) => {
      expect(call[1]).not.toBeInstanceOf(LDStreamingError);
    });
  });

  it('calls error handler if event.data prop is missing', async () => {
    simulateEvents({
      'server-intent': {
        notData: '{"payloads": [{"intentCode": "xfer-full", "id": "mockId"}]}',
      },
      'put-object': {
        notData:
          '{"kind": "mockKind", "key": "flagA", "version": 123, "object": {"objectFieldA": "objectValueA"}}',
      },
      'payload-transferred': {
        notData: '{"state": "mockState", "version": 1}',
      },
    });
    expect(mockDataCallback).not.toHaveBeenCalled();
    expect(mockStatusCallback).toHaveBeenNthCalledWith(
      2,
      subsystem.DataSourceState.Interrupted,
      new LDStreamingError(DataSourceErrorKind.Unknown, 'Event from EventStream missing data.'),
    );
  });

  // A server-sent FDv2 "event: error" frame reaches the reader only through its
  // addEventListener('error') registration. This test protects that registration against loss,
  // however it might arise: without it, a malformed frame would dispatch only to the onerror
  // slot and never get reported.
  it('reports a malformed server-sent error frame through the payload reader', () => {
    mockEventSource.dispatch('error', {
      data: '{"reason INTENTIONAL CORRUPTION MUWAHAHAHA',
    });

    expect(mockStatusCallback).toHaveBeenNthCalledWith(
      2,
      subsystem.DataSourceState.Interrupted,
      new LDStreamingError(DataSourceErrorKind.InvalidData, 'Malformed data in EventStream.'),
    );
  });

  // A genuine connection-level ErrorEvent (no `data`) also dispatches to type 'error', reaching
  // both the onerror slot and the payload reader's listener. Retry/close for that case is
  // already decided by `errorFilter`; the reader must not also report it as a protocol
  // violation and defensively close the stream out from under an in-progress retry.
  it('does not report a spurious error for a connection-level error event without data', () => {
    mockEventSource.dispatch('error', { status: 500, message: 'boom' });

    expect(mockStatusCallback).not.toHaveBeenCalledWith(
      subsystem.DataSourceState.Interrupted,
      new LDStreamingError(DataSourceErrorKind.Unknown, 'Event from EventStream missing data.'),
    );
    expect(streamingProcessor.stop).not.toBeCalled();
  });

  it('closes and stops', async () => {
    streamingProcessor.close();

    expect(streamingProcessor.stop).toBeCalled();
    expect(mockEventSource.close).toBeCalled();
    // @ts-ignore
    expect(streamingProcessor.eventSource).toBeUndefined();
  });

  // The composite data source, not this processor, reports the terminal status on shutdown.
  // Reporting Closed from onclose here would reach the composite as a spurious Interrupted, so
  // onclose must stay log-only, matching the two FDv1 processors.
  it('logs but does not report a new status when stop() closes the event source', () => {
    const statusCallCountBeforeStop = mockStatusCallback.mock.calls.length;

    streamingProcessor.stop();

    expect(logger.info).toBeCalledWith('Closed LaunchDarkly stream connection');
    expect(mockStatusCallback.mock.calls.length).toEqual(statusCallCountBeforeStop);
  });

  it('creates a stream init event', async () => {
    const startTime = Date.now();
    simulateEvents();

    const diagnosticEvent = diagnosticsManager.createStatsEventAndReset(0, 0, 0);
    expect(diagnosticEvent.streamInits.length).toEqual(1);
    const si = diagnosticEvent.streamInits[0];
    expect(si.timestamp).toEqual(startTime);
    expect(si.failed).toBeFalsy();
    expect(si.durationMillis).toBeGreaterThanOrEqual(0);
  });

  it('returns a stream payload through the pull synchronizer', async () => {
    streamingProcessor.close();
    streamingProcessor = new StreamingProcessorFDv2(
      {
        basicConfiguration: getBasicConfiguration(logger),
        platform: basicPlatform,
      },
      '/all',
      [],
      { authorization: 'my-sdk-key' },
      diagnosticsManager,
    );
    const pending = streamingProcessor.next();
    simulateOpen();
    simulateEvents();

    const result = await pending;

    expect(result).toMatchObject({
      type: 'changeSet',
      payload: { type: 'full', state: 'mockState' },
    });
  });

  it('restarts a pull stream after malformed event data', async () => {
    streamingProcessor.close();
    streamingProcessor = new StreamingProcessorFDv2(
      {
        basicConfiguration: getBasicConfiguration(logger),
        platform: basicPlatform,
      },
      '/all',
      [],
      { authorization: 'my-sdk-key' },
      diagnosticsManager,
    );
    const pending = streamingProcessor.next();
    simulateEvents({
      'server-intent': { data: '{"payloads": [invalid' },
    });

    await expect(pending).resolves.toMatchObject({ state: 'interrupted', failureClass: 'normal' });
    const callsBeforeRestart = basicPlatform.requests.createEventSource.mock.calls.length;
    await jest.advanceTimersByTimeAsync(1000);

    expect(basicPlatform.requests.createEventSource).toHaveBeenCalledTimes(callsBeforeRestart + 1);
  });

  it('injects source-owned retry timing in pull mode', async () => {
    streamingProcessor.close();
    streamingProcessor = new StreamingProcessorFDv2(
      {
        basicConfiguration: getBasicConfiguration(logger),
        platform: basicPlatform,
      },
      '/all',
      [],
      { authorization: 'my-sdk-key' },
      diagnosticsManager,
    );
    const pending = streamingProcessor.next();

    expect(mockEventSource.options.retryDelayStrategy).toBeDefined();
    simulateError({ status: 500, message: 'retry' });
    await expect(pending).resolves.toMatchObject({ state: 'interrupted', failureClass: 'normal' });
    const delay = mockEventSource.options.retryDelayStrategy.nextRetryDelay(0);
    expect(delay).toBeGreaterThan(500);
    expect(delay).toBeLessThanOrEqual(1000);
  });

  it('returns the server TTL with a streaming payload directive', async () => {
    streamingProcessor.close();
    streamingProcessor = new StreamingProcessorFDv2(
      {
        basicConfiguration: getBasicConfiguration(logger),
        platform: basicPlatform,
      },
      '/all',
      [],
      { authorization: 'my-sdk-key' },
      diagnosticsManager,
    );
    const pending = streamingProcessor.next();
    mockEventSource.onopen({
      headers: {
        ...openHeaders,
        'x-ld-fd-fallback': 'true',
        'x-ld-fd-fallback-ttl': '60',
      },
    });
    simulateEvents();

    await expect(pending).resolves.toMatchObject({
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 60000,
    });
  });

  it('turns a goodbye fallback directive into a result with its TTL', async () => {
    streamingProcessor.close();
    streamingProcessor = new StreamingProcessorFDv2(
      {
        basicConfiguration: getBasicConfiguration(logger),
        platform: basicPlatform,
      },
      '/all',
      [],
      { authorization: 'my-sdk-key' },
      diagnosticsManager,
    );
    const pending = streamingProcessor.next();
    // The processor's goodbye listener is registered after the payload reader's own
    // goodbye listener, so select the last registration.
    const goodbyeListener = mockEventSource.addEventListener.mock.calls
      .filter(([name]: [string]) => name === 'goodbye')
      .pop()[1];
    goodbyeListener({
      data: JSON.stringify({ reason: 'use FDv1', protocolFallbackTTL: 30 }),
    });

    await expect(pending).resolves.toMatchObject({
      state: 'interrupted',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 30000,
    });
  });

  describe.each([400, 408, 429, 500, 503])('given recoverable http errors', (status) => {
    it(`continues retrying after error: ${status}`, () => {
      const startTime = Date.now();
      const testError = { status, message: 'retry. recoverable.' };
      const willRetry = simulateError(testError);

      expect(willRetry).toBeTruthy();
      expect(mockStatusCallback).toHaveBeenNthCalledWith(1, subsystem.DataSourceState.Initializing);
      expect(mockStatusCallback).toHaveBeenNthCalledWith(2, subsystem.DataSourceState.Interrupted);
      expect(logger.warn).toBeCalledWith(
        expect.stringMatching(new RegExp(`${status}.*will retry`)),
      );

      const diagnosticEvent = diagnosticsManager.createStatsEventAndReset(0, 0, 0);
      expect(diagnosticEvent.streamInits.length).toEqual(1);
      const si = diagnosticEvent.streamInits[0];
      expect(si.timestamp).toEqual(startTime);
      expect(si.failed).toBeTruthy();
      expect(si.durationMillis).toBeGreaterThanOrEqual(0);
    });
  });

  describe.each([401, 403])('given irrecoverable http errors', (status) => {
    it(`stops retrying after error: ${status}`, () => {
      const startTime = Date.now();
      const testError = { status, message: 'stopping. irrecoverable.' };
      const willRetry = simulateError(testError);

      expect(willRetry).toBeFalsy();
      expect(mockStatusCallback).toHaveBeenNthCalledWith(
        2,
        subsystem.DataSourceState.Closed,
        new LDStreamingError(
          DataSourceErrorKind.Unknown,
          testError.message,
          testError.status,
          true,
        ),
      );
      expect(logger.error).toBeCalledWith(
        expect.stringMatching(new RegExp(`${status}.*permanently`)),
      );

      const diagnosticEvent = diagnosticsManager.createStatsEventAndReset(0, 0, 0);
      expect(diagnosticEvent.streamInits.length).toEqual(1);
      const si = diagnosticEvent.streamInits[0];
      expect(si.timestamp).toEqual(startTime);
      expect(si.failed).toBeTruthy();
      expect(si.durationMillis).toBeGreaterThanOrEqual(0);
    });
  });
});
