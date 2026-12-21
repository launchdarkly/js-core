import {
  DataSourceErrorKind,
  Filesystem,
  internal,
  LDLogger,
  LDPollingError,
  Platform,
  readErrorServerDirectedDelayMs,
} from '@launchdarkly/js-sdk-common';

import { FileSystemDataSourceConfiguration } from '../api';
import { Flag } from '../evaluation/data/Flag';
import { Segment } from '../evaluation/data/Segment';
import { processFlag, processSegment } from '../store/serialization';
import { fdv1FullTransferEvents, processProtocolEvents } from './fdv2/ProtocolEvents';
import { asError, errorFallback, failureClassOf } from './fdv2/SourceHelpers';
import {
  FileDataPolicy,
  FileReloader,
  KeyedItem,
  LoadFailure,
  parseDocumentByExtension,
  ReloadResult,
  YamlParser,
} from './filedata';
import { makeFlagWithValue } from './FileDataSource';

const {
  changeSet,
  errorInfoFromError,
  errorInfoFromInvalidData,
  interrupted,
  NO_FALLBACK,
  shutdown,
} = internal;

/**
 * How the FDv2 file data initializer translates its documents into data. This is the one place
 * where its rules differ from the other file-based sources.
 *
 * - The parser is chosen by file extension only.
 * - A `flagValues` entry becomes a flag that is on and serves the value by fallthrough, with
 *   version 1. The initializer runs once and has no previous load to compare against.
 * - A flag or segment entry is keyed by its map key, as the initializer has always merged it.
 * - The last definition of a key wins, across files and between the `flags` and `flagValues`
 *   members of one file.
 * - A configured file that does not exist fails the load.
 *
 * @internal
 */
export function fileDataInitializerPolicy(yamlParser?: YamlParser): FileDataPolicy {
  return {
    parseDocument: parseDocumentByExtension(yamlParser),
    makeFlagWithValue: (key, value) => makeFlagWithValue(key, value, 1),
    resolveDuplicateKey: () => 'keepLast',
    missingFile: 'fail',
    entryKey: (mapKey) => mapKey,
  };
}

function byKey<T>(items: KeyedItem<T>[]): { [key: string]: T } {
  // A null-prototype object, so that an item key such as __proto__ is an ordinary key.
  const result: { [key: string]: T } = Object.create(null);
  items.forEach(({ key, item }) => {
    result[key] = item;
  });
  return result;
}

/**
 * Loads flag/segment data from one or more files. Each file may contain `flags`
 * (full flag JSON) and/or `segments` keys, and also supports the `flagValues`
 * shorthand map (`{ [key]: value }`) for quickly defining single-variation flags,
 * the same shorthand supported by FDv1's `FileDataSource`.
 *
 * @remarks
 * This initializer runs once at startup and never reloads or diffs against
 * previously loaded data, so every flag generated from `flagValues` gets
 * `version: 1` - there is no version-bump-on-change behavior like FDv1 has.
 * Duplicate keys resolve last-value-wins (across files, and between a `flags`
 * and `flagValues` entry for the same key within one file) rather than being
 * rejected the way FDv1 does.
 *
 * @internal
 */
export default class FileDataInitializerFDv2 implements internal.Initializer {
  private _paths: Array<string>;
  private _logger: LDLogger | undefined;
  private _filesystem: Filesystem;
  private _yamlParser?: (data: string) => any;
  private _reloader?: FileReloader;
  private _started = false;
  private _closed = false;
  private _settle?: (result: internal.FDv2SourceResult) => void;

  constructor(options: FileSystemDataSourceConfiguration, platform: Platform, logger?: LDLogger) {
    this._validateInputs(options, platform);

    this._paths = options.paths;
    this._logger = logger;
    this._filesystem = platform.fileSystem!;
    this._yamlParser = options.yamlParser;
  }

  private _validateInputs(options: FileSystemDataSourceConfiguration, platform: Platform) {
    if (!options.paths || options.paths.length === 0) {
      throw new Error('FileDataInitializerFDv2: paths are required');
    }

    if (!platform.fileSystem) {
      throw new Error('FileDataInitializerFDv2: file system is required');
    }
  }

  private _settleWith(result: internal.FDv2SourceResult): void {
    this._settle?.(result);
  }

  private _shutdownWith(error: Error): void {
    this._settleWith(
      shutdown(
        errorInfoFromError(error),
        errorFallback(error),
        failureClassOf(error, true),
        readErrorServerDirectedDelayMs(error),
      ),
    );
  }

  private _interruptedWith(error: Error): void {
    this._settleWith(
      interrupted(
        errorInfoFromError(error),
        errorFallback(error),
        failureClassOf(error),
        false,
        readErrorServerDirectedDelayMs(error),
      ),
    );
  }

  private _performLoad(): void {
    const initMetadata = internal.initMetadataFromHeaders(undefined);

    const protocolHandler = internal.createProtocolHandler(
      {
        flag: (flag: Flag) => {
          processFlag(flag);
          return flag;
        },
        segment: (segment: Segment) => {
          processSegment(segment);
          return segment;
        },
      },
      this._logger,
    );

    const apply = (result: ReloadResult) => {
      let producedPayload = false;
      processProtocolEvents(
        protocolHandler,
        fdv1FullTransferEvents({
          segments: byKey(result.segments),
          flags: byKey(result.flags),
        }),
        {
          onPayload: (payload) => {
            producedPayload = true;
            // File data has no payload selector, so it never establishes a basis.
            this._settleWith(changeSet(payload, initMetadata, NO_FALLBACK));
          },
          onError: (errorKind, message) => {
            this._interruptedWith(new LDPollingError(errorKind, message));
          },
        },
        this._logger,
      );

      if (!producedPayload) {
        this._settleWith(
          interrupted(
            errorInfoFromInvalidData('The initializer returned no data.'),
            NO_FALLBACK,
            'normal',
          ),
        );
      }
    };

    const onFailure = (failure: LoadFailure) => {
      if (failure.kind === 'read') {
        this._logger?.error('Error loading files', failure.error);
        this._shutdownWith(
          new LDPollingError(
            DataSourceErrorKind.NetworkError,
            `Failed to load files: ${failure.error.message}`,
          ),
        );
        return;
      }
      this._logger?.error('File contained invalid data', failure.error);
      this._shutdownWith(
        new LDPollingError(DataSourceErrorKind.InvalidData, 'Malformed data in file response'),
      );
    };

    // The initializer loads once. It does not watch, debounce, or retry.
    this._reloader = new FileReloader({
      paths: this._paths,
      policy: fileDataInitializerPolicy(this._yamlParser),
      filesystem: this._filesystem,
      logger: this._logger,
      apply,
      onFailure,
      debounceDelayMs: 0,
      retryDelayMs: 0,
      skipUnchanged: false,
    });
    this._reloader.reloadNow();
  }

  run(): Promise<internal.FDv2SourceResult> {
    if (this._closed) {
      return Promise.resolve(shutdown());
    }
    if (this._started) {
      return Promise.reject(new Error('An initializer can only run once.'));
    }
    this._started = true;
    return new Promise<internal.FDv2SourceResult>((resolve) => {
      let settled = false;
      this._settle = (result) => {
        if (!settled) {
          settled = true;
          resolve(result);
        }
      };
      try {
        this._performLoad();
      } catch (err) {
        // A source that cannot start is an unexpected failure.
        this._settleWith(shutdown(errorInfoFromError(asError(err)), NO_FALLBACK, 'unexpected'));
      }
    });
  }

  close(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    // Settle before closing the reloader so a pending run resolves as a
    // graceful shutdown.
    this._settleWith(shutdown());
    this._settle = undefined;
    try {
      this._reloader?.close();
    } catch {
      // The pending run is already resolved. A static message keeps a hostile
      // thrown value from throwing while it is logged.
      this._logger?.warn('Failed to stop the file data initializer.');
    }
  }
}
