import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentDeps } from '../agent/deps'
import { MemoryStore } from '../db/memory'
import type { NewJob } from '../db/types'
import type { PeelingDay, PeelingReader } from '../queries/peeling'
import type { EvolutionClient } from '../whatsapp/evolution'
import type { IncomingMessage } from '../whatsapp/parse'
import { DONE_WAIT_MS, JOB_PEELING_DONE, JOB_PEELING_REPORT, JOB_PEELING_REPORT_SEND, notePeelingDone, peelingReportTick, runPeelingReportJob } from './peeling-report'

/** The factory reader and the peeling scale as these tests set them. */
const plant = vi.hoisted(() => ({
  pc: 'off' as 'on' | 'off',
  pcSince: '2026-12-03T18:20:00+05:30' as string | null,
  lastAt: '2026-12-03T18:14:00+05:30' as string | null,
  infeedKg: 2604.2,
  days: [] as string[],
}))
vi.mock('../queries/peeling', () => ({
  lastWeighedAt: async () => plant.lastAt,
  peelingReader: async (): Promise<PeelingReader> => ({ pcState: plant.pc, pcSince: plant.pcSince, lastSeenAt: plant.pcSince, historyDone: true, lastError: null }),
  peelingDay: async (_sql: unknown, date: string): Promise<PeelingDay> => {
    plant.days.push(date)
    return {
      date, firstDay: date, lastDay: date, count: 900, lastWeighedAt: plant.lastAt,
      infeedKg: plant.infeedKg, wasteKg: 578.2, stemKg: 77.8, unmaturedKg: 0, otherKg: 0,
      products: [], hours: [], reader: null, categories: [],
      people: [{ name: 'Anitha', cardNo: null, count: 900, firstAt: '2026-12-03T08:02:00+05:30', lastAt: plant.lastAt, categoryId: null, infeedKg: plant.infeedKg, wasteKg: 0, stemKg: 0, unmaturedKg: 0, otherKg: 0 }],
    }
  },
}))

beforeEach(() => {
  plant.pc = 'off'
  plant.pcSince = '2026-12-03T18:20:00+05:30'
  plant.lastAt = '2026-12-03T18:14:00+05:30'
  plant.infeedKg = 2604.2
  plant.days = []
})

const ADMIN = '120363000000001@g.us'
const QC = '120363000000002@g.us'

function groupMessage(text: string, remoteJid = ADMIN, extra: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    id: `m-${text}`, remoteJid, fromMe: false, text, quotedText: null, quotedId: null, quotedParticipant: null, mentionedJids: [],
    participantJid: '919800000001@s.whatsapp.net', participantAltJid: null, aliasJid: null, control: false, kind: 'text',
    reaction: null, pdf: null, raw: null, embeddedBase64: null, ...extra,
  } as IncomingMessage
}

function setup(botMode: 'personal' | 'dedicated' = 'dedicated') {
  const store = new MemoryStore('hash')
  const queued: NewJob[] = []
  const sent: Array<{ number: string; text: string }> = []
  let now = new Date('2026-12-03T18:35:00+05:30')
  const evolution = {
    fetchAllGroups: async () => [{ id: ADMIN, subject: 'TIERRA ADMINISTRATION', size: 10 }, { id: QC, subject: 'Qc Dept Tierra', size: 10 }],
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
    botMode,
    now: () => now,
  } as unknown as AgentDeps
  /** Runs every queued job not yet run, as the worker would. */
  let ran = 0
  const work = async () => {
    while (ran < queued.length) {
      const job = queued[ran++]!
      await runPeelingReportJob(deps, job.kind, job.payload as Record<string, unknown>)
    }
  }
  return { deps, store, queued, sent, work, at: (iso: string) => (now = new Date(iso)) }
}

describe('the daily peeling report', () => {
  it('goes 15 minutes after the weighing PC is switched off, once', async () => {
    const { deps, queued, at } = setup()
    at('2026-12-03T18:34:00+05:30')
    expect(await peelingReportTick(deps)).toBe(false)
    at('2026-12-03T18:35:00+05:30')
    expect(await peelingReportTick(deps)).toBe(true)
    expect(await peelingReportTick(deps)).toBe(false)
    expect(queued).toEqual([expect.objectContaining({ kind: JOB_PEELING_REPORT, payload: expect.objectContaining({ date: '2026-12-03' }) })])
  })

  it('waits while the PC is on, and never sends hours late', async () => {
    const { deps, at } = setup()
    plant.pc = 'on'
    expect(await peelingReportTick(deps)).toBe(false)
    plant.pc = 'off'
    at('2026-12-04T06:21:00+05:30')
    expect(await peelingReportTick(deps)).toBe(false)
  })

  it('does not post yesterday again when the PC is switched on and off next morning before any weighing', async () => {
    const { deps, at } = setup()
    plant.pcSince = '2026-12-04T07:10:00+05:30'
    at('2026-12-04T07:30:00+05:30')
    expect(await peelingReportTick(deps)).toBe(false)
  })

  it('reports the day of the last weighment when the PC goes off after midnight', async () => {
    const { deps, queued, at } = setup()
    plant.lastAt = '2026-12-03T23:50:00+05:30'
    plant.pcSince = '2026-12-04T00:05:00+05:30'
    at('2026-12-04T00:20:00+05:30')
    expect(await peelingReportTick(deps)).toBe(true)
    expect(queued[0]!.payload).toMatchObject({ date: '2026-12-03' })
  })

  it('posts in every group that takes the peeling brief, and again, marked updated, after more weighing', async () => {
    const { deps, store, queued, sent, work, at } = setup()
    await store.saveWaGroup(QC, { subject: 'Qc Dept Tierra', processes: ['thickness_watch'] })
    await peelingReportTick(deps)
    await work()
    expect(queued.map((job) => job.kind)).toEqual([JOB_PEELING_REPORT, JOB_PEELING_REPORT_SEND])
    expect(sent.map((message) => message.number)).toEqual([ADMIN])
    expect(sent[0]!.text).toContain('*Daily Peeling Report* · 3/12/26\n🕒 Weighed 8:02 AM – 6:14 PM · 900 weighments\n\n🍌 Infeed: *2,604.2 kg*')
    expect(sent[0]!.text).toContain('👥 1 peeler')
    expect(await store.findMessage('out-1')).toMatchObject({ purpose: 'peeling_report', subjectId: '2026-12-03|2604.2|578.2|77.8|0.0|-|-' })

    // the PC comes back on, 40 kg more is peeled, and it goes off again
    plant.infeedKg = 2644.2
    plant.lastAt = '2026-12-03T19:02:00+05:30'
    plant.pcSince = '2026-12-03T19:05:00+05:30'
    at('2026-12-03T19:20:00+05:30')
    expect(await peelingReportTick(deps)).toBe(true)
    await work()
    expect(sent).toHaveLength(2)
    expect(sent[1]!.text).toContain('*Daily Peeling Report* (updated) · 3/12/26\n🕒 Weighed 8:02 AM – 7:02 PM')

    // a send retried after it went through posts nothing new
    await runPeelingReportJob(deps, JOB_PEELING_REPORT_SEND, { ...(queued.at(-1)!.payload as object), jid: ADMIN })
    expect(sent).toHaveLength(2)
  })

  it('goes 3 minutes after someone in a peeling-brief group says peeling is completed, without naming the bot', async () => {
    const { deps, store, queued, sent, work, at } = setup()
    plant.pc = 'on'
    at('2026-12-03T18:16:00+05:30')
    await notePeelingDone(deps, groupMessage('Peeling completed'))
    expect(queued).toEqual([
      expect.objectContaining({ kind: JOB_PEELING_DONE, runAfter: new Date(new Date('2026-12-03T18:16:00+05:30').getTime() + DONE_WAIT_MS) }),
    ])
    await work()
    // every group that takes the peeling brief gets it; Qc Dept, by default, does not
    expect(sent.map((message) => message.number)).toEqual([ADMIN])
    expect(sent[0]!.text).toContain('*Daily Peeling Report* · 3/12/26\n')

    // the PC goes off 4 minutes later with nothing more weighed: no second report
    plant.pc = 'off'
    plant.pcSince = '2026-12-03T18:20:00+05:30'
    at('2026-12-03T18:35:00+05:30')
    await peelingReportTick(deps)
    await work()
    expect(sent).toHaveLength(1)
    expect(await store.findMessage('out-1')).toMatchObject({ purpose: 'peeling_report' })
  })

  it('ignores other talk, questions, other groups and its own posts', async () => {
    const { deps, store, queued } = setup()
    await store.saveWaGroup(QC, { subject: 'Qc Dept Tierra', processes: ['thickness_watch'] })
    await notePeelingDone(deps, groupMessage('18/10/25 finished'))
    await notePeelingDone(deps, groupMessage('peeling completed?'))
    await notePeelingDone(deps, groupMessage('Peeling completed', QC))
    await notePeelingDone(deps, groupMessage('Peeling completed', '919800000001@s.whatsapp.net'))
    await notePeelingDone(deps, groupMessage('Peeling completed', ADMIN, { fromMe: true }))
    expect(queued).toEqual([])
    // with the bot on a person's own phone, what they type themselves counts
    const personal = setup('personal')
    await notePeelingDone(personal.deps, groupMessage('Peeling completed', ADMIN, { fromMe: true }))
    expect(personal.queued.map((job) => job.kind)).toEqual([JOB_PEELING_DONE])
  })

  it('says so in the group when nothing was weighed today', async () => {
    const { deps, sent, work, at } = setup()
    plant.lastAt = '2026-12-02T18:14:00+05:30'
    at('2026-12-03T11:00:00+05:30')
    await notePeelingDone(deps, groupMessage('Peeling completed'))
    await work()
    expect(sent).toEqual([{ number: ADMIN, text: expect.stringContaining('Nothing has been weighed at the peeling scale today') }])
    expect(plant.days).toEqual([])
  })
})
