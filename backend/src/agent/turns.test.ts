import { describe, expect, it, vi } from 'vitest'
import { agentTurnStoreContract, turnRow } from '../test/agent-turn-store-contract'
import type { LoopResult } from './loop'
import { evalCase, statsLine, turnDetail, turnLine } from './turn-view'
import { MemoryAgentTurnStore, crashedTurn, loopTurn, percentile, recordTurn, transcriptOf, type AgentTurnStore, type TurnBase } from './turns'

const at = new Date(Date.UTC(2026, 11, 9, 8, 32))

const base: TurnBase = {
  messageId: 'wa-1',
  chatJid: '919800000001@s.whatsapp.net',
  via: 'whatsapp',
  audience: { kind: 'party', partyGroupId: 'pty_a', name: 'Alpha', cardCodes: ['ZC001'], pans: ['AAACA0000A'], groupSubject: 'Alpha – Tierra', speakerName: null },
  question: 'where is my order?',
  at,
}

function loopResult(overrides: Partial<LoopResult> = {}): LoopResult {
  return {
    status: 'answered',
    text: 'SO/26-27/9 left on 7 Dec.',
    effects: [],
    toolRuns: [{ name: 'customer_po_status', args: { po: '44' }, result: '{"found":true}', ok: true, ms: 120 }],
    messages: [
      { role: 'system', content: 'You are Tierra AI. '.repeat(200) },
      { role: 'user', content: 'earlier question' },
      { role: 'user', content: 'where is my order?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'customer_po_status', arguments: '{"po":"44"}' } }],
        providerContent: [{ type: 'thinking', thinking: '…', signature: 'x'.repeat(500) }],
      },
      { role: 'tool', tool_call_id: 'c1', content: '{"found":true}' },
      { role: 'assistant', content: 'SO/26-27/9 left on 7 Dec.' },
    ],
    history: 1,
    rounds: 2,
    reason: null,
    durationMs: 3100,
    modelMs: 2900,
    toolMs: 120,
    usage: { input: 4200, output: 60, cached: 3000 },
    model: 'claude-sonnet-5-5',
    ...overrides,
  }
}

describe('the in-memory agent turn store', () => {
  it('keeps, finds, lists, counts and prunes turns as the Postgres store does', async () => {
    await agentTurnStoreContract(new MemoryAgentTurnStore(), expect)
  })
})

describe('a recorded turn', () => {
  it('keeps the transcript without the system prompt or Claude raw blocks, and a customer group without its PANs', () => {
    const turn = loopTurn(base, loopResult(), { allowed: [{ kind: 'complete_task', taskId: 't1', title: 'x' }], refused: ['I have not recorded …'] }, 'Tierra AI: SO/26-27/9 left on 7 Dec.')
    expect(turn).toMatchObject({
      id: expect.stringMatching(/^trn_/),
      messageId: 'wa-1',
      status: 'answered',
      reason: null,
      model: 'claude-sonnet-5-5',
      rounds: 2,
      inputTokens: 4200,
      outputTokens: 60,
      cachedTokens: 3000,
      tools: [{ name: 'customer_po_status', ok: true, ms: 120 }],
      effects: ['complete_task'],
      refused: ['I have not recorded …'],
      reply: 'Tierra AI: SO/26-27/9 left on 7 Dec.',
      history: 1,
      createdAt: at,
    })
    expect(turn.audience).toMatchObject({ kind: 'party', cardCodes: ['ZC001'], pans: [] })
    expect(turn.transcript.map((message) => message.role)).toEqual(['user', 'user', 'assistant', 'tool', 'assistant'])
    expect(JSON.stringify(turn.transcript)).not.toContain('signature')
    expect(JSON.stringify(turn.transcript)).not.toContain('You are Tierra AI')
  })

  it('cuts a very long message but keeps how much was cut', () => {
    const [message] = transcriptOf([{ role: 'user', content: 'y'.repeat(9_000) }])
    expect(message!.content).toHaveLength(8_000 + ' … (1000 more characters)'.length)
    expect(message!.content).toMatch(/… \(1000 more characters\)$/)
  })

  it('records a crash with its error and no reply', () => {
    expect(crashedTurn(base, new Error('connection terminated'), 85)).toMatchObject({
      status: 'crashed',
      reason: 'connection terminated',
      rounds: 0,
      durationMs: 85,
      reply: null,
      transcript: [],
    })
  })

  it('never throws when the store fails, and does nothing without a store', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const broken: AgentTurnStore = Object.assign(new MemoryAgentTurnStore(), { record: async () => Promise.reject(new Error('disk full')) })
    await expect(recordTurn(broken, crashedTurn(base, 'x', 1))).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Could not record agent turn'), expect.any(Error))
    await expect(recordTurn(null, crashedTurn(base, 'x', 1))).resolves.toBeUndefined()
    error.mockRestore()
  })

  it('takes percentiles the way Postgres percentile_cont does', () => {
    expect(percentile([], 0.5)).toBeNull()
    expect(percentile([7], 0.95)).toBe(7)
    expect(percentile([100, 2000, 4000, 4000, 40_000], 0.5)).toBe(4000)
    expect(percentile([100, 2000, 4000, 4000, 40_000], 0.95)).toBe(32_800)
  })
})

describe('reading turns back', () => {
  const failed = turnRow('trn_0f3a9c21', at, {
    status: 'failed',
    reason: 'ran out of time after 40 s in round 6',
    rounds: 6,
    durationMs: 40_000,
    tools: [
      { name: 'free_stock', ok: true, ms: 400 },
      { name: 'open_orders', ok: false, ms: 90 },
      { name: 'free_stock', ok: true, ms: 380 },
    ],
    refused: ['I have not marked “Count cartons” done.'],
  })

  it('prints one line per turn, in India time', () => {
    const line = turnLine(failed)
    expect(line.startsWith('2026-12-09 14:02  failed')).toBe(true)
    expect(line).toContain('6r')
    expect(line).toContain('40.0 s')
    expect(line).toContain('5.0k/80')
    expect(line).toContain('Joshy (manager)')
    expect(line).toContain('free_stock,open_orders✗,free_stock')
    expect(line).toContain('"how much 80g banana chips is free?"')
    expect(line.endsWith('trn_0f3a9c21')).toBe(true)
  })

  it('prints a turn in full, earlier turns apart from this one', () => {
    const detail = turnDetail(failed)
    expect(detail).toContain('Turn trn_0f3a9c21: failed (ran out of time after 40 s in round 6)')
    expect(detail).toContain('from Joshy (manager)')
    expect(detail).toContain('open_orders (failed) 0.1 s')
    expect(detail).toContain('refused: I have not marked “Count cartons” done.')
    expect(detail).toContain('── earlier in the chat (1) ──\nassistant: Tierra AI: earlier answer')
    expect(detail).toContain('── this turn ──\nuser: how much 80g banana chips is free?\nassistant:\n  → free_stock {"item":"80g"}\ntool result: {"free":120}')
    expect(detail).toContain('── reply as sent ──\nTierra AI: 120 cartons are free.')
  })

  it('turns a turn into an eval case to finish by hand', () => {
    expect(evalCase(failed)).toBe(
      [
        '# From turn trn_0f3a9c21 (2026-12-09 14:02 IST, failed: ran out of time after 40 s in round 6).',
        '# Reply then: Tierra AI: 120 cartons are free.',
        '# Tools it called: free_stock, open_orders',
        '# Fill in what a right answer must (and must not) say, then add the case to cases.real.yaml.',
        '- id: turn-2026-12-09-0f3a9c',
        '  as: manager',
        '  ask: "how much 80g banana chips is free?"',
        '  must_contain: []',
        '  tools: []',
      ].join('\n'),
    )
    const group = turnRow('trn_1', at, {
      audience: { kind: 'party', partyGroupId: 'pty_a', name: 'Alpha "Snacks"', cardCodes: ['ZC001', 'ZC002'], pans: [], groupSubject: null, speakerName: null },
    })
    expect(evalCase(group)).toContain('  party: { name: "Alpha \\"Snacks\\"", pans: [], card_codes: ["ZC001", "ZC002"] }')
  })

  it('sums up the period', () => {
    expect(
      statsLine(
        { turns: 40, answered: 36, failed: 3, unavailable: 0, crashed: 1, outOfTime: 2, allRounds: 1, p50Ms: 6100, p95Ms: 22_400, inputTokens: 512_000, outputTokens: 9_800, cachedTokens: 401_000 },
        7,
      ),
    ).toBe(
      'Last 7 day(s): 40 turns; 4 not answered (3 failed, 0 unavailable, 1 crashed); 2 out of time, 1 used every round; p50 6.1 s, p95 22.4 s; 512k tokens in (401k cached), 9.8k out.',
    )
    expect(statsLine({ turns: 0 } as never, 3)).toBe('Last 3 day(s): no agent turns recorded.')
  })
})
