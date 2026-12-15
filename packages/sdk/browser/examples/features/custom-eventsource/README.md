# LaunchDarkly sample javascript application with a custom EventSource

We've built a simple browser application that demonstrates the Browser SDK's injectable
`eventSource` option.

Below, you'll find the build procedure. For more comprehensive instructions, you can visit your [Quickstart page](https://app.launchdarkly.com/quickstart#/) or
the [{name of SDK} reference guide](https://launchdarkly.com/docs/sdk/client-side/javascript?utm_source=github&utm_medium=sdk_readme&utm_campaign=devrel&utm_term=js_sdk&utm_content=js_core_readme).

## What it demonstrates

The Browser SDK defaults to the native browser `EventSource` API for its streaming
connection. That API has no way to send a custom HTTP method or a request body, so with
`usePost: true` alone the SDK logs a warning and the streaming connection falls back to
GET; only polling requests use POST.

This example passes `fetchBrowserEventSource` (from
`@launchdarkly/js-client-sdk/fetch-eventsource`) as the `eventSource` option, in
[`src/app.ts`](./src/app.ts). That option opts into a `fetch()`-based EventSource
implementation which _can_ send a POST request with a body, which is what lets
`usePost` actually take effect. Open your browser's devtools Network tab while running
this example and look for a `POST` request to the streaming endpoint, instead of the
`GET`-based request the default transport would make.

This example also enables the FDv2 data system (`dataSystem: {}`). `usePost` switches both
FDv2 polling and FDv2 streaming requests to `POST`; streaming needs this custom EventSource
because the native one is GET-only. The FDv1 data source uses `useReport` instead, which
this example does not set.

`fetchBrowserEventSource` lives behind its own entry point specifically so that neither it
nor its dependency (`@launchdarkly/eventsource`) ends up in the SDK's default bundle --
only an application that imports this path pays for it. `@launchdarkly/eventsource` is an
optional dependency of the SDK. If your install omits optional dependencies (for example
`npm install --omit=optional`), install it directly before you import this entry point.

## Prerequisites

Nodejs 22 or later

## Build instructions

1. Make a copy of the `.env.template` and name it `.env`

   ```
   cp .env.template .env
   ```

2. Set the variables in `.env` to your specific LD values

   ```
   # Set LAUNCHDARKLY_CLIENT_SIDE_ID to your LaunchDarkly client-side ID
   LAUNCHDARKLY_CLIENT_SIDE_ID=

   # Set LAUNCHDARKLY_FLAG_KEY to the feature flag key you want to evaluate
   LAUNCHDARKLY_FLAG_KEY=
   ```

   > [!NOTE]
   > Setting these values is equivalent to modifying the `clientSideID` and `flagKey`
   > in [app.ts](./src/app.ts).

3. Install and build the project. This example uses the workspace build of
   `@launchdarkly/js-client-sdk`, so from the repository root build the SDK and its
   dependencies first, then the example:

   ```bash
   yarn workspaces foreach -pR --topological-dev --from '@launchdarkly/js-client-sdk' run build
   yarn workspace @launchdarkly/js-client-sdk-example-custom-eventsource build
   ```

4. On the command line, run the example:

   ```bash
   yarn workspace @launchdarkly/js-client-sdk-example-custom-eventsource start
   ```

   > [!NOTE]
   > The `start` script simply runs `open index.html`. If that is not working for you,
   > you can open the `index.html` file in a browser for the same results.

The application will run continuously and react to the flag changes in LaunchDarkly,
streaming over the fetch-based EventSource the whole time.
