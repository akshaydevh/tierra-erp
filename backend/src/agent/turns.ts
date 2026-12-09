import { randomUUID } from 'node:crypto'
import type postgres from 'postgres'
import type { LlmMessage } from './llm'
import { MAX_ROUNDS, type LoopResult } from './loop'
import type { Audience } from './scope'
import type { Effect } from './tools'

// Per-turn tracing (migration 0030): every question the tool loop took is kept with its timings, tokens, tools, the
// effects it carried out or the gate refused, the reply and the transcript. Postgres in the app; in memory for tests.
// Recording never stands in the way of a reply: a failed write is logged and the turn goes on.

export const TURN_STATUSES = ['answered', 'failed', 'unavailable', 'crashed'] as const
export type TurnStatus = (typeof TURN_STATUSES)[number]

/** Turns are kept this long, then the worker's pruner deletes them. */
export const KEEP_TURNS_MS = 30 * 24 * 60 * 60_000

/** A transcript message longer than this is cut; tool results are already cut to ~4 KB by the loop. */
const MESSAGE_LIMIT = 8_000

export type TurnTool = { name: string; ok: boolean; ms: number }

export type AgentTurn = {
  id: string
  /** The WhatsApp (or desk) message the turn answered. */
  messageId: string
  chatJid: string
  via: 'whatsapp' | 'desk'
  /** Who was answered, as scope.ts saw them. A customer group keeps its card codes; its PANs are left out. */
  audience: Audience
  /** The person's own words. */
  question: string
  status: TurnStatus
  /** Why a turn did not answer; null when it answered. */
  reason: string | null
  model: string | null
  rounds: number
  durationMs: number
  modelMs: number
  toolMs: number
  inputTokens: number | null
  outputTokens: number | null
  cachedTokens: number | null
  tools: TurnTool[]
  /** The kinds of the effects carried out. */
  effects: string[]
  /** What the effect gate said instead of the effects it refused. */
  refused: string[]
  /** The whole reply as sent; null when the turn crashed before one was made. */
  reply: string | null
  /** How many of the transcript's first messages are the chat's earlier turns. */
  history: number
  /** The earlier turns, the question and every round, without the system prompt or Claude's raw blocks. */
  transcript: LlmMessage[]
  createdAt: Date
}

export type TurnFilter = { since?: Date; statuses?: readonly TurnStatus[]; limit: number }

export type TurnStats = {
  turns: number
  answered: number
  failed: number
  unavailable: number
  crashed: number
  /** Turns that ran out of their time budget, and turns that used every round. */
  outOfTime: number
  allRounds: number
  /** Median and 95th percentile of the loop's time, in ms; null with no turns. */
  p50Ms: number | null
  p95Ms: number | null
  inputTokens: number
  outputTokens: number
  cachedTokens: number
}

export interface AgentTurnStore {
  record(turn: AgentTurn): Promise<void>
  /** A turn by its id, or the latest turn that answered that WhatsApp (or desk) message. */
  find(idOrMessageId: string): Promise<AgentTurn | null>
  /** Newest first. */
  list(filter: TurnFilter): Promise<AgentTurn[]>
  stats(since: Date): Promise<TurnStats>
  /** Deletes the turns made before `before`; returns how many went. */
  prune(before: Date): Promise<number>
}

const OUT_OF_TIME = 'ran out of time'

// ---- building a turn --------------------------------------------------------------------------------------------

export type TurnBase = {
  messageId: string
  chatJid: string
  via: 'whatsapp' | 'desk'
  audience: Audience
  question: string
  at: Date
}

function cut(text: string): string
function cut(text: string | null): string | null
function cut(text: string | null): string | null {
  if (text === null || text.length <= MESSAGE_LIMIT) return text
  return `${text.slice(0, MESSAGE_LIMIT)} … (${text.length - MESSAGE_LIMIT} more characters)`
}

/** What the loop saw and said, minus the system prompt (the code rebuilds it) and Claude's raw content blocks. */
export function transcriptOf(messages: LlmMessage[]): LlmMessage[] {
  return messages.flatMap((message): LlmMessage[] => {
    if (message.role === 'system') return []
    if (message.role === 'assistant') {
      const { providerContent: _raw, ...rest } = message
      return [{ ...rest, content: cut(rest.content) }]
    }
    return [{ ...message, content: cut(message.content) }]
  })
}

function storedAudience(audience: Audience): Audience {
  return audience.kind === 'party' ? { ...audience, pans: [] } : audience
}

/** A turn the loop finished: what it answered (or why not), the effects the gate let through and the reply sent. */
export function loopTurn(base: TurnBase, result: LoopResult, gate: { allowed: Effect[]; refused: string[] }, reply: string): AgentTurn {
  return {
    id: `trn_${randomUUID()}`,
    messageId: base.messageId,
    chatJid: base.chatJid,
    via: base.via,
    audience: storedAudience(base.audience),
    question: base.question,
    status: result.status,
    reason: result.reason,
    model: result.model,
    rounds: result.rounds,
    durationMs: result.durationMs,
    modelMs: result.modelMs,
    toolMs: result.toolMs,
    inputTokens: result.usage?.input ?? null,
    outputTokens: result.usage?.output ?? null,
    cachedTokens: result.usage?.cached ?? null,
    tools: result.toolRuns.map((run) => ({ name: run.name, ok: run.ok, ms: run.ms ?? 0 })),
    effects: gate.allowed.map((effect) => effect.kind),
    refused: gate.refused,
    reply,
    history: result.history,
    transcript: transcriptOf(result.messages),
    createdAt: base.at,
  }
}

/** A turn that threw before the loop gave a result (the pre-resolver, a lookup for the prompt). */
export function crashedTurn(base: TurnBase, error: unknown, durationMs: number): AgentTurn {
  const detail = error instanceof Error ? error.message : String(error)
  return {
    id: `trn_${randomUUID()}`,
    messageId: base.messageId,
    chatJid: base.chatJid,
    via: base.via,
    audience: storedAudience(base.audience),
    question: base.question,
    status: 'crashed',
    reason: detail.slice(0, 300),
    model: null,
    rounds: 0,
    durationMs,
    modelMs: 0,
    toolMs: 0,
    inputTokens: null,
    outputTokens: null,
    cachedTokens: null,
    tools: [],
    effects: [],
    refused: [],
    reply: null,
    history: 0,
    transcript: [],
    createdAt: base.at,
  }
}

/** Saves a turn if there is a store; a failure is logged, never thrown. */
export async function recordTurn(store: AgentTurnStore | null | undefined, turn: AgentTurn): Promise<void> {
  if (!store) return
  try {
    await store.record(turn)
  } catch (error) {
    console.error(`Could not record agent turn ${turn.id} (message ${turn.messageId})`, error)
  }
}

// ---- figures ----------------------------------------------------------------------------------------------------

/** Postgres's percentile_cont: linear between the two nearest values. */
export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null
  const at = p * (sorted.length - 1)
  const low = Math.floor(at)
  const high = Math.ceil(at)
  return Math.round(sorted[low]! + (sorted[high]! - sorted[low]!) * (at - low))
}

function statsOf(turns: AgentTurn[]): TurnStats {
  const count = (status: TurnStatus) => turns.filter((turn) => turn.status === status).length
  const sum = (pick: (turn: AgentTurn) => number | null) => turns.reduce((total, turn) => total + (pick(turn) ?? 0), 0)
  const durations = turns.map((turn) => turn.durationMs).sort((a, b) => a - b)
  return {
    turns: turns.length,
    answered: count('answered'),
    failed: count('failed'),
    unavailable: count('unavailable'),
    crashed: count('crashed'),
    outOfTime: turns.filter((turn) => turn.reason?.startsWith(OUT_OF_TIME)).length,
    allRounds: turns.filter((turn) => turn.rounds >= MAX_ROUNDS).length,
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    inputTokens: sum((turn) => turn.inputTokens),
    outputTokens: sum((turn) => turn.outputTokens),
    cachedTokens: sum((turn) => turn.cachedTokens),
  }
}

// ---- Postgres ---------------------------------------------------------------------------------------------------

function listFrom<T>(value: unknown): T[] {
  const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value
  return Array.isArray(parsed) ? (parsed as T[]) : []
}

/** Postgres refuses NUL in text and jsonb; text read from a PDF or SAP can carry one. */
const noNul = (value: string): string => value.replace(/\u0000/g, '')
const json = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => (typeof item === 'string' ? noNul(item) : item))
const clean = (value: string | null): string | null => (value === null ? null : noNul(value))
const intOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value))
const textOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value))

function turnFromRow(row: Record<string, unknown>): AgentTurn {
  const audience = typeof row.audience === 'string' ? (JSON.parse(row.audience) as Audience) : (row.audience as Audience)
  return {
    id: String(row.id),
    messageId: String(row.message_id),
    chatJid: String(row.chat_jid),
    via: row.via as AgentTurn['via'],
    audience,
    question: String(row.question),
    status: row.status as TurnStatus,
    reason: textOrNull(row.reason),
    model: textOrNull(row.model),
    rounds: Number(row.rounds),
    durationMs: Number(row.duration_ms),
    modelMs: Number(row.model_ms),
    toolMs: Number(row.tool_ms),
    inputTokens: intOrNull(row.input_tokens),
    outputTokens: intOrNull(row.output_tokens),
    cachedTokens: intOrNull(row.cached_tokens),
    tools: listFrom<TurnTool>(row.tools),
    effects: listFrom<string>(row.effects),
    refused: listFrom<string>(row.refused),
    reply: textOrNull(row.reply),
    history: Number(row.history),
    transcript: listFrom<LlmMessage>(row.transcript),
    createdAt: new Date(row.created_at as Date),
  }
}

export class PgAgentTurnStore implements AgentTurnStore {
  constructor(private readonly sql: postgres.Sql) {}

  async record(turn: AgentTurn): Promise<void> {
    await this.sql`
      insert into agent_turns
        (id, message_id, chat_jid, via, audience_kind, audience, question, status, reason, model, rounds, duration_ms,
         model_ms, tool_ms, input_tokens, output_tokens, cached_tokens, tools, effects, refused, reply, history,
         transcript, created_at)
      values (${turn.id}, ${turn.messageId}, ${turn.chatJid}, ${turn.via}, ${turn.audience.kind},
        ${json(turn.audience)}::text::jsonb, ${noNul(turn.question)}, ${turn.status}, ${clean(turn.reason)}, ${turn.model},
        ${turn.rounds}, ${turn.durationMs}, ${turn.modelMs}, ${turn.toolMs}, ${turn.inputTokens}, ${turn.outputTokens},
        ${turn.cachedTokens}, ${json(turn.tools)}::text::jsonb, ${json(turn.effects)}::text::jsonb,
        ${json(turn.refused)}::text::jsonb, ${clean(turn.reply)}, ${turn.history}, ${json(turn.transcript)}::text::jsonb,
        ${turn.createdAt.toISOString()}::timestamptz)`
  }

  async find(idOrMessageId: string): Promise<AgentTurn | null> {
    const [row] = await this.sql<Array<Record<string, unknown>>>`
      select * from agent_turns where id = ${idOrMessageId} or message_id = ${idOrMessageId}
      order by (id = ${idOrMessageId}) desc, created_at desc limit 1`
    return row ? turnFromRow(row) : null
  }

  async list(filter: TurnFilter): Promise<AgentTurn[]> {
    const since = filter.since ? this.sql`and created_at >= ${filter.since.toISOString()}::timestamptz` : this.sql``
    const statuses = filter.statuses?.length ? this.sql`and status in ${this.sql([...filter.statuses])}` : this.sql``
    const rows = await this.sql<Array<Record<string, unknown>>>`
      select * from agent_turns where true ${since} ${statuses}
      order by created_at desc, id desc limit ${filter.limit}`
    return rows.map(turnFromRow)
  }

  async stats(since: Date): Promise<TurnStats> {
    const [row] = await this.sql<Array<Record<string, unknown>>>`
      select
        count(*)::int as turns,
        count(*) filter (where status = 'answered')::int as answered,
        count(*) filter (where status = 'failed')::int as failed,
        count(*) filter (where status = 'unavailable')::int as unavailable,
        count(*) filter (where status = 'crashed')::int as crashed,
        count(*) filter (where reason like ${`${OUT_OF_TIME}%`})::int as out_of_time,
        count(*) filter (where rounds >= ${MAX_ROUNDS})::int as all_rounds,
        percentile_cont(0.5) within group (order by duration_ms) as p50,
        percentile_cont(0.95) within group (order by duration_ms) as p95,
        coalesce(sum(input_tokens), 0)::float8 as input_tokens,
        coalesce(sum(output_tokens), 0)::float8 as output_tokens,
        coalesce(sum(cached_tokens), 0)::float8 as cached_tokens
      from agent_turns where created_at >= ${since.toISOString()}::timestamptz`
    const r = row ?? {}
    const ms = (value: unknown) => (value === null || value === undefined ? null : Math.round(Number(value)))
    return {
      turns: Number(r.turns ?? 0),
      answered: Number(r.answered ?? 0),
      failed: Number(r.failed ?? 0),
      unavailable: Number(r.unavailable ?? 0),
      crashed: Number(r.crashed ?? 0),
      outOfTime: Number(r.out_of_time ?? 0),
      allRounds: Number(r.all_rounds ?? 0),
      p50Ms: ms(r.p50),
      p95Ms: ms(r.p95),
      inputTokens: Number(r.input_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      cachedTokens: Number(r.cached_tokens ?? 0),
    }
  }

  async prune(before: Date): Promise<number> {
    const rows = await this.sql`delete from agent_turns where created_at < ${before.toISOString()}::timestamptz returning id`
    return rows.length
  }
}

// ---- in memory --------------------------------------------------------------------------------------------------

export class MemoryAgentTurnStore implements AgentTurnStore {
  readonly turns: AgentTurn[] = []

  async record(turn: AgentTurn): Promise<void> {
    if (this.turns.some((row) => row.id === turn.id)) throw new Error(`agent turn ${turn.id} already exists`)
    this.turns.push(structuredClone(turn))
  }

  private newestFirst(): AgentTurn[] {
    return [...this.turns].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))
  }

  async find(idOrMessageId: string): Promise<AgentTurn | null> {
    const found =
      this.turns.find((turn) => turn.id === idOrMessageId) ?? this.newestFirst().find((turn) => turn.messageId === idOrMessageId)
    return found ? structuredClone(found) : null
  }

  async list(filter: TurnFilter): Promise<AgentTurn[]> {
    return this.newestFirst()
      .filter((turn) => !filter.since || turn.createdAt.getTime() >= filter.since.getTime())
      .filter((turn) => !filter.statuses?.length || filter.statuses.includes(turn.status))
      .slice(0, filter.limit)
      .map((turn) => structuredClone(turn))
  }

  async stats(since: Date): Promise<TurnStats> {
    return statsOf(this.turns.filter((turn) => turn.createdAt.getTime() >= since.getTime()))
  }

  async prune(before: Date): Promise<number> {
    const keep = this.turns.filter((turn) => turn.createdAt.getTime() >= before.getTime())
    const gone = this.turns.length - keep.length
    this.turns.splice(0, this.turns.length, ...keep)
    return gone
  }
}
