import {
  ApplicationTags,
  base64UrlEncode,
  Configuration,
  Context,
  Encoding,
  FlagManager,
  internal,
  LDEmitter,
  LDHeaders,
  LDIdentifyOptions,
  LDLogger,
  Platform,
  Response,
  ServiceEndpoints,
} from '@launchdarkly/js-client-sdk-common';

import MobileDataManager from '../src/MobileDataManager';
import { ValidatedOptions } from '../src/options';
import PlatformCrypto from '../src/platform/crypto';
import PlatformEncoding from '../src/platform/PlatformEncoding';
import PlatformInfo from '../src/platform/PlatformInfo';
import PlatformStorage from '../src/platform/PlatformStorage';

function mockResponse(value: string, statusCode: number) {
  const response: Response = {
    headers: {
      get: jest.fn(),
      keys: jest.fn(),
      values: jest.fn(),
      entries: jest.fn(),
      has: jest.fn(),
    },
    status: statusCode,
    text: () => Promise.resolve(value),
    json: () => Promise.resolve(JSON.parse(value)),
  };
  return Promise.resolve(response);
}

function mockFetch(value: string, statusCode: number = 200) {
  const f = jest.fn();
  f.mockResolvedValue(mockResponse(value, statusCode));
  return f;
}

describe('given a MobileDataManager with mocked dependencies', () => {
  let platform: jest.Mocked<Platform>;
  let flagManager: jest.Mocked<FlagManager>;
  let config: Configuration;
  let rnConfig: ValidatedOptions;
  let baseHeaders: LDHeaders;
  let emitter: jest.Mocked<LDEmitter>;
  let diagnosticsManager: jest.Mocked<internal.DiagnosticsManager>;
  let mobileDataManager: MobileDataManager;
  let logger: LDLogger;
  let eventSourceCloseMethod: jest.Mock;

  beforeEach(() => {
    logger = {
      error: jest.fn(),
      warn: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
    };
    eventSourceCloseMethod = jest.fn();

    config = {
      logger,
      maxCachedContexts: 5,
      capacity: 100,
      diagnosticRecordingInterval: 1000,
      flushInterval: 1000,
      streamInitialReconnectDelay: 1000,
      allAttributesPrivate: false,
      debug: true,
      diagnosticOptOut: false,
      sendEvents: false,
      sendLDHeaders: true,
      useReport: false,
      usePost: false,
      withReasons: true,
      privateAttributes: [],
      tags: new ApplicationTags({}),
      serviceEndpoints: new ServiceEndpoints('', ''),
      pollInterval: 1000,
      userAgentHeaderName: 'user-agent',
      trackEventModifier: (event) => event,
      hooks: [],
      inspectors: [],
      getImplementationHooks: () => [],
      credentialType: 'mobileKey',
    };
    const mockedFetch = mockFetch('{"flagA": true}', 200);
    platform = {
      crypto: new PlatformCrypto(),
      info: new PlatformInfo(config.logger, {}),
      requests: {
        createEventSource: jest.fn((streamUri: string = '', options: any = {}) => ({
          streamUri,
          options,
          onclose: jest.fn(),
          addEventListener: jest.fn(),
          close: eventSourceCloseMethod,
        })),
        fetch: mockedFetch,
        getEventSourceCapabilities: jest.fn(() => ({
          customMethod: true,
        })),
      },
      storage: new PlatformStorage(config.logger),
      encoding: new PlatformEncoding(),
    } as unknown as jest.Mocked<Platform>;

    flagManager = {
      loadCached: jest.fn(),
      get: jest.fn(),
      getAll: jest.fn(),
      init: jest.fn(),
      upsert: jest.fn(),
      on: jest.fn(),
      off: jest.fn(),
      setBootstrap: jest.fn(),
    } as unknown as jest.Mocked<FlagManager>;

    rnConfig = { initialConnectionMode: 'streaming' } as ValidatedOptions;
    baseHeaders = {};
    emitter = {
      emit: jest.fn(),
    } as unknown as jest.Mocked<LDEmitter>;
    diagnosticsManager = {
      recordStreamInit: jest.fn(),
    } as unknown as jest.Mocked<internal.DiagnosticsManager>;

    mobileDataManager = new MobileDataManager(
      platform,
      flagManager,
      'test-credential',
      config,
      rnConfig,
      () => ({
        pathGet(encoding: Encoding, _plainContextString: string): string {
          return `/msdk/evalx/contexts/${base64UrlEncode(_plainContextString, encoding)}`;
        },
        pathReport(_encoding: Encoding, _plainContextString: string): string {
          return `/msdk/evalx/context`;
        },
        pathPost(_encoding: Encoding, _plainContextString: string): string {
          throw new Error('Post unsupported.');
        },
        pathPing(_encoding: Encoding, _plainContextString: string): string {
          // Note: if you are seeing this error, it is a coding error. This DataSourcePaths implementation is for polling endpoints. /ping is not currently
          // used in a polling situation. It is probably the case that this was called by streaming logic erroneously.
          throw new Error('Ping for polling unsupported.');
        },
      }),
      () => ({
        pathGet(encoding: Encoding, _plainContextString: string): string {
          return `/meval/${base64UrlEncode(_plainContextString, encoding)}`;
        },
        pathReport(_encoding: Encoding, _plainContextString: string): string {
          return `/meval`;
        },
        pathPost(_encoding: Encoding, _plainContextString: string): string {
          throw new Error('Post unsupported.');
        },
        pathPing(_encoding: Encoding, _plainContextString: string): string {
          return `/mping`;
        },
      }),
      baseHeaders,
      emitter,
      diagnosticsManager,
    );
  });

  afterEach(() => {
    jest.resetAllMocks();
  });

  it('should initialize with the correct initial connection mode', () => {
    expect(mobileDataManager.getConnectionMode()).toBe('streaming');
  });

  it('should set and get connection mode', async () => {
    await mobileDataManager.setConnectionMode('polling');
    expect(mobileDataManager.getConnectionMode()).toBe('polling');

    await mobileDataManager.setConnectionMode('streaming');
    expect(mobileDataManager.getConnectionMode()).toBe('streaming');

    await mobileDataManager.setConnectionMode('offline');
    expect(mobileDataManager.getConnectionMode()).toBe('offline');
  });

  it('should log when connection mode remains the same', async () => {
    const initialMode = mobileDataManager.getConnectionMode();
    await mobileDataManager.setConnectionMode(initialMode);
    expect(logger.debug).toHaveBeenCalledWith(
      `[MobileDataManager] setConnectionMode ignored. Mode is already '${initialMode}'.`,
    );
    expect(mobileDataManager.getConnectionMode()).toBe(initialMode);
  });

  it('uses streaming when the connection mode is streaming', async () => {
    mobileDataManager.setConnectionMode('streaming');
    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyOptions: LDIdentifyOptions = { waitForNetworkResults: false };
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    await mobileDataManager.identify(identifyResolve, identifyReject, context, identifyOptions);

    expect(platform.requests.createEventSource).toHaveBeenCalled();
    expect(platform.requests.fetch).not.toHaveBeenCalled();
  });

  it('uses polling when the connection mode is polling', async () => {
    mobileDataManager.setConnectionMode('polling');
    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyOptions: LDIdentifyOptions = { waitForNetworkResults: false };
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    await mobileDataManager.identify(identifyResolve, identifyReject, context, identifyOptions);

    expect(platform.requests.createEventSource).not.toHaveBeenCalled();
    expect(platform.requests.fetch).toHaveBeenCalled();
  });

  it('makes no connection when offline', async () => {
    mobileDataManager.setConnectionMode('offline');
    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyOptions: LDIdentifyOptions = { waitForNetworkResults: false };
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    await mobileDataManager.identify(identifyResolve, identifyReject, context, identifyOptions);

    expect(platform.requests.createEventSource).not.toHaveBeenCalled();
    expect(platform.requests.fetch).not.toHaveBeenCalled();
  });

  it('makes no connection when closed', async () => {
    mobileDataManager.close();

    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyOptions: LDIdentifyOptions = { waitForNetworkResults: false };
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    await mobileDataManager.identify(identifyResolve, identifyReject, context, identifyOptions);

    expect(platform.requests.createEventSource).not.toHaveBeenCalled();
    expect(platform.requests.fetch).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      '[MobileDataManager] Identify called after data manager was closed.',
    );
  });

  it('logs an error and identifies normally when bootstrap data is malformed', async () => {
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();
    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    flagManager.loadCached.mockResolvedValue(true);

    await mobileDataManager.identify(identifyResolve, identifyReject, context, {
      bootstrap: 'not-an-object',
    } as LDIdentifyOptions);

    expect(logger.error).toHaveBeenCalledWith(
      'Failed to read bootstrap data.',
      expect.any(TypeError),
    );
    expect(flagManager.setBootstrap).not.toHaveBeenCalled();
    // Cached flags resolve the identify, and a connection opens for live updates.
    expect(identifyResolve).toHaveBeenCalledTimes(1);
    expect(identifyReject).not.toHaveBeenCalled();
    expect(platform.requests.createEventSource).toHaveBeenCalled();
  });

  it.each([
    ['null', null],
    ['false', false],
    ['zero', 0],
    ['an empty string', ''],
  ])('logs an error and identifies normally when bootstrap is %s', async (_label, bootstrap) => {
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();
    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    flagManager.loadCached.mockResolvedValue(true);

    await mobileDataManager.identify(identifyResolve, identifyReject, context, {
      bootstrap,
    } as LDIdentifyOptions);

    expect(logger.error).toHaveBeenCalledWith(
      'Failed to read bootstrap data.',
      expect.any(TypeError),
    );
    expect(flagManager.setBootstrap).not.toHaveBeenCalled();
    // Cached flags resolve the identify, and a connection opens for live updates.
    expect(identifyResolve).toHaveBeenCalledTimes(1);
    expect(identifyReject).not.toHaveBeenCalled();
    expect(platform.requests.createEventSource).toHaveBeenCalled();
  });

  it('should load cached flags and resolve the identify', async () => {
    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyOptions: LDIdentifyOptions = { waitForNetworkResults: false };
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    flagManager.loadCached.mockResolvedValue(true);

    await mobileDataManager.identify(identifyResolve, identifyReject, context, identifyOptions);

    expect(logger.debug).toHaveBeenCalledWith(
      '[MobileDataManager] Identify completing with cached flags',
    );

    expect(flagManager.loadCached).toHaveBeenCalledWith(context);
    expect(identifyResolve).toHaveBeenCalled();
  });

  it('should log that it loaded cached values, but is waiting for the network result', async () => {
    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyOptions: LDIdentifyOptions = { waitForNetworkResults: true };
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    flagManager.loadCached.mockResolvedValue(true);

    await mobileDataManager.identify(identifyResolve, identifyReject, context, identifyOptions);

    expect(logger.debug).toHaveBeenCalledWith(
      '[MobileDataManager] Identify - Flags loaded from cache, but identify was requested with "waitForNetworkResults"',
    );

    expect(flagManager.loadCached).toHaveBeenCalledWith(context);
    expect(identifyResolve).not.toHaveBeenCalled();
    expect(identifyReject).not.toHaveBeenCalled();
  });

  it('should handle offline identify without cache', async () => {
    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyOptions: LDIdentifyOptions = {};
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    await mobileDataManager.setConnectionMode('offline');
    flagManager.loadCached.mockResolvedValue(false);

    await mobileDataManager.identify(identifyResolve, identifyReject, context, identifyOptions);

    expect(logger.debug).toHaveBeenCalledWith(
      '[MobileDataManager] Offline identify - no cached flags, using defaults or already loaded flags.',
    );

    expect(flagManager.loadCached).toHaveBeenCalledWith(context);
    expect(identifyResolve).toHaveBeenCalled();
    expect(identifyReject).not.toHaveBeenCalled();
  });

  it('should handle offline identify with cache', async () => {
    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyOptions: LDIdentifyOptions = {};
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    await mobileDataManager.setConnectionMode('offline');
    flagManager.loadCached.mockResolvedValue(true);

    await mobileDataManager.identify(identifyResolve, identifyReject, context, identifyOptions);

    expect(logger.debug).toHaveBeenCalledWith(
      '[MobileDataManager] Offline identify - using cached flags.',
    );

    expect(flagManager.loadCached).toHaveBeenCalledWith(context);
    expect(identifyResolve).toHaveBeenCalled();
    expect(identifyReject).not.toHaveBeenCalled();
  });

  it('closes the event source when the data manager is closed', async () => {
    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyOptions: LDIdentifyOptions = { waitForNetworkResults: false };
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    await mobileDataManager.identify(identifyResolve, identifyReject, context, identifyOptions);
    expect(platform.requests.createEventSource).toHaveBeenCalled();

    mobileDataManager.close();
    expect(eventSourceCloseMethod).toHaveBeenCalled();

    // Verify a subsequent identify doesn't create a new event source
    await mobileDataManager.identify(identifyResolve, identifyReject, context, identifyOptions);
    expect(platform.requests.createEventSource).toHaveBeenCalledTimes(1);

    expect(logger.debug).toHaveBeenCalledWith(
      '[MobileDataManager] Identify called after data manager was closed.',
    );
  });

  it('uses REPORT method and includes context in body when useReport is true', async () => {
    const useReportConfig = { ...config, useReport: true };
    mobileDataManager = new MobileDataManager(
      platform,
      flagManager,
      'test-credential',
      useReportConfig,
      rnConfig,
      () => ({
        pathGet(encoding: Encoding, _plainContextString: string): string {
          return `/msdk/evalx/contexts/${base64UrlEncode(_plainContextString, encoding)}`;
        },
        pathReport(_encoding: Encoding, _plainContextString: string): string {
          return `/msdk/evalx/context`;
        },
        pathPost(_encoding: Encoding, _plainContextString: string): string {
          throw new Error('Post unsupported.');
        },
        pathPing(_encoding: Encoding, _plainContextString: string): string {
          throw new Error('Ping for polling unsupported.');
        },
      }),
      () => ({
        pathGet(encoding: Encoding, _plainContextString: string): string {
          return `/meval/${base64UrlEncode(_plainContextString, encoding)}`;
        },
        pathReport(_encoding: Encoding, _plainContextString: string): string {
          return `/meval`;
        },
        pathPost(_encoding: Encoding, _plainContextString: string): string {
          throw new Error('Post unsupported.');
        },
        pathPing(_encoding: Encoding, _plainContextString: string): string {
          return `/mping`;
        },
      }),
      baseHeaders,
      emitter,
      diagnosticsManager,
    );

    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyOptions: LDIdentifyOptions = { waitForNetworkResults: false };
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    await mobileDataManager.identify(identifyResolve, identifyReject, context, identifyOptions);

    expect(platform.requests.createEventSource).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        method: 'REPORT',
        body: JSON.stringify(Context.toLDContext(context)),
        headers: expect.objectContaining({
          'content-type': 'application/json',
        }),
      }),
    );
  });

  it('includes withReasons query parameter when withReasons is true', async () => {
    const withReasonsConfig = { ...config, withReasons: true };
    mobileDataManager = new MobileDataManager(
      platform,
      flagManager,
      'test-credential',
      withReasonsConfig,
      rnConfig,
      () => ({
        pathGet(encoding: Encoding, _plainContextString: string): string {
          return `/msdk/evalx/contexts/${base64UrlEncode(_plainContextString, encoding)}`;
        },
        pathReport(_encoding: Encoding, _plainContextString: string): string {
          return `/msdk/evalx/context`;
        },
        pathPost(_encoding: Encoding, _plainContextString: string): string {
          throw new Error('Post unsupported.');
        },
        pathPing(_encoding: Encoding, _plainContextString: string): string {
          throw new Error('Ping for polling unsupported.');
        },
      }),
      () => ({
        pathGet(encoding: Encoding, _plainContextString: string): string {
          return `/meval/${base64UrlEncode(_plainContextString, encoding)}`;
        },
        pathReport(_encoding: Encoding, _plainContextString: string): string {
          return `/meval`;
        },
        pathPost(_encoding: Encoding, _plainContextString: string): string {
          throw new Error('Post unsupported.');
        },
        pathPing(_encoding: Encoding, _plainContextString: string): string {
          return `/mping`;
        },
      }),
      baseHeaders,
      emitter,
      diagnosticsManager,
    );

    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyOptions: LDIdentifyOptions = { waitForNetworkResults: false };
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    await mobileDataManager.identify(identifyResolve, identifyReject, context, identifyOptions);

    expect(platform.requests.createEventSource).toHaveBeenCalledWith(
      expect.stringContaining('?withReasons=true'),
      expect.anything(),
    );
  });

  it('uses GET method and does not include context in body when useReport is false', async () => {
    const useReportConfig = { ...config, useReport: false };
    mobileDataManager = new MobileDataManager(
      platform,
      flagManager,
      'test-credential',
      useReportConfig,
      rnConfig,
      () => ({
        pathGet(encoding: Encoding, _plainContextString: string): string {
          return `/msdk/evalx/contexts/${base64UrlEncode(_plainContextString, encoding)}`;
        },
        pathReport(_encoding: Encoding, _plainContextString: string): string {
          return `/msdk/evalx/context`;
        },
        pathPost(_encoding: Encoding, _plainContextString: string): string {
          throw new Error('Post unsupported.');
        },
        pathPing(_encoding: Encoding, _plainContextString: string): string {
          throw new Error('Ping for polling unsupported.');
        },
      }),
      () => ({
        pathGet(encoding: Encoding, _plainContextString: string): string {
          return `/meval/${base64UrlEncode(_plainContextString, encoding)}`;
        },
        pathReport(_encoding: Encoding, _plainContextString: string): string {
          return `/meval`;
        },
        pathPost(_encoding: Encoding, _plainContextString: string): string {
          throw new Error('Post unsupported.');
        },
        pathPing(_encoding: Encoding, _plainContextString: string): string {
          return `/mping`;
        },
      }),
      baseHeaders,
      emitter,
      diagnosticsManager,
    );

    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyOptions: LDIdentifyOptions = { waitForNetworkResults: false };
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    await mobileDataManager.identify(identifyResolve, identifyReject, context, identifyOptions);

    expect(platform.requests.createEventSource).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        headers: expect.not.objectContaining({
          'content-type': 'application/json',
        }),
      }),
    );
    expect((platform.requests.createEventSource as jest.Mock).mock.calls[0][1].method).not.toBe(
      'REPORT',
    );
  });

  it('does not include withReasons query parameter when withReasons is false', async () => {
    const withReasonsConfig = { ...config, withReasons: false };
    mobileDataManager = new MobileDataManager(
      platform,
      flagManager,
      'test-credential',
      withReasonsConfig,
      rnConfig,
      () => ({
        pathGet(encoding: Encoding, _plainContextString: string): string {
          return `/msdk/evalx/contexts/${base64UrlEncode(_plainContextString, encoding)}`;
        },
        pathReport(_encoding: Encoding, _plainContextString: string): string {
          return `/msdk/evalx/context`;
        },
        pathPost(_encoding: Encoding, _plainContextString: string): string {
          throw new Error('Post unsupported.');
        },
        pathPing(_encoding: Encoding, _plainContextString: string): string {
          throw new Error('Ping for polling unsupported.');
        },
      }),
      () => ({
        pathGet(encoding: Encoding, _plainContextString: string): string {
          return `/meval/${base64UrlEncode(_plainContextString, encoding)}`;
        },
        pathReport(_encoding: Encoding, _plainContextString: string): string {
          return `/meval`;
        },
        pathPost(_encoding: Encoding, _plainContextString: string): string {
          throw new Error('Post unsupported.');
        },
        pathPing(_encoding: Encoding, _plainContextString: string): string {
          return `/mping`;
        },
      }),
      baseHeaders,
      emitter,
      diagnosticsManager,
    );

    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyOptions: LDIdentifyOptions = { waitForNetworkResults: false };
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    await mobileDataManager.identify(identifyResolve, identifyReject, context, identifyOptions);

    expect(platform.requests.createEventSource).toHaveBeenCalledWith(
      expect.not.stringContaining('withReasons=true'),
      expect.anything(),
    );
  });

  // The event source that createEventSource made for the given call.
  const getEventSource = (call: number) =>
    (platform.requests.createEventSource as jest.Mock).mock.results[call].value;

  // Deliver a put event to the given event source, like the stream would.
  const emitPut = (eventSource: any) => {
    const putListener = eventSource.addEventListener.mock.calls.find(
      ([name]: [string]) => name === 'put',
    )?.[1];
    putListener({ data: JSON.stringify({ flagA: { version: 1, value: true, variation: 0 } }) });
  };

  const flushPromises = async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  };

  it('resolves a pending identify from the new stream after a connection mode change', async () => {
    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    await mobileDataManager.identify(identifyResolve, identifyReject, context, {
      waitForNetworkResults: true,
    });
    expect(platform.requests.createEventSource).toHaveBeenCalledTimes(1);

    // The app goes to the background, then returns to the foreground.
    await mobileDataManager.setConnectionMode('offline');
    await mobileDataManager.setConnectionMode('streaming');

    expect(platform.requests.createEventSource).toHaveBeenCalledTimes(2);
    expect(identifyResolve).not.toHaveBeenCalled();
    expect(identifyReject).not.toHaveBeenCalled();

    // The new stream delivers the first flags.
    emitPut(getEventSource(1));
    await flushPromises();

    expect(identifyResolve).toHaveBeenCalledTimes(1);
    expect(identifyReject).not.toHaveBeenCalled();
  });

  it('rejects a pending identify from an unrecoverable error of the new stream', async () => {
    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    await mobileDataManager.identify(identifyResolve, identifyReject, context, {
      waitForNetworkResults: true,
    });

    await mobileDataManager.setConnectionMode('offline');
    await mobileDataManager.setConnectionMode('streaming');

    expect(identifyResolve).not.toHaveBeenCalled();
    expect(identifyReject).not.toHaveBeenCalled();

    // The new stream fails with a 401. The stream reports it through the error filter.
    const createEventSource = platform.requests.createEventSource as jest.Mock;
    const { errorFilter } = createEventSource.mock.calls[1][1];
    errorFilter({ status: 401, message: 'Unauthorized' });

    expect(identifyReject).toHaveBeenCalledTimes(1);
    expect(identifyReject.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(identifyResolve).not.toHaveBeenCalled();
  });

  it('does not call the identify callbacks again after the identify has settled', async () => {
    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();

    await mobileDataManager.identify(identifyResolve, identifyReject, context, {
      waitForNetworkResults: true,
    });

    // The first stream completes the identify.
    emitPut(getEventSource(0));
    await flushPromises();
    expect(identifyResolve).toHaveBeenCalledTimes(1);

    // A later connection mode change must not reuse the settled callbacks.
    await mobileDataManager.setConnectionMode('offline');
    await mobileDataManager.setConnectionMode('streaming');
    emitPut(getEventSource(1));
    await flushPromises();

    expect(identifyResolve).toHaveBeenCalledTimes(1);
    expect(identifyReject).not.toHaveBeenCalled();
  });

  it('does not call the identify callbacks again after the identify has rejected', async () => {
    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();
    const createEventSource = platform.requests.createEventSource as jest.Mock;

    await mobileDataManager.identify(identifyResolve, identifyReject, context, {
      waitForNetworkResults: true,
    });

    await mobileDataManager.setConnectionMode('offline');
    await mobileDataManager.setConnectionMode('streaming');
    createEventSource.mock.calls[1][1].errorFilter({ status: 401, message: 'Unauthorized' });

    expect(identifyReject).toHaveBeenCalledTimes(1);

    // A later connection mode change must not reuse the rejected callbacks.
    await mobileDataManager.setConnectionMode('offline');
    await mobileDataManager.setConnectionMode('streaming');
    emitPut(getEventSource(2));
    createEventSource.mock.calls[2][1].errorFilter({ status: 401, message: 'Unauthorized' });
    await flushPromises();

    expect(identifyResolve).not.toHaveBeenCalled();
    expect(identifyReject).toHaveBeenCalledTimes(1);
  });

  it('does not let a stale stream clear a newer pending identify', async () => {
    const firstContext = Context.fromLDContext({ kind: 'user', key: 'first-user' });
    const secondContext = Context.fromLDContext({ kind: 'user', key: 'second-user' });
    const firstResolve = jest.fn();
    const firstReject = jest.fn();
    const secondResolve = jest.fn();
    const secondReject = jest.fn();

    // The first identify resolves from cache and leaves its stream active.
    flagManager.loadCached.mockResolvedValueOnce(true);
    await mobileDataManager.identify(firstResolve, firstReject, firstContext);
    expect(firstResolve).toHaveBeenCalledTimes(1);

    // Hold the second identify at its cache load.
    let releaseCache!: (loaded: boolean) => void;
    flagManager.loadCached.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        releaseCache = resolve;
      }),
    );
    const secondIdentify = mobileDataManager.identify(secondResolve, secondReject, secondContext, {
      waitForNetworkResults: true,
    });

    // An event from the first stream must not clear the second identify.
    emitPut(getEventSource(0));
    await flushPromises();

    releaseCache(false);
    await secondIdentify;
    await mobileDataManager.setConnectionMode('offline');
    await mobileDataManager.setConnectionMode('streaming');
    emitPut(getEventSource(2));
    await flushPromises();

    expect(secondResolve).toHaveBeenCalledTimes(1);
    expect(secondReject).not.toHaveBeenCalled();
  });

  it('does not settle an identify from a connection opened during its cache load', async () => {
    const context = Context.fromLDContext({ kind: 'user', key: 'test-user' });
    const identifyResolve = jest.fn();
    const identifyReject = jest.fn();
    const createEventSource = platform.requests.createEventSource as jest.Mock;

    let releaseCache!: (loaded: boolean) => void;
    flagManager.loadCached.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        releaseCache = resolve;
      }),
    );
    const identifyPromise = mobileDataManager.identify(identifyResolve, identifyReject, context);

    // A background and foreground cycle opens a connection before the cache load completes.
    await mobileDataManager.setConnectionMode('offline');
    await mobileDataManager.setConnectionMode('streaming');
    createEventSource.mock.calls[0][1].errorFilter({ status: 401, message: 'Unauthorized' });

    expect(identifyResolve).not.toHaveBeenCalled();
    expect(identifyReject).not.toHaveBeenCalled();

    // The cache hit still completes the identify after the early connection fails.
    releaseCache(true);
    await identifyPromise;

    expect(identifyResolve).toHaveBeenCalledTimes(1);
    expect(identifyReject).not.toHaveBeenCalled();
  });
});
