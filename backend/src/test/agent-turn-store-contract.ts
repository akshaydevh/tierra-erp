import type { ExpectStatic } from 'vitest'
import type { AgentTurn, AgentTurnStore } from '../agent/turns'

const at = (hour: number, minute = 0) => new Date(Date.UTC(2026, 11, 9, hour, minute))

export function turnRow(id: string, createdAt: Date, overrides: Partial<AgentTurn> = {}): AgentTurn {
  return {
    id,
    messageId: `wa-${id}`,
    chatJid: '919800000001@s.whatsapp.net',
    via: 'whatsapp',
    audience: { kind: 'internal', userId: 'usr_joshy', name: 'Joshy', role: 'manager' },
    question: 'how much 80g banana chips is free?',
    status: 'answered',
    reason: null,
    model: 'claude-sonnet-5-5',
    rounds: 2,
    durationMs: 4000,
    modelMs: 3500,
    toolMs: 400,
    inputTokens: 5000,
    outputTokens: 80,
    cachedTokens: 4000,
    tools: [{ name: 'free_stock', ok: true, ms: 400 }],
    effects: ['create_task'],
    refused: [],
    reply: 'Tierra AI: 120 cartons are free.',
    history: 1,
    transcript: [
      { role: 'assistant', content: 'Tierra AI: earlier answer' },
      { role: 'user', content: 'how much 80g banana chips is free?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'free_stock', arguments: '{"item":"80g"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '{"free":120}' },
      { role: 'assistant', content: '120 cartons are free.' },
    ],
    createdAt,
    ...overrides,
  }
}

/** What every AgentTurnStore must do; run against the in-memory and the Postgres store. */
export async function agentTurnStoreContract(store: AgentTurnStore, expect: ExpectStatic): Promise<void> {
  const answered = turnRow('trn_a', at(4))
  const timedOut = turnRow('trn_b', at(5), {
    status: 'failed',
    reason: 'ran out of time after 40 s in round 6',
    rounds: 6,
    durationMs: 40_000,
    inputTokens: null,
    outputTokens: null,
    cachedTokens: null,
    effects: [],
    reply: 'Tierra AI: Tierra AI could not finish that — try asking more specifically.',
  })
  const party = turnRow('trn_c', at(6), {
    messageId: 'wa-group-1',
    chatJid: '120363000@g.us',
    audience: { kind: 'party', partyGroupId: 'pty_a', name: 'Alpha', cardCodes: ['ZC001'], pans: [], groupSubject: 'Alpha – Tierra', speakerName: null },
    durationMs: 2000,
    tools: [],
    effects: [],
  })
  const crashed = turnRow('trn_d', at(7), {
    status: 'crashed',
    reason: 'connection terminated',
    rounds: 0,
    durationMs: 100,
    modelMs: 0,
    toolMs: 0,
    inputTokens: null,
    outputTokens: null,
    cachedTokens: null,
    tools: [],
    effects: [],
    reply: null,
    history: 0,
    transcript: [],
  })
  for (const turn of [answered, timedOut, party, crashed]) await store.record(turn)

  // read back whole, by id or by the message it answered
  expect(await store.find('trn_a')).toEqual(answered)
  expect(await store.find('wa-group-1')).toEqual(party)
  expect(await store.find('nope')).toBeNull()
  // a message answered twice (a desk retry): the latest turn
  const again = turnRow('trn_e', at(8), { messageId: 'wa-trn_a' })
  await store.record(again)
  expect((await store.find('wa-trn_a'))?.id).toBe('trn_e')
  expect((await store.find('trn_a'))?.id).toBe('trn_a')

  // newest first, filtered by time and status, limited
  expect((await store.list({ limit: 10 })).map((turn) => turn.id)).toEqual(['trn_e', 'trn_d', 'trn_c', 'trn_b', 'trn_a'])
  expect((await store.list({ limit: 2 })).map((turn) => turn.id)).toEqual(['trn_e', 'trn_d'])
  expect((await store.list({ limit: 10, since: at(6) })).map((turn) => turn.id)).toEqual(['trn_e', 'trn_d', 'trn_c'])
  expect((await store.list({ limit: 10, statuses: ['failed', 'unavailable', 'crashed'] })).map((turn) => turn.id)).toEqual(['trn_d', 'trn_b'])

  // the period's figures
  expect(await store.stats(at(0))).toEqual({
    turns: 5,
    answered: 3,
    failed: 1,
    unavailable: 0,
    crashed: 1,
    outOfTime: 1,
    allRounds: 1,
    p50Ms: 4000,
    p95Ms: 32_800,
    inputTokens: 15_000,
    outputTokens: 240,
    cachedTokens: 12_000,
  })
  expect(await store.stats(at(9))).toEqual({
    turns: 0,
    answered: 0,
    failed: 0,
    unavailable: 0,
    crashed: 0,
    outOfTime: 0,
    allRounds: 0,
    p50Ms: null,
    p95Ms: null,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
  })

  // pruning drops the old ones only
  expect(await store.prune(at(6))).toBe(2)
  expect((await store.list({ limit: 10 })).map((turn) => turn.id)).toEqual(['trn_e', 'trn_d', 'trn_c'])
  expect(await store.prune(at(6))).toBe(0)
}
