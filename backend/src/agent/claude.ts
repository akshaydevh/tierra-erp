import Anthropic from '@anthropic-ai/sdk'
import { LlmUnavailableError, type ChatModel, type ChatResponse, type LlmMessage, type LlmTool, type LlmToolCall, type TokenUsage } from './llm'

// Claude (Anthropic) behind the bot when ANTHROPIC_API_KEY is set (JP, 2026-12-01): the agent's tool loop
// (CLAUDE_AGENT_MODEL), the photo readers (CLAUDE_VISION_MODEL: packets, hairnet, thickness calipers) and the PO
// reader (CLAUDE_MODEL). Without the key the OpenAI code runs as before.
//
// The rest of the bot speaks the OpenAI chat shape (agent/llm.ts); this file converts at the edge. A reply Claude
// gave in this turn goes back exactly as it came (providerContent), so its thinking blocks stay with the conversation.

export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number]

export function asClaudeEffort(value: string | undefined, fallback: ClaudeEffort): ClaudeEffort {
  const wanted = value?.trim().toLowerCase()
  if (!wanted) return fallback
  if ((CLAUDE_EFFORTS as readonly string[]).includes(wanted)) return wanted as ClaudeEffort
  throw new Error(`Unknown Claude effort "${value}". Use one of ${CLAUDE_EFFORTS.join(', ')}.`)
}

export type ClaudeEnv = {
  anthropicApiKey: string
  /** The PO reader and anything not set on its own (CLAUDE_MODEL). */
  claudeModel: string
  /** The agent's tool loop (CLAUDE_AGENT_MODEL). */
  claudeAgentModel: string
  /** Photos: packets, the hairnet check, thickness calipers (CLAUDE_VISION_MODEL). */
  claudeVisionModel: string
  /** The readers' effort (CLAUDE_EFFORT, default low): they copy what they see. */
  claudeEffort: ClaudeEffort
  /** The tool loop's effort (CLAUDE_AGENT_EFFORT, default medium). */
  claudeAgentEffort: ClaudeEffort
}

const capAtHigh = (effort: ClaudeEffort): ClaudeEffort => (effort === 'xhigh' || effort === 'max' ? 'high' : effort)

/**
 * The thinking and effort part of a request, by model family (Claude API docs, Nov 2026):
 * - Opus 5.5, Fable and Mythos always think; effort is the only control.
 * - Sonnet 5.5 rejects "disabled": thinking off is "between_tools", allowed at effort high or below.
 * - Haiku 5.5, Sonnet 5, Opus 5 and the 4.x models take "disabled" (at effort high or below).
 * - Haiku 4.5 takes neither effort nor this thinking config.
 * The bot's calls are short copy-and-answer turns, so thinking is off wherever the model allows it.
 */
export function claudeParams(model: string, effort: ClaudeEffort): Pick<Anthropic.MessageCreateParamsNonStreaming, 'thinking' | 'output_config'> {
  const name = model.trim().toLowerCase()
  if (/haiku-4/.test(name)) return {}
  if (/opus-5-5|fable|mythos/.test(name)) return { output_config: { effort } }
  if (/sonnet-5-5/.test(name)) return { thinking: { type: 'between_tools' }, output_config: { effort: capAtHigh(effort) } }
  return { thinking: { type: 'disabled' }, output_config: { effort: capAtHigh(effort) } }
}

const clients = new Map<string, Anthropic>()

/** One client per key (the SDK retries 429 / 5xx twice). Tests pass their own fetch. */
export function claudeClient(apiKey: string, fetchImpl?: typeof fetch): Anthropic {
  if (fetchImpl) return new Anthropic({ apiKey, fetch: fetchImpl, maxRetries: 0 })
  let client = clients.get(apiKey)
  if (!client) {
    client = new Anthropic({ apiKey })
    clients.set(apiKey, client)
  }
  return client
}

function toolInput(args: string): Record<string, unknown> {
  try {
    const value = JSON.parse(args || '{}') as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export function toClaudeTool(tool: LlmTool): Anthropic.Tool {
  const schema = tool.function.parameters
  return {
    name: tool.function.name,
    description: tool.function.description,
    input_schema: (schema?.type === 'object' ? schema : { type: 'object', properties: {} }) as Anthropic.Tool.InputSchema,
  }
}

/**
 * The OpenAI-shaped conversation as Claude takes it: system messages become the system prompt; tool results become
 * tool_result blocks in one user turn; a turn that opens with the assistant gets a user line first.
 */
export function toClaudeMessages(messages: LlmMessage[]): { system: string; messages: Anthropic.MessageParam[]; hasToolUse: boolean } {
  const system: string[] = []
  const out: Anthropic.MessageParam[] = []
  let results: Anthropic.ToolResultBlockParam[] = []
  let hasToolUse = false
  const flushResults = () => {
    if (!results.length) return
    out.push({ role: 'user', content: results })
    results = []
  }
  for (const message of messages) {
    if (message.role === 'system') {
      system.push(message.content)
      continue
    }
    if (message.role === 'tool') {
      results.push({ type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content || '(no result)' })
      continue
    }
    flushResults()
    if (message.role === 'user') {
      out.push({ role: 'user', content: message.content })
      continue
    }
    if (Array.isArray(message.providerContent) && message.providerContent.length) {
      const blocks = message.providerContent as Anthropic.ContentBlockParam[]
      if (blocks.some((block) => block.type === 'tool_use')) hasToolUse = true
      out.push({ role: 'assistant', content: blocks })
      continue
    }
    const blocks: Anthropic.ContentBlockParam[] = []
    if (message.content?.trim()) blocks.push({ type: 'text', text: message.content })
    for (const call of message.tool_calls ?? []) {
      hasToolUse = true
      blocks.push({ type: 'tool_use', id: call.id, name: call.function.name, input: toolInput(call.function.arguments) })
    }
    if (blocks.length) out.push({ role: 'assistant', content: blocks })
  }
  flushResults()
  if (out[0]?.role === 'assistant') out.unshift({ role: 'user', content: '(earlier conversation)' })
  return { system: system.join('\n\n'), messages: out, hasToolUse }
}

/** Claude's usage block. Its input_tokens leaves out the cached prompt, so the reads and writes are added back. */
export function claudeUsage(usage: Anthropic.Usage | undefined): TokenUsage | undefined {
  if (!usage) return undefined
  const read = usage.cache_read_input_tokens ?? 0
  return { input: usage.input_tokens + read + (usage.cache_creation_input_tokens ?? 0), output: usage.output_tokens, cached: read }
}

/** Claude's reply in the shape the loop reads. */
export function fromClaudeMessage(
  message: Pick<Anthropic.Message, 'content' | 'stop_reason'> & Partial<Pick<Anthropic.Message, 'usage' | 'model'>>,
): ChatResponse {
  if (message.stop_reason === 'refusal') throw new Error('The chat model declined to answer this turn')
  const text = message.content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim()
  const toolCalls: LlmToolCall[] = message.content
    .filter((block): block is Anthropic.ToolUseBlock => block.type === 'tool_use')
    .map((block) => ({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } }))
  const usage = claudeUsage(message.usage)
  return {
    content: text || null,
    toolCalls,
    providerContent: message.content,
    ...(usage ? { usage } : {}),
    ...(message.model ? { model: message.model } : {}),
  }
}

/** The agent's chat model on Claude. */
export function createClaudeChatModel(env: ClaudeEnv, fetchImpl?: typeof fetch): ChatModel {
  return async ({ messages, tools, toolDefinitions, signal }) => {
    if (!env.anthropicApiKey) throw new LlmUnavailableError()
    const converted = toClaudeMessages(messages)
    // a round without tools still has to define the tools its earlier turns called; tool_choice none stops new calls
    const definitions = tools.length ? tools : converted.hasToolUse ? (toolDefinitions ?? []) : []
    const response = await claudeClient(env.anthropicApiKey, fetchImpl).messages.create(
      {
        model: env.claudeAgentModel,
        max_tokens: 16000,
        ...(converted.system ? { system: converted.system } : {}),
        messages: converted.messages,
        ...(definitions.length
          ? { tools: definitions.map(toClaudeTool), tool_choice: tools.length ? { type: 'auto' } : { type: 'none' } }
          : {}),
        ...claudeParams(env.claudeAgentModel, env.claudeAgentEffort),
      },
      { signal },
    )
    return fromClaudeMessage(response)
  }
}

/** The Claude settings a reader looks at; absent or empty key: the reader stays on OpenAI. */
export type ClaudeReaderEnv = {
  anthropicApiKey?: string
  claudeModel?: string
  claudeVisionModel?: string
  claudeEffort?: ClaudeEffort
}

export const DEFAULT_CLAUDE_READER = 'claude-haiku-5-5'

/** The key, model and effort for a reader on Claude, or null to stay on OpenAI. */
export function claudeReader(env: ClaudeReaderEnv, kind: 'vision' | 'text'): { apiKey: string; model: string; effort: ClaudeEffort } | null {
  if (!env.anthropicApiKey) return null
  const model = (kind === 'vision' ? env.claudeVisionModel || env.claudeModel : env.claudeModel) || DEFAULT_CLAUDE_READER
  return { apiKey: env.anthropicApiKey, model, effort: env.claudeEffort ?? 'low' }
}

export type ReadPart = { type: 'text'; text: string } | { type: 'image'; data: Buffer; mimeType: string }

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const
type ImageType = (typeof IMAGE_TYPES)[number]

export class ClaudeReadError extends Error {
  /** The HTTP status Claude answered with; null when it did not answer or timed out. */
  constructor(message: string, readonly status: number | null, readonly timedOut = false) {
    super(message)
    this.name = 'ClaudeReadError'
  }
}

/**
 * One reader call (a photo or a PDF's text in, JSON text out): a system prompt and one user turn. Throws
 * ClaudeReadError; callers turn it into their own error.
 */
export async function claudeRead(
  env: { apiKey: string },
  request: { model: string; effort: ClaudeEffort; system: string; parts: ReadPart[]; maxTokens?: number; timeoutMs: number; signal?: AbortSignal },
  fetchImpl?: typeof fetch,
): Promise<string> {
  const content: Anthropic.ContentBlockParam[] = request.parts.map((part) =>
    part.type === 'text'
      ? { type: 'text', text: part.text }
      : {
          type: 'image',
          source: {
            type: 'base64',
            media_type: (IMAGE_TYPES as readonly string[]).includes(part.mimeType) ? (part.mimeType as ImageType) : 'image/jpeg',
            data: part.data.toString('base64'),
          },
        },
  )
  const timeout = AbortSignal.timeout(request.timeoutMs)
  let message: Anthropic.Message
  try {
    message = await claudeClient(env.apiKey, fetchImpl).messages.create(
      {
        model: request.model,
        max_tokens: request.maxTokens ?? 4000,
        system: request.system,
        messages: [{ role: 'user', content }],
        ...claudeParams(request.model, request.effort),
      },
      { signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout },
    )
  } catch (error) {
    if (error instanceof Anthropic.APIError && typeof error.status === 'number') {
      console.error(`Claude (${request.model}) failed (${error.status}) ${error.message.slice(0, 300)}`)
      throw new ClaudeReadError(`Claude failed (${error.status})`, error.status)
    }
    throw new ClaudeReadError('Claude did not answer', null, timeout.aborted)
  }
  if (message.stop_reason === 'refusal') throw new ClaudeReadError('Claude declined', null)
  const text = message.content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim()
  if (!text) throw new ClaudeReadError('Claude gave no answer', null)
  return text
}
