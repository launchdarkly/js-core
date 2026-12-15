# LaunchDarkly sample React application with bootstrap

We've built a simple Vite + React application that demonstrates how to seed the LaunchDarkly
React SDK with `bootstrap` data so the first paint reflects evaluated flag values without
waiting for the initial flag fetch.

Below, you'll find the build procedure. For more comprehensive instructions, you can visit your
[Quickstart page](https://app.launchdarkly.com/quickstart#/) or the
[React SDK reference guide](https://launchdarkly.com/docs/sdk/client-side/react/react-web?utm_source=github&utm_medium=sdk_readme&utm_campaign=devrel&utm_term=js_sdk&utm_content=js_core_readme).

This demo requires Node.js v20 or later.

## What this example adds on top of [`hello-react`](../../hello-react/)

- A small Express server (`server/index.ts`) initializes `@launchdarkly/node-server-sdk` and,
  on every request to `/`, evaluates the client-side flags for the example context with
  `allFlagsState(context, { clientSideOnly: true })`.
- The server renders an EJS template (`views/index.ejs`) that injects the evaluated payload
  into the page as a `<script>` blob:

  ```html
  <script>
    window.__LD_BOOTSTRAP__ = <%- bootstrap %>;
    window.__LD_CLIENT_SIDE_ID__ = <%- clientSideId %>;
    window.__LD_CONTEXT__ = <%- context %>;
  </script>
  ```

- `src/index.tsx` reads those values synchronously and hands the bootstrap payload to
  `LDReactProviderOptions.bootstrap`:

  ```ts
  const options: LDReactProviderOptions = { bootstrap: window.__LD_BOOTSTRAP__ };
  const LDReactProvider = createLDReactProvider(clientSideId, context, options);
  ```

  Because the bootstrap script runs inline before the React bundle, the SDK has the evaluated
  values cached the moment the very first React render runs.

## Build instructions

1. Set `LAUNCHDARKLY_SDK_KEY` to your server-side SDK key (used by the Express server) and
   `LAUNCHDARKLY_CLIENT_SIDE_ID` to your client-side ID:

   ```bash
   export LAUNCHDARKLY_SDK_KEY="my-server-side-sdk-key"
   export LAUNCHDARKLY_CLIENT_SIDE_ID="my-client-side-id"
   ```

   Alternatively, copy `.env.example` to `.env` and set them there.

2. If there is an existing boolean feature flag in your LaunchDarkly project that you want to
   evaluate, set `LAUNCHDARKLY_FLAG_KEY` to the flag key:

   ```bash
   export LAUNCHDARKLY_FLAG_KEY="my-flag-key"
   ```

   Otherwise, `sample-feature` will be used by default.

3. On the command line, run:

   ```bash
   yarn && yarn start
   ```

   Then open [http://localhost:3001](http://localhost:3001). The page renders the bootstrapped
   flag value immediately; you should not see an "initializing" flash.
