import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentDeps } from '../agent/deps'
import { MemoryStore } from '../db/memory'
import type { NewJob } from '../db/types'
import type { EvolutionClient } from '../whatsapp/evolution'
import { audienceFor, type IncomingMessage } from '../whatsapp/parse'
import { isPeelingQuestion } from '../peeling/brief'
import type { PeelingDay } from '../queries/peeling'
import { JOB_PEELING_BRIEF, JOB_PEELING_BRIEF_SEND, peelingBriefGroups, peelingBriefTick, queuePeelingBriefSends, sendPeelingBrief } from './peeling-brief'

/** The peeling scale as these tests set it: its last weighment and the day's figures. */
const scale = vi.hoisted(() => ({ lastAt: null as string | null, infeedKg: 0, wasteKg: 50 }))
vi.mock('../queries/peeling', () => ({
  lastWeighedAt: async () => scale.lastAt,
  peelingDay: async (_sql: unknown, date: string): Promise<PeelingDay> => ({
    date, firstDay: date, lastDay: date, count: 10, lastWeighedAt: scale.lastAt,
    infeedKg: scale.infeedKg, wasteKg: scale.wasteKg, stemKg: 7, unmaturedKg: 1.5, otherKg: 0,
    products: [], people: [], hours: [], reader: null,
    categories: [{ id: 'c1', name: 'Female', people: 3, peelers: 3, count: 10, infeedKg: scale.infeedKg, wasteKg: 50, stemKg: 0, unmaturedKg: 0, otherKg: 0 }],
  }),
}))

beforeEach(() => {
  scale.lastAt = '2026-11-30T08:18:00+05:30'
  scale.infeedKg = 100
  scale.wasteKg = 50
})

const ADMIN = '120363000000001@g.us'
const QC = '120363000000002@g.us'
const LEFT = '120363000000003@g.us'

function setup(options: { live?: Array<{ id: string; subject: string }> | 'down'; now?: string } = {}) {
  const store = new MemoryStore('hash')
  const queued: NewJob[] = []
  const sent: Array<{ number: string; text: string }> = []
  const live = options.live ?? [
    { id: ADMIN, subject: 'TIERRA ADMINISTRATION' },
    { id: QC, subject: 'Qc Dept Tierra' },
  ]
  const evolution = {
    fetchAllGroups: async () => {
      if (live === 'down') throw new Error('gateway down')
      return live.map((group) => ({ ...group, size: 10 }))
    },
    sendText: async (number: string, text: string) => {
      sent.push({ number, text })
      return { messageId: `out-${sent.length}` }
    },
  } as unknown as EvolutionClient
  const deps = {
    store,
    evolution,
    sapSql: (() => []) as unknown as AgentDeps['sapSql'],
    enqueue: async (job: NewJob) => {
      if (queued.some((row) => row.idempotencyKey === job.idempotencyKey)) return false
      queued.push(job)
      return true
    },
    botMode: 'personal',
    now: () => new Date(options.now ?? '2026-11-30T08:19:00+05:30'),
  } as unknown as AgentDeps
  return { deps, store, queued, sent }
}

function groupMessage(text: string, remoteJid = ADMIN): IncomingMessage {
  return {
    id: `m-${text}`, remoteJid, fromMe: false, text, quotedText: null, quotedId: null, quotedParticipant: null, mentionedJids: [],
    participantJid: '919800000001@s.whatsapp.net', participantAltJid: null, aliasJid: null, control: false, kind: 'text',
    reaction: null, pdf: null, raw: null, embeddedBase64: null,
  } as IncomingMessage
}

describe('the live peeling brief', () => {
  it('goes to the Administration group by default, and to any group given the process', async () => {
    const { deps, store } = setup()
    expect(await peelingBriefGroups(deps)).toEqual([{ jid: ADMIN, subject: 'TIERRA ADMINISTRATION' }])
    await store.saveWaGroup(QC, { subject: 'Qc Dept Tierra', processes: ['peeling_brief'] })
    await store.saveWaGroup(ADMIN, { subject: 'TIERRA ADMINISTRATION', processes: [] })
    expect(await peelingBriefGroups(deps)).toEqual([{ jid: QC, subject: 'Qc Dept Tierra' }])
  })

  it('skips a saved group the bot has left, and uses the saved groups when the gateway is down', async () => {
    const { deps, store } = setup()
    await store.saveWaGroup(LEFT, { subject: 'Old peeling group', processes: ['peeling_brief'] })
    expect((await peelingBriefGroups(deps)).map((group) => group.jid)).toEqual([ADMIN])
    const down = setup({ live: 'down' })
    await down.store.saveWaGroup(LEFT, { subject: 'Old peeling group', processes: ['peeling_brief'] })
    expect((await peelingBriefGroups(down.deps)).map((group) => group.jid)).toEqual([LEFT])
  })

  it('posts the first figures of the day, then only when they change as the brief prints them', async () => {
    const { deps, queued } = setup()
    expect(await peelingBriefTick(deps)).toBe(true)
    expect(await peelingBriefTick(deps)).toBe(false)
    scale.infeedKg = 100.04 // the brief still reads 100.0 kg
    expect(await peelingBriefTick(deps)).toBe(false)
    scale.infeedKg = 135.5
    expect(await peelingBriefTick(deps)).toBe(true)
    expect(queued.map((job) => job.kind)).toEqual([JOB_PEELING_BRIEF, JOB_PEELING_BRIEF])
    expect(queued.map((job) => (job.payload as { figures: { infeedKg: number } }).figures.infeedKg)).toEqual([100, 135.5])
    expect(new Set(queued.map((job) => job.idempotencyKey)).size).toBe(2)
  })

  it('posts nothing when nothing was weighed today', async () => {
    scale.lastAt = '2026-11-29T18:10:00+05:30'
    const { deps, queued } = setup()
    expect(await peelingBriefTick(deps)).toBe(false)
    expect(queued).toEqual([])
  })

  it('sends each new state to every group, timed when it was read, unless newer figures overtook it', async () => {
    const { deps, queued, sent, store } = setup()
    await peelingBriefTick(deps)
    const state = queued[0]!.payload as Parameters<typeof queuePeelingBriefSends>[1]
    await queuePeelingBriefSends(deps, state)
    expect(queued.slice(1)).toEqual([expect.objectContaining({ kind: JOB_PEELING_BRIEF_SEND, payload: { ...state, jid: ADMIN }, maxAttempts: 3 })])
    await sendPeelingBrief(deps, { ...state, jid: ADMIN })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toContain('*Peeling Brief* · 30/11/26 8:19 AM\n\n🍌 Infeed: *100.0 kg*\n\n```')
    expect(sent[0]!.text).toMatch(/\n👩 Female +100\.0 kg\n/)
    // the figures as printed ride along as the subject
    expect(await store.findMessage('out-1')).toMatchObject({ purpose: 'peeling_brief', subjectId: state.key })
    scale.infeedKg = 180
    await sendPeelingBrief(deps, { ...state, jid: ADMIN })
    expect(sent).toHaveLength(1)
  })

  it('leads each group\'s brief with the figure that moved since the brief that group last got', async () => {
    const { deps, queued, sent } = setup()
    await peelingBriefTick(deps)
    const first = queued[0]!.payload as Parameters<typeof queuePeelingBriefSends>[1]
    await sendPeelingBrief(deps, { ...first, jid: ADMIN })
    expect(sent[0]!.text).toContain('🍌 Infeed: *100.0 kg*')
    // only peel waste is weighed in next
    scale.wasteKg = 62.5
    await peelingBriefTick(deps)
    const second = queued[1]!.payload as Parameters<typeof queuePeelingBriefSends>[1]
    await sendPeelingBrief(deps, { ...second, jid: ADMIN })
    await sendPeelingBrief(deps, { ...second, jid: QC })
    expect(sent[1]!.text).toContain('🗑️ Peel waste: *62.5 kg*\n\n```\n🍌 Infeed     100.0 kg\n')
    // Qc Dept never got the first brief: the infeed leads
    expect(sent[2]!.text).toContain('🍌 Infeed: *100.0 kg*')
  })
})

describe('peeling questions in groups', () => {
  it('are answered only when the bot is named or mentioned', () => {
    const bot = '919800000099'
    expect(audienceFor(groupMessage('peeling status?'), bot)).toBe('ignore')
    expect(audienceFor(groupMessage('infeed today'), bot)).toBe('ignore')
    for (const text of ['Tierra Bot, peeling status?', 'Tierra AI, infeed today?', 'hey Tierra infeed today', 'Tierra, stem yesterday?', '@919800000099 peeling status']) {
      expect(audienceFor(groupMessage(text), bot)).toBe('group')
      expect(isPeelingQuestion(text)).toBe(true)
    }
  })
})
