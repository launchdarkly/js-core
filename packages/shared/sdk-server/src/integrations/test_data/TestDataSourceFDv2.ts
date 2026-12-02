import { internal, subsystem } from '@launchdarkly/js-sdk-common';

import {
  createLegacyInitializer,
  createLegacySynchronizer,
} from '../../data_sources/fdv2/LegacySourceAdapter';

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
export default class TestDataSourceFDv2
  implements subsystem.DataSource, internal.Initializer, internal.Synchronizer
{
  private _started = false;

  private _orchestratorInitializer?: internal.Initializer;

  private _orchestratorSynchronizer?: internal.Synchronizer;

  private _dataCallback?: (basis: boolean, data: any) => void;

  private _initialFullPending = false;

  private _deliveredUpdateChangeSets = 0;

  private _pendingUpdateResolvers: Array<() => void> = [];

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

  start(
    dataCallback: (basis: boolean, data: any) => void,
    statusCallback: (status: subsystem.DataSourceState, err?: any) => void,
  ): void {
    if (this._started) {
      return;
    }
    this._started = true;

    if (this._role === 'initializer') {
      statusCallback(subsystem.DataSourceState.Valid);
      this._sendFullPayload(dataCallback);
      statusCallback(subsystem.DataSourceState.Closed);
      return;
    }

    this._dataCallback = dataCallback;
    this._initialFullPending = true;
    this._onStart(this);
    statusCallback(subsystem.DataSourceState.Valid);
    this._sendFullPayload(dataCallback);
  }

  private _sendFullPayload(dataCallback: (basis: boolean, data: any) => void): void {
    const payload = this._makeFullPayload();
    // The full payload always carries a selector, so the data system treats it as a basis.
    // After an initializer sends it, the data system does not run the next initializer.
    dataCallback(true, { payload });
  }

  /**
   * Sends a change payload to the data system and resolves when the
   * orchestrator has applied it. A change payload is not a basis.
   */
  sendPayload(payload: internal.Payload): Promise<void> {
    if (!this._dataCallback) {
      return Promise.resolve();
    }
    if (!this._orchestratorSynchronizer) {
      this._dataCallback(false, { payload });
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this._pendingUpdateResolvers.push(resolve);
      this._dataCallback?.(false, { payload });
    });
  }

  private _resolvePendingUpdates(): void {
    const resolvers = this._pendingUpdateResolvers;
    this._pendingUpdateResolvers = [];
    this._deliveredUpdateChangeSets = 0;
    resolvers.forEach((resolve) => resolve());
  }

  stop(): void {
    this._dataCallback = undefined;
    this._resolvePendingUpdates();
    this._onStop(this);
  }

  run(): Promise<internal.FDv2SourceResult> {
    if (this._role !== 'initializer') {
      return Promise.reject(new Error('A synchronizer cannot run as an initializer.'));
    }
    this._orchestratorInitializer ??= createLegacyInitializer(this);
    return this._orchestratorInitializer.run();
  }

  next(): Promise<internal.FDv2SourceResult> {
    if (this._role !== 'synchronizer') {
      return Promise.reject(new Error('An initializer cannot produce a synchronizer stream.'));
    }
    this._orchestratorSynchronizer ??= createLegacySynchronizer(this, 'testData');
    if (this._deliveredUpdateChangeSets > 0) {
      const applied = this._pendingUpdateResolvers.splice(0, this._deliveredUpdateChangeSets);
      this._deliveredUpdateChangeSets = 0;
      applied.forEach((resolve) => resolve());
    }
    const result = this._orchestratorSynchronizer.next();
    result.then((nextResult) => {
      if (nextResult.type === 'changeSet') {
        if (this._initialFullPending) {
          this._initialFullPending = false;
        } else {
          this._deliveredUpdateChangeSets += 1;
        }
      }
    });
    return result;
  }

  close(): void {
    // Always close through the adapter. It remembers the close, so a later
    // run() or next() returns shutdown, and it stops the source only once.
    if (this._role === 'initializer') {
      this._orchestratorInitializer ??= createLegacyInitializer(this);
      this._orchestratorInitializer.close();
      return;
    }
    this._orchestratorSynchronizer ??= createLegacySynchronizer(this, 'testData');
    this._orchestratorSynchronizer.close();
  }
}
