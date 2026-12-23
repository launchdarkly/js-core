# Changelog

## [4.5.1](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.5.0...node-client-sdk-v4.5.1) (2026-12-23)


### Bug Fixes

* prevent client identify from crashing when bootstrap data is null or malformed ([#2175](https://github.com/launchdarkly/js-core/issues/2175)) ([4f3996f](https://github.com/launchdarkly/js-core/commit/4f3996f4514cad1064cea58d39d346410fc39a5a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/eventsource bumped from 0.2.8 to 0.2.9
    * @launchdarkly/js-client-sdk-common bumped from 1.36.0 to 1.36.1

## [4.5.0](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.4.8...node-client-sdk-v4.5.0) (2026-12-17)


### Features

* Add a platform compression capability for event payloads ([#2289](https://github.com/launchdarkly/js-core/issues/2289)) ([df9a8f0](https://github.com/launchdarkly/js-core/commit/df9a8f093bcfe49a5d1a3ae1d3f055054b536620))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/eventsource bumped from 0.2.7 to 0.2.8
    * @launchdarkly/js-client-sdk-common bumped from 1.35.7 to 1.36.0

## [4.4.8](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.4.7...node-client-sdk-v4.4.8) (2026-12-11)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.35.6 to 1.35.7

## [4.4.7](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.4.6...node-client-sdk-v4.4.7) (2026-12-08)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/eventsource bumped from 0.2.6 to 0.2.7
    * @launchdarkly/js-client-sdk-common bumped from 1.35.5 to 1.35.6

## [4.4.6](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.4.5...node-client-sdk-v4.4.6) (2026-12-01)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/eventsource bumped from 0.2.5 to 0.2.6
    * @launchdarkly/js-client-sdk-common bumped from 1.35.4 to 1.35.5

## [4.4.5](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.4.4...node-client-sdk-v4.4.5) (2026-11-20)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.35.3 to 1.35.4

## [4.4.4](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.4.3...node-client-sdk-v4.4.4) (2026-11-18)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/eventsource bumped from 0.2.4 to 0.2.5
    * @launchdarkly/js-client-sdk-common bumped from 1.35.2 to 1.35.3

## [4.4.3](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.4.2...node-client-sdk-v4.4.3) (2026-11-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/eventsource bumped from 0.2.3 to 0.2.4
    * @launchdarkly/js-client-sdk-common bumped from 1.35.1 to 1.35.2

## [4.4.2](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.4.1...node-client-sdk-v4.4.2) (2026-11-04)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/eventsource bumped from 0.2.2 to 0.2.3
    * @launchdarkly/js-client-sdk-common bumped from 1.35.0 to 1.35.1

## [4.4.1](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.4.0...node-client-sdk-v4.4.1) (2026-11-02)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.34.1 to 1.35.0

## [4.4.0](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.3.0...node-client-sdk-v4.4.0) (2026-10-27)


### Features

* Migrate the Node.js server and client SDKs to @launchdarkly/eventsource through the platform fetch ([10b57b0](https://github.com/launchdarkly/js-core/commit/10b57b01ce348b216fd98e515740bc5d50830017))
* Verify TLS certificates on streaming connections by default; a stream served by a private CA now requires tlsParams ([10b57b0](https://github.com/launchdarkly/js-core/commit/10b57b01ce348b216fd98e515740bc5d50830017))


### Bug Fixes

* Allow polling and event delivery to connect through a proxy when a private CA is configured ([10b57b0](https://github.com/launchdarkly/js-core/commit/10b57b01ce348b216fd98e515740bc5d50830017))
* Resolve types under node16/nodenext module resolution ([#2115](https://github.com/launchdarkly/js-core/issues/2115)) ([ca1613c](https://github.com/launchdarkly/js-core/commit/ca1613c20130b9308bafb8c98e0843d8d92fee01))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/eventsource bumped from 0.2.1 to 0.2.2
    * @launchdarkly/js-client-sdk-common bumped from 1.34.0 to 1.34.1

## [4.3.0](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.2.0...node-client-sdk-v4.3.0) (2026-10-16)


### Features

* Add eventSource factory and usePost options to the client-side SDK common ([#2032](https://github.com/launchdarkly/js-core/issues/2032)) ([f514d5b](https://github.com/launchdarkly/js-core/commit/f514d5bc1fd7c995ed63e7eae3ff4624889ea941))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.33.0 to 1.34.0

## [4.2.0](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.1.7...node-client-sdk-v4.2.0) (2026-10-14)


### Features

* conform FDv1 streaming and polling data sources to the RETRY spec ([#2098](https://github.com/launchdarkly/js-core/issues/2098)) ([0d5e30d](https://github.com/launchdarkly/js-core/commit/0d5e30d1d9c904c1b34020075d397b06523a5c3a))
* enable FDv1 streaming extended-regime backoff for node-client and electron ([#2102](https://github.com/launchdarkly/js-core/issues/2102)) ([567e3b3](https://github.com/launchdarkly/js-core/commit/567e3b32629b4d1c75b93f7bcbfc3be3dc28d546))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.32.5 to 1.33.0

## [4.1.7](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.1.6...node-client-sdk-v4.1.7) (2026-10-06)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.32.4 to 1.32.5

## [4.1.6](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.1.5...node-client-sdk-v4.1.6) (2026-10-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.32.3 to 1.32.4

## [4.1.5](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.1.4...node-client-sdk-v4.1.5) (2026-09-30)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.32.2 to 1.32.3

## [4.1.4](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.1.3...node-client-sdk-v4.1.4) (2026-09-29)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.32.1 to 1.32.2

## [4.1.3](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.1.2...node-client-sdk-v4.1.3) (2026-09-22)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.32.0 to 1.32.1

## [4.1.2](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.1.1...node-client-sdk-v4.1.2) (2026-09-11)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.31.0 to 1.32.0

## [4.1.1](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.1.0...node-client-sdk-v4.1.1) (2026-09-08)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.30.2 to 1.31.0

## [4.1.0](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.0.2...node-client-sdk-v4.1.0) (2026-08-26)


### Features

* wire fdv1-fallback capability into node-client, browser, and react-native contract-test entities ([#1858](https://github.com/launchdarkly/js-core/issues/1858)) ([462c950](https://github.com/launchdarkly/js-core/commit/462c95098d2143802939cd010cfacd39e26a1c22))

## [4.0.2](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.0.1...node-client-sdk-v4.0.2) (2026-08-13)


### Bug Fixes

* **node-client-sdk:** better handling for bad filesystem states ([#1799](https://github.com/launchdarkly/js-core/issues/1799)) ([8f58b35](https://github.com/launchdarkly/js-core/commit/8f58b3515f004070034561c804dcb7586471906b))

## [4.0.1](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v4.0.0...node-client-sdk-v4.0.1) (2026-08-06)


### Bug Fixes

* **node-client-sdk:** adding docs to clarify FDv2 datasystem will ignore `initialConnectionMode` ([#1835](https://github.com/launchdarkly/js-core/issues/1835)) ([b43c784](https://github.com/launchdarkly/js-core/commit/b43c78460a738b38eabc8b72698ca86cf1faafd3))
* **node-client-sdk:** correct sdk_metadata.json entry and restore userAgentBase ([#1840](https://github.com/launchdarkly/js-core/issues/1840)) ([5da9ef6](https://github.com/launchdarkly/js-core/commit/5da9ef63716d7b5aa24c2199149ea32ef8f76d57))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.30.1 to 1.30.2

## [4.0.0](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v0.5.0...node-client-sdk-v4.0.0) (2026-08-04)


### ⚠ BREAKING CHANGES

* `identify()` resolves an identify result and no longer throws
* The on-disk persistent cache format changed; v3 cache data will not be read by v4 and the anonymous key will be regenerated on first identify.

### BREAKING-CHANGE

* The package name changed from `launchdarkly-node-client-sdk` to `@launchdarkly/node-client-sdk`. ([4116d2f](https://github.com/launchdarkly/js-core/commit/4116d2f4cee34d0c2b8041b2b2a93a2a61820471))


### Features

* `identify()` resolves an identify result and no longer throws ([4116d2f](https://github.com/launchdarkly/js-core/commit/4116d2f4cee34d0c2b8041b2b2a93a2a61820471))
* Add useMobileKey option to NodeOptions ([4116d2f](https://github.com/launchdarkly/js-core/commit/4116d2f4cee34d0c2b8041b2b2a93a2a61820471))
* Evaluation, identify, and track hooks ([4116d2f](https://github.com/launchdarkly/js-core/commit/4116d2f4cee34d0c2b8041b2b2a93a2a61820471))
* Inspector support for flag and context state ([4116d2f](https://github.com/launchdarkly/js-core/commit/4116d2f4cee34d0c2b8041b2b2a93a2a61820471))
* Plugin extension surface with `applicationInfo` metadata ([4116d2f](https://github.com/launchdarkly/js-core/commit/4116d2f4cee34d0c2b8041b2b2a93a2a61820471))
* Runtime connection-mode control via `setConnectionMode` ([4116d2f](https://github.com/launchdarkly/js-core/commit/4116d2f4cee34d0c2b8041b2b2a93a2a61820471))
* Storage configuration with file-backed default and custom-implementation override ([4116d2f](https://github.com/launchdarkly/js-core/commit/4116d2f4cee34d0c2b8041b2b2a93a2a61820471))
* support client side secure mode with client side id ([4116d2f](https://github.com/launchdarkly/js-core/commit/4116d2f4cee34d0c2b8041b2b2a93a2a61820471))
* support wrapper header ([4116d2f](https://github.com/launchdarkly/js-core/commit/4116d2f4cee34d0c2b8041b2b2a93a2a61820471))
* TLS configuration via `tlsParams` ([4116d2f](https://github.com/launchdarkly/js-core/commit/4116d2f4cee34d0c2b8041b2b2a93a2a61820471))

## [0.5.0](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v0.4.3...node-client-sdk-v0.5.0) (2026-07-31)


### Features

* Add FDv2 data system support to NodeClient ([#1775](https://github.com/launchdarkly/js-core/issues/1775)) ([3ea0f33](https://github.com/launchdarkly/js-core/commit/3ea0f3398d25e8881775937a6ce2872242e4cbcc))

## [0.4.3](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v0.4.2...node-client-sdk-v0.4.3) (2026-07-22)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.30.0 to 1.30.1

## [0.4.2](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v0.4.1...node-client-sdk-v0.4.2) (2026-07-21)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.29.1 to 1.30.0

## [0.4.1](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v0.4.0...node-client-sdk-v0.4.1) (2026-06-29)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped from 1.29.0 to 1.29.1

## [0.4.0](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v0.3.0...node-client-sdk-v0.4.0) (2026-06-25)


### Features

* **node-client-sdk:** adding support for mobile usage ([#1768](https://github.com/launchdarkly/js-core/issues/1768)) ([71d47a7](https://github.com/launchdarkly/js-core/commit/71d47a70d303df349592a1573eb927d983673782))

## [0.3.0](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v0.2.0...node-client-sdk-v0.3.0) (2026-06-22)


### Features

* **node-client-sdk:** adding ability to override storage implementation ([#1753](https://github.com/launchdarkly/js-core/issues/1753)) ([a04ec92](https://github.com/launchdarkly/js-core/commit/a04ec9215e069b7195c6e7aba21c09b39c607837))

## [0.2.0](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v0.1.0...node-client-sdk-v0.2.0) (2026-06-22)


### ⚠ BREAKING CHANGES

* pre-release `@launchdarkly/node-client-sdk` as `0.2.0` ([#1757](https://github.com/launchdarkly/js-core/issues/1757))

### Features

* pre-release `@launchdarkly/node-client-sdk` as `0.2.0` ([#1757](https://github.com/launchdarkly/js-core/issues/1757)) ([e14e6f9](https://github.com/launchdarkly/js-core/commit/e14e6f91148e1c7b65756cb653a45ebad883d1d6))

## [0.0.4](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v0.0.3...node-client-sdk-v0.0.4) (2026-06-08)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped to 1.29.0

## [0.0.3](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v0.0.2...node-client-sdk-v0.0.3) (2026-06-05)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped to 1.28.1

## [0.0.2](https://github.com/launchdarkly/js-core/compare/node-client-sdk-v0.0.1...node-client-sdk-v0.0.2) (2026-06-01)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @launchdarkly/js-client-sdk-common bumped to 1.28.0

## Changelog

All notable changes to `@launchdarkly/node-client-sdk` will be documented in this file. This project adheres to [Semantic Versioning](http://semver.org).
