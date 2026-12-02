import {
  LDClientDataSystemOptions,
  LDEventSourceFactory,
  LDLogger,
  LDOptions as LDOptionsBase,
  LDStorage,
  ManualModeSwitching,
  OptionMessages,
  TypeValidator,
  TypeValidators,
} from '@launchdarkly/js-client-sdk-common';

import { LDPlugin } from './LDPlugin';

const DEFAULT_FLUSH_INTERVAL_SECONDS = 2;

/**
 * Data system options for the browser SDK.
 *
 * The browser SDK does not support automatic mode switching (lifecycle or
 * network-based). Use `false` (the default) to disable automatic switching,
 * or {@link ManualModeSwitching} to specify an explicit initial connection mode.
 *
 * This interface is not stable, and not subject to any backwards compatibility
 * guarantees or semantic versioning. It is in early access. If you want access
 * to this feature please join the EAP.
 * https://launchdarkly.com/docs/sdk/features/data-saving-mode
 */
export interface BrowserDataSystemOptions extends Omit<
  LDClientDataSystemOptions,
  'automaticModeSwitching'
> {
  automaticModeSwitching?: false | ManualModeSwitching;
}

/**
 * Initialization options for the LaunchDarkly browser SDK.
 */
export interface BrowserOptions extends Omit<LDOptionsBase, 'initialConnectionMode'> {
  /**
   * Configuration for the FDv2 data system. When present, the SDK uses
   * the FDv2 protocol for flag delivery instead of the default FDv1
   * protocol.
   *
   * The browser SDK restricts `automaticModeSwitching` to `false` or
   * {@link ManualModeSwitching} only -- automatic switching has no effect
   * in browser environments.
   *
   * This option is not stable, and not subject to any backwards compatibility
   * guarantees or semantic versioning. It is in early access. If you want access
   * to this feature please join the EAP.
   * https://launchdarkly.com/docs/sdk/features/data-saving-mode
   */
  dataSystem?: BrowserDataSystemOptions;
  /**
   * Whether the client should make a request to LaunchDarkly for Experimentation metrics (goals).
   *
   * This is true by default, meaning that this request will be made on every page load.
   * Set it to false if you are not using Experimentation and want to skip the request.
   */
  fetchGoals?: boolean;

  /**
   * A function which, if present, can change the URL in analytics events to something other
   * than the actual browser URL. It will be called with the current browser URL as a parameter,
   * and returns the value that should be stored in the event's `url` property.
   *
   * It may be useful to customize the `url` to provide specific meaning, incorporate
   * client-side routing concerns, or redact tokens or other info.
   */
  eventUrlTransformer?: (url: string) => string;

  /**
   * Whether or not to open a streaming connection to LaunchDarkly for live flag updates.
   *
   * If this is true, the client will always attempt to maintain a streaming connection; if false,
   * it never will. If you leave the value undefined (the default), the client will open a streaming
   * connection if you subscribe to `"change"` or `"change:flag-key"` events.
   *
   * This is equivalent to calling `client.setStreaming()` with the same value.
   */
  streaming?: boolean;

  /**
   * Determines if the SDK responds to entering different visibility states, such as foreground and background.
   * An example is flushing buffered events when going to the background.
   *
   * This is true by default. Generally speaking the SDK will be able to most reliably deliver
   * events with this setting on.
   *
   * It may be useful to disable for environments where not all window/document objects are
   * available, such as when running the SDK in a browser extension.
   */
  automaticBackgroundHandling?: boolean;

  /**
   * A list of plugins to be used with the SDK.
   */
  plugins?: LDPlugin[];

  /**
   * Custom storage implementation.
   *
   * Storage is used for caching flag values for a context as well as persisting
   * generated identifiers.
   *
   * By default the browser SDK uses `window.localStorage`.
   *
   * @remarks
   * If there is an issue with the storage implementation, then generated keys
   * and context caches may not be persisted. This will cause the SDK to generate
   * new keys and context caches on every startup. Implementations should not
   * throw; if one does, the SDK logs the error and degrades gracefully rather
   * than crashing the application.
   */
  storage?: LDStorage;

  /**
   * Custom EventSource implementation, used for the streaming connection.
   *
   * By default the browser SDK uses the native browser `EventSource`, which cannot send request
   * headers, cannot use a method other than GET, and has no read timeout. Set this to a factory
   * that produces an implementation supporting those features -- for instance the `fetch()`-based
   * one this package ships:
   *
   * ```javascript
   * import { fetchBrowserEventSource } from '@launchdarkly/js-client-sdk/fetch-eventsource';
   *
   * const options = { eventSource: fetchBrowserEventSource };
   * ```
   *
   * The `fetch()`-based EventSource has these other differences from the native one:
   *
   * - It never sends the `x-launchdarkly-tags` header on the streaming request. The LaunchDarkly
   *   streaming service's CORS allow-list does not include that header.
   * - It gives the SDK the HTTP status and headers of a failed streaming request. The SDK uses them
   *   to handle the failure. For example, it reports a 401 or 403 response as an error, not as a
   *   network failure. With the native EventSource, the SDK treats every streaming failure as a
   *   network failure and retries.
   * - It depends on `@launchdarkly/eventsource`, which is an optional dependency. If an install
   *   omits optional dependencies, install that package directly.
   *
   * @remarks
   * A factory should declare what its event sources support through the optional `capabilities`
   * property. The SDK only streams over POST (the FDv2 `usePost` option) or REPORT (the FDv1
   * `useReport` option), for example, when `capabilities.customMethod` is true; a factory that
   * declares nothing is treated as supporting nothing.
   */
  eventSource?: LDEventSourceFactory;

  /**
   * Set to true to opt in to compressing event payloads if the SDK supports it, since the
   * compression library may not be supported in the underlying SDK framework. If the compression
   * library is not supported, then event payloads are not compressed even if this option
   * is enabled.
   *
   * Defaults to false.
   *
   * @remarks
   * The browser SDK compresses event payloads with the `CompressionStream` web API. If the browser
   * does not provide `CompressionStream`, the SDK sends event payloads uncompressed.
   *
   * A compressed event request sends the `Content-Encoding` request header. Each server that
   * handles the event requests (the events endpoint, a proxy, or the Relay Proxy) must allow
   * this header in its CORS response (`Access-Control-Allow-Headers`). If a server does not
   * allow it, the browser blocks the event requests and the events are lost.
   */
  enableEventCompression?: boolean;
}

export interface ValidatedOptions {
  fetchGoals: boolean;
  eventUrlTransformer: (url: string) => string;
  streaming?: boolean;
  automaticBackgroundHandling: boolean;
  plugins: LDPlugin[];
  storage?: LDStorage;
  eventSource?: LDEventSourceFactory;
  enableEventCompression: boolean;
}

const optDefaults = {
  fetchGoals: true,
  eventUrlTransformer: (url: string) => url,
  streaming: undefined,
  automaticBackgroundHandling: true,
  plugins: [],
  storage: undefined,
  eventSource: undefined,
  enableEventCompression: false,
};

// A bare object check would accept a factory without a createEventSource function, and the
// failure would then surface as a TypeError at stream start instead of a warning here.
const eventSourceFactoryValidator: TypeValidator = {
  is: (u: unknown): boolean =>
    u !== null &&
    typeof u === 'object' &&
    typeof (u as Partial<LDEventSourceFactory>).createEventSource === 'function',
  getType: () => 'LDEventSourceFactory',
};

const validators: { [Property in keyof BrowserOptions]: TypeValidator | undefined } = {
  fetchGoals: TypeValidators.Boolean,
  eventUrlTransformer: TypeValidators.Function,
  streaming: TypeValidators.Boolean,
  automaticBackgroundHandling: TypeValidators.Boolean,
  plugins: TypeValidators.createTypeArray('LDPlugin', {}),
  storage: TypeValidators.Object,
  eventSource: eventSourceFactoryValidator,
  enableEventCompression: TypeValidators.Boolean,
};

function withBrowserDefaults(opts: BrowserOptions): BrowserOptions {
  const output = { ...opts };
  output.flushInterval ??= DEFAULT_FLUSH_INTERVAL_SECONDS;
  return output;
}

export function filterToBaseOptionsWithDefaults(opts: BrowserOptions): LDOptionsBase {
  const baseOptions: LDOptionsBase = withBrowserDefaults(opts);

  // Remove any browser specific configuration keys so we don't get warnings from
  // the base implementation for unknown configuration.
  Object.keys(optDefaults).forEach((key) => {
    delete (baseOptions as any)[key];
  });
  return baseOptions;
}

export default function validateBrowserOptions(
  opts: BrowserOptions,
  logger: LDLogger,
): ValidatedOptions {
  const output: ValidatedOptions = { ...optDefaults };

  Object.entries(validators).forEach((entry) => {
    const [key, validator] = entry as [keyof BrowserOptions, TypeValidator];
    const value = opts[key];
    if (value !== undefined) {
      if (validator.is(value)) {
        output[key as keyof ValidatedOptions] = value as any;
      } else {
        logger.warn(OptionMessages.wrongOptionType(key, validator.getType(), typeof value));
      }
    }
  });

  return output;
}
