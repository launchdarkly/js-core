// An initializer directive must still engage FDv1 when the payload is not a full basis.
import { internal } from '@launchdarkly/js-sdk-common';

import { createFDv2DataSource } from '../../../src/data_sources/fdv2/FDv2DataSource';

const { changeSet, shutdown } = internal;
type InitializerFactory = internal.InitializerFactory;
type SynchronizerFactory = internal.SynchronizerFactory;

const partialPayload: internal.Payload = {
  version: 1,
  state: 'selector-1',
  type: 'partial',
  updates: [],
};

function pendingSynchronizer(name: string): SynchronizerFactory {
  return {
    name,
    create: () => {
      let resolveRead: ((r: internal.FDv2SourceResult) => void) | undefined;
      return {
        next: jest.fn(
          () =>
            new Promise<internal.FDv2SourceResult>((resolve) => {
              resolveRead = resolve;
            }),
        ),
        close: jest.fn(() => {
          resolveRead?.(shutdown());
        }),
      };
    },
  };
}

it('engages FDv1 fallback when an initializer returns a directive on a partial payload', async () => {
  const secondInitializer = jest.fn();
  const first: InitializerFactory = {
    name: 'first',
    create: () => ({
      run: jest.fn().mockResolvedValue(
        changeSet(partialPayload, undefined, {
          fdv1Fallback: true,
          fdv1FallbackTtlMs: 60000,
        }),
      ),
      close: jest.fn(),
    }),
  };
  const second: InitializerFactory = {
    name: 'second',
    create: () => ({
      run: jest.fn(() => {
        secondInitializer();
        return Promise.resolve(
          changeSet({ ...partialPayload, type: 'full' }, undefined, { fdv1Fallback: false }),
        );
      }),
      close: jest.fn(),
    }),
  };
  const fdv1 = pendingSynchronizer('FDv1 Polling');
  const createFDv1 = jest.spyOn(fdv1, 'create');
  const source = createFDv2DataSource({
    initializerFactories: [first, second],
    synchronizerFactories: [pendingSynchronizer('primary')],
    fdv1FallbackSynchronizer: fdv1,
    logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
  });

  const running = source.start(jest.fn(), jest.fn(), () => undefined);
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });

  expect(secondInitializer).not.toHaveBeenCalled();
  expect(createFDv1).toHaveBeenCalledTimes(1);

  source.stop();
  await running;
});
