import type { ChatModel, LlmMessage, TokenUsage } from './llm'
import { LlmUnavailableError, addUsage } from './llm'
import { llmTools, runToolCall, type AgentTool, type Effect, type ToolContext, type ToolRun } from './tools'

export const MAX_ROUNDS = 6
export const BUDGET_MS = 40_000
export const COULD_NOT_FINISH = 'Tierra AI could not finish that — try asking more specifically.'
export const NOT_CONFIGURED = 'Tierra AI cannot answer questions right now. The Tierra team will reply.'

export type LoopInput = {
  model: ChatModel
  system: string
  history: LlmMessage[]
  user: string
  tools: readonly AgentTool[]
  ctx: ToolContext
  budgetMs?: number
  maxRounds?: number
}

export type LoopResult = {
  status: 'answered' | 'failed' | 'unavailable'
  /** The reply to send: the model's answer, or the fallback line. */
  text: string
  /** Side effects the tools queued; only for an answered turn. */
  effects: Effect[]
  toolRuns: ToolRun[]
  /** Everything the model saw and said, for the eval and the tests' leak checks. */
  messages: LlmMessage[]
  /** How many of those messages after the system prompt are earlier turns of the chat. */
  history: number
  rounds: number
  /** Why a turn that did not answer ended; null when it answered. */
  reason: string | null
  /** The whole loop, and the parts of it spent waiting on the model and running tools. */
  durationMs: number
  modelMs: number
  toolMs: number
  /** Tokens over every round; null when the provider reported none. */
  usage: TokenUsage | null
  /** The model that answered last, as the provider named it. */
  model: string | null
}

class BudgetExceeded extends Error {
  constructor() {
    super('The agent ran out of time')
  }
}

/** Settles with the work, or rejects once the budget's signal fires, even if the work ignores the signal. */
function withinBudget<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new BudgetExceeded())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new BudgetExceeded())
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * The tool loop: at most 6 model rounds within 40 s. Each round the model either calls tools (their results, cut to
 * ~4 KB, go back to it) or answers. The last round offers no tools, so the model has to answer with what it has.
 * A model failure, a timeout or an empty answer give the fallback line and no side effects.
 */
export async function runLoop(input: LoopInput): Promise<LoopResult> {
  const maxRounds = input.maxRounds ?? MAX_ROUNDS
  const budgetMs = input.budgetMs ?? BUDGET_MS
  const started = performance.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), budgetMs)
  const messages: LlmMessage[] = [
    { role: 'system', content: input.system },
    ...input.history,
    { role: 'user', content: input.user },
  ]
  const offered = llmTools(input.tools)
  const toolRuns: ToolRun[] = []
  let rounds = 0
  let modelMs = 0
  let toolMs = 0
  let usage: TokenUsage | null = null
  let model: string | null = null
  const done = (status: LoopResult['status'], text: string, reason: string | null = null): LoopResult => ({
    status,
    text,
    effects: status === 'answered' ? input.ctx.effects : [],
    toolRuns,
    messages,
    history: input.history.length,
    rounds,
    reason,
    durationMs: Math.round(performance.now() - started),
    modelMs: Math.round(modelMs),
    toolMs: Math.round(toolMs),
    usage,
    model,
  })
  try {
    while (rounds < maxRounds) {
      rounds += 1
      const last = rounds === maxRounds
      const asked = performance.now()
      const response = await withinBudget(
        input.model({ messages, tools: last ? [] : offered, toolDefinitions: offered, signal: controller.signal }),
        controller.signal,
      ).finally(() => {
        modelMs += performance.now() - asked
      })
      usage = addUsage(usage, response.usage)
      model = response.model ?? model
      if (response.toolCalls.length === 0 || last) {
        const text = response.content?.trim()
        if (!text) return done('failed', COULD_NOT_FINISH, 'the model gave an empty answer')
        messages.push({ role: 'assistant', content: text })
        return done('answered', text)
      }
      messages.push({
        role: 'assistant',
        content: response.content,
        tool_calls: response.toolCalls,
        ...(response.providerContent !== undefined ? { providerContent: response.providerContent } : {}),
      })
      for (const call of response.toolCalls) {
        const began = performance.now()
        const run = await withinBudget(runToolCall(input.ctx, input.tools, call), controller.signal).finally(() => {
          toolMs += performance.now() - began
        })
        toolRuns.push({ ...run, ms: Math.round(performance.now() - began) })
        messages.push({ role: 'tool', tool_call_id: call.id, content: run.result })
      }
    }
    return done('failed', COULD_NOT_FINISH, `used all ${maxRounds} rounds`)
  } catch (error) {
    if (error instanceof LlmUnavailableError) return done('unavailable', NOT_CONFIGURED, 'no chat model is configured')
    if (error instanceof BudgetExceeded) return done('failed', COULD_NOT_FINISH, `ran out of time after ${budgetMs / 1000} s in round ${rounds}`)
    console.error('The agent loop failed', error)
    const detail = error instanceof Error ? error.message : String(error)
    return done('failed', COULD_NOT_FINISH, `error in round ${rounds}: ${detail.slice(0, 300)}`)
  } finally {
    clearTimeout(timer)
  }
}
