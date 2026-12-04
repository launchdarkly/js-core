import { internal } from '@launchdarkly/js-sdk-common';

import { DataKind } from '../api/interfaces';
import {
  LDFeatureStoreDataStorage,
  LDFeatureStoreItem,
  LDKeyedFeatureStoreItem,
  LDTransactionalDataSourceUpdates,
  LDTransactionalFeatureStore,
} from '../api/subsystems';
import VersionedDataKinds from '../store/VersionedDataKinds';
import { computeDependencies } from './DataSourceUpdates';
import DependencyTracker from './DependencyTracker';
import NamespacedDataSet from './NamespacedDataSet';

/**
 * Dependency edges that live outside the LaunchDarkly data, such as those of the override layer's
 * entries. Given an item, adds it and everything that depends on it through those edges.
 *
 * @internal
 */
export interface ExternalDependencies {
  updateModifiedItems(
    inDependencySet: NamespacedDataSet<boolean>,
    namespace: string,
    key: string,
  ): void;
}

/**
 * @internal
 */
export default class TransactionalDataSourceUpdates implements LDTransactionalDataSourceUpdates {
  private readonly _dependencyTracker = new DependencyTracker();

  /**
   * @param _featureStore The store the data is written to.
   * @param _hasEventListeners Reports whether anything listens for flag changes.
   * @param _onChange Receives the key of each flag whose evaluation may have changed.
   * @param _externalDependencies Dependencies of definitions the data system does not hold. The
   * override layer supplies its entries' dependencies, so that a change to a LaunchDarkly item
   * also notifies the overridden flags that reference it.
   */
  constructor(
    private readonly _featureStore: LDTransactionalFeatureStore,
    private readonly _hasEventListeners: () => boolean,
    private readonly _onChange: (key: string) => void,
    private readonly _externalDependencies?: ExternalDependencies,
  ) {}

  init(
    allData: LDFeatureStoreDataStorage,
    callback: () => void,
    initMetadata?: internal.InitMetadata,
  ): void {
    this.applyChanges(true, allData, callback, initMetadata); // basis is true for init
  }

  upsert(kind: DataKind, data: LDKeyedFeatureStoreItem, callback: () => void): void {
    this.applyChanges(
      false, // basis is false for upserts
      {
        [kind.namespace]: {
          [data.key]: data,
        },
      },
      callback,
    );
  }

  applyChanges(
    basis: boolean,
    data: LDFeatureStoreDataStorage,
    callback: () => void,
    initMetadata?: internal.InitMetadata,
    selector?: string,
    persist?: boolean,
  ): void {
    const checkForChanges = this._hasEventListeners();
    const doApplyChanges = (oldData: LDFeatureStoreDataStorage) => {
      this._featureStore.applyChanges(
        basis,
        data,
        () => {
          // Defer change events so they execute after the callback.
          Promise.resolve().then(() => {
            if (basis) {
              this._dependencyTracker.reset();
            }

            Object.entries(data).forEach(([namespace, items]) => {
              Object.keys(items || {}).forEach((key) => {
                const item = items[key];
                this._dependencyTracker.updateDependenciesFrom(
                  namespace,
                  key,
                  computeDependencies(namespace, item),
                );
              });
            });

            if (checkForChanges) {
              const updatedItems = new NamespacedDataSet<boolean>();
              Object.keys(data).forEach((namespace) => {
                const oldDataForKind = oldData[namespace];
                const newDataForKind = data[namespace];
                // The copies have no prototype, so that a flag key such as __proto__ is an
                // ordinary key.
                let iterateData;
                if (basis) {
                  // for basis, need to iterate on all keys
                  iterateData = Object.assign(Object.create(null), oldDataForKind, newDataForKind);
                } else {
                  // for non basis, only need to iterate on keys in incoming data
                  iterateData = Object.assign(Object.create(null), newDataForKind);
                }
                Object.keys(iterateData).forEach((key) => {
                  this.addIfModified(
                    namespace,
                    key,
                    oldDataForKind && oldDataForKind[key],
                    newDataForKind && newDataForKind[key],
                    updatedItems,
                  );
                });
              });

              this.sendChangeEvents(updatedItems);
            }
          });
          callback?.();
        },
        initMetadata,
        selector,
        persist,
      );
    };

    let oldData = {};
    if (checkForChanges) {
      // record old data before making changes to use for change calculations
      this._featureStore.all(VersionedDataKinds.Features, (oldFlags) => {
        this._featureStore.all(VersionedDataKinds.Segments, (oldSegments) => {
          oldData = {
            [VersionedDataKinds.Features.namespace]: oldFlags,
            [VersionedDataKinds.Segments.namespace]: oldSegments,
          };
        });
      });
    }

    doApplyChanges(oldData);
  }

  addIfModified(
    namespace: string,
    key: string,
    oldValue: LDFeatureStoreItem | null | undefined,
    newValue: LDFeatureStoreItem,
    toDataSet: NamespacedDataSet<boolean>,
  ) {
    // The store applies each item of a change set, also when its version is lower than the
    // stored version. Thus an item with a different version, higher or lower, is modified.
    if (newValue && oldValue && newValue.version === oldValue.version) {
      return;
    }
    this._addAffectedItems(toDataSet, namespace, key);
  }

  /**
   * Adds the modified item and everything that depends on it to the set. The LaunchDarkly data
   * and the external dependencies each know their own edges, and a chain can cross between them
   * in either direction: an overridden flag can reference a LaunchDarkly segment, and a
   * LaunchDarkly flag can have an overridden prerequisite. Each newly reached item is therefore
   * expanded through both until nothing new is found.
   */
  private _addAffectedItems(toDataSet: NamespacedDataSet<boolean>, namespace: string, key: string) {
    if (!this._externalDependencies) {
      this._dependencyTracker.updateModifiedItems(toDataSet, namespace, key);
      return;
    }
    const pending: [string, string][] = [[namespace, key]];
    while (pending.length > 0) {
      const [pendingNamespace, pendingKey] = pending.pop()!;
      // Each tracker gets its own set: a tracker skips an item that is already in the set it is
      // given, so sharing one set would stop the second tracker at the starting item.
      const viaData = new NamespacedDataSet<boolean>();
      this._dependencyTracker.updateModifiedItems(viaData, pendingNamespace, pendingKey);
      const viaExternal = new NamespacedDataSet<boolean>();
      this._externalDependencies.updateModifiedItems(viaExternal, pendingNamespace, pendingKey);
      [viaData, viaExternal].forEach((reached) => {
        reached.enumerate((reachedNamespace, reachedKey) => {
          if (!toDataSet.get(reachedNamespace, reachedKey)) {
            toDataSet.set(reachedNamespace, reachedKey, true);
            pending.push([reachedNamespace, reachedKey]);
          }
        });
      });
    }
  }

  sendChangeEvents(dataSet: NamespacedDataSet<boolean>) {
    dataSet.enumerate((namespace, key) => {
      if (namespace === VersionedDataKinds.Features.namespace) {
        this._onChange(key);
      }
    });
  }
}
