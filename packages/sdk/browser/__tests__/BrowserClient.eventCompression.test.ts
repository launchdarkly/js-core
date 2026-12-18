import { AutoEnvAttributes, LDLogger } from '@launchdarkly/js-client-sdk-common';

import { makeClient } from '../src/BrowserClient';

const mockPlatformConstructor = jest.fn();

jest.mock('../src/platform/BrowserPlatform', () => ({
  __esModule: true,
  default: jest
    .fn()
    .mockImplementation((logger, options, storage, eventSourceFactory, enableEventCompression) => {
      mockPlatformConstructor(logger, options, storage, eventSourceFactory, enableEventCompression);
      const { makeBasicPlatform } = require('./BrowserClient.mocks');
      return makeBasicPlatform(options);
    }),
}));

let logger: LDLogger;

beforeEach(() => {
  jest.clearAllMocks();
  logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
});

function getWiredEnableEventCompression() {
  return mockPlatformConstructor.mock.calls[0][4];
}

it('passes enableEventCompression true through to the platform', () => {
  makeClient('client-side-id', { key: 'user-key', kind: 'user' }, AutoEnvAttributes.Disabled, {
    streaming: false,
    logger,
    diagnosticOptOut: true,
    enableEventCompression: true,
  });

  expect(getWiredEnableEventCompression()).toBe(true);
  expect(logger.warn).not.toHaveBeenCalled();
});

it('passes false to the platform when enableEventCompression is not configured', () => {
  makeClient('client-side-id', { key: 'user-key', kind: 'user' }, AutoEnvAttributes.Disabled, {
    streaming: false,
    logger,
    diagnosticOptOut: true,
  });

  expect(getWiredEnableEventCompression()).toBe(false);
});

it('passes false to the platform and warns for an enableEventCompression of the wrong type', () => {
  makeClient('client-side-id', { key: 'user-key', kind: 'user' }, AutoEnvAttributes.Disabled, {
    streaming: false,
    logger,
    diagnosticOptOut: true,
    // @ts-ignore
    enableEventCompression: 'yes',
  });

  expect(getWiredEnableEventCompression()).toBe(false);
  expect(logger.warn).toHaveBeenCalledWith(
    'Config option "enableEventCompression" should be of type boolean, got string, using default value',
  );
});
