import { describe, expect, it } from 'vitest'
import type { AgentDeps } from '../agent/deps'
import { isPeelingGroupQuestion } from '../agent/peeling-turn'
import { MemoryStore } from '../db/memory'
import type { NewJob } from '../db/types'
import type { EvolutionClient } from '../whatsapp/evolution'
import type { IncomingMessage } from '../whatsapp/parse'
import { JOB_PEELING_BRIEF, JOB_PEELING_BRIEF_SEND, peelingBriefGroups, peelingBriefTick, queuePeelingBriefSends } from './peeling-brief'

const ADMIN = '120363000000001@g.us'
const QC = '120363000000002@g.us'
const LEFT = '120363000000003@g.us'

/** A SQL client whose only answer is the peeling scale's last weighment. */
function lastWeighment(at: string | null): AgentDeps['sapSql'] {
  return Object.assign(async () => [{ at }], { unsafe: () => undefined }) as unknown as AgentDeps['sapSql']
}

function setup(options: { live?: Array<{ id: string; subject: string }> | 'down'; lastAt?: string | null; now?: string } = {}) {
  const store = new MemoryStore('hash')
  const queued: NewJob[] = []
  const live = options.live ?? [
    { id: ADMIN, subject: 'TIERRA ADMINISTRATION' },
    { id: QC, subject: 'Qc Dept Tierra' },
  ]
  const evolution = {
    fetchAllGroups: async () => {
      if (live === 'down') throw new Error('gateway down')
      return live.map((group) => ({ ...group, size: 10 }))
    },
  } as unknown as EvolutionClient
  const deps = {
    store,
    evolution,
    sapSql: lastWeighment(options.lastAt ?? null),
    enqueue: async (job: NewJob) => {
      if (queued.some((row) => row.idempotencyKey === job.idempotencyKey)) return false
      queued.push(job)
      return true
    },
    botMode: 'personal',
    now: () => new Date(options.now ?? '2026-11-30T09:00:30+05:30'),
  } as unknown as AgentDeps
  return { deps, store, queued }
}

function groupMessage(text: string, remoteJid = ADMIN): IncomingMessage {
  return {
    id: `m-${text}`, remoteJid, fromMe: false, text, quotedText: null, quotedId: null, quotedParticipant: null, mentionedJids: [],
    participantJid: '919800000001@s.whatsapp.net', participantAltJid: null, aliasJid: null, control: false, kind: 'text',
    reaction: null, pdf: null, raw: null, embeddedBase64: null,
  } as IncomingMessage
}

describe('the hourly peeling brief', () => {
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

  it('queues one brief an hour while peeling is live, and one send per group', async () => {
    const { deps, queued } = setup({ lastAt: '2026-11-30T08:55:00+05:30' })
    expect(await peelingBriefTick(deps)).toBe(true)
    expect(await peelingBriefTick(deps)).toBe(false)
    expect(queued).toEqual([
      expect.objectContaining({ kind: JOB_PEELING_BRIEF, payload: { date: '2026-11-30', hour: 9 }, idempotencyKey: 'peeling-brief:2026-11-30T09' }),
    ])
    await queuePeelingBriefSends(deps, { date: '2026-11-30', hour: 9 })
    expect(queued.slice(1)).toEqual([
      expect.objectContaining({ kind: JOB_PEELING_BRIEF_SEND, payload: { date: '2026-11-30', hour: 9, jid: ADMIN }, maxAttempts: 3 }),
    ])
  })

  it('queues nothing when nothing was weighed in the past hour', async () => {
    const { deps, queued } = setup({ lastAt: '2026-11-30T07:40:00+05:30' })
    expect(await peelingBriefTick(deps)).toBe(false)
    expect(queued).toEqual([])
  })
})

describe('peeling questions in groups', () => {
  it('are taken without a mention in a group that takes the brief, and nowhere else', async () => {
    const { deps } = setup()
    expect(await isPeelingGroupQuestion(deps, groupMessage('peeling status?'))).toBe(true)
    expect(await isPeelingGroupQuestion(deps, groupMessage('Infeed - 2586.078'))).toBe(false)
    expect(await isPeelingGroupQuestion(deps, groupMessage('peeling status?', QC))).toBe(false)
    expect(await isPeelingGroupQuestion(deps, { ...groupMessage('peeling status?'), text: '> 🧞‍♂️ Tierra Bot:\n\npeeling status?' })).toBe(false)
  })
})
