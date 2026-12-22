import LDClientImpl from '../src/LDClientImpl';
import { createBasicPlatform } from './createBasicPlatform';
import makeMockLogger from './mockLogger';
import { fdv2FullPayload, makeCallbacks, singleValueFlag } from './overrides/overridesTestSupport';
import waitFor from './waitFor';

describe('FDv2 source errors', () => {
  let client: LDClientImpl;
  const callbacks = makeCallbacks();

  afterEach(() => {
    client?.close();
    jest.clearAllMocks();
  });

  it('logs a per-source 401 warning and initializes from a healthy fallback', async () => {
    const logger = makeMockLogger();
    const platform = createBasicPlatform();
    const body = fdv2FullPayload({ flag: singleValueFlag('flag', true) });
    platform.requests.fetch = jest.fn((url: string) => {
      if (url.startsWith('http://primary')) {
        return Promise.resolve({ status: 401, headers: new Headers(), text: async () => '' });
      }
      if (url.startsWith('http://fallback')) {
        return Promise.resolve({ status: 200, headers: new Headers(), text: async () => body });
      }
      return new Promise(() => {});
    });
    client = new LDClientImpl(
      'sdk-key',
      platform,
      {
        logger,
        sendEvents: false,
        diagnosticOptOut: true,
        dataSystem: {
          dataSource: {
            dataSourceOptionsType: 'custom',
            initializers: [{ type: 'polling', baseUri: 'http://primary' }],
            synchronizers: [{ type: 'polling', baseUri: 'http://fallback', pollInterval: 1000 }],
          },
          fdv1Fallback: null,
        },
      },
      callbacks,
    );

    await waitFor(() => (callbacks.onReady as jest.Mock).mock.calls.length > 0);
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(callbacks.onFailed).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Data source error'));
    expect(await client.boolVariation('flag', { key: 'user' }, false)).toBe(true);
  });
});
