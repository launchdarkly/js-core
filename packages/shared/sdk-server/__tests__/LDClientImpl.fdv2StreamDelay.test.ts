import { createFDv2DataSource } from '../src/data_sources/fdv2/FDv2DataSource';
import LDClientImpl from '../src/LDClientImpl';
import makeMockLogger from './mockLogger';
import { makeCallbacks, makeFDv2Platform } from './overrides/overridesTestSupport';

jest.mock('../src/data_sources/fdv2/FDv2DataSource', () => ({
  createFDv2DataSource: jest.fn(() => ({
    start: jest.fn(() => Promise.resolve()),
    stop: jest.fn(),
    inInitializerPhase: true,
  })),
}));

const mockedCreateFDv2DataSource = createFDv2DataSource as jest.MockedFunction<
  typeof createFDv2DataSource
>;

function createClient(dataSystem: any): LDClientImpl {
  return new LDClientImpl(
    'sdk-key',
    makeFDv2Platform(),
    {
      logger: makeMockLogger(),
      sendEvents: false,
      diagnosticOptOut: true,
      dataSystem,
    },
    makeCallbacks(),
  );
}

function streamingNormalInitialDelayMs(): number | undefined {
  expect(mockedCreateFDv2DataSource).toHaveBeenCalled();
  const config =
    mockedCreateFDv2DataSource.mock.calls[mockedCreateFDv2DataSource.mock.calls.length - 1][0];
  return config.synchronizerFactories.find((factory) => factory.name === 'StreamingDataSourceV2')
    ?.initialReconnectDelayMs;
}

it('wires streamInitialReconnectDelay into a custom streaming synchronizer', () => {
  const client = createClient({
    dataSource: {
      dataSourceOptionsType: 'custom',
      initializers: [],
      synchronizers: [
        { type: 'streaming', baseUri: 'http://stream', streamInitialReconnectDelay: 7 },
      ],
    },
    fdv1Fallback: null,
  });
  try {
    expect(streamingNormalInitialDelayMs()).toBe(7000);
  } finally {
    client.close();
  }
});

it('wires streamInitialReconnectDelay into a standard streaming synchronizer', () => {
  const client = createClient({
    dataSource: { dataSourceOptionsType: 'standard', streamInitialReconnectDelay: 9 },
  });
  try {
    expect(streamingNormalInitialDelayMs()).toBe(9000);
  } finally {
    client.close();
  }
});

it('wires streamInitialReconnectDelay into a streaming-only synchronizer', () => {
  const client = createClient({
    dataSource: { dataSourceOptionsType: 'streamingOnly', streamInitialReconnectDelay: 4 },
  });
  try {
    expect(streamingNormalInitialDelayMs()).toBe(4000);
  } finally {
    client.close();
  }
});
