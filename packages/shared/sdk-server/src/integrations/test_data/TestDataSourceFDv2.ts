import { internal } from '@launchdarkly/js-sdk-common';

import { asError } from '../../data_sources/fdv2/SourceHelpers';

const { changeSet, createAsyncQueue, NO_FALLBACK, shutdown } = internal;

/**
 * How the data system uses an FDv2 test data source.
 *
 * @internal
 */
export type TestDataSourceFDv2Role = 'initializer' | 'synchronizer';

/**
 * An FDv2 data source that gets its data from a `TestData` instance. It does not use the
 * network.
 *
 * As an initializer, the source sends one full payload of the current data and then closes. As a
 * synchronizer, the source sends one full payload of the current data. Then it sends each change
 * payload that the `TestData` instance gives to it, until it stops.
 *
 * Every payload carries a selector that increases with each payload that the `TestData` instance
 * makes. A full payload is therefore always a basis.
 *
 * @internal
 */
export default class TestDataSourceFDv2 implements internal.Initializer, internal.Synchronizer {
  private _started = false;

  private _closed = false;

  private _terminated = false;

  private _settle?: (result: internal.FDv2SourceResult) => void;

  private _queue = createAsyncQueue<internal.FDv2SourceResult>();

  private _pendingUpdateResolvers = new Set<() => void>();

  /**
   * @param _role How the data system uses this source.
   * @param _makeFullPayload Makes a full payload of the current test data.
   * @param _onStart Receives this source when it starts as a synchronizer.
   * @param _onStop Receives this source when it stops.
   */
  constructor(
    private readonly _role: TestDataSourceFDv2Role,
    private readonly _makeFullPayload: () => internal.Payload,
    private readonly _onStart: (source: TestDataSourceFDv2) => void,
    private readonly _onStop: (source: TestDataSourceFDv2) => void,
  ) {}

  private _settleWith(result: internal.FDv2SourceResult): void {
    this._settle?.(result);
  }

  private _unexpectedShutdown(error: unknown): internal.FDv2SourceResult {
    return shutdown(internal.errorInfoFromError(asError(error)), NO_FALLBACK, 'unexpected');
  }

  private _startSynchronizer(): void {
    if (this._started || this._closed) {
      return;
    }
    this._started = true;
    try {
      this._onStart(this);
      const payload = this._makeFullPayload();
      // The full payload always carries a selector, so the data system treats it as a basis.
      this._queue.put(changeSet(payload, undefined, NO_FALLBACK));
    } catch (err) {
      this._terminated = true;
      this._queue.close(this._unexpectedShutdown(err));
    }
  }

  /**
   * Sends a change payload to the data system and resolves when the data system
   * reports that it has applied it to the store. A change payload is not a basis.
   */
  sendPayload(payload: internal.Payload): Promise<void> {
    if (this._role !== 'synchronizer' || !this._started || this._closed || this._terminated) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const settle = () => {
        if (settled) {
          return;
        }
        settled = true;
        this._pendingUpdateResolvers.delete(settle);
        resolve();
      };
      this._pendingUpdateResolvers.add(settle);
      try {
        this._queue.put(changeSet(payload, undefined, NO_FALLBACK, false, {}, settle));
      } catch (err) {
        settle();
        throw err;
      }
    });
  }

  private _resolvePendingUpdates(): void {
    const resolvers = [...this._pendingUpdateResolvers];
    this._pendingUpdateResolvers.clear();
    resolvers.forEach((resolve) => resolve());
  }

  run(): Promise<internal.FDv2SourceResult> {
    if (this._role !== 'initializer') {
      return Promise.reject(new Error('A synchronizer cannot run as an initializer.'));
    }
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
        this._settleWith(changeSet(this._makeFullPayload(), undefined, NO_FALLBACK));
      } catch (err) {
        this._settleWith(this._unexpectedShutdown(err));
      }
    });
  }

  next(): Promise<internal.FDv2SourceResult> {
    if (this._role !== 'synchronizer') {
      return Promise.reject(new Error('An initializer cannot produce a synchronizer stream.'));
    }
    if (this._closed) {
      return Promise.resolve(shutdown());
    }
    this._startSynchronizer();
    return this._queue.take();
  }

  close(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._resolvePendingUpdates();
    try {
      this._onStop(this);
    } catch {
      // Pending reads must settle even when the stop hook fails.
    } finally {
      this._settleWith(shutdown());
      this._settle = undefined;
      this._queue.close(shutdown());
    }
  }
}
