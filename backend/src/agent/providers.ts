import { createClaudeChatModel, type ClaudeEnv } from './claude'
import { createChatModel, type ChatModel, type LlmEnv } from './llm'

// Which AI provider answers: Claude when ANTHROPIC_API_KEY is set (JP, 2026-12-01), else OpenAI as before.

export type ProviderEnv = LlmEnv & ClaudeEnv & { openaiVisionModel: string }

export function usesClaude(env: { anthropicApiKey?: string }): boolean {
  return Boolean(env.anthropicApiKey)
}

/** The agent's tool-loop model. */
export function createAgentChatModel(env: ProviderEnv): ChatModel {
  return usesClaude(env) ? createClaudeChatModel(env) : createChatModel(env)
}

/** The model that reads photos, for display; null when no provider key is set. */
export function visionModelName(env: ProviderEnv): string | null {
  if (usesClaude(env)) return env.claudeVisionModel
  return env.openaiApiKey ? env.openaiVisionModel : null
}

/** The tool-loop model, for display. */
export function agentModelName(env: ProviderEnv): string {
  return usesClaude(env) ? env.claudeAgentModel : env.openaiAgentModel
}
