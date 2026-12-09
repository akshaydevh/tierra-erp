import { samplingParams, type ReasoningEffort } from './model-params'

/**
 * The chat model behind the agent: an OpenAI-compatible /chat/completions endpoint with tool calling
 * (OPENAI_BASE_URL, OPENAI_API_KEY, OPENAI_AGENT_MODEL). Tests swap in a scripted ChatModel.
 */

export type LlmToolCall = {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type LlmMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant'
      content: string | null
      tool_calls?: LlmToolCall[]
      /** The reply exactly as the provider sent it (Claude's content blocks), replayed as is in the same turn. */
      providerContent?: unknown
    }
  | { role: 'tool'; tool_call_id: string; content: string }

export type LlmTool = {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}

export type ChatRequest = {
  messages: LlmMessage[]
  /** The tools the model may call now; empty on the round that must answer. */
  tools: LlmTool[]
  /**
   * Every tool offered this turn. Claude needs the definitions of tools called earlier in the conversation even on
   * the round that offers none (it then sends them with tool_choice none).
   */
  toolDefinitions?: LlmTool[]
  signal: AbortSignal
}

/** The tokens one model call used. input counts every prompt token, the cached ones included. */
export type TokenUsage = { input: number; output: number; cached: number }

export function addUsage(total: TokenUsage | null, more: TokenUsage | undefined): TokenUsage | null {
  if (!more) return total
  if (!total) return { ...more }
  return { input: total.input + more.input, output: total.output + more.output, cached: total.cached + more.cached }
}

export type ChatResponse = {
  content: string | null
  toolCalls: LlmToolCall[]
  /** The reply as the provider sent it, for replaying in the same turn (Claude). */
  providerContent?: unknown
  /** What the call cost in tokens, when the provider said. */
  usage?: TokenUsage
  /** The model that answered, as the provider named it. */
  model?: string
}

export type ChatModel = (request: ChatRequest) => Promise<ChatResponse>

/** No API key: the agent says it cannot answer instead of trying. */
export class LlmUnavailableError extends Error {
  constructor() {
    super('The chat model is not configured (neither ANTHROPIC_API_KEY nor OPENAI_API_KEY is set)')
    this.name = 'LlmUnavailableError'
  }
}

export type LlmEnv = {
  openaiBaseUrl: string
  openaiApiKey: string
  openaiAgentModel: string
  /** Reasoning effort for agent calls without tools; tool calls on GPT-5.4+ always use "none". */
  openaiAgentReasoningEffort: ReasoningEffort
}

type CompletionPayload = {
  model?: string
  choices?: Array<{ message?: { content?: string | null; tool_calls?: LlmToolCall[] } }>
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
}

/** OpenAI's usage block; prompt_tokens already counts the cached ones. */
export function openaiUsage(usage: CompletionPayload['usage']): TokenUsage | undefined {
  if (!usage || typeof usage.prompt_tokens !== 'number') return undefined
  return { input: usage.prompt_tokens, output: usage.completion_tokens ?? 0, cached: usage.prompt_tokens_details?.cached_tokens ?? 0 }
}

export function createChatModel(env: LlmEnv): ChatModel {
  return async ({ messages, tools, signal }) => {
    if (!env.openaiApiKey) throw new LlmUnavailableError()
    const response = await fetch(`${env.openaiBaseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      signal,
      headers: { authorization: `Bearer ${env.openaiApiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: env.openaiAgentModel,
        ...samplingParams(env.openaiAgentModel, {
          temperature: 0.1,
          effort: env.openaiAgentReasoningEffort,
          withTools: tools.length > 0,
        }),
        messages,
        ...(tools.length > 0 ? { tools, tool_choice: 'auto', parallel_tool_calls: true } : {}),
      }),
    })
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      throw new Error(`The chat model failed (${response.status}) ${detail}`.trim())
    }
    const payload = (await response.json()) as CompletionPayload
    const message = payload.choices?.[0]?.message
    if (!message) throw new Error('The chat model returned no message')
    const usage = openaiUsage(payload.usage)
    return {
      content: message.content?.trim() || null,
      toolCalls: (message.tool_calls ?? []).filter((call) => call.type === 'function'),
      ...(usage ? { usage } : {}),
      ...(payload.model ? { model: payload.model } : {}),
    }
  }
}
