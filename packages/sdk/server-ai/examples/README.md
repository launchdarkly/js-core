# LaunchDarkly AI SDK for JavaScript - Examples

| Package                                                                                                                        | npm                                                                                                                                         | Docs                                                                |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| [@launchdarkly/server-sdk-ai](https://github.com/launchdarkly/js-core/tree/main/packages/sdk/server-ai)                        | [![npm](https://img.shields.io/npm/v/@launchdarkly/server-sdk-ai)](https://www.npmjs.com/package/@launchdarkly/server-sdk-ai)               | [Reference](https://launchdarkly.com/docs/sdk/ai/node-js?utm_source=github&utm_medium=sdk_readme&utm_campaign=devrel&utm_term=js_ai_sdk&utm_content=js_core_readme)            |
| [@launchdarkly/server-sdk-ai-openai](https://github.com/launchdarkly/js-core/tree/main/packages/ai-providers/server-ai-openai) | [![npm](https://img.shields.io/npm/v/@launchdarkly/server-sdk-ai-openai)](https://www.npmjs.com/package/@launchdarkly/server-sdk-ai-openai) | [Reference](https://launchdarkly.com/docs/sdk/ai/node-js?utm_source=github&utm_medium=sdk_readme&utm_campaign=devrel&utm_term=js_ai_sdk&utm_content=js_core_readme)            |
| [@launchdarkly/server-sdk-ai-vercel](https://github.com/launchdarkly/js-core/tree/main/packages/ai-providers/server-ai-vercel) | [![npm](https://img.shields.io/npm/v/@launchdarkly/server-sdk-ai-vercel)](https://www.npmjs.com/package/@launchdarkly/server-sdk-ai-vercel) | [Reference](https://launchdarkly.com/docs/sdk/ai/node-js?utm_source=github&utm_medium=sdk_readme&utm_campaign=devrel&utm_term=js_ai_sdk&utm_content=js_core_readme)            |
| [@launchdarkly/observability-node](https://www.npmjs.com/package/@launchdarkly/observability-node)                             | [![npm](https://img.shields.io/npm/v/@launchdarkly/observability-node)](https://www.npmjs.com/package/@launchdarkly/observability-node)     | [Reference](https://launchdarkly.com/docs/sdk/observability/node-js?utm_source=github&utm_medium=sdk_readme&utm_campaign=devrel&utm_term=js_ai_sdk&utm_content=js_core_readme) |

Each example is a self-contained application you can run independently to explore LaunchDarkly's AI APIs hands-on. Pick one that matches your provider or use case, follow the README, and you'll be up and running in minutes.

For more comprehensive instructions, visit the [Quickstart page](https://launchdarkly.com/docs/home/agentcontrol/quickstart?utm_source=github&utm_medium=sdk_readme&utm_campaign=devrel&utm_term=js_ai_sdk&utm_content=js_core_readme) or the [Node.js reference guide](https://launchdarkly.com/docs/sdk/ai/node-js?utm_source=github&utm_medium=sdk_readme&utm_campaign=devrel&utm_term=js_ai_sdk&utm_content=js_core_readme).

## Getting Started

These examples show how to integrate LaunchDarkly AI with different providers.

| Provider  | Example                                                      | Description                                                        |
| --------- | ------------------------------------------------------------ | ------------------------------------------------------------------ |
| Bedrock   | [Converse](getting-started/bedrock/converse/)                | `completionConfig` with AWS Bedrock Converse API, metrics tracking |
| OpenAI    | [Chat Completions](getting-started/openai/chat-completions/) | `completionConfig` with OpenAI, automatic metrics tracking         |
| Vercel AI | [generateText](getting-started/vercel-ai/generate-text/)     | `completionConfig` with the Vercel AI SDK, metrics tracking        |

## Features

These examples demonstrate LaunchDarkly's managed APIs and standalone capabilities.

| Example                                          | Description                                                     |
| ------------------------------------------------ | --------------------------------------------------------------- |
| [createModel](features/create-model/)            | Managed chat, automatic metrics tracking, and judge evaluation  |
| [createAgent](features/create-agent/)            | Managed agent, automatic metrics tracking, and judge evaluation |
| [createAgentGraph](features/create-agent-graph/) | Multi-node agent graph traversal and tracking                   |
| [createJudge](features/create-judge/)            | Standalone evaluation of AI responses                           |
