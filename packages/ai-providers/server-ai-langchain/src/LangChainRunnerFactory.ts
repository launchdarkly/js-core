import { createAgent } from 'langchain';

import { AIProvider } from '@launchdarkly/server-sdk-ai';
import type {
  LDAIAgentConfig,
  LDAICompletionConfig,
  LDAIConfig,
  LDLogger,
} from '@launchdarkly/server-sdk-ai';

import { LangChainAgentRunner, ToolRegistry } from './LangChainAgentRunner';
import { buildStructuredTools, createLangChainModel } from './LangChainHelper';
import { LangChainModelRunner } from './LangChainModelRunner';

let instrumentPromise: Promise<void> | undefined;

/**
 * Factory for creating LangChain runners (chat completion and agent).
 */
export class LangChainRunnerFactory extends AIProvider {
  constructor(logger?: LDLogger) {
    super(logger);
    // eslint-disable-next-line no-underscore-dangle
    LangChainRunnerFactory._ensureInstrumented(logger).catch(() => {});
  }

  /**
   * Create a model runner from a completion AI configuration.
   *
   * @param config The completion (or judge) AI configuration.
   * @param multiTurn Whether the runner should accumulate conversation history
   *   across successive `run()` calls. Defaults to `true` (chat semantics).
   *   Pass `false` for stateless runners such as judges.
   */
  async createModel(
    config: LDAICompletionConfig,
    multiTurn: boolean = true,
  ): Promise<LangChainModelRunner> {
    const llm = await createLangChainModel(config);
    return new LangChainModelRunner(llm, config, this._logger, multiTurn);
  }

  /**
   * Create an agent runner from an agent AI configuration.
   *
   * Uses LangChain's `createAgent` to build a compiled agent graph that
   * handles the tool-calling loop internally. Tool definitions are sourced
   * from `config.model.parameters.tools` and the root `config.tools` map, and
   * matched against the supplied `tools` registry. When a tool name appears in
   * both, the root map definition is used.
   */
  async createAgent(config: LDAIAgentConfig, tools?: ToolRegistry): Promise<LangChainAgentRunner> {
    const parameters = { ...(config.model?.parameters || {}) };
    const parameterTools = (parameters.tools as any[] | undefined) ?? [];
    delete parameters.tools;

    const rootTools = config.tools ?? {};
    const rootToolNames = new Set(Object.keys(rootTools));
    const toolDefinitions = [
      ...parameterTools.filter((td) => !rootToolNames.has(td?.name ?? td?.function?.name)),
      ...Object.entries(rootTools).map(([name, definition]) => ({ ...definition, name })),
    ];

    const configForModel: LDAIConfig = {
      ...config,
      model: { ...(config.model ?? { name: '' }), parameters },
    };
    const llm = await createLangChainModel(configForModel);

    const lcTools = buildStructuredTools(toolDefinitions, tools ?? {}, this._logger);
    const instructions = config.instructions ?? '';

    const agent = createAgent({
      model: llm,
      tools: lcTools.length > 0 ? lcTools : undefined,
      systemPrompt: instructions || undefined,
    });

    return new LangChainAgentRunner(agent as any, this._logger);
  }

  /**
   * Automatically patches the ESM LangChain module for OpenTelemetry tracing
   * when a TracerProvider is active and @traceloop/instrumentation-langchain
   * is installed.
   */
  private static async _ensureInstrumented(logger?: LDLogger): Promise<void> {
    if (instrumentPromise !== undefined) {
      return instrumentPromise;
    }

    instrumentPromise = (async () => {
      try {
        const { LangChainInstrumentation } = await import('@traceloop/instrumentation-langchain');
        const callbackManagerModule = await import('@langchain/core/callbacks/manager');
        const instrumentation = new LangChainInstrumentation();
        instrumentation.manuallyInstrument({ callbackManagerModule });
        logger?.info('LangChain ESM module instrumented for OpenTelemetry tracing.');
      } catch {
        logger?.debug(
          'OpenTelemetry instrumentation not available for LangChain provider. ' +
            'Install @traceloop/instrumentation-langchain to enable automatic tracing.',
        );
      }
    })();

    return instrumentPromise;
  }
}
