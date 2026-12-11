import {
  DataSourceErrorKind,
  Filesystem,
  internal,
  LDLogger,
  LDPollingError,
  Platform,
  subsystem as subsystemCommon,
} from '@launchdarkly/js-sdk-common';

import { FileSystemDataSourceConfiguration } from '../api';
import { LDDataSourceUpdates, LDFeatureStoreKindData } from '../api/subsystems';
import FileDataSource from './FileDataSource';

/**
 * Gives each item without a version the given version. Without it, every load gives such an item
 * the same version, and the client emits no update event when the item changes.
 */
function withLoadVersion(items: LDFeatureStoreKindData = {}, version: number) {
  // A null-prototype object, so that an item key such as __proto__ is an ordinary key.
  const result: LDFeatureStoreKindData = Object.create(null);
  Object.entries(items).forEach(([key, item]) => {
    result[key] = item.version === undefined ? { ...item, version } : item;
  });
  return result;
}

/**
 * An FDv2 synchronizer that loads flag and segment data from local files. It runs the FDv1 file
 * data source and sends each data set that the source loads as one full payload.
 *
 * The payload has an empty selector because file data does not come from LaunchDarkly. A later
 * streaming or polling synchronizer must not send it to LaunchDarkly as a basis.
 *
 * When the first load fails and `autoUpdate` is true, the synchronizer reports the state
 * Interrupted without an error. The file data source loads the files when they become good, and
 * an error state makes the data system replace the synchronizer. When `autoUpdate` is false, the
 * synchronizer reports the state Interrupted with an error, so that the data system can try
 * again. A load that fails after a successful load keeps the last good data.
 *
 * @internal
 */
export default class FileDataSynchronizerFDv2 implements subsystemCommon.DataSource {
  private readonly _filesystem: Filesystem;

  private _source?: FileDataSource;

  constructor(
    private readonly _options: FileSystemDataSourceConfiguration,
    platform: Platform,
    private readonly _logger?: LDLogger,
  ) {
    if (!_options.paths || _options.paths.length === 0) {
      throw new Error('FileDataSynchronizerFDv2: paths are required');
    }
    if (!platform.fileSystem) {
      throw new Error('FileDataSynchronizerFDv2: file system is required');
    }
    this._filesystem = platform.fileSystem;
  }

  start(
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystemCommon.DataSourceState, err?: any) => void,
  ): void {
    if (this._source) {
      return;
    }
    const { paths, yamlParser, autoUpdate = false } = this._options;
    const initMetadata = internal.initMetadataFromHeaders(undefined);
    let loadNumber = 0;

    // The file data source has already processed the items, so the processors do nothing.
    const payloadProcessor = new internal.PayloadProcessor(
      { flag: (flag) => flag, segment: (segment) => segment },
      (errorKind: DataSourceErrorKind, message: string) => {
        // An error in the payload fails the load. The file data source then keeps the last good
        // data and reports the failure.
        throw new LDPollingError(errorKind, message);
      },
      this._logger,
    );
    // A full payload without a selector is not a basis, so the synchronizer passes false.
    payloadProcessor.addPayloadListener((payload) =>
      dataCallback(false, { initMetadata, payload }),
    );
    const adaptor = internal.FDv1PayloadAdaptor(payloadProcessor).useSelector('');

    const updates: LDDataSourceUpdates = {
      init: (allData, callback) => {
        adaptor.processFullTransfer({
          flags: withLoadVersion(allData.features, loadNumber + 1),
          segments: withLoadVersion(allData.segments, loadNumber + 1),
        });
        loadNumber += 1;
        callback();
        statusCallback(subsystemCommon.DataSourceState.Valid);
      },
      // The file data source only sends complete data sets.
      upsert: (_kind, _data, callback) => callback(),
    };

    this._source = new FileDataSource(
      { paths, yamlParser, autoUpdate, logger: this._logger },
      this._filesystem,
      updates,
      undefined,
      (error) => {
        if (loadNumber > 0) {
          return;
        }
        if (autoUpdate) {
          statusCallback(subsystemCommon.DataSourceState.Interrupted);
        } else {
          statusCallback(
            subsystemCommon.DataSourceState.Interrupted,
            new LDPollingError(
              DataSourceErrorKind.InvalidData,
              `Failed to load files: ${error.message}`,
            ),
          );
        }
      },
    );
    this._source.start();
  }

  stop(): void {
    this._source?.stop();
  }
}
