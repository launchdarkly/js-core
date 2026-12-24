import { DataSourceErrorKind, Filesystem, Platform } from '@launchdarkly/js-sdk-common';

import { FileSystemDataSourceConfiguration } from '../../src/api';
import FileDataInitializerFDv2 from '../../src/data_sources/fileDataInitilizerFDv2';
import { createBasicPlatform } from '../createBasicPlatform';
import TestLogger, { LogLevel } from '../Logger';
import MockFilesystem from './filedata/MockFilesystem';

// A YAML entry with no body parses to null, and the initializer keys entries by their map key,
// so the null reaches the payload processing step. That step must report it as invalid data,
// as it always has, rather than reject a promise nobody awaits.
it('reports a flag entry that is not an object as invalid data instead of rejecting', async () => {
  jest.useFakeTimers();
  const filesystem = new MockFilesystem();
  filesystem.set('/data/flags.json', '{"flags": {"my-flag": null}}');
  const platform: Platform = {
    ...createBasicPlatform(),
    fileSystem: filesystem as unknown as Filesystem,
  };
  const logger = new TestLogger();
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  try {
    const options: FileSystemDataSourceConfiguration = {
      type: 'file',
      paths: ['/data/flags.json'],
    };
    const initializer = new FileDataInitializerFDv2(options, platform, logger);
    const resultPromise = initializer.run();
    await jest.runAllTimersAsync();
    const result = await resultPromise;

    expect(result).toMatchObject({
      type: 'status',
      state: 'shutdown',
      errorInfo: {
        kind: DataSourceErrorKind.InvalidData,
      },
    });
    expect(result).not.toHaveProperty('payload');
    expect(logger.getCount(LogLevel.Error)).toBeGreaterThan(0);
    expect(rejections).toHaveLength(0);
  } finally {
    process.off('unhandledRejection', onRejection);
    jest.useRealTimers();
  }
});
