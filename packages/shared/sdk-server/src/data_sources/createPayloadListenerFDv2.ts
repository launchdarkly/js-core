import { internal, LDLogger, VoidFunction } from '@launchdarkly/js-sdk-common';

import { LDFeatureStoreDataStorage, LDTransactionalDataSourceUpdates } from '../api/subsystems';

const namespaceForKind = (kind: string) => {
  switch (kind) {
    case 'flag':
      return 'features';
    case 'segment':
      return 'segments';
    default:
      return kind;
  }
};

export interface DataCallbackContainer {
  initMetadata?: internal.InitMetadata;
  payload: internal.Payload;
  fallbackToFDv1?: boolean;
  fdv1FallbackTtlMs?: number;
  acknowledge?: () => void;
}

export const createPayloadListener =
  (
    dataSourceUpdates: LDTransactionalDataSourceUpdates,
    logger?: LDLogger,
    initializedCallback: VoidFunction = () => {},
    isInInitializerPhase: () => boolean = () => false,
    onFullPayloadApplied: VoidFunction = () => {},
  ) =>
  (dataContainer: DataCallbackContainer) => {
    const { initMetadata, payload, acknowledge } = dataContainer;
    if (payload.type === 'full') {
      logger?.debug('Initializing all data');
    } else if (payload.updates.length > 0) {
      logger?.debug('Applying updates');
    } else if (payload.type !== 'none') {
      logger?.debug('Payload had no updates, updating selector.');
      dataSourceUpdates.applyChanges(
        false,
        {},
        () => {
          acknowledge?.();
        },
        initMetadata,
        payload.state || undefined,
      );
      return;
    } else {
      logger?.debug('Payload had no updates, ignoring.');
      acknowledge?.();
      return;
    }

    // convert to LDFeatureStoreDataStorage structure
    const converted: LDFeatureStoreDataStorage = {};
    if (payload.type === 'full') {
      // A full payload replaces the complete data set, so it always provides the flag
      // namespace and the segment namespace. A persistent store clears only the
      // namespaces it receives, so a missing namespace keeps its old entries.
      converted.features = Object.create(null);
      converted.segments = Object.create(null);
    }
    payload.updates.forEach((it: internal.Update) => {
      const namespace = namespaceForKind(it.kind);
      if (!converted[namespace]) {
        // A null-prototype object, so that an item key such as __proto__ is an ordinary key.
        converted[namespace] = Object.create(null);
      }
      converted[namespace][it.key] = {
        version: it.version,
        ...(it.deleted && { deleted: it.deleted }),
        ...it.object,
      };

      if (it.deleted) {
        logger?.debug(`Deleting ${it.key} in ${it.kind}`);
      } else {
        logger?.debug(`Updating ${it.key} in ${it.kind}`);
      }
    });

    // TODO: SDK-1209 - SUpport initMetadata in FDv2 datasources
    dataSourceUpdates.applyChanges(
      payload.type === 'full',
      converted,
      () => {
        acknowledge?.();
        // Readiness runs before deferred failure handling for this payload.
        if (payload.state !== '' || (payload.type === 'full' && !isInInitializerPhase())) {
          initializedCallback();
        }
        if (payload.type === 'full') {
          onFullPayloadApplied();
        }
      },
      initMetadata,
      payload.state,
    );
  };
