import type { LlmMessage } from './llm'
import type { AgentTurn, TurnStats } from './turns'

// How `npm run turns` prints recorded agent turns (agent/turns.ts): a line per turn, one turn in full, the period's
// figures, and a turn as a starting point for an eval case (scripts/eval.ts reads cases.real.yaml).

const IST_OFFSET_MS = 330 * 60_000

/** "2026-12-09 14:02" in India time, whatever the machine's zone. */
export function istTime(at: Date): string {
  return new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ')
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`
const thousands = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))
const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** Who was answered, in a few words. */
export function who(turn: Pick<AgentTurn, 'audience'>): string {
  const audience = turn.audience
  if (audience.kind === 'internal') return `${audience.name} (${audience.role})`
  if (audience.kind === 'party') return `${audience.name} group`
  return audience.reason === 'unmapped_group' ? 'unmapped group' : 'unknown number'
}

export function turnLine(turn: AgentTurn): string {
  const tokens = turn.inputTokens === null ? '—' : `${thousands(turn.inputTokens)}/${thousands(turn.outputTokens ?? 0)}`
  const tools = turn.tools.map((tool) => (tool.ok ? tool.name : `${tool.name}✗`)).join(',') || '—'
  return [
    istTime(turn.createdAt),
    turn.status.padEnd(11),
    `${turn.rounds}r`.padStart(3),
    seconds(turn.durationMs).padStart(7),
    tokens.padStart(11),
    oneLine(who(turn), 22).padEnd(22),
    oneLine(tools, 34).padEnd(34),
    JSON.stringify(oneLine(turn.question, 60)),
    turn.id,
  ].join('  ')
}

export function statsLine(stats: TurnStats, days: number): string {
  if (!stats.turns) return `Last ${days} day(s): no agent turns recorded.`
  const notAnswered = stats.turns - stats.answered
  const parts = [
    `${stats.turns} turns`,
    `${notAnswered} not answered (${stats.failed} failed, ${stats.unavailable} unavailable, ${stats.crashed} crashed)`,
    `${stats.outOfTime} out of time, ${stats.allRounds} used every round`,
    `p50 ${seconds(stats.p50Ms ?? 0)}, p95 ${seconds(stats.p95Ms ?? 0)}`,
    `${thousands(stats.inputTokens)} tokens in (${thousands(stats.cachedTokens)} cached), ${thousands(stats.outputTokens)} out`,
  ]
  return `Last ${days} day(s): ${parts.join('; ')}.`
}

function messageText(message: LlmMessage): string {
  if (message.role === 'tool') return `tool result: ${message.content}`
  if (message.role === 'assistant') {
    const calls = (message.tool_calls ?? []).map((call) => `  → ${call.function.name} ${call.function.arguments}`)
    return [message.content ? `assistant: ${message.content}` : 'assistant:', ...calls].join('\n')
  }
  return `${message.role}: ${message.content}`
}

/** One turn in full: what it was, how it went, the transcript and the reply. */
export function turnDetail(turn: AgentTurn): string {
  const usage =
    turn.inputTokens === null
      ? 'no token counts'
      : `${turn.inputTokens.toLocaleString('en-IN')} tokens in (${(turn.cachedTokens ?? 0).toLocaleString('en-IN')} cached), ${(turn.outputTokens ?? 0).toLocaleString('en-IN')} out`
  const lines = [
    `Turn ${turn.id}: ${turn.status}${turn.reason ? ` (${turn.reason})` : ''}`,
    `Message ${turn.messageId} in ${turn.chatJid} (${turn.via}), ${istTime(turn.createdAt)} IST, from ${who(turn)}`,
    `Model ${turn.model ?? 'unknown'}: ${turn.rounds} round(s), ${seconds(turn.durationMs)} (model ${seconds(turn.modelMs)}, tools ${seconds(turn.toolMs)}), ${usage}`,
    `Tools: ${turn.tools.map((tool) => `${tool.name}${tool.ok ? '' : ' (failed)'} ${seconds(tool.ms)}`).join(', ') || 'none'}`,
    `Effects: ${turn.effects.join(', ') || 'none'}${turn.refused.length ? `; refused: ${turn.refused.join(' ')}` : ''}`,
  ]
  const earlier = turn.transcript.slice(0, turn.history)
  const current = turn.transcript.slice(turn.history)
  if (earlier.length) lines.push('', `── earlier in the chat (${earlier.length}) ──`, ...earlier.map(messageText))
  lines.push('', '── this turn ──', ...(current.length ? current.map(messageText) : ['(no transcript)']))
  lines.push('', '── reply as sent ──', turn.reply ?? '(none: the turn crashed before a reply was made)')
  return lines.join('\n')
}

const yamlString = (value: string) => JSON.stringify(value)
const yamlList = (values: string[]) => `[${values.map(yamlString).join(', ')}]`

/**
 * The turn as an eval case to finish by hand: who asked and what. The tools it called are only noted, as a turn
 * worth turning into a case may have called the wrong ones.
 */
export function evalCase(turn: AgentTurn): string {
  const audience = turn.audience
  const asked =
    audience.kind === 'internal'
      ? `  as: ${audience.role}`
      : audience.kind === 'party'
        ? `  party: { name: ${yamlString(audience.name)}, pans: [], card_codes: ${yamlList(audience.cardCodes)} }`
        : '  as: public'
  const called = [...new Set(turn.tools.map((tool) => tool.name))]
  return [
    `# From turn ${turn.id} (${istTime(turn.createdAt)} IST, ${turn.status}${turn.reason ? `: ${turn.reason}` : ''}).`,
    `# Reply then: ${oneLine(turn.reply ?? '(none)', 200)}`,
    ...(called.length ? [`# Tools it called: ${called.join(', ')}`] : []),
    '# Fill in what a right answer must (and must not) say, then add the case to cases.real.yaml.',
    `- id: turn-${istTime(turn.createdAt).slice(0, 10)}-${turn.id.replace(/^trn_/, '').slice(0, 6)}`,
    asked,
    `  ask: ${yamlString(turn.question)}`,
    '  must_contain: []',
    '  tools: []',
  ].join('\n')
}
