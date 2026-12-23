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
  let simulateError: (e: {
    status: number;
    message: string;
    headers?: Record<string, string>;
  }) => boolean;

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
    simulateError = (e: {
      status: number;
      message: string;
      headers?: Record<string, string>;
    }): boolean => mockEventSource.options.errorFilter(e);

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
        readTimeoutMillis: 300000,
        retryDelayStrategy: expect.objectContaining({
          nextRetryDelay: expect.any(Function),
          setGoodSince: expect.any(Function),
          setBaseDelay: expect.any(Function),
        }),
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

  function firstRetryDelayAfterFailure(): number {
    const calls = (basicPlatform.requests.createEventSource as jest.Mock).mock.calls;
    const options = calls[calls.length - 1][1];
    options.errorFilter({ status: 503, message: 'unavailable' });
    return options.retryDelayStrategy.nextRetryDelay(0);
  }

  function useOrchestratorProcessor(): void {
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
  }

  it('sets streamInitialReconnectDelay correctly', () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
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
          readTimeoutMillis: 300000,
          retryDelayStrategy: expect.objectContaining({
            nextRetryDelay: expect.any(Function),
            setGoodSince: expect.any(Function),
            setBaseDelay: expect.any(Function),
          }),
          urlBuilder: expect.any(Function),
        },
      );
      expect(firstRetryDelayAfterFailure()).toBe(22000);
    } finally {
      random.mockRestore();
    }
  });

  describe.each([0, -1, NaN])('given an invalid stream initial reconnect delay', (delay) => {
    it(`reaches the transport as the one second default: ${delay}`, () => {
      const random = jest.spyOn(Math, 'random').mockReturnValue(0);
      try {
        streamingProcessor = new StreamingProcessorFDv2(
          {
            basicConfiguration: getBasicConfiguration(logger),
            platform: basicPlatform,
          },
          '/all',
          [],
          { authorization: 'my-sdk-key' },
          diagnosticsManager,
          delay,
        );
        streamingProcessor.start(jest.fn(), jest.fn());

        expect(firstRetryDelayAfterFailure()).toBe(1000);
        expect(logger.warn).toBeCalledWith(
          expect.stringMatching(
            /streamInitialReconnectDelay must be a positive, finite number of seconds/,
          ),
        );
      } finally {
        random.mockRestore();
      }
    });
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

  it('ignores a repeated start while the source is active', () => {
    const activeStream = mockEventSource;
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    createEventSource.mockClear();
    mockStatusCallback.mockClear();

    streamingProcessor.start(mockDataCallback, mockStatusCallback);

    expect(activeStream.close).not.toHaveBeenCalled();
    expect(createEventSource).not.toHaveBeenCalled();
    expect(mockStatusCallback).not.toHaveBeenCalled();
  });

  it('ignores a start called from a status callback during a parse error', () => {
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    createEventSource.mockClear();
    mockStatusCallback.mockImplementation((state: subsystem.DataSourceState) => {
      if (state === subsystem.DataSourceState.Interrupted) {
        streamingProcessor.start(mockDataCallback, mockStatusCallback);
      }
    });

    mockEventSource.addEventListener.mock.calls[0][1]({
      data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
    });

    expect(createEventSource).not.toHaveBeenCalled();
    expect(mockEventSource.close).toHaveBeenCalled();
  });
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
      new LDStreamingError(DataSourceErrorKind.InvalidData, 'Event from EventStream missing data.'),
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
      new LDStreamingError(DataSourceErrorKind.InvalidData, 'Event from EventStream missing data.'),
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

  it('returns a stream payload through the orchestrator synchronizer', async () => {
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

  it('does not report a basis-less delta as healthy', async () => {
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
    simulateEvents({
      'server-intent': {
        data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-changes"}]}',
      },
      'put-object': {
        data: '{"kind":"flag","key":"flagA","version":1,"object":{"key":"flagA","version":1}}',
      },
      'payload-transferred': { data: '{"state":"mockState","version":1}' },
    });

    await expect(pending).resolves.toMatchObject({
      state: 'interrupted',
      failureClass: 'normal',
      errorInfo: expect.objectContaining({
        message: 'Received a delta or up-to-date response without a basis.',
      }),
    });

    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    const before = createEventSource.mock.calls.length;
    jest.advanceTimersByTime(1100);
    expect(createEventSource.mock.calls.length).toBe(before + 1);

    // The replacement stream can deliver a full basis.
    simulateOpen();
    simulateEvents();
    await expect(streamingProcessor.next()).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'full' },
    });
    await expect(streamingProcessor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: false,
    });
    streamingProcessor.close();
  });

  it('rejects a basis-less delta with a fallback directive and preserves the TTL', async () => {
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
      headers: { ...openHeaders, 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '60' },
    });
    const intent = mockEventSource.addEventListener.mock.calls[0][1];
    const transferred = mockEventSource.addEventListener.mock.calls[3][1];
    intent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-changes"}]}' });
    transferred({ data: '{"state":"basis-2","version":2}' });

    await expect(pending).resolves.toMatchObject({
      state: 'interrupted',
      errorInfo: expect.objectContaining({
        message: 'Received a delta or up-to-date response without a basis.',
      }),
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 60000,
    });
    expect(mockEventSource.close).toHaveBeenCalled();
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    const before = createEventSource.mock.calls.length;
    jest.advanceTimersByTime(2100);
    expect(createEventSource.mock.calls.length).toBe(before);
    streamingProcessor.close();
  });

  it('does not report a basis-less delta after a full payload in the same batch', async () => {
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
    const listeners = mockEventSource.addEventListener.mock.calls;
    const intent = listeners[0][1];
    const transferred = listeners[3][1];
    intent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-full"}]}' });
    transferred({ data: '{"state":"basis","version":1}' });
    intent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-changes"}]}' });
    transferred({ data: '{"state":"basis-2","version":2}' });

    await expect(pending).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'full', state: 'basis' },
    });
    await expect(streamingProcessor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: false,
    });
    await expect(streamingProcessor.next()).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'partial', state: 'basis-2' },
    });
    // The partial payload is not treated as missing a basis, so the stream
    // stays open and reports no interruption.
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    const before = createEventSource.mock.calls.length;
    jest.advanceTimersByTime(1100);
    expect(createEventSource.mock.calls.length).toBe(before);
    const marker = Symbol('no-result');
    const outcome = await Promise.race([streamingProcessor.next(), Promise.resolve(marker)]);
    expect(outcome).toBe(marker);
    streamingProcessor.close();
  });

  it('clears the basis when a selector-less full payload arrives', async () => {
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
    const listeners = mockEventSource.addEventListener.mock.calls;
    const intent = listeners[0][1];
    const transferred = listeners[3][1];
    intent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-full"}]}' });
    transferred({ data: '{"state":"basis","version":1}' });
    intent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-full"}]}' });
    transferred({ data: '{"state":"","version":2}' });
    intent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-changes"}]}' });
    transferred({ data: '{"state":"basis-3","version":3}' });

    await expect(pending).resolves.toMatchObject({ type: 'changeSet' });
    await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'valid' });
    await expect(streamingProcessor.next()).resolves.toMatchObject({ type: 'changeSet' });
    await expect(streamingProcessor.next()).resolves.toMatchObject({
      state: 'interrupted',
      errorInfo: expect.objectContaining({
        message: 'Received a delta or up-to-date response without a basis.',
      }),
    });
    streamingProcessor.close();
  });

  it('advances the request basis after an accepted delta', async () => {
    let selector: string | undefined;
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
      undefined,
      undefined,
      () => selector,
    );
    const pending = streamingProcessor.next();
    simulateOpen();
    const intent = mockEventSource.addEventListener.mock.calls[0][1];
    const transferred = mockEventSource.addEventListener.mock.calls[3][1];
    intent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-full"}]}' });
    transferred({ data: '{"state":"basis-1","version":1}' });
    await expect(pending).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'full', state: 'basis-1' },
    });
    selector = 'basis-1';
    await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'valid' });

    intent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-changes"}]}' });
    transferred({ data: '{"state":"basis-2","version":2}' });
    await expect(streamingProcessor.next()).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'partial', state: 'basis-2' },
    });
    selector = 'basis-2';

    intent({ data: '{"payloads": [{"intent CORRUPT' });
    await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'interrupted' });
    jest.advanceTimersByTime(1100);
    expect((mockEventSource as any).streamUri).toContain('basis=basis-2');
    streamingProcessor.close();
  });

  it('advances the request basis after a delta accepted against an external basis', async () => {
    let selector: string | undefined = 'basis-1';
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
      undefined,
      undefined,
      () => selector,
    );
    const pending = streamingProcessor.next();
    simulateOpen();
    expect((mockEventSource as any).streamUri).toContain('basis=basis-1');
    const intent = mockEventSource.addEventListener.mock.calls[0][1];
    const transferred = mockEventSource.addEventListener.mock.calls[3][1];
    intent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-changes"}]}' });
    transferred({ data: '{"state":"basis-2","version":2}' });
    await expect(pending).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'partial', state: 'basis-2' },
    });
    selector = 'basis-2';
    await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'valid' });

    intent({ data: '{"payloads": [{"intent CORRUPT' });
    await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'interrupted' });
    jest.advanceTimersByTime(1100);
    expect((mockEventSource as any).streamUri).toContain('basis=basis-2');
    streamingProcessor.close();
  });

  it('clears the basis across a reconnect after a selector-less full payload', async () => {
    let selector: string | undefined = 'stale-basis';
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
      undefined,
      undefined,
      () => selector,
    );
    const first = streamingProcessor.next();
    simulateOpen();
    const intent = mockEventSource.addEventListener.mock.calls[0][1];
    const transferred = mockEventSource.addEventListener.mock.calls[3][1];
    intent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-full"}]}' });
    transferred({ data: '{"state":"","version":1}' });
    await expect(first).resolves.toMatchObject({ type: 'changeSet' });
    selector = undefined;
    await expect(streamingProcessor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: false,
    });

    intent({ data: '{"payloads": [{"intent CORRUPT' });
    await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'interrupted' });
    jest.advanceTimersByTime(1100);
    expect((mockEventSource as any).streamUri).not.toContain('basis=');

    simulateOpen();
    const nextIntent = mockEventSource.addEventListener.mock.calls[0][1];
    const nextTransferred = mockEventSource.addEventListener.mock.calls[3][1];
    nextIntent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-changes"}]}' });
    nextTransferred({ data: '{"state":"basis-2","version":2}' });

    await expect(streamingProcessor.next()).resolves.toMatchObject({
      state: 'interrupted',
      errorInfo: expect.objectContaining({
        message: 'Received a delta or up-to-date response without a basis.',
      }),
    });
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    const before = createEventSource.mock.calls.length;
    jest.advanceTimersByTime(2100);
    expect(createEventSource.mock.calls.length).toBe(before + 1);
    streamingProcessor.close();
  });

  it('reports a goodbye event as a goodbye result', async () => {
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
    mockEventSource.dispatch('goodbye', { data: '{"reason":"migrate"}' });

    await expect(pending).resolves.toMatchObject({
      type: 'status',
      state: 'goodbye',
      reason: 'migrate',
    });
    streamingProcessor.close();
  });

  it('does not report a retry reset for a stream with no payload', async () => {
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
    jest.advanceTimersByTime(60000);

    const marker = Symbol('no-result');
    const outcome = await Promise.race([pending, Promise.resolve(marker)]);
    expect(outcome).toBe(marker);
    streamingProcessor.close();
  });

  it('reconnects after a streaming parse error instead of shutting down', async () => {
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
    const first = streamingProcessor.next();
    // Trigger exactly one parse error on this stream.
    mockEventSource.addEventListener.mock.calls[0][1]({
      data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
    });

    await expect(first).resolves.toMatchObject({ state: 'interrupted' });

    const firstEventSource = mockEventSource;
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    const callsBefore = createEventSource.mock.calls.length;

    // A parse failure is a normal failure. The source retries itself with a
    // fresh stream after the configured reconnect delay.
    jest.advanceTimersByTime(1100);
    expect(createEventSource.mock.calls.length).toBe(callsBefore + 1);
    expect(mockEventSource).not.toBe(firstEventSource);
    streamingProcessor.close();
  });

  it('cancels a pending reconnect when the processor is started directly', async () => {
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
    const first = streamingProcessor.next();
    mockEventSource.addEventListener.mock.calls[0][1]({
      data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
    });
    await expect(first).resolves.toMatchObject({ state: 'interrupted' });

    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    const callsBefore = createEventSource.mock.calls.length;

    streamingProcessor.start(mockDataCallback, mockStatusCallback);
    const manualEventSource = mockEventSource;
    expect(createEventSource.mock.calls.length).toBe(callsBefore + 1);

    // The stale reconnect timer must not open a third stream over the manual one.
    jest.advanceTimersByTime(1100);
    expect(createEventSource.mock.calls.length).toBe(callsBefore + 1);
    expect(mockEventSource).toBe(manualEventSource);
    streamingProcessor.close();
  });

  it('starts with fresh retry state when started outside the reconnect wait', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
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
      const first = streamingProcessor.next();
      mockEventSource.addEventListener.mock.calls[0][1]({
        data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
      });
      await expect(first).resolves.toMatchObject({ state: 'interrupted' });

      // A direct start cancels the pending reconnect and begins with fresh retry state.
      streamingProcessor.start(mockDataCallback, mockStatusCallback);
      const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
      const before = createEventSource.mock.calls.length;
      mockEventSource.addEventListener.mock.calls[0][1]({
        data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
      });

      // The first failure after the new start waits the initial delay, not a doubled one.
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 1);
      streamingProcessor.close();
    } finally {
      random.mockRestore();
    }
  });

  it('schedules only one reconnect for re-entrant parse errors', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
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
      const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
      const before = createEventSource.mock.calls.length;
      const corrupt = () => {
        mockEventSource.addEventListener.mock.calls[0][1]({
          data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
        });
      };

      // A transport can dispatch another complete event after the first close.
      corrupt();
      corrupt();
      await expect(pending).resolves.toMatchObject({ state: 'interrupted' });

      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 1);
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 1);
      streamingProcessor.close();
    } finally {
      random.mockRestore();
    }
  });

  it('reports a terminal result when a reconnect fails to start', async () => {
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
    const first = streamingProcessor.next();
    mockEventSource.addEventListener.mock.calls[0][1]({
      data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
    });
    await expect(first).resolves.toMatchObject({ state: 'interrupted' });

    (basicPlatform.requests.createEventSource as jest.Mock).mockImplementationOnce(() => {
      throw new Error('reconnect boom');
    });

    const second = streamingProcessor.next();
    // The failed restart must not escape the timer.
    expect(() => jest.advanceTimersByTime(1100)).not.toThrow();
    await expect(second).resolves.toMatchObject({
      state: 'shutdown',
      // A restart failure is unexpected, matching the same failure on first start.
      failureClass: 'unexpected',
    });
    streamingProcessor.close();
  });

  it('reports a terminal result when restart fails with a hostile message', async () => {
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
    const first = streamingProcessor.next();
    mockEventSource.addEventListener.mock.calls[0][1]({
      data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
    });
    await expect(first).resolves.toMatchObject({ state: 'interrupted' });

    (basicPlatform.requests.createEventSource as jest.Mock).mockImplementationOnce(() => {
      const error = new Error('placeholder');
      Object.defineProperty(error, 'message', {
        get: () => ({
          toString: () => {
            throw new Error('hostile message');
          },
        }),
      });
      throw error;
    });

    const second = streamingProcessor.next();
    expect(() => jest.advanceTimersByTime(1100)).not.toThrow();
    await expect(second).resolves.toMatchObject({
      state: 'shutdown',
      errorInfo: expect.objectContaining({
        message: 'Failed to restart the stream: unknown error',
      }),
    });
    streamingProcessor.close();
  });

  it('backs off exponentially across consecutive parse failures', async () => {
    // Pin the jitter so the delays are exactly the exponential base values.
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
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
      const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
      const before = createEventSource.mock.calls.length;
      const corrupt = () => {
        mockEventSource.addEventListener.mock.calls[0][1]({
          data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
        });
      };

      corrupt();
      await expect(pending).resolves.toMatchObject({ state: 'interrupted' });

      // First retry uses the configured initial delay of one second.
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 1);

      // The second consecutive failure doubles the delay.
      corrupt();
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 1);
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 2);

      // The third doubles it again.
      corrupt();
      jest.advanceTimersByTime(2000);
      expect(createEventSource.mock.calls.length).toBe(before + 2);
      jest.advanceTimersByTime(2000);
      expect(createEventSource.mock.calls.length).toBe(before + 3);

      streamingProcessor.close();
    } finally {
      random.mockRestore();
    }
  });

  it('uses the default reconnect delay when the configured delay is zero', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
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
        0,
      );
      const pending = streamingProcessor.next();
      const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
      const before = createEventSource.mock.calls.length;

      mockEventSource.addEventListener.mock.calls[0][1]({
        data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
      });
      await expect(pending).resolves.toMatchObject({ state: 'interrupted' });

      // The streaming factory substitutes its one-second default for zero.
      jest.advanceTimersByTime(999);
      expect(createEventSource.mock.calls.length).toBe(before);
      jest.advanceTimersByTime(1);
      expect(createEventSource.mock.calls.length).toBe(before + 1);
      streamingProcessor.close();
    } finally {
      random.mockRestore();
    }
  });

  it('caps a delay that overflows the conversion at the largest delay a timer can honor', () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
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
        Number.MAX_VALUE,
      );
      streamingProcessor.start(jest.fn(), jest.fn());

      simulateError({ status: 401, message: 'unauthorized' });
      const delay = mockEventSource.options.retryDelayStrategy.nextRetryDelay(0);
      expect(delay).toBeGreaterThan(2 ** 30);
      expect(delay).toBeLessThanOrEqual(2 ** 31 - 1);
      // The seconds value itself is valid, so no warning fires at construction.
      expect(logger.warn).not.toBeCalled();
      streamingProcessor.close();
    } finally {
      random.mockRestore();
    }
  });

  it('resets the parse-failure backoff from monotonic healthy time', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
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
      const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
      const before = createEventSource.mock.calls.length;
      const corrupt = () => {
        mockEventSource.addEventListener.mock.calls[0][1]({
          data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
        });
      };

      corrupt();
      await expect(pending).resolves.toMatchObject({ state: 'interrupted' });
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 1);

      // The replacement stream opens, receives a payload, and stays healthy
      // for the reset threshold.
      simulateOpen();
      simulateEvents();
      jest.advanceTimersByTime(60000);
      // A wall-clock correction does not change the healthy duration.
      jest.setSystemTime(new Date('2023-08-09'));

      corrupt();
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 2);
      streamingProcessor.close();
    } finally {
      random.mockRestore();
      jest.setSystemTime(new Date(dateNowString));
    }
  });

  it('restarts the healthy interval when the transport opens a new stream', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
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
      const first = streamingProcessor.next();
      const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
      const before = createEventSource.mock.calls.length;
      const corrupt = () => {
        mockEventSource.addEventListener.mock.calls[0][1]({
          data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
        });
      };

      corrupt();
      await expect(first).resolves.toMatchObject({ state: 'interrupted' });
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 1);

      simulateOpen();
      simulateEvents();
      await expect(streamingProcessor.next()).resolves.toMatchObject({ type: 'changeSet' });
      await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'valid' });
      jest.advanceTimersByTime(30 * 1000);

      // A transport reconnect fires onopen again on the same event source. The
      // new stream is healthy only after its first payload arrives.
      simulateOpen();
      simulateEvents();
      await expect(streamingProcessor.next()).resolves.toMatchObject({ type: 'changeSet' });
      jest.advanceTimersByTime(30 * 1000);

      corrupt();
      // The reset measures healthy time from the latest stream's first
      // payload, so the failure arrives without an intervening reset result.
      await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'interrupted' });

      // Only 30 seconds of the new stream are healthy, so the second failure
      // doubles the delay instead of resetting it.
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 1);
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 2);
      streamingProcessor.close();
    } finally {
      random.mockRestore();
    }
  });

  it('applies a due reset before restarting the healthy interval on reopen', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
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
      const first = streamingProcessor.next();
      const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
      const before = createEventSource.mock.calls.length;
      const corrupt = () => {
        mockEventSource.addEventListener.mock.calls[0][1]({
          data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
        });
      };

      corrupt();
      await expect(first).resolves.toMatchObject({ state: 'interrupted' });
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 1);

      simulateOpen();
      simulateEvents();
      jest.advanceTimersByTime(60000);
      // A transport reconnect fires onopen again after the healthy interval is due.
      simulateOpen();

      corrupt();

      // The due reset applies before the restart, so the failure waits the initial delay.
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 2);
      streamingProcessor.close();
    } finally {
      random.mockRestore();
    }
  });

  it('keeps the active stream when the orchestrator reader repeats start', async () => {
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
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    createEventSource.mockClear();
    const pending = streamingProcessor.next();
    simulateOpen();
    jest.advanceTimersByTime(30 * 1000);

    streamingProcessor.start(mockDataCallback, mockStatusCallback);
    jest.advanceTimersByTime(29 * 1000);

    expect(createEventSource).toHaveBeenCalledTimes(1);
    const marker = Symbol('pending');
    const outcome = await Promise.race([pending, Promise.resolve(marker)]);
    expect(outcome).toBe(marker);
    streamingProcessor.close();
  });

  it('reports the previous reader closed when a start follows a parse failure', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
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
      const first = streamingProcessor.next();
      mockEventSource.addEventListener.mock.calls[0][1]({
        data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
      });
      await expect(first).resolves.toMatchObject({ state: 'interrupted' });

      const pending = streamingProcessor.next();
      streamingProcessor.start(mockDataCallback, mockStatusCallback);
      await expect(pending).resolves.toMatchObject({ state: 'shutdown' });
      streamingProcessor.close();
    } finally {
      random.mockRestore();
    }
  });

  it('keeps a replacement stream open when the fallback payload callback starts it', () => {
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
    (basicPlatform.requests.createEventSource as jest.Mock).mockClear();
    let startedReplacement = false;
    const replacementStatusCallback = jest.fn();
    const dataCallback = jest.fn(() => {
      if (!startedReplacement) {
        startedReplacement = true;
        streamingProcessor.stop();
        streamingProcessor.start(mockDataCallback, replacementStatusCallback);
      }
    });
    streamingProcessor.start(dataCallback, jest.fn());
    const streamA = mockEventSource;
    streamA.onopen({ headers: { ...openHeaders, 'x-ld-fd-fallback': 'true' } });
    streamA.addEventListener.mock.calls[0][1](events['server-intent']);
    streamA.addEventListener.mock.calls[1][1](events['put-object']);
    streamA.addEventListener.mock.calls[3][1](events['payload-transferred']);

    const created = (basicPlatform.requests.createEventSource as jest.Mock).mock.results.map(
      (result: any) => result.value,
    );
    expect(created.length).toBe(2);
    expect(streamA.close).toHaveBeenCalled();
    expect(created[1].close).not.toHaveBeenCalled();
    streamingProcessor.stop();
  });

  it('ignores a stale fallback parse event from a replaced stream', () => {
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
    (basicPlatform.requests.createEventSource as jest.Mock).mockClear();
    const firstStatusCallback = jest.fn();
    const secondStatusCallback = jest.fn();
    streamingProcessor.start(mockDataCallback, firstStatusCallback);
    const streamA = mockEventSource;
    streamA.onopen({ headers: { ...openHeaders, 'x-ld-fd-fallback': 'true' } });

    streamingProcessor.stop();
    streamingProcessor.start(mockDataCallback, secondStatusCallback);
    streamA.addEventListener.mock.calls[0][1]({ data: '{bad' });

    expect(secondStatusCallback).not.toHaveBeenCalledWith(subsystem.DataSourceState.Closed);
    streamingProcessor.stop();
  });

  it('does not create a stream when a callback stops the start', () => {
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
    (basicPlatform.requests.createEventSource as jest.Mock).mockClear();
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    const statusCallback = jest.fn((state: subsystem.DataSourceState) => {
      if (state === subsystem.DataSourceState.Initializing) {
        streamingProcessor.close();
      }
    });

    streamingProcessor.start(mockDataCallback, statusCallback);

    expect(createEventSource).not.toHaveBeenCalled();
  });

  it('reports a terminal HTTP failure once when its callback starts a replacement', () => {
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
    (basicPlatform.requests.createEventSource as jest.Mock).mockClear();
    const replacementStatusCallback = jest.fn();
    const statusCallback = jest.fn((state: subsystem.DataSourceState) => {
      if (state === subsystem.DataSourceState.Closed) {
        streamingProcessor.stop();
        streamingProcessor.start(mockDataCallback, replacementStatusCallback);
      }
    });
    streamingProcessor.start(mockDataCallback, statusCallback);

    expect(simulateError({ status: 401, message: 'unauthorized' })).toBe(false);

    const closedCalls = statusCallback.mock.calls.filter(
      (call) => call[0] === subsystem.DataSourceState.Closed,
    );
    expect(closedCalls).toHaveLength(1);
    const created = (basicPlatform.requests.createEventSource as jest.Mock).mock.results.map(
      (result: any) => result.value,
    );
    expect(created.length).toBe(2);
    expect(created[1].close).not.toHaveBeenCalled();
    streamingProcessor.stop();
  });

  it('closes the stream when a terminal parse callback throws', async () => {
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
    (basicPlatform.requests.createEventSource as jest.Mock).mockClear();
    const statusCallback = jest.fn((state: subsystem.DataSourceState) => {
      if (state === subsystem.DataSourceState.Closed) {
        throw new Error('consumer failed');
      }
    });
    streamingProcessor.start(mockDataCallback, statusCallback);
    const streamA = mockEventSource;
    streamA.onopen({ headers: { ...openHeaders, 'x-ld-fd-fallback': 'true' } });

    await expect(streamA.addEventListener.mock.calls[0][1]({ data: '{bad' })).rejects.toThrow(
      'consumer failed',
    );
    expect(streamA.close).toHaveBeenCalled();
  });

  it('propagates a throwing data callback instead of reporting malformed data', async () => {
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
    (basicPlatform.requests.createEventSource as jest.Mock).mockClear();
    const statusCallback = jest.fn();
    const dataCallback = jest.fn(() => {
      throw new Error('consumer failed');
    });
    streamingProcessor.start(dataCallback, statusCallback);
    const streamA = mockEventSource;
    streamA.onopen({ headers: { ...openHeaders } });
    streamA.addEventListener.mock.calls[0][1](events['server-intent']);
    streamA.addEventListener.mock.calls[1][1](events['put-object']);

    await expect(
      streamA.addEventListener.mock.calls[3][1](events['payload-transferred']),
    ).rejects.toThrow('consumer failed');
    expect(statusCallback).not.toHaveBeenCalledWith(
      subsystem.DataSourceState.Interrupted,
      expect.anything(),
    );
  });

  it('does not report a stopped reader closed when a later start uses a different callback', () => {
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
    (basicPlatform.requests.createEventSource as jest.Mock).mockClear();
    const firstStatusCallback = jest.fn();
    streamingProcessor.start(mockDataCallback, firstStatusCallback);
    streamingProcessor.stop();
    streamingProcessor.start(mockDataCallback, jest.fn());

    expect(firstStatusCallback).not.toHaveBeenCalledWith(subsystem.DataSourceState.Closed);
    streamingProcessor.stop();
  });

  it('reports the previous reader closed when a start follows a stop during a reconnect wait', async () => {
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
    (basicPlatform.requests.createEventSource as jest.Mock).mockClear();
    const first = streamingProcessor.next();
    mockEventSource.addEventListener.mock.calls[0][1]({
      data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
    });
    await expect(first).resolves.toMatchObject({ state: 'interrupted' });

    const pending = streamingProcessor.next();
    streamingProcessor.stop();
    streamingProcessor.start(mockDataCallback, mockStatusCallback);
    await expect(pending).resolves.toMatchObject({ state: 'shutdown' });
    streamingProcessor.close();
  });

  it('reports one Closed when a terminal fallback parse callback starts a replacement', async () => {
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
    (basicPlatform.requests.createEventSource as jest.Mock).mockClear();
    const replacementStatusCallback = jest.fn();
    const statusCallback = jest.fn((state: subsystem.DataSourceState) => {
      if (state === subsystem.DataSourceState.Closed) {
        streamingProcessor.stop();
        streamingProcessor.start(mockDataCallback, replacementStatusCallback);
      }
    });
    streamingProcessor.start(mockDataCallback, statusCallback);
    const streamA = mockEventSource;
    streamA.onopen({ headers: { ...openHeaders, 'x-ld-fd-fallback': 'true' } });

    await streamA.addEventListener.mock.calls[0][1]({ data: '{bad' });

    const closedCalls = statusCallback.mock.calls.filter(
      (call) => call[0] === subsystem.DataSourceState.Closed,
    );
    expect(closedCalls).toHaveLength(1);
    const created = (basicPlatform.requests.createEventSource as jest.Mock).mock.results.map(
      (result: any) => result.value,
    );
    expect(created.length).toBe(2);
    expect(created[1].close).not.toHaveBeenCalled();
    streamingProcessor.stop();
  });

  it('stops a partially started replacement stream on a restart failure', async () => {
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
    const first = streamingProcessor.next();
    mockEventSource.addEventListener.mock.calls[0][1]({
      data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
    });
    await expect(first).resolves.toMatchObject({ state: 'interrupted' });

    let replacement: any;
    (basicPlatform.requests.createEventSource as jest.Mock).mockImplementationOnce(
      (uri: string, options: any) => {
        replacement = createMockEventSource(uri, options);
        replacement.addEventListener.mockImplementation(() => {
          throw new Error('listener failed');
        });
        mockEventSource = replacement;
        return replacement;
      },
    );

    const second = streamingProcessor.next();
    jest.advanceTimersByTime(1100);

    await expect(second).resolves.toMatchObject({
      state: 'shutdown',
      failureClass: 'unexpected',
    });
    expect(replacement.close).toHaveBeenCalled();
    streamingProcessor.close();
  });

  it('keeps the backoff increased when a payload arrives before the healthy interval', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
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
      const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
      const before = createEventSource.mock.calls.length;
      const corrupt = () => {
        mockEventSource.addEventListener.mock.calls[0][1]({
          data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
        });
      };

      corrupt();
      await expect(pending).resolves.toMatchObject({ state: 'interrupted' });
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 1);

      // A payload arrives well before the 60 second healthy interval. It must
      // not reset the failure streak.
      simulateEvents();

      // The next failure keeps the doubled delay rather than the initial one.
      corrupt();
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 1);
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 2);
      streamingProcessor.close();
    } finally {
      random.mockRestore();
    }
  });

  it('reports a terminal result when restart cleanup throws', async () => {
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
    const first = streamingProcessor.next();
    mockEventSource.addEventListener.mock.calls[0][1]({
      data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
    });
    await expect(first).resolves.toMatchObject({ state: 'interrupted' });

    let replacement: any;
    (basicPlatform.requests.createEventSource as jest.Mock).mockImplementationOnce(
      (uri: string, options: any) => {
        replacement = createMockEventSource(uri, options);
        replacement.addEventListener.mockImplementation(() => {
          throw new Error('listener failed');
        });
        replacement.close.mockImplementation(() => {
          throw new Error('close failed');
        });
        mockEventSource = replacement;
        return replacement;
      },
    );

    const second = streamingProcessor.next();
    // Neither the cleanup failure nor the restart failure may escape the timer.
    expect(() => jest.advanceTimersByTime(1100)).not.toThrow();
    await expect(second).resolves.toMatchObject({
      state: 'shutdown',
      failureClass: 'unexpected',
    });
    streamingProcessor.close();
  });

  it('allows a later start after createEventSource throws', () => {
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
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    const before = createEventSource.mock.calls.length;
    createEventSource.mockImplementationOnce(() => {
      throw new Error('create failed');
    });

    expect(() => streamingProcessor.start(mockDataCallback, mockStatusCallback)).toThrow(
      'create failed',
    );
    expect(() => streamingProcessor.start(mockDataCallback, mockStatusCallback)).not.toThrow();
    expect(createEventSource).toHaveBeenCalledTimes(before + 2);
    expect(mockEventSource.addEventListener).toHaveBeenCalled();
    streamingProcessor.close();
  });

  it('closes a partial stream and allows a later start after listener setup throws', () => {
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
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    const before = createEventSource.mock.calls.length;
    let partial: any;
    createEventSource.mockImplementationOnce((uri: string, options: any) => {
      partial = createMockEventSource(uri, options);
      partial.addEventListener.mockImplementation(() => {
        throw new Error('listener failed');
      });
      mockEventSource = partial;
      return partial;
    });

    expect(() => streamingProcessor.start(mockDataCallback, mockStatusCallback)).toThrow(
      'listener failed',
    );
    expect(partial.close).toHaveBeenCalled();
    expect(() => streamingProcessor.start(mockDataCallback, mockStatusCallback)).not.toThrow();
    expect(createEventSource).toHaveBeenCalledTimes(before + 2);
    expect(mockEventSource).not.toBe(partial);
    expect(mockEventSource.addEventListener).toHaveBeenCalled();
    streamingProcessor.close();
  });

  it('preserves the fallback TTL on a streaming error response', async () => {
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

    const shouldRetry = simulateError({
      status: 500,
      message: 'server',
      headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '60' },
    } as any);

    expect(shouldRetry).toBe(false);
    await expect(pending).resolves.toMatchObject({
      state: 'shutdown',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 60000,
      // A recoverable status is a normal failure even though the run ended.
      failureClass: 'normal',
    });
    streamingProcessor.close();
  });

  it('applies HTTP Retry-After verbatim for one failure', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0.75);
    try {
      useOrchestratorProcessor();
      const pending = streamingProcessor.next();

      simulateError({
        status: 503,
        message: 'unavailable',
        headers: { 'retry-after': '45' },
      });

      await expect(pending).resolves.toMatchObject({
        state: 'interrupted',
        serverDirectedDelay: 45000,
      });
      expect(mockEventSource.options.retryDelayStrategy.nextRetryDelay(0)).toBe(45000);

      random.mockReturnValue(0);
      simulateError({ status: 503, message: 'unavailable' });
      expect(mockEventSource.options.retryDelayStrategy.nextRetryDelay(0)).toBe(2000);
    } finally {
      streamingProcessor.close();
      random.mockRestore();
    }
  });

  it('reports and applies an SSE retry value on an HTTP failure', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      useOrchestratorProcessor();
      const pending = streamingProcessor.next();
      mockEventSource.options.retryDelayStrategy.setBaseDelay(7000);

      simulateError({ status: 503, message: 'unavailable' });

      await expect(pending).resolves.toMatchObject({
        state: 'interrupted',
        serverDirectedDelay: 7000,
      });
      expect(mockEventSource.options.retryDelayStrategy.nextRetryDelay(0)).toBe(7000);
    } finally {
      streamingProcessor.close();
      random.mockRestore();
    }
  });

  it('prefers HTTP Retry-After over an SSE retry value', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      useOrchestratorProcessor();
      const pending = streamingProcessor.next();
      mockEventSource.options.retryDelayStrategy.setBaseDelay(7000);

      simulateError({
        status: 503,
        message: 'unavailable',
        headers: { 'retry-after': '12' },
      });

      await expect(pending).resolves.toMatchObject({ serverDirectedDelay: 12000 });
      expect(mockEventSource.options.retryDelayStrategy.nextRetryDelay(0)).toBe(12000);
    } finally {
      streamingProcessor.close();
      random.mockRestore();
    }
  });

  it('drops an SSE retry value once a healthy payload establishes the connection', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      useOrchestratorProcessor();
      const first = streamingProcessor.next();
      mockEventSource.options.retryDelayStrategy.setBaseDelay(7000);
      simulateEvents();
      await expect(first).resolves.toMatchObject({ type: 'changeSet' });
      await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'valid' });

      const second = streamingProcessor.next();
      simulateError({ status: 503, message: 'unavailable' });
      const result = await second;

      expect(result).toMatchObject({ state: 'interrupted' });
      expect(result).not.toHaveProperty('serverDirectedDelay');
      expect(mockEventSource.options.retryDelayStrategy.nextRetryDelay(0)).toBe(1000);
    } finally {
      streamingProcessor.close();
      random.mockRestore();
    }
  });

  it('keeps an SSE retry value across failed reconnects', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      useOrchestratorProcessor();
      const first = streamingProcessor.next();
      mockEventSource.options.retryDelayStrategy.setBaseDelay(7000);

      simulateError({ status: 503, message: 'unavailable' });
      await expect(first).resolves.toMatchObject({
        state: 'interrupted',
        serverDirectedDelay: 7000,
      });
      expect(mockEventSource.options.retryDelayStrategy.nextRetryDelay(0)).toBe(7000);

      const second = streamingProcessor.next();
      simulateError({ status: 503, message: 'unavailable' });
      await expect(second).resolves.toMatchObject({
        state: 'interrupted',
        serverDirectedDelay: 7000,
      });
      expect(mockEventSource.options.retryDelayStrategy.nextRetryDelay(0)).toBe(7000);
    } finally {
      streamingProcessor.close();
      random.mockRestore();
    }
  });

  it('uses a zero SSE retry value once and then returns to normal backoff', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      useOrchestratorProcessor();
      const first = streamingProcessor.next();
      mockEventSource.options.retryDelayStrategy.setBaseDelay(0);

      simulateError({ status: 503, message: 'unavailable' });
      await expect(first).resolves.toMatchObject({
        state: 'interrupted',
        serverDirectedDelay: 0,
      });
      expect(mockEventSource.options.retryDelayStrategy.nextRetryDelay(0)).toBe(1);

      const second = streamingProcessor.next();
      jest.advanceTimersByTime(1);
      simulateError({ status: 503, message: 'unavailable' });
      const result = await second;
      expect(result).toMatchObject({ state: 'interrupted' });
      expect(result).not.toHaveProperty('serverDirectedDelay');
      expect(mockEventSource.options.retryDelayStrategy.nextRetryDelay(0)).toBe(2000);
    } finally {
      streamingProcessor.close();
      random.mockRestore();
    }
  });

  it('reports an SSE retry value on a parse failure and uses it for reconnect', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      useOrchestratorProcessor();
      const pending = streamingProcessor.next();
      const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
      const callsBefore = createEventSource.mock.calls.length;
      mockEventSource.options.retryDelayStrategy.setBaseDelay(3000);

      mockEventSource.addEventListener.mock.calls[0][1]({ data: '{bad' });

      await expect(pending).resolves.toMatchObject({
        state: 'interrupted',
        serverDirectedDelay: 3000,
      });
      jest.advanceTimersByTime(2999);
      expect(createEventSource.mock.calls.length).toBe(callsBefore);
      jest.advanceTimersByTime(1);
      expect(createEventSource.mock.calls.length).toBe(callsBefore + 1);
    } finally {
      streamingProcessor.close();
      random.mockRestore();
    }
  });

  it('caps an SSE retry value at one hour for reconnect', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      useOrchestratorProcessor();
      const pending = streamingProcessor.next();
      const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
      const callsBefore = createEventSource.mock.calls.length;
      mockEventSource.options.retryDelayStrategy.setBaseDelay(3605000);

      mockEventSource.addEventListener.mock.calls[0][1]({ data: '{bad' });

      await expect(pending).resolves.toMatchObject({
        state: 'interrupted',
        serverDirectedDelay: 3600000,
      });
      expect(mockEventSource.options.retryDelayStrategy.nextRetryDelay(0)).toBe(3600000);
      jest.advanceTimersByTime(3599999);
      expect(createEventSource.mock.calls.length).toBe(callsBefore);
      jest.advanceTimersByTime(1);
      expect(createEventSource.mock.calls.length).toBe(callsBefore + 1);
    } finally {
      streamingProcessor.close();
      random.mockRestore();
    }
  });

  it('reports a recoverable interruption for hostile error and header accessors', async () => {
    useOrchestratorProcessor();
    const pending = streamingProcessor.next();
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const error = {
      get status(): number {
        throw new Error('hostile status');
      },
      get message(): string {
        throw new Error('hostile message');
      },
      headers: revoked.proxy,
    };

    expect(() => simulateError(error as any)).not.toThrow();
    await expect(pending).resolves.toMatchObject({
      state: 'interrupted',
      failureClass: 'normal',
    });
    streamingProcessor.close();
  });

  it('keeps a typed streaming error status and directed delay without headers', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      useOrchestratorProcessor();
      const pending = streamingProcessor.next();
      const error = new LDStreamingError(
        DataSourceErrorKind.ErrorResponse,
        'server error',
        503,
        true,
        12000,
      );

      expect(() => simulateError(error as any)).not.toThrow();
      await expect(pending).resolves.toMatchObject({
        state: 'interrupted',
        failureClass: 'normal',
        errorInfo: {
          kind: DataSourceErrorKind.ErrorResponse,
          message: 'server error',
          statusCode: 503,
        },
        serverDirectedDelay: 12000,
      });
      expect(mockEventSource.options.retryDelayStrategy.nextRetryDelay(0)).toBe(12000);
    } finally {
      streamingProcessor.close();
      random.mockRestore();
    }
  });

  it('forwards a header Retry-After on a typed streaming error', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      useOrchestratorProcessor();
      const pending = streamingProcessor.next();
      const error = new LDStreamingError(
        DataSourceErrorKind.ErrorResponse,
        'server error',
        503,
        true,
      );
      Object.defineProperty(error, 'headers', {
        value: { 'retry-after': '12' },
      });

      simulateError(error as any);
      await expect(pending).resolves.toMatchObject({
        state: 'interrupted',
        failureClass: 'normal',
        serverDirectedDelay: 12000,
      });
      expect(mockEventSource.options.retryDelayStrategy.nextRetryDelay(0)).toBe(12000);
    } finally {
      streamingProcessor.close();
      random.mockRestore();
    }
  });

  it('stops retrying after a typed streaming 401 error', async () => {
    useOrchestratorProcessor();
    const pending = streamingProcessor.next();
    const error = new LDStreamingError(
      DataSourceErrorKind.ErrorResponse,
      'invalid key',
      401,
      false,
    );

    const willRetry = simulateError(error as any);
    expect(willRetry).toBe(false);
    await expect(pending).resolves.toMatchObject({
      state: 'shutdown',
      failureClass: 'unexpected',
      errorInfo: expect.objectContaining({
        kind: DataSourceErrorKind.ErrorResponse,
        statusCode: 401,
      }),
    });
    streamingProcessor.close();
  });

  it('forwards Retry-After on a terminal streaming failure', async () => {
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

    simulateError({
      status: 401,
      message: 'invalid key',
      headers: { 'retry-after': '8' },
    });

    await expect(pending).resolves.toMatchObject({
      state: 'shutdown',
      failureClass: 'unexpected',
      serverDirectedDelay: 8000,
    });
    streamingProcessor.close();
  });

  it('forwards Retry-After on a fallback streaming failure', async () => {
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

    simulateError({
      status: 500,
      message: 'server',
      headers: { 'x-ld-fd-fallback': 'true', 'x-ld-fd-fallback-ttl': '60', 'retry-after': '6' },
    });

    await expect(pending).resolves.toMatchObject({
      state: 'shutdown',
      fdv1Fallback: true,
      fdv1FallbackTtlMs: 60000,
      serverDirectedDelay: 6000,
    });
    streamingProcessor.close();
  });

  it('keeps the HTTP status on a recoverable streaming failure', async () => {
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

    simulateError({ status: 503, message: 'unavailable' });

    await expect(pending).resolves.toMatchObject({
      state: 'interrupted',
      failureClass: 'normal',
      errorInfo: expect.objectContaining({
        kind: DataSourceErrorKind.ErrorResponse,
        statusCode: 503,
      }),
    });
    streamingProcessor.close();
  });

  it('reports the retry reset at the threshold when payloads keep arriving', async () => {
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
    await expect(pending).resolves.toMatchObject({ type: 'changeSet' });
    await expect(streamingProcessor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: false,
    });

    // A second payload on the same healthy stream is not a new health
    // interval, so it does not move the reset threshold.
    simulateEvents();
    await expect(streamingProcessor.next()).resolves.toMatchObject({ type: 'changeSet' });
    jest.advanceTimersByTime(30000);
    simulateEvents();
    await expect(streamingProcessor.next()).resolves.toMatchObject({ type: 'changeSet' });

    jest.advanceTimersByTime(30000);
    await expect(streamingProcessor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: true,
    });
    streamingProcessor.close();
  });

  it('does not report a reset for a reopened stream that has no payload yet', async () => {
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
    await expect(pending).resolves.toMatchObject({ type: 'changeSet' });
    await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'valid' });

    jest.advanceTimersByTime(30000);
    // The transport reopens without a payload. The old stream's reset window
    // must not report a reset for the new stream.
    simulateOpen();
    jest.advanceTimersByTime(30000);

    const marker = Symbol('no-result');
    const outcome = await Promise.race([streamingProcessor.next(), Promise.resolve(marker)]);
    expect(outcome).toBe(marker);
    streamingProcessor.close();
  });

  it('does not reset the backoff when a reopened stream fails before its first payload', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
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
      const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
      const before = createEventSource.mock.calls.length;
      const corrupt = () => {
        mockEventSource.addEventListener.mock.calls[0][1]({
          data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
        });
      };

      corrupt();
      await expect(pending).resolves.toMatchObject({ state: 'interrupted' });
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 1);

      simulateOpen();
      simulateEvents();
      await expect(streamingProcessor.next()).resolves.toMatchObject({ type: 'changeSet' });
      await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'valid' });
      jest.advanceTimersByTime(30000);

      // The transport reopens, but no payload arrives before the next failure.
      simulateOpen();
      jest.advanceTimersByTime(30000);
      corrupt();
      await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'interrupted' });

      // The reopened stream was never healthy, so the failure escalates the
      // backoff instead of resetting it.
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 1);
      jest.advanceTimersByTime(1000);
      expect(createEventSource.mock.calls.length).toBe(before + 2);
      streamingProcessor.close();
    } finally {
      random.mockRestore();
    }
  });

  it('ignores a goodbye from a replaced stream', async () => {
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
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    const before = createEventSource.mock.calls.length;
    mockEventSource.addEventListener.mock.calls[0][1]({
      data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
    });
    await expect(pending).resolves.toMatchObject({ state: 'interrupted' });
    const replaced = mockEventSource;
    jest.advanceTimersByTime(1100);
    expect(createEventSource.mock.calls.length).toBe(before + 1);

    simulateOpen();
    simulateEvents();
    await expect(streamingProcessor.next()).resolves.toMatchObject({ type: 'changeSet' });
    await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'valid' });

    replaced.dispatch('goodbye', { data: '{"reason":"stale-goodbye"}' });
    const marker = Symbol('no-result');
    const outcome = await Promise.race([streamingProcessor.next(), Promise.resolve(marker)]);
    expect(outcome).toBe(marker);
    streamingProcessor.close();
  });

  it('ignores a terminal error from a replaced stream', async () => {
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
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    const before = createEventSource.mock.calls.length;
    mockEventSource.addEventListener.mock.calls[0][1]({
      data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
    });
    await expect(pending).resolves.toMatchObject({ state: 'interrupted' });
    const replaced = mockEventSource;
    jest.advanceTimersByTime(1100);
    expect(createEventSource.mock.calls.length).toBe(before + 1);

    simulateOpen();
    simulateEvents();
    await expect(streamingProcessor.next()).resolves.toMatchObject({ type: 'changeSet' });
    await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'valid' });

    replaced.options.errorFilter({ status: 401, message: 'unauthorized', headers: {} });
    const marker = Symbol('no-result');
    const outcome = await Promise.race([streamingProcessor.next(), Promise.resolve(marker)]);
    expect(outcome).toBe(marker);
    streamingProcessor.close();
  });

  it('does not reconnect after a basis-less delta when the interruption stops the source', async () => {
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
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    const before = createEventSource.mock.calls.length;
    const statusCallback = jest.fn((state: subsystem.DataSourceState) => {
      if (state === subsystem.DataSourceState.Interrupted) {
        streamingProcessor.stop();
      }
    });
    streamingProcessor.start(jest.fn(), statusCallback);
    simulateOpen();
    const intent = mockEventSource.addEventListener.mock.calls[0][1];
    const transferred = mockEventSource.addEventListener.mock.calls[3][1];
    intent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-changes"}]}' });
    transferred({ data: '{"state":"basis-2","version":2}' });

    expect(statusCallback).toHaveBeenCalledWith(
      subsystem.DataSourceState.Interrupted,
      expect.anything(),
    );
    jest.advanceTimersByTime(2100);
    expect(createEventSource.mock.calls.length).toBe(before + 1);
    streamingProcessor.close();
  });

  it('ignores a stale open from a replaced stream', async () => {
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
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    const before = createEventSource.mock.calls.length;
    mockEventSource.addEventListener.mock.calls[0][1]({
      data: '{"payloads": [{"intent INTENTIONAL CORRUPTION MUWAHAHAHA',
    });
    await expect(pending).resolves.toMatchObject({ state: 'interrupted' });
    const replaced = mockEventSource;
    jest.advanceTimersByTime(1100);
    expect(createEventSource.mock.calls.length).toBe(before + 1);

    mockEventSource.onopen({ headers: { 'x-ld-envid': 'current-env' } });
    // A late open from the replaced stream must not change the replacement's
    // metadata or health window.
    replaced.onopen({ headers: { 'x-ld-envid': 'stale-env' } });

    simulateEvents();
    await expect(streamingProcessor.next()).resolves.toMatchObject({
      type: 'changeSet',
      initMetadata: { environmentId: 'current-env' },
    });
    await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'valid' });

    jest.advanceTimersByTime(60000);
    await expect(streamingProcessor.next()).resolves.toMatchObject({
      state: 'valid',
      retryReset: true,
    });
    streamingProcessor.close();
  });

  it('does not report Valid for a payload whose data callback replaces the stream', async () => {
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
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    const before = createEventSource.mock.calls.length;
    const statusCallback = jest.fn();
    const dataCallback = jest.fn(() => {
      // Replace the stream synchronously from the data callback.
      streamingProcessor.stop();
      streamingProcessor.start(dataCallback, statusCallback);
    });
    streamingProcessor.start(dataCallback, statusCallback);
    simulateOpen();
    simulateEvents();

    expect(statusCallback).not.toHaveBeenCalledWith(subsystem.DataSourceState.Valid);
    expect(createEventSource.mock.calls.length).toBe(before + 2);
    streamingProcessor.close();
  });

  it('does not overwrite a replacement started from a synchronous initial transport error', () => {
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
    const streams: any[] = [];
    basicPlatform.requests.createEventSource = jest.fn((uri: string, options: any) => {
      const stream = createMockEventSource(uri, options);
      streams.push(stream);
      if (streams.length === 1) {
        // The first stream fails synchronously during creation.
        options.errorFilter({ status: 401, message: 'unauthorized', headers: {} });
      }
      return stream;
    });
    const statusCallback = jest.fn((state: subsystem.DataSourceState) => {
      if (state === subsystem.DataSourceState.Closed) {
        // The consumer replaces the stream from the terminal status.
        streamingProcessor.stop();
        streamingProcessor.start(jest.fn(), statusCallback);
      }
    });
    streamingProcessor.start(jest.fn(), statusCallback);

    expect(streams.length).toBe(2);
    streamingProcessor.stop();
    expect(streams[1].close).toHaveBeenCalled();
  });

  it('restarts an orchestrator stream after malformed event data', async () => {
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
    // Dispatch only the malformed intent event. simulateEvents would also
    // deliver undefined data on the other listeners, compounding the backoff.
    mockEventSource.addEventListener.mock.calls[0][1]({
      data: '{"payloads": [invalid',
    });

    await expect(pending).resolves.toMatchObject({ state: 'interrupted', failureClass: 'normal' });
    const callsBeforeRestart = basicPlatform.requests.createEventSource.mock.calls.length;
    await jest.advanceTimersByTimeAsync(1000);

    expect(basicPlatform.requests.createEventSource).toHaveBeenCalledTimes(callsBeforeRestart + 1);
    streamingProcessor.close();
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
      // The goodbye ends the FDv2 stream, so the legacy adapter reports the
      // fallback-carrying close as a shutdown result. The directive on it still
      // engages the FDv1 fallback. A server-initiated disconnect is a normal
      // transport failure, not an unexpected one.
      state: 'shutdown',
      failureClass: 'normal',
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
      expect(mockStatusCallback).toHaveBeenNthCalledWith(
        2,
        subsystem.DataSourceState.Interrupted,
        expect.any(LDStreamingError),
      );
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
  it('refreshes the basis for a transport reconnect from the selector getter', async () => {
    streamingProcessor.close();
    let selector: string | undefined = 'basis-1';
    streamingProcessor = new StreamingProcessorFDv2(
      {
        basicConfiguration: getBasicConfiguration(logger),
        platform: basicPlatform,
      },
      '/all',
      [],
      { authorization: 'my-sdk-key' },
      diagnosticsManager,
      undefined,
      undefined,
      () => selector,
    );
    const first = streamingProcessor.next();
    simulateOpen();
    expect(mockEventSource.streamUri).toContain('basis=basis-1');

    selector = undefined;
    expect(mockEventSource.options.urlBuilder()).not.toContain('basis=');
    simulateOpen();
    const intent = mockEventSource.addEventListener.mock.calls[0][1];
    const transferred = mockEventSource.addEventListener.mock.calls[3][1];
    intent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-changes"}]}' });
    transferred({ data: '{"state":"basis-2","version":2}' });

    await expect(first).resolves.toMatchObject({
      state: 'interrupted',
      errorInfo: expect.objectContaining({
        message: 'Received a delta or up-to-date response without a basis.',
      }),
    });
    streamingProcessor.close();
  });

  it('accepts a delta after a transport reconnect adds a basis', async () => {
    streamingProcessor.close();
    let selector: string | undefined;
    streamingProcessor = new StreamingProcessorFDv2(
      {
        basicConfiguration: getBasicConfiguration(logger),
        platform: basicPlatform,
      },
      '/all',
      [],
      { authorization: 'my-sdk-key' },
      diagnosticsManager,
      undefined,
      undefined,
      () => selector,
    );
    const first = streamingProcessor.next();
    simulateOpen();
    selector = 'basis-1';
    expect(mockEventSource.options.urlBuilder()).toContain('basis=basis-1');
    simulateOpen();
    const intent = mockEventSource.addEventListener.mock.calls[0][1];
    const transferred = mockEventSource.addEventListener.mock.calls[3][1];
    intent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-changes"}]}' });
    transferred({ data: '{"state":"basis-2","version":2}' });

    await expect(first).resolves.toMatchObject({
      type: 'changeSet',
      payload: { type: 'partial' },
    });
    await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'valid' });
    streamingProcessor.close();
  });

  it('forwards a pending SSE retry value on a basis-less delta', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      useOrchestratorProcessor();
      const first = streamingProcessor.next();
      simulateOpen();
      mockEventSource.options.retryDelayStrategy.setBaseDelay(7000);
      const intent = mockEventSource.addEventListener.mock.calls[0][1];
      const transferred = mockEventSource.addEventListener.mock.calls[3][1];
      intent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-changes"}]}' });
      transferred({ data: '{"state":"basis-2","version":2}' });

      await expect(first).resolves.toMatchObject({
        state: 'interrupted',
        serverDirectedDelay: 7000,
        errorInfo: expect.objectContaining({
          message: 'Received a delta or up-to-date response without a basis.',
        }),
      });
      expect(mockEventSource.options.retryDelayStrategy.nextRetryDelay(0)).toBe(7000);
    } finally {
      streamingProcessor.close();
      random.mockRestore();
    }
  });

  it('uses a zero SSE retry value once on a basis-less delta', async () => {
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      useOrchestratorProcessor();
      const first = streamingProcessor.next();
      simulateOpen();
      mockEventSource.options.retryDelayStrategy.setBaseDelay(0);
      const intent = mockEventSource.addEventListener.mock.calls[0][1];
      const transferred = mockEventSource.addEventListener.mock.calls[3][1];
      intent({ data: '{"payloads":[{"id":"mockId","target":0,"intentCode":"xfer-changes"}]}' });
      transferred({ data: '{"state":"basis-2","version":2}' });

      await expect(first).resolves.toMatchObject({
        state: 'interrupted',
        serverDirectedDelay: 0,
        errorInfo: expect.objectContaining({
          message: 'Received a delta or up-to-date response without a basis.',
        }),
      });
      expect(mockEventSource.options.retryDelayStrategy.nextRetryDelay(0)).toBe(1);

      const second = streamingProcessor.next();
      jest.advanceTimersByTime(1);
      simulateError({ status: 503, message: 'unavailable' });
      const result = await second;
      expect(result).toMatchObject({ state: 'interrupted' });
      expect(result).not.toHaveProperty('serverDirectedDelay');
      expect(mockEventSource.options.retryDelayStrategy.nextRetryDelay(0)).toBe(2000);
    } finally {
      streamingProcessor.close();
      random.mockRestore();
    }
  });

  it('ignores callbacks from a replaced stream while a replacement is starting', () => {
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
    const createEventSource = basicPlatform.requests.createEventSource as jest.Mock;
    createEventSource.mockClear();
    const firstDataCallback = jest.fn();
    const firstStatusCallback = jest.fn();
    streamingProcessor.start(firstDataCallback, firstStatusCallback);
    const replaced = mockEventSource;
    replaced.onopen({ headers: openHeaders });
    const firstStatusCalls = firstStatusCallback.mock.calls.length;
    const replacedIntent = replaced.addEventListener.mock.calls[0][1];
    const replacedPut = replaced.addEventListener.mock.calls[1][1];
    const replacedTransferred = replaced.addEventListener.mock.calls[3][1];

    let replacement: any;
    createEventSource.mockImplementationOnce((uri: string, options: any) => {
      // The previous stream is replaced before the new stream's source exists.
      replaced.dispatch('goodbye', { data: '{"reason":"stale-goodbye"}' });
      replaced.options.errorFilter({ status: 401, message: 'stale', headers: {} });
      replacedIntent(events['server-intent']);
      replacedPut(events['put-object']);
      replacedTransferred(events['payload-transferred']);
      replacement = createMockEventSource(uri, options);
      mockEventSource = replacement;
      return replacement;
    });

    streamingProcessor.stop();
    const dataCallback = jest.fn();
    const statusCallback = jest.fn();
    streamingProcessor.start(dataCallback, statusCallback);

    expect(replacement).toBeDefined();
    expect(replacement.close).not.toHaveBeenCalled();
    expect(firstDataCallback).not.toHaveBeenCalled();
    expect(firstStatusCallback).toHaveBeenCalledTimes(firstStatusCalls);
    expect(dataCallback).not.toHaveBeenCalled();
    expect(statusCallback).toHaveBeenCalledWith(subsystem.DataSourceState.Initializing);
    expect(statusCallback).not.toHaveBeenCalledWith(
      subsystem.DataSourceState.Closed,
      expect.anything(),
    );
    streamingProcessor.close();
  });

  it('ignores a payload from a replaced stream', async () => {
    useOrchestratorProcessor();
    const staleDataCallback = jest.fn();
    streamingProcessor.start(staleDataCallback, jest.fn());
    const replaced = mockEventSource;
    replaced.onopen({ headers: { ...openHeaders, 'x-ld-fd-fallback': 'true' } });
    const replacedIntent = replaced.addEventListener.mock.calls[0][1];
    const replacedPut = replaced.addEventListener.mock.calls[1][1];
    const replacedTransferred = replaced.addEventListener.mock.calls[3][1];
    streamingProcessor.stop();
    const dataCallback = jest.fn();
    const statusCallback = jest.fn();
    streamingProcessor.start(dataCallback, statusCallback);
    const replacement = mockEventSource;
    expect(replacement).not.toBe(replaced);

    replacedIntent(events['server-intent']);
    replacedPut(events['put-object']);
    replacedTransferred(events['payload-transferred']);
    expect(replacement.close).not.toHaveBeenCalled();
    expect(staleDataCallback).not.toHaveBeenCalled();
    expect(dataCallback).not.toHaveBeenCalled();
    expect(statusCallback).not.toHaveBeenCalledWith(subsystem.DataSourceState.Valid);

    simulateOpen();
    simulateEvents();
    expect(dataCallback).toHaveBeenCalledTimes(1);
    expect(statusCallback).toHaveBeenCalledWith(subsystem.DataSourceState.Valid);
    streamingProcessor.close();
  });
});
