# Changelog

## [4.14.9](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.14.8...js-client-sdk-v4.14.9) (2026-12-23)


### Bug Fixes

* prevent client identify from crashing when bootstrap data is null or malformed ([#2175](https://github.com/launchdarkly/js-core/issues/2175)) ([4f3996f](https://github.com/launchdarkly/js-core/commit/4f3996f4514cad1064cea58d39d346410fc39a5a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.36.0 to 1.36.1
  * optionalDependencies
    * @launchdarkly/eventsource bumped from 0.2.8 to 0.2.9

## [4.14.8](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.14.7...js-client-sdk-v4.14.8) (2026-12-17)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.35.7 to 1.36.0
  * optionalDependencies
    * @launchdarkly/eventsource bumped from 0.2.7 to 0.2.8

## [4.14.7](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.14.6...js-client-sdk-v4.14.7) (2026-12-11)


### Bug Fixes

* **docs:** Remove experimental notices from FDv2 data system APIs ([#2280](https://github.com/launchdarkly/js-core/issues/2280)) ([5626159](https://github.com/launchdarkly/js-core/commit/56261592b419d346f885d39d5e746fadc0f6382f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.35.6 to 1.35.7

## [4.14.6](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.14.5...js-client-sdk-v4.14.6) (2026-12-08)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.35.5 to 1.35.6
  * optionalDependencies
    * @launchdarkly/eventsource bumped from 0.2.6 to 0.2.7

## [4.14.5](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.14.4...js-client-sdk-v4.14.5) (2026-12-01)


### Bug Fixes

* Stop sending the unsupported payload filter on FDv2 requests ([#2249](https://github.com/launchdarkly/js-core/issues/2249)) ([60b89ad](https://github.com/launchdarkly/js-core/commit/60b89ad5b7ff5a6a2907b051b87406d14f876e2e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.35.4 to 1.35.5
  * optionalDependencies
    * @launchdarkly/eventsource bumped from 0.2.5 to 0.2.6

## [4.14.4](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.14.3...js-client-sdk-v4.14.4) (2026-11-20)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.35.3 to 1.35.4

## [4.14.3](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.14.2...js-client-sdk-v4.14.3) (2026-11-18)


### Bug Fixes

* prevent browser goal tracking from restarting after close ([#2172](https://github.com/launchdarkly/js-core/issues/2172)) ([fa24a61](https://github.com/launchdarkly/js-core/commit/fa24a6125a3804747465da2c65f21295a082e695))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.35.2 to 1.35.3
  * optionalDependencies
    * @launchdarkly/eventsource bumped from 0.2.4 to 0.2.5

## [4.14.2](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.14.1...js-client-sdk-v4.14.2) (2026-11-06)


### Bug Fixes

* Keep JSDoc in sdk-client declarations and show inherited LDClient docs ([#2181](https://github.com/launchdarkly/js-core/issues/2181)) ([09b5f99](https://github.com/launchdarkly/js-core/commit/09b5f99ba0f605f1d809411cd2a8762189e947a7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.35.1 to 1.35.2
  * optionalDependencies
    * @launchdarkly/eventsource bumped from 0.2.3 to 0.2.4

## [4.14.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.14.0...js-client-sdk-v4.14.1) (2026-11-04)


### Bug Fixes

* **js-client-sdk:** better handling for event batches over 64 kb ([3a6c08a](https://github.com/launchdarkly/js-core/commit/3a6c08aa83b99f27dbbf08c6af458c675f1e1723))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.35.0 to 1.35.1
  * optionalDependencies
    * @launchdarkly/eventsource bumped from 0.2.2 to 0.2.3

## [4.14.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.13.1...js-client-sdk-v4.14.0) (2026-11-02)


### Features

* Add a shared WebSocket base to the contract test utils and use it in the browser contract tests ([#2136](https://github.com/launchdarkly/js-core/issues/2136)) ([af2f096](https://github.com/launchdarkly/js-core/commit/af2f096c72a198ceb5beda50437068aa6d354006))
* Add an opt-in fetch-based EventSource entry to the browser SDK ([#2033](https://github.com/launchdarkly/js-core/issues/2033)) ([7a21f6f](https://github.com/launchdarkly/js-core/commit/7a21f6f717acd88a45d2a97e634126cb7d263630))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.34.1 to 1.35.0

## [4.13.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.13.0...js-client-sdk-v4.13.1) (2026-10-27)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.34.0 to 1.34.1

## [4.13.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.12.0...js-client-sdk-v4.13.0) (2026-10-16)


### Features

* Add eventSource factory and usePost options to the client-side SDK common ([#2032](https://github.com/launchdarkly/js-core/issues/2032)) ([f514d5b](https://github.com/launchdarkly/js-core/commit/f514d5bc1fd7c995ed63e7eae3ff4624889ea941))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.33.0 to 1.34.0

## [4.12.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.11.2...js-client-sdk-v4.12.0) (2026-10-14)


### Features

* conform FDv1 streaming and polling data sources to the RETRY spec ([#2098](https://github.com/launchdarkly/js-core/issues/2098)) ([0d5e30d](https://github.com/launchdarkly/js-core/commit/0d5e30d1d9c904c1b34020075d397b06523a5c3a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.32.5 to 1.33.0

## [4.11.2](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.11.1...js-client-sdk-v4.11.2) (2026-10-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.32.4 to 1.32.5

## [4.11.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.11.0...js-client-sdk-v4.11.1) (2026-10-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.32.3 to 1.32.4

## [4.11.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.10.4...js-client-sdk-v4.11.0) (2026-09-30)


### Bug Fixes

* default the built-in EventSource backoff bounds when they are omitted ([#2059](https://github.com/launchdarkly/js-core/issues/2059)) ([a80e7ee](https://github.com/launchdarkly/js-core/commit/a80e7ee89736f69eb0d3b7080c03759dbb8de6a5))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.32.2 to 1.32.3

## [4.10.4](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.10.3...js-client-sdk-v4.10.4) (2026-09-29)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.32.1 to 1.32.2

## [4.10.3](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.10.2...js-client-sdk-v4.10.3) (2026-09-22)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.32.0 to 1.32.1

## [4.10.2](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.10.1...js-client-sdk-v4.10.2) (2026-09-11)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.31.0 to 1.32.0

## [4.10.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.10.0...js-client-sdk-v4.10.1) (2026-09-08)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.30.2 to 1.31.0

## [4.10.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.9.4...js-client-sdk-v4.10.0) (2026-08-26)


### Features

* wire fdv1-fallback capability into node-client, browser, and react-native contract-test entities ([#1858](https://github.com/launchdarkly/js-core/issues/1858)) ([462c950](https://github.com/launchdarkly/js-core/commit/462c95098d2143802939cd010cfacd39e26a1c22))

## [4.9.4](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.9.3...js-client-sdk-v4.9.4) (2026-08-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.30.1 to 1.30.2

## [4.9.3](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.9.2...js-client-sdk-v4.9.3) (2026-07-22)


### Bug Fixes

* add defensive cycle guard to prerequisite evaluation ([#1816](https://github.com/launchdarkly/js-core/issues/1816)) ([9426b42](https://github.com/launchdarkly/js-core/commit/9426b42dbb5e96914c62462ff7281ec6e24727b3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.30.0 to 1.30.1

## [4.9.2](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.9.1...js-client-sdk-v4.9.2) (2026-07-21)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.29.1 to 1.30.0

## [4.9.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.9.0...js-client-sdk-v4.9.1) (2026-06-29)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.29.0 to 1.29.1

## [4.9.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.8.1...js-client-sdk-v4.9.0) (2026-06-08)


### Data saving mode (FDv2) Early Access

This release adds support for our second generation flag delivery protocol, also known as data saving mode. The SDK uses the first generation protocol unless you set the `dataSystem` option, which opts into the new protocol. Applications that do not set `dataSystem` are unaffected.

**This is an Early Access feature.** The `dataSystem` configuration surface is subject to change without notice and is not covered by the SDK's semantic-versioning guarantees until it graduates to GA.

#### Default

An empty `dataSystem` opts in with default behavior: a streaming connection for real-time flag updates, with polling as a fallback.

```js
import { createClient } from '@launchdarkly/js-client-sdk';

const client = createClient('my-client-side-id', context, {
  dataSystem: {},
});
```

#### Single connection mode

To keep the SDK in a single connection mode, use manual mode switching and set the initial connection mode (`streaming`, `polling`, or `offline`):

```js
const client = createClient('my-client-side-id', context, {
  dataSystem: {
    automaticModeSwitching: { type: 'manual', initialConnectionMode: 'polling' },
  },
});
```

The browser SDK does not switch connection modes automatically; `automaticModeSwitching` accepts only `false` or a manual mode. You can also change the mode at runtime with `client.setConnectionMode(mode)`.


### Features

* Prepare FDv2 EAP for browser and React Native SDKs ([#1419](https://github.com/launchdarkly/js-core/issues/1419)) ([6ee9c51](https://github.com/launchdarkly/js-core/commit/6ee9c515fe9aaf999fd7f0eb722d6df9a2d208d8))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.28.1 to 1.29.0

## [4.8.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.8.0...js-client-sdk-v4.8.1) (2026-06-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.28.0 to 1.28.1

## [4.8.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.7.3...js-client-sdk-v4.8.0) (2026-06-01)


### Features

* **js-client-sdk:** add ability to customize storage impl ([#1404](https://github.com/launchdarkly/js-core/issues/1404)) ([77864cb](https://github.com/launchdarkly/js-core/commit/77864cb04f737c8aab4476422a2a2422c7be978c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.27.2 to 1.28.0

## [4.7.3](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.7.2...js-client-sdk-v4.7.3) (2026-05-28)


### Bug Fixes

* Ensure FDv2 waits for network results instead of cached results. ([#1397](https://github.com/launchdarkly/js-core/issues/1397)) ([142da36](https://github.com/launchdarkly/js-core/commit/142da363702264debef25796f92760b8ec6ab342))

## [4.7.2](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.7.1...js-client-sdk-v4.7.2) (2026-05-26)


### Bug Fixes

* **sdk-client:** `executeAfterTrack` ordering ([58e063b](https://github.com/launchdarkly/js-core/commit/58e063bad4651e25beea644425bea23a20f4870f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.27.1 to 1.27.2

## [4.7.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.7.0...js-client-sdk-v4.7.1) (2026-05-21)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.27.0 to 1.27.1

## [4.7.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.6.5...js-client-sdk-v4.7.0) (2026-05-19)


### Features

* wire registerDebugOverrides through client common ([#1368](https://github.com/launchdarkly/js-core/issues/1368)) ([9011c2a](https://github.com/launchdarkly/js-core/commit/9011c2a76f7460770efe3c07b3e16338b647d9df))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.26.3 to 1.27.0

## [4.6.5](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.6.4...js-client-sdk-v4.6.5) (2026-05-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.26.2 to 1.26.3

## [4.6.4](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.6.3...js-client-sdk-v4.6.4) (2026-04-30)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.26.1 to 1.26.2

## [4.6.3](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.6.2...js-client-sdk-v4.6.3) (2026-04-24)


### Bug Fixes

* enabling eslint `ban-types` rule and fixed string typing ([#1313](https://github.com/launchdarkly/js-core/issues/1313)) ([f6d907f](https://github.com/launchdarkly/js-core/commit/f6d907f1a65abd0b41827f3c827e6dad896b16b1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.26.0 to 1.26.1

## [4.6.2](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.6.1...js-client-sdk-v4.6.2) (2026-04-23)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.25.0 to 1.26.0

## [4.6.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.6.0...js-client-sdk-v4.6.1) (2026-04-21)


### Bug Fixes

* correct typeof comparisons in browser SDK ([#1301](https://github.com/launchdarkly/js-core/issues/1301)) ([f4bd636](https://github.com/launchdarkly/js-core/commit/f4bd6369e03353f38abfdf1b4b8ef90aa7c79ffb))
* **js-client-sdk:** better `undefined` handling ([#1303](https://github.com/launchdarkly/js-core/issues/1303)) ([4818678](https://github.com/launchdarkly/js-core/commit/4818678282bc6aa54aca00c2d1cb02d2a6b14bf8))

## [4.6.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.5.0...js-client-sdk-v4.6.0) (2026-04-17)


### Features

* adding start() method to common client sdk package ([#1244](https://github.com/launchdarkly/js-core/issues/1244)) ([7f5f468](https://github.com/launchdarkly/js-core/commit/7f5f468f93eaa4655d1432af5e7bf8819104700a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.24.0 to 1.25.0

## [4.5.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.4.1...js-client-sdk-v4.5.0) (2026-04-14)


### Features

* add retry logic to FDv2 polling initializer ([#1230](https://github.com/launchdarkly/js-core/issues/1230)) ([fe8bd37](https://github.com/launchdarkly/js-core/commit/fe8bd375af48edfcfe83822bbbbe4546551c90d9))
* expose setConnectionMode on browser SDK ([#1232](https://github.com/launchdarkly/js-core/issues/1232)) ([9019808](https://github.com/launchdarkly/js-core/commit/9019808edd5f78cbddd9b031da1589cbaa49938f))
* FDv2 contract test wiring, suppressions, and example app, cleanup configuration exports. ([#1225](https://github.com/launchdarkly/js-core/issues/1225)) ([c67c5f6](https://github.com/launchdarkly/js-core/commit/c67c5f65f92e39d2e311b26d025a4b90112f2e4f))
* wire FDv2 data manager into BrowserClient ([#1222](https://github.com/launchdarkly/js-core/issues/1222)) ([0b855f0](https://github.com/launchdarkly/js-core/commit/0b855f0be6ad5fd086f293603d7880992d41452e))


### Bug Fixes

* FDv2 - Support dynamic reconnect URL for streaming. Handle 'error' event types for SSE. ([#1252](https://github.com/launchdarkly/js-core/issues/1252)) ([4ef6cdd](https://github.com/launchdarkly/js-core/commit/4ef6cdd3f07a15e9a6b3b831defcf41d10e6334b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.23.0 to 1.24.0

## [4.4.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.4.0...js-client-sdk-v4.4.1) (2026-03-23)


### Bug Fixes

* Report data source state as valid after bootstrap ([#1203](https://github.com/launchdarkly/js-core/issues/1203)) ([b00889f](https://github.com/launchdarkly/js-core/commit/b00889fa4f8018b982bb252b1156c858cd48898e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.22.0 to 1.23.0

## [4.4.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.3.1...js-client-sdk-v4.4.0) (2026-03-16)


### Features

* Add experimental FDv2 configuration (unused) ([#1169](https://github.com/launchdarkly/js-core/issues/1169)) ([c7130cc](https://github.com/launchdarkly/js-core/commit/c7130ccabe19a699b3c14dc949432ef1afb37b3d))
* create @launchdarkly/js-contract-test-utils package ([#1163](https://github.com/launchdarkly/js-core/issues/1163)) ([2de5c27](https://github.com/launchdarkly/js-core/commit/2de5c275928aa7f38b51704a62c77931410b1eba))


### Bug Fixes

* Allow 0 status code to be handled by the streaming error filter. ([d96b46b](https://github.com/launchdarkly/js-core/commit/d96b46b01331842647f71cccfaf70ab104029849))
* Improve error handling for FDv2 streaming ([d96b46b](https://github.com/launchdarkly/js-core/commit/d96b46b01331842647f71cccfaf70ab104029849))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.21.0 to 1.22.0

## [4.3.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.3.0...js-client-sdk-v4.3.1) (2026-03-04)


### Bug Fixes

* **js-client-sdk:** switching context does not update streaming connection ([#1153](https://github.com/launchdarkly/js-core/issues/1153)) ([b894ac2](https://github.com/launchdarkly/js-core/commit/b894ac29b3d054f88d4e0c3ee24fcb59ea53cca9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.20.0 to 1.21.0

## [4.3.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.2.1...js-client-sdk-v4.3.0) (2026-02-25)


### Features

* Consolidate endpoint paths. Add FDv2 endpoints. ([#1125](https://github.com/launchdarkly/js-core/issues/1125)) ([297ef9d](https://github.com/launchdarkly/js-core/commit/297ef9d2793cdd750a9050674137257d6e18c809))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.19.1 to 1.20.0

## [4.2.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.2.0...js-client-sdk-v4.2.1) (2026-02-25)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.19.0 to 1.19.1

## [4.2.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.1.1...js-client-sdk-v4.2.0) (2026-02-24)


### Features

* move bootstrap capability to js-client-common (SDK-1874) ([#1113](https://github.com/launchdarkly/js-core/issues/1113)) ([baa8ab4](https://github.com/launchdarkly/js-core/commit/baa8ab43898be51a498c2a8238e466f5194c2698))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.18.1 to 1.19.0

## [4.1.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.1.0...js-client-sdk-v4.1.1) (2026-02-23)


### Bug Fixes

* Automatically stream when individual flag event listeners are re… ([#1114](https://github.com/launchdarkly/js-core/issues/1114)) ([c15b7a8](https://github.com/launchdarkly/js-core/commit/c15b7a8aba3712f3b077722d0df11443b58d4e0c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.18.0 to 1.18.1

## [4.1.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.0.0...js-client-sdk-v4.1.0) (2026-02-19)


### Features

* **browser:** use shared readFlagsFromBootstrap from js-client-sdk-common ([#1107](https://github.com/launchdarkly/js-core/issues/1107)) ([68fe311](https://github.com/launchdarkly/js-core/commit/68fe311c5c655a831df69abbd8f0eb543cf9333d))

## [4.0.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v4.0.0...js-client-sdk-v4.0.0) (2026-02-19)


### Features

* **browser:** use shared readFlagsFromBootstrap from js-client-sdk-common ([#1107](https://github.com/launchdarkly/js-core/issues/1107)) ([68fe311](https://github.com/launchdarkly/js-core/commit/68fe311c5c655a831df69abbd8f0eb543cf9333d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.17.2 to 1.18.0

## [4.0.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.13.1...js-client-sdk-v4.0.0) (2026-02-04)


### ⚠ BREAKING CHANGES

* release js-client-sdk v4 ([#1093](https://github.com/launchdarkly/js-core/issues/1093))

### Features

* release js-client-sdk v4 ([#1093](https://github.com/launchdarkly/js-core/issues/1093)) ([1457793](https://github.com/launchdarkly/js-core/commit/1457793489aeb94113e796b47a80c222975096c3))

## [0.13.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.13.0...js-client-sdk-v0.13.1) (2026-02-03)


### Bug Fixes

* js-client-sdk bootstrap data parsed 2x ([#1077](https://github.com/launchdarkly/js-core/issues/1077)) ([2afaee0](https://github.com/launchdarkly/js-core/commit/2afaee09a5b248d15812ceadfb7d55a6e7732b92))

## [0.13.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.12.1...js-client-sdk-v0.13.0) (2026-01-21)


### ⚠ BREAKING CHANGES

* remove 3.x compatability layer ([#1063](https://github.com/launchdarkly/js-core/issues/1063))

### Features

* remove 3.x compatability layer ([#1063](https://github.com/launchdarkly/js-core/issues/1063)) ([a471805](https://github.com/launchdarkly/js-core/commit/a471805924784fd80ce7a60c7c4df1d967cfb117))


### Bug Fixes

* update LDClient to not require context key for client side identify methods ([#1045](https://github.com/launchdarkly/js-core/issues/1045)) ([0cf7660](https://github.com/launchdarkly/js-core/commit/0cf76600af7fb5b3ef42d4e2b4cb73a27443a5e3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.17.1 to 1.17.2

## [0.12.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.12.0...js-client-sdk-v0.12.1) (2026-01-08)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.17.0 to 1.17.1

## [0.12.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.11.0...js-client-sdk-v0.12.0) (2026-01-06)


### Features

* add legacy storage key cleanup functionality ([#1043](https://github.com/launchdarkly/js-core/issues/1043)) ([fe4725e](https://github.com/launchdarkly/js-core/commit/fe4725e24917fe795cee448383b4fe8fa8b4b56f))
* add waitForInitialization to RN SDK ([#1048](https://github.com/launchdarkly/js-core/issues/1048)) ([13ce456](https://github.com/launchdarkly/js-core/commit/13ce456d9e3a5bcf043734f757415d4856034257))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.16.0 to 1.17.0

## [0.11.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.10.0...js-client-sdk-v0.11.0) (2025-12-18)


### ⚠ BREAKING CHANGES

* align browser v4 intialization flow to specs ([#1040](https://github.com/launchdarkly/js-core/issues/1040))

### Features

* adding support for debug override plugins ([#1033](https://github.com/launchdarkly/js-core/issues/1033)) ([17f5e7d](https://github.com/launchdarkly/js-core/commit/17f5e7d7d11d502d54a6ccf88aea6bec3e4b775c))
* allow clients to evaluate bootstrapped flags when not ready ([#1036](https://github.com/launchdarkly/js-core/issues/1036)) ([9b4542a](https://github.com/launchdarkly/js-core/commit/9b4542a722e5d19e123e860faef113d134dad47c))
* implement `waitForInitialization` for browser sdk 4.x ([#1028](https://github.com/launchdarkly/js-core/issues/1028)) ([156532a](https://github.com/launchdarkly/js-core/commit/156532aea3ec39635dab21dbab125c81fc31a3f5))


### Code Refactoring

* align browser v4 intialization flow to specs ([#1040](https://github.com/launchdarkly/js-core/issues/1040)) ([eff6a55](https://github.com/launchdarkly/js-core/commit/eff6a55163508bee4f2dec574ad256f88ec513d6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.15.2 to 1.16.0

## [0.10.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.9.1...js-client-sdk-v0.10.0) (2025-12-09)


### Features

* add initial polling retries to BrowserDataManager ([#1030](https://github.com/launchdarkly/js-core/issues/1030)) ([cd91013](https://github.com/launchdarkly/js-core/commit/cd910130cabb210b13f1dbb7e48cc179347bb05a))

## [0.9.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.9.0...js-client-sdk-v0.9.1) (2025-12-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.15.1 to 1.15.2

## [0.9.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.8.1...js-client-sdk-v0.9.0) (2025-11-21)


### ⚠ BREAKING CHANGES

* Only support identify with result. ([#1000](https://github.com/launchdarkly/js-core/issues/1000))

### Features

* Only support identify with result. ([#1000](https://github.com/launchdarkly/js-core/issues/1000)) ([7163adf](https://github.com/launchdarkly/js-core/commit/7163adf06b5084d47b61658e5b30fab002d7fc80))

## [0.8.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.8.0...js-client-sdk-v0.8.1) (2025-07-23)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.15.0 to 1.15.1

## [0.8.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.7.1...js-client-sdk-v0.8.0) (2025-06-17)


### Features

* Add support for an identify queue. ([#842](https://github.com/launchdarkly/js-core/issues/842)) ([78e9a5e](https://github.com/launchdarkly/js-core/commit/78e9a5e93cb4c06a19c0d7d63307dfd3407d4505))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.14.1 to 1.15.0

## [0.7.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.7.0...js-client-sdk-v0.7.1) (2025-06-03)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.14.0 to 1.14.1

## [0.7.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.6.0...js-client-sdk-v0.7.0) (2025-05-21)


### Features

* Add support for per-context summary events. ([#859](https://github.com/launchdarkly/js-core/issues/859)) ([c9fa5c4](https://github.com/launchdarkly/js-core/commit/c9fa5c45f3ac2cbaad2f2e6312d5231c3f671d98))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.13.0 to 1.14.0

## [0.6.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.5.3...js-client-sdk-v0.6.0) (2025-04-29)


### Features

* Add client-side SDK plugin support. ([#834](https://github.com/launchdarkly/js-core/issues/834)) ([a843a33](https://github.com/launchdarkly/js-core/commit/a843a33e97dcab706a0034bd1fd1e3d2f78a9262))


### Bug Fixes

* Client SDKs should use wrapper information. ([#836](https://github.com/launchdarkly/js-core/issues/836)) ([1e0cf6a](https://github.com/launchdarkly/js-core/commit/1e0cf6a0f77f8cfe6a7a0e675fc6490ea52a5b07))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.12.6 to 1.13.0

## [0.5.3](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.5.2...js-client-sdk-v0.5.3) (2025-04-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.12.5 to 1.12.6

## [0.5.2](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.5.1...js-client-sdk-v0.5.2) (2025-04-15)


### Bug Fixes

* Handle default flush interval for browser SDK. ([#822](https://github.com/launchdarkly/js-core/issues/822)) ([2c1cc7a](https://github.com/launchdarkly/js-core/commit/2c1cc7a117fd011a329dfcc5332fddf7fd11eff9))

## [0.5.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.5.0...js-client-sdk-v0.5.1) (2025-04-08)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.12.4 to 1.12.5

## [0.5.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.4.1...js-client-sdk-v0.5.0) (2025-03-26)


### Features

* Support inline context for custom and migration events ([6aadf04](https://github.com/launchdarkly/js-core/commit/6aadf0463968f89bc3df10023267244c2ade1b31))


### Bug Fixes

* Deprecate LDMigrationOpEvent.contextKeys in favor of LDMigrationOpEvent.context ([6aadf04](https://github.com/launchdarkly/js-core/commit/6aadf0463968f89bc3df10023267244c2ade1b31))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.12.3 to 1.12.4

## [0.4.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.4.0...js-client-sdk-v0.4.1) (2025-02-06)


### Bug Fixes

* Ensure streaming connection is closed on SDK close. ([#774](https://github.com/launchdarkly/js-core/issues/774)) ([f58e746](https://github.com/launchdarkly/js-core/commit/f58e746a089fb0cd5f6169f6c246e1f6515f5047))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.12.2 to 1.12.3

## [0.4.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.3.3...js-client-sdk-v0.4.0) (2025-01-22)


### Features

* Enable source maps with inlined sources for browser SDK. ([#734](https://github.com/launchdarkly/js-core/issues/734)) ([c2a87b1](https://github.com/launchdarkly/js-core/commit/c2a87b11d1eeb31bf0423e3d7dfc8e99fc940c99))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.12.1 to 1.12.2

## [0.3.3](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.3.2...js-client-sdk-v0.3.3) (2024-11-22)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.12.0 to 1.12.1

## [0.3.2](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.3.1...js-client-sdk-v0.3.2) (2024-11-13)


### Bug Fixes

* Export correct options for compat. ([#678](https://github.com/launchdarkly/js-core/issues/678)) ([8d8250c](https://github.com/launchdarkly/js-core/commit/8d8250cafb20b60e45ac3661fd8b079cb62fb83e))

## [0.3.1](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.3.0...js-client-sdk-v0.3.1) (2024-11-08)


### Bug Fixes

* Consolidate common exports between base package and compat package. ([#674](https://github.com/launchdarkly/js-core/issues/674)) ([f692050](https://github.com/launchdarkly/js-core/commit/f69205082d83318e2772d027d6ea533de3ce5eb1))

## [0.3.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.2.0...js-client-sdk-v0.3.0) (2024-11-04)


### Features

* Enhance basic logger destination support. ([#650](https://github.com/launchdarkly/js-core/issues/650)) ([21670c4](https://github.com/launchdarkly/js-core/commit/21670c4acd629f7ccfeb7abbe94fe89723533600))


### Bug Fixes

* Export LDInspection interface. ([#653](https://github.com/launchdarkly/js-core/issues/653)) ([7f58b2a](https://github.com/launchdarkly/js-core/commit/7f58b2aa947f85c5b3c2462882ccb52a9dbb8ce5))
* Export required types from compat. ([#645](https://github.com/launchdarkly/js-core/issues/645)) ([008dcf0](https://github.com/launchdarkly/js-core/commit/008dcf0e7693b47d2079badad5ba038c0f9e82fe))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.11.0 to 1.12.0

## [0.2.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.1.0...js-client-sdk-v0.2.0) (2024-10-29)


### Features

* Add a module for increased backward compatibility. ([#637](https://github.com/launchdarkly/js-core/issues/637)) ([44a2237](https://github.com/launchdarkly/js-core/commit/44a223730fed10fbd75e8de7c87c63570774fe96))
* Refine CJS/ESM build configuration for browser SDK. ([#640](https://github.com/launchdarkly/js-core/issues/640)) ([ec4377c](https://github.com/launchdarkly/js-core/commit/ec4377cc2afc62455aba769c20f3831cccd50250))
* Vendor escapeStringRegexp to simplify builds. ([48cac54](https://github.com/launchdarkly/js-core/commit/48cac546f6d36a6b70f3b1f7cb72d1dcff2b50ba))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.10.0 to 1.11.0

## [0.1.0](https://github.com/launchdarkly/js-core/compare/js-client-sdk-v0.0.1...js-client-sdk-v0.1.0) (2024-10-17)


### Features

* Add prerequisite information to server-side allFlagsState. ([8c84e01](https://github.com/launchdarkly/js-core/commit/8c84e0149a5621c6fcb95f2cfdbd6112f3540191))
* Add support for client-side prerequisite events. ([8c84e01](https://github.com/launchdarkly/js-core/commit/8c84e0149a5621c6fcb95f2cfdbd6112f3540191))
* Add support for inspectors. ([#625](https://github.com/launchdarkly/js-core/issues/625)) ([a986478](https://github.com/launchdarkly/js-core/commit/a986478ed8e39d0f529ca6adec0a09b484421390))
* Add support for prerequisite details to evaluation detail. ([8c84e01](https://github.com/launchdarkly/js-core/commit/8c84e0149a5621c6fcb95f2cfdbd6112f3540191))
* adds ping stream support ([#624](https://github.com/launchdarkly/js-core/issues/624)) ([dee53af](https://github.com/launchdarkly/js-core/commit/dee53af9312b74a70b748d49b2d2911d65333cf3))
* Apply private property naming standard. Mangle browser private properties. ([#620](https://github.com/launchdarkly/js-core/issues/620)) ([3e6d404](https://github.com/launchdarkly/js-core/commit/3e6d404ae665c5cc7e5a1394a59c8f2c9d5d682a))


### Bug Fixes

* Do not mangle _meta. ([#622](https://github.com/launchdarkly/js-core/issues/622)) ([f6fc40b](https://github.com/launchdarkly/js-core/commit/f6fc40bc518d175d18d556b8c22e3c924ed25bbd))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.9.0 to 1.10.0

## 0.0.1 (2024-10-10)


### Features

* Add basic secure mode support for browser SDK. ([#598](https://github.com/launchdarkly/js-core/issues/598)) ([3389983](https://github.com/launchdarkly/js-core/commit/33899830781affbe986f3bb9df35e5c908884f99))
* Add bootstrap support. ([#600](https://github.com/launchdarkly/js-core/issues/600)) ([4e5dbee](https://github.com/launchdarkly/js-core/commit/4e5dbee48d6bb236b5febd872c910e809058a012))
* Add browser info. ([#576](https://github.com/launchdarkly/js-core/issues/576)) ([a2f4398](https://github.com/launchdarkly/js-core/commit/a2f439813171527e05f5863afbda3fcb93fedb47))
* Add ESM support for common and common-client (rollup) ([#604](https://github.com/launchdarkly/js-core/issues/604)) ([8cd0cdc](https://github.com/launchdarkly/js-core/commit/8cd0cdce988f606b1efdf6bfd19484f6607db2e5))
* Add support for browser contract tests. ([#582](https://github.com/launchdarkly/js-core/issues/582)) ([38f081e](https://github.com/launchdarkly/js-core/commit/38f081ebf04c68123cf83addefbcbfec692cac16))
* Add support for hooks. ([#605](https://github.com/launchdarkly/js-core/issues/605)) ([04d347b](https://github.com/launchdarkly/js-core/commit/04d347b25e01015134a2545be22bfd8b1d1e85cc))
* Add support for js-client-sdk style initialization. ([53f5bb8](https://github.com/launchdarkly/js-core/commit/53f5bb89754ff05405d481a959e75742fbd0d0a9))
* Add support for localStorage for the browser platform. ([#566](https://github.com/launchdarkly/js-core/issues/566)) ([4792391](https://github.com/launchdarkly/js-core/commit/4792391d1ae06f5d5afc7f7ab56608df6b1909c4))
* Add URLs for custom events and URL filtering. ([#587](https://github.com/launchdarkly/js-core/issues/587)) ([7131e69](https://github.com/launchdarkly/js-core/commit/7131e6905f19cc10a1374aae5e74cec66c7fd6de))
* Add visibility handling to allow proactive event flushing. ([#607](https://github.com/launchdarkly/js-core/issues/607)) ([819a311](https://github.com/launchdarkly/js-core/commit/819a311db6f56e323bb84c925789ad4bd19ae4ba))
* adds datasource status to sdk-client ([#590](https://github.com/launchdarkly/js-core/issues/590)) ([6f26204](https://github.com/launchdarkly/js-core/commit/6f262045b76836e5d2f5ccc2be433094993fcdbb))
* Adds support for REPORT. ([#575](https://github.com/launchdarkly/js-core/issues/575)) ([916b724](https://github.com/launchdarkly/js-core/commit/916b72409b63abdf350e70cca41331c4204b6e95))
* Browser-SDK Automatically start streaming based on event handlers. ([#592](https://github.com/launchdarkly/js-core/issues/592)) ([f2e5cbf](https://github.com/launchdarkly/js-core/commit/f2e5cbf1d0b3ae39a95881fecdcbefc11e9d0363))
* Implement browser crypto and encoding. ([#574](https://github.com/launchdarkly/js-core/issues/574)) ([e763e5d](https://github.com/launchdarkly/js-core/commit/e763e5d2e53329c0f86b93544af85ca7a94e7936))
* Implement goals for client-side SDKs. ([#585](https://github.com/launchdarkly/js-core/issues/585)) ([fd38a8f](https://github.com/launchdarkly/js-core/commit/fd38a8fa8560dad0c6721c2eaeed2f3f5c674900))
* Implement support for browser requests. ([#578](https://github.com/launchdarkly/js-core/issues/578)) ([887548a](https://github.com/launchdarkly/js-core/commit/887548a29e22a618d44a6941c175f33402e331bf))
* Refactor data source connection handling.  ([53f5bb8](https://github.com/launchdarkly/js-core/commit/53f5bb89754ff05405d481a959e75742fbd0d0a9))
* Scaffold browser client. ([#579](https://github.com/launchdarkly/js-core/issues/579)) ([0848ab7](https://github.com/launchdarkly/js-core/commit/0848ab790903f8fcdc717de6c426e4948abe51c4))


### Bug Fixes

* Ensure browser contract tests run during top-level build. ([#589](https://github.com/launchdarkly/js-core/issues/589)) ([7dfb14d](https://github.com/launchdarkly/js-core/commit/7dfb14de1757b66d9f876b25d4c1262e8f8b70c9))
* Ensure client logger is always wrapped in a safe logger. ([#599](https://github.com/launchdarkly/js-core/issues/599)) ([980e4da](https://github.com/launchdarkly/js-core/commit/980e4daaf32864e18f14b1e5e28e308dff0ae94f))
