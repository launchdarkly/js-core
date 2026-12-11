import { Context } from '@launchdarkly/js-sdk-common';

import { MODE_TABLE } from '../../src/datasource/ConnectionModeConfig';
import { createFDv2DataSource } from '../../src/datasource/fdv2/FDv2DataSource';
import { makeFDv2Requestor } from '../../src/datasource/fdv2/FDv2Requestor';
import { createSynchronizerSlot } from '../../src/datasource/fdv2/SourceManager';
import {
  createFDv2DataManagerBase,
  FDv2DataManagerBaseConfig,
  FDv2DataManagerControl,
} from '../../src/datasource/FDv2DataManagerBase';
import {
  BROWSER_TRANSITION_TABLE,
  MOBILE_TRANSITION_TABLE,
} from '../../src/datasource/ModeResolver';
import { namespaceForEnvironment } from '../../src/storage/namespaceUtils';

// The real StateDebounceManager runs here. Only the data sources and the
// network layer are mocks.
jest.mock('../../src/datasource/fdv2/FDv2DataSource');
jest.mock('../../src/storage/namespaceUtils');
jest.mock('../../src/datasource/fdv2/FDv2Requestor');
jest.mock('../../src/datasource/Requestor');
jest.mock('../../src/datasource/fdv2/FDv1PollingSynchronizer');

const mockCreateFDv2DataSource = createFDv2DataSource as jest.MockedFunction<
  typeof createFDv2DataSource
>;
const mockNamespaceForEnvironment = namespaceForEnvironment as jest.MockedFunction<
  typeof namespaceForEnvironment
>;
const mockMakeFDv2Requestor = makeFDv2Requestor as jest.MockedFunction<typeof makeFDv2Requestor>;

function makeBaseConfig(
  overrides: Partial<FDv2DataManagerBaseConfig> = {},
): FDv2DataManagerBaseConfig {
  return {
    platform: {
      requests: {
        fetch: jest.fn(),
        createEventSource: jest.fn(),
        getEventSourceCapabilities: jest.fn(),
      },
      encoding: {
        btoa: jest.fn((s: string) => Buffer.from(s, 'binary').toString('base64')),
      },
      crypto: { createHash: jest.fn(), randomUUID: jest.fn(() => 'test-uuid') },
      storage: undefined,
    } as any,
    flagManager: {
      setBootstrap: jest.fn(),
      applyChanges: jest.fn().mockResolvedValue(undefined),
    } as any,
    credential: 'test-credential',
    config: {
      logger: {
        error: jest.fn(),
        warn: jest.fn(),
        info: jest.fn(),
        debug: jest.fn(),
      },
      serviceEndpoints: {
        streaming: 'https://stream',
        polling: 'https://poll',
        events: 'https://events',
        analyticsEventPath: '/bulk',
        diagnosticEventPath: '/diagnostic',
        includeAuthorizationHeader: true,
      },
      withReasons: false,
      useReport: false,
      streamInitialReconnectDelay: 1,
      pollInterval: 300,
      dataSystem: undefined,
    } as any,
    baseHeaders: { authorization: 'test-credential' },
    emitter: { emit: jest.fn(), on: jest.fn(), off: jest.fn() } as any,
    transitionTable: MOBILE_TRANSITION_TABLE,
    foregroundMode: 'streaming',
    backgroundMode: undefined,
    modeTable: MODE_TABLE,
    sourceFactoryProvider: {
      createInitializerFactory: jest.fn(() => ({ create: jest.fn() })),
      createSynchronizerSlot: jest.fn(() => createSynchronizerSlot({ create: jest.fn() })),
    } as any,
    buildQueryParams: jest.fn(() => []),
    ...overrides,
  };
}

async function identify(manager: FDv2DataManagerControl): Promise<void> {
  await manager.identify(
    jest.fn(),
    jest.fn(),
    Context.fromLDContext({ kind: 'user', key: 'test-key' }),
  );
  await Promise.resolve();
  await Promise.resolve();
}

async function identifyWithBootstrap(manager: FDv2DataManagerControl): Promise<void> {
  await manager.identify(
    jest.fn(),
    jest.fn(),
    Context.fromLDContext({ kind: 'user', key: 'test-key' }),
    { bootstrap: {} } as any,
  );
}

async function waitForDebounce(): Promise<void> {
  jest.advanceTimersByTime(1000);
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockCreateFDv2DataSource.mockImplementation(
    () => ({ start: jest.fn(() => Promise.resolve()), close: jest.fn() }) as any,
  );
  mockNamespaceForEnvironment.mockResolvedValue('test-namespace');
  mockMakeFDv2Requestor.mockReturnValue({} as any);
});

afterEach(() => {
  jest.useRealTimers();
});

it('applies an override that matches the foreground mode after a background transition', async () => {
  const manager = createFDv2DataManagerBase(makeBaseConfig());
  await identify(manager);

  manager.setLifecycleState('background');
  await waitForDebounce();
  expect(manager.getCurrentMode()).toBe('offline');

  manager.setConnectionMode('streaming');
  await waitForDebounce();
  expect(manager.getCurrentMode()).toBe('streaming');

  manager.close();
});

it('returns to the foreground mode when an override set before identify is cleared', async () => {
  const manager = createFDv2DataManagerBase(
    makeBaseConfig({
      transitionTable: BROWSER_TRANSITION_TABLE,
      foregroundMode: 'one-shot',
    }),
  );
  manager.setConnectionMode('streaming');
  await identify(manager);
  expect(manager.getCurrentMode()).toBe('streaming');

  manager.setConnectionMode(undefined);
  await waitForDebounce();
  expect(manager.getCurrentMode()).toBe('one-shot');

  manager.close();
});

it('starts a data source when an offline override is cleared after a bootstrapped identify', async () => {
  const manager = createFDv2DataManagerBase(makeBaseConfig());
  manager.setConnectionMode('offline');
  await identifyWithBootstrap(manager);

  // Offline has no synchronizers, so the bootstrapped identify starts no data source.
  expect(mockCreateFDv2DataSource).not.toHaveBeenCalled();

  manager.setConnectionMode(undefined);
  await waitForDebounce();

  expect(mockCreateFDv2DataSource).toHaveBeenCalledTimes(1);
  expect(manager.getCurrentMode()).toBe('streaming');

  manager.close();
});

it('reports offline when the offline override repeats after a bootstrapped identify', async () => {
  const manager = createFDv2DataManagerBase(makeBaseConfig());
  manager.setConnectionMode('offline');
  await identifyWithBootstrap(manager);

  manager.setConnectionMode('offline');
  await waitForDebounce();

  expect(manager.getCurrentMode()).toBe('offline');
  expect(mockCreateFDv2DataSource).not.toHaveBeenCalled();

  manager.close();
});
