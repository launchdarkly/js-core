import { internal } from '@launchdarkly/js-sdk-common';

import { createSourceManager } from '../../../src/data_sources/fdv2/SourceManager';

const { shutdown } = internal;
type InitializerFactory = internal.InitializerFactory;
type SynchronizerFactory = internal.SynchronizerFactory;

function initializerFactory(name: string): InitializerFactory {
  return {
    name,
    create: () => ({ run: jest.fn().mockResolvedValue(shutdown()), close: jest.fn() }),
  };
}

function synchronizerFactory(name: string): SynchronizerFactory {
  return {
    name,
    create: () => ({ next: jest.fn().mockResolvedValue(shutdown()), close: jest.fn() }),
  };
}

it('runs initializers in configuration order', () => {
  const manager = createSourceManager(
    [initializerFactory('first'), initializerFactory('second')],
    [],
    undefined,
    () => undefined,
  );

  expect(manager.getNextInitializer()).toBeDefined();
  expect(manager.currentName).toBe('first');
  expect(manager.getNextInitializer()).toBeDefined();
  expect(manager.currentName).toBe('second');
  expect(manager.getNextInitializer()).toBeUndefined();
  manager.close();
});

it('wraps synchronizer selection around the preference list', () => {
  const manager = createSourceManager(
    [],
    [synchronizerFactory('primary'), synchronizerFactory('fallback')],
    undefined,
    () => undefined,
  );

  expect(manager.getNextSynchronizer()).toBeDefined();
  expect(manager.currentName).toBe('primary');
  expect(manager.getNextSynchronizer()).toBeDefined();
  expect(manager.currentName).toBe('fallback');
  expect(manager.getNextSynchronizer()).toBeDefined();
  expect(manager.currentName).toBe('primary');
  manager.close();
});

it('selects only FDv1 after a directive', () => {
  const manager = createSourceManager(
    [],
    [synchronizerFactory('primary')],
    synchronizerFactory('fdv1'),
    () => undefined,
  );

  manager.fdv1Fallback();
  expect(manager.getNextSynchronizer()).toBeDefined();

  expect(manager.currentName).toBe('fdv1');
  expect(manager.isCurrentFDv1Fallback).toBe(true);
  manager.close();
});

it('closes the active source before selecting another', () => {
  const close = jest.fn();
  const factory: SynchronizerFactory = {
    name: 'primary',
    create: () => ({ next: jest.fn(), close }),
  };
  const manager = createSourceManager([], [factory], undefined, () => undefined);
  manager.getNextSynchronizer();

  manager.close();

  expect(close).toHaveBeenCalledTimes(1);
});
