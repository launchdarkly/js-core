import { LDClientContext, LDLogger, Platform } from '../api';
import ApplicationTags from './ApplicationTags';
import ServiceEndpoints from './ServiceEndpoints';

/**
 * Basic configuration applicable to many SDK components for both server and
 * client SDKs.
 */
interface BasicConfiguration {
  tags?: ApplicationTags;

  logger?: LDLogger;

  /**
   * True if the SDK was configured to be completely offline.
   */
  offline?: boolean;

  /**
   * The configured SDK key.
   */
  sdkKey: string;

  /**
   * Defines the base service URIs used by SDK components.
   */
  serviceEndpoints: ServiceEndpoints;

  /**
   * Sets the initial reconnect delay for the streaming connection, in seconds.
   */
  streamInitialReconnectDelay?: number;

  /**
   * True when the SDK is configured to compress event payloads.
   */
  eventCompressionV2?: boolean;

  /**
   * True when the runtime enforces CORS, so a blocked compressed request looks like a
   * transport error and the retry sends the body uncompressed.
   */
  retryWithoutCompression?: boolean;
}

/**
 * The client context provides basic configuration and platform support which are required
 * when building SDK components.
 */
export default class ClientContext implements LDClientContext {
  basicConfiguration: BasicConfiguration;

  constructor(
    sdkKey: string,
    configuration: {
      logger?: LDLogger;
      offline?: boolean;
      serviceEndpoints: ServiceEndpoints;
      tags?: ApplicationTags;
      eventCompressionV2?: boolean;
      retryWithoutCompression?: boolean;
    },
    public readonly platform: Platform,
  ) {
    this.basicConfiguration = {
      tags: configuration.tags,
      logger: configuration.logger,
      offline: configuration.offline,
      serviceEndpoints: configuration.serviceEndpoints,
      eventCompressionV2: configuration.eventCompressionV2,
      retryWithoutCompression: configuration.retryWithoutCompression,
      sdkKey,
    };
  }
}
