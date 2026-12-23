import { DataSourceErrorKind, internal, Platform } from '@launchdarkly/js-sdk-common';

import FileDataInitializerFDv2 from '../../src/data_sources/fileDataInitilizerFDv2';
import { createBasicPlatform } from '../createBasicPlatform';
import TestLogger, { LogLevel } from '../Logger';
import MockFilesystem from './filedata/MockFilesystem';

// The FDv2 file data initializer chooses the parser by file extension only. A .yml or .yaml file
// uses the YAML parser, and every other file uses JSON.parse, whatever the content looks like.

const jsonDocument = '{"flagValues": {"flag1": "value1"}}';
const yamlDocument = 'flagValues:\n  flag1: value1\n';

function flagValueOf(result: internal.FDv2SourceResult, key: string): any {
  const { payload } = result as internal.ChangeSetResult;
  const update = payload.updates.find((item: any) => item.kind === 'flag' && item.key === key);
  return update?.object.variations[0];
}

describe('given a file data initializer over files with different extensions', () => {
  let filesystem: MockFilesystem;
  let platform: Platform;
  let logger: TestLogger;
  let yamlParser: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    filesystem = new MockFilesystem();
    platform = { ...createBasicPlatform(), fileSystem: filesystem };
    logger = new TestLogger();
    yamlParser = jest.fn(() => ({ flagValues: { flag1: 'from-yaml-parser' } }));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const load = async (
    path: string,
    data: string,
    withYamlParser: boolean = true,
  ): Promise<internal.FDv2SourceResult> => {
    filesystem.set(path, data);
    const initializer = new FileDataInitializerFDv2(
      { type: 'file', paths: [path], yamlParser: withYamlParser ? yamlParser : undefined },
      platform,
      logger,
    );
    const resultPromise = initializer.run();
    await jest.runAllTimersAsync();
    const result = await resultPromise;
    initializer.close();
    return result;
  };

  const expectMalformedDataFailure = (result: internal.FDv2SourceResult) => {
    expect(result).toMatchObject({
      type: 'status',
      state: 'shutdown',
      errorInfo: {
        kind: DataSourceErrorKind.InvalidData,
        message: 'Malformed data in file response',
      },
    });
    logger.expectMessages([{ level: LogLevel.Error, matches: /File contained invalid data/ }]);
  };

  it('parses a file without a YAML extension as JSON and does not consult the YAML parser', async () => {
    const result = await load('data.txt', jsonDocument);

    expect(result).toMatchObject({ type: 'changeSet' });
    expect(flagValueOf(result, 'flag1')).toEqual('value1');
    expect(yamlParser).not.toHaveBeenCalled();
  });

  it('reports malformed data for a .json file with YAML content even when a YAML parser is configured', async () => {
    const result = await load('data.json', yamlDocument);

    expectMalformedDataFailure(result);
    expect(yamlParser).not.toHaveBeenCalled();
  });

  it.each(['yml', 'yaml'])(
    'parses a .%s file with the YAML parser even when its content looks like JSON',
    async (extension) => {
      const result = await load(`data.${extension}`, jsonDocument);

      expect(yamlParser).toHaveBeenCalledWith(jsonDocument);
      expect(result).toMatchObject({ type: 'changeSet' });
      expect(flagValueOf(result, 'flag1')).toEqual('from-yaml-parser');
    },
  );

  it.each(['yml', 'yaml'])(
    'reports malformed data for a .%s file when no YAML parser is configured',
    async (extension) => {
      const result = await load(`data.${extension}`, jsonDocument, false);

      expectMalformedDataFailure(result);
      // The logged error names the file and the missing parser.
      logger.expectMessages([
        {
          level: LogLevel.Error,
          matches: new RegExp(
            `File contained invalid data.*Attempted to parse yaml file \\(data\\.${extension}\\) without parser\\.`,
          ),
        },
      ]);
    },
  );

  it('accepts a document whose members are not objects keyed by key', async () => {
    const result = await load('data.json', '{"flags": [], "flagValues": null, "segments": 0}');

    expect(result).toMatchObject({ type: 'changeSet' });
    expect((result as internal.ChangeSetResult).payload.updates).toEqual([]);
  });
});
