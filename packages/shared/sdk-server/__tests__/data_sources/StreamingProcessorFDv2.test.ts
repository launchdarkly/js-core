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
          expect.stringMatching(/initialReconnectDelayMs must be a positive, finite number/),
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
      state: 'terminal_error',
      // A restart failure is unexpected, matching the same failure on first start.
      failureClass: 'unexpected',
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

  it('caps the reconnect delay at the largest delay a timer can honor', () => {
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
        30_000_000,
      );
      streamingProcessor.start(mockDataCallback, mockStatusCallback);

      // The retry state caps a normal failure at its 30 second ceiling.
      expect(firstRetryDelayAfterFailure()).toBe(30000);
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

      // The seconds value itself is valid, so no warning fires at construction.
      expect(logger.warn).not.toBeCalled();
      expect(firstRetryDelayAfterFailure()).toBe(30000);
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

      simulateOpen();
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
      await expect(streamingProcessor.next()).resolves.toMatchObject({ state: 'valid' });
      jest.advanceTimersByTime(30 * 1000);

      // A transport reconnect fires onopen again on the same event source.
      simulateOpen();
      jest.advanceTimersByTime(30 * 1000);

      corrupt();
      // The reset measures healthy time from the latest open, so the failure
      // arrives without an intervening reset result.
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
    expect(created.length).toBe(1);
    expect(streamA.close).toHaveBeenCalled();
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

    await expect(second).resolves.toMatchObject({ state: 'terminal_error' });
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
    await expect(second).resolves.toMatchObject({ state: 'terminal_error' });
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
      state: 'terminal_error',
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
      state: 'terminal_error',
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
      state: 'terminal_error',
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
      state: 'terminal_error',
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
