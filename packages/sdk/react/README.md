# LaunchDarkly React SDK

[![NPM][react-sdk-npm-badge]][react-sdk-npm-link]
[![Actions Status][react-sdk-ci-badge]][react-sdk-ci]
[![Documentation][react-sdk-ghp-badge]][react-sdk-ghp-link]
[![NPM][react-sdk-dm-badge]][react-sdk-npm-link]
[![NPM][react-sdk-dt-badge]][react-sdk-npm-link]

## Getting started

Refer to the [SDK documentation](https://launchdarkly.com/docs/sdk/client-side/react/react-web?utm_source=github&utm_medium=sdk_readme&utm_campaign=devrel&utm_term=js_sdk&utm_content=js_core_readme) for instructions on getting started with using the SDK.

## Verifying SDK build provenance with the SLSA framework

LaunchDarkly uses the [SLSA framework](https://slsa.dev/spec/v1.0/about) (Supply-chain Levels for Software Artifacts) to help developers make their supply chain more secure by ensuring the authenticity and build integrity of our published SDK packages. To learn more, see the [provenance guide](../../../PROVENANCE.md).

## About LaunchDarkly

- LaunchDarkly is a continuous delivery platform that provides feature flags as a service and allows developers to iterate quickly and safely. We allow you to easily flag your features and manage them from the LaunchDarkly dashboard. With LaunchDarkly, you can:
  - Roll out a new feature to a subset of your users (like a group of users who opt-in to a beta tester group), gathering feedback and bug reports from real-world use cases.
  - Gradually roll out a feature to an increasing percentage of users, and track the effect that the feature has on key metrics (for instance, how likely is a user to complete a purchase if they have feature A versus feature B?).
  - Turn off a feature that you realize is causing performance problems in production, without needing to re-deploy, or even restart the application with a changed configuration file.
  - Grant access to certain features based on user attributes, like payment plan (eg: users on the ‘gold’ plan get access to more features than users in the ‘silver’ plan).
  - Disable parts of your application to facilitate maintenance, without taking everything offline.
- LaunchDarkly provides feature flag SDKs for a wide variety of languages and technologies. Read [our documentation](https://launchdarkly.com/docs/sdk?utm_source=github&utm_medium=sdk_readme&utm_campaign=devrel&utm_term=js_sdk&utm_content=js_core_readme) for a complete list.
- Explore LaunchDarkly
  - [launchdarkly.com](https://launchdarkly.com/?utm_source=github&utm_medium=sdk_readme&utm_campaign=devrel&utm_term=js_sdk&utm_content=js_core_readme 'LaunchDarkly Main Website') for more information
  - [docs.launchdarkly.com](https://launchdarkly.com/docs/home?utm_source=github&utm_medium=sdk_readme&utm_campaign=devrel&utm_term=js_sdk&utm_content=js_core_readme 'LaunchDarkly Documentation') for our documentation and SDK reference guides
  - [apidocs.launchdarkly.com](https://apidocs.launchdarkly.com/ 'LaunchDarkly API Documentation') for our API documentation
  - [blog.launchdarkly.com](https://launchdarkly.com/blog?utm_source=github&utm_medium=sdk_readme&utm_campaign=devrel&utm_term=js_sdk&utm_content=js_core_readme 'LaunchDarkly Blog Documentation') for the latest product updates

[react-sdk-ci-badge]: https://github.com/launchdarkly/js-core/actions/workflows/react.yml/badge.svg
[react-sdk-ci]: https://github.com/launchdarkly/js-core/actions/workflows/react.yml
[react-sdk-npm-badge]: https://img.shields.io/npm/v/@launchdarkly/react-sdk.svg?style=flat-square
[react-sdk-npm-link]: https://www.npmjs.com/package/@launchdarkly/react-sdk
[react-sdk-ghp-badge]: https://img.shields.io/static/v1?label=GitHub+Pages&message=API+reference&color=00add8
[react-sdk-ghp-link]: https://launchdarkly.github.io/js-core/packages/sdk/react/docs/
[react-sdk-dm-badge]: https://img.shields.io/npm/dm/@launchdarkly/react-sdk.svg?style=flat-square
[react-sdk-dt-badge]: https://img.shields.io/npm/dt/@launchdarkly/react-sdk.svg?style=flat-square
