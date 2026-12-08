import { describe, expect, it, vi } from 'vitest'
import type { AgentDeps } from '../agent/deps'
import { ensureTierraPrefix } from '../agent/send'
import { MemoryStore } from '../db/memory'
import { setRemindersPaused } from '../domain/reminders'
import { runDueJobs } from '../jobs/worker'
import { sealedEdit } from '../test/sealed-edit'
import { acceptWebhook } from '../whatsapp/accept'
import type { EvolutionClient, GroupParticipant } from '../whatsapp/evolution'
import type { IncomingMessage } from '../whatsapp/parse'
import { MemoryProductionHourlyStore } from './store'
import { fromTime, noteHourlyChange, noteHourlyPost } from './workflow'

const QC = '120363000000002@g.us'
const PRODUCTION = '120363000000003@g.us'
const OUTPUT = '120363000000009@g.us'
const VISHNU = '919800000012@s.whatsapp.net'
const ANJALI = '919800000011@s.whatsapp.net'
const ADMIN_PHONE = '919800000001'
const MANAGER_PHONE = '919800000002'
const T0 = new Date('2026-11-19T09:45:00+05:30')
const minutes = (n: number) => new Date(T0.getTime() + n * 60_000)

type Sent = { number: string; text: string; mentions: string[] }

async function setup(options: { participants?: GroupParticipant[]; outputGroup?: boolean } = {}) {
  const store = new MemoryStore('hash')
  const hourly = new MemoryProductionHourlyStore()
  const sent: Sent[] = []
  const clock = { now: new Date(T0) }
  const evolution = {
    fetchAllGroups: async () => [
      { id: QC, subject: 'Qc Dept Tierra', size: 30 },
      { id: PRODUCTION, subject: 'Tierra - Production', size: 40 },
      { id: OUTPUT, subject: 'Tierra Hourly Output', size: 5 },
    ],
    fetchGroupParticipants: vi.fn(async () => options.participants ?? []),
    sendText: async (number: string, text: string, mentions: string[] = []) => {
      sent.push({ number, text, mentions })
      return { messageId: `out-${sent.length}` }
    },
    sendReaction: async () => undefined,
  } as unknown as EvolutionClient
  const deps = {
    store,
    evolution,
    sapSql: (() => []) as unknown as AgentDeps['sapSql'],
    enqueue: async (job) => Boolean(await store.enqueueJob(job)),
    botMode: 'dedicated',
    now: () => clock.now,
    productionHourly: hourly,
  } as AgentDeps
  await store.saveWaGroup(QC, { subject: 'Qc Dept Tierra', processes: ['thickness_watch', 'production_stops'] })
  await store.saveWaGroup(PRODUCTION, { subject: 'Tierra - Production', processes: ['production_hourly'] })
  if (options.outputGroup !== false) await store.saveWaGroup(OUTPUT, { subject: 'Tierra Hourly Output', processes: ['production_hourly_report'] })
  // the seeded admin (Alex) and manager (Joshy), each with a WhatsApp number; the office account has none
  const accounts = await store.listAccountLinks()
  await store.saveRelation({ userId: accounts.find((account) => account.role === 'admin')!.id, phoneNumber: ADMIN_PHONE })
  await store.saveRelation({ userId: accounts.find((account) => account.role === 'manager')!.id, phoneNumber: MANAGER_PHONE })
  return { deps, store, hourly, sent, clock, evolution }
}

type Ctx = Awaited<ReturnType<typeof setup>>

let counter = 0
function post(text: string, options: { at?: Date; sender?: string; name?: string; remoteJid?: string } = {}): IncomingMessage {
  counter += 1
  const at = options.at ?? T0
  const sender = options.sender ?? VISHNU
  return {
    id: `msg-${counter}`,
    remoteJid: options.remoteJid ?? PRODUCTION,
    fromMe: false,
    text,
    quotedText: null,
    quotedId: null,
    quotedParticipant: null,
    mentionedJids: [],
    participantJid: `21${sender.slice(2, 12)}@lid`,
    participantAltJid: sender,
    aliasJid: null,
    control: false,
    kind: 'text',
    reaction: null,
    pdf: null,
    raw: { key: { id: `msg-${counter}` }, pushName: options.name ?? '~ Vishnupriya', messageTimestamp: Math.floor(at.getTime() / 1000), message: { conversation: text } },
    embeddedBase64: null,
  }
}

async function say(ctx: Ctx, text: string, at: Date, options: Parameters<typeof post>[1] = {}) {
  ctx.clock.now = at
  const message = post(text, { ...options, at })
  await noteHourlyPost(ctx.deps, message)
  return message
}

async function settle(ctx: Ctx, at = new Date(ctx.clock.now.getTime() + 1000)) {
  ctx.clock.now = at
  await runDueJobs(ctx.deps, at)
}

const to = (ctx: Ctx, jid: string) => ctx.sent.filter((row) => row.number === jid)

// 19 Nov 2026 as posted (Tata Fabsta / Brahmins / Granamma)
const REPORT_1 = `*Production report from 9:45am to till now*

*Tata Fabsta*

170g - 650 Pouches = 110.5 kg

*Brahmins*

150g - 1430 pouches = 214.5 kg

*Granamma*

250g - 170 pouches = 42.5 kg

#Bulk bag -3 bags =30kg
(Approx. 10kg)

*Total production = 397.5 kg*`

const REPORT_2 = `*Production report from 9:45am to till now*

*Tata Fabsta*

170g - 2060Pouches = 350.2 kg

*Brahmins*

150g - 1877 pouches = 281.55 kg

*Granamma*

250g - 260 pouches = 65 kg

#Bulk bag -10 bags =100kg
(Approx. 10kg)

*Total production = 796.75 kg*`

describe('hourly production output', () => {
  it('posts each report as the output since the one before it to the hourly output group', async () => {
    const ctx = await setup()
    await say(ctx, REPORT_1, new Date('2026-11-19T11:18:00+05:30'))
    await settle(ctx)
    await say(ctx, REPORT_2, new Date('2026-11-19T12:34:00+05:30'), { sender: ANJALI, name: 'Anjali' })
    await settle(ctx)

    const out = to(ctx, OUTPUT)
    expect(out).toHaveLength(2)
    expect(out[0]!.text).toBe(
      ensureTierraPrefix(
        [
          '🏭 *Production hourly report*',
          '19 Nov · started 9:45 AM',
          '*9:45–11:18 AM: 368 kg packed*',
          '```',
          'Till | Packed| Bulk| Total',
          '-----+-------+-----+------',
          '11:18|    368|   30|   398',
          '-----+-------+-----+------',
          'Shift|    368|   30|   398',
          'Avg/h|    237|   19|   257',
          '```',
        ].join('\n'),
      ),
    )
    expect(out[1]!.text).toBe(
      ensureTierraPrefix(
        [
          '🏭 *Production hourly report*',
          '19 Nov · started 9:45 AM',
          '*11:18 AM–12:34 PM: 329 kg packed*',
          '```',
          'Till | Packed| Bulk| Total',
          '-----+-------+-----+------',
          '11:18|    368|   30|   398',
          '12:34|    329|   70|   399',
          '-----+-------+-----+------',
          'Shift|    697|  100|   797',
          'Avg/h|    247|   36|   283',
          '```',
        ].join('\n'),
      ),
    )
    // nothing is said in the production group while reports come on time
    expect(to(ctx, PRODUCTION)).toHaveLength(0)
    const saved = [...ctx.hourly.reports.values()].sort((a, b) => a.postedAt.getTime() - b.postedAt.getTime())
    expect(saved.map((row) => [row.deltaKg, row.minutes, row.previousId])).toEqual([
      [397.5, 93, null],
      [399.25, 76, saved[0]!.id],
    ])
  })

  it('asks at 65 min after "Production started" in the QC group, and tags the admin and manager at 75 min', async () => {
    const ctx = await setup({ participants: [{ lid: null, phoneJid: `${ADMIN_PHONE}@s.whatsapp.net` }, { lid: null, phoneJid: `${MANAGER_PHONE}@s.whatsapp.net` }] })
    await say(ctx, 'Production started', T0, { remoteJid: QC })
    await settle(ctx, minutes(64))
    expect(ctx.sent).toHaveLength(0)

    await settle(ctx, minutes(65))
    expect(ctx.sent).toEqual([
      {
        number: PRODUCTION,
        text: ensureTierraPrefix('Production started at 09:45 and no production report has been posted for 1 h 5 min. Please post the production report.'),
        mentions: [],
      },
    ])

    await settle(ctx, minutes(75))
    expect(ctx.sent).toHaveLength(2)
    expect(ctx.sent[1]).toEqual({
      number: PRODUCTION,
      text: ensureTierraPrefix(`@${ADMIN_PHONE} @${MANAGER_PHONE} Production started at 09:45 and no production report has been posted for 1 h 15 min.`),
      mentions: [ADMIN_PHONE, MANAGER_PHONE],
    })
  })

  it('after a report the clock restarts: the ask tags who posted it, again every 65 min (3 at most), the admin and manager once', async () => {
    const ctx = await setup()
    const first = new Date('2026-11-19T11:18:00+05:30')
    await say(ctx, REPORT_1, first)
    await settle(ctx)
    const later = (n: number) => new Date(first.getTime() + n * 60_000)

    await settle(ctx, later(65))
    expect(to(ctx, PRODUCTION).at(-1)).toEqual({
      number: PRODUCTION,
      text: ensureTierraPrefix(`@919800000012 The last production report was at 11:18, 1 h 5 min ago. Please post the production report.`),
      mentions: ['919800000012'],
    })
    await settle(ctx, later(75))
    expect(to(ctx, PRODUCTION).at(-1)?.text).toBe(
      ensureTierraPrefix(`@${ADMIN_PHONE} @${MANAGER_PHONE} No production report for 1 h 15 min: the last one was at 11:18 (posted by Vishnupriya).`),
    )
    await settle(ctx, later(130))
    await settle(ctx, later(140))
    await settle(ctx, later(195))
    await settle(ctx, later(260))
    await settle(ctx, later(400))
    const texts = to(ctx, PRODUCTION).map((row) => row.text)
    expect(texts.filter((text) => text.includes('Please post the production report'))).toHaveLength(3)
    expect(texts.filter((text) => text.includes(`@${ADMIN_PHONE}`))).toHaveLength(1)
  })

  it('a report before 65 min means no ask; the next report restarts the clock', async () => {
    const ctx = await setup()
    await say(ctx, 'Production started', T0, { remoteJid: QC })
    await say(ctx, REPORT_1, minutes(60))
    await settle(ctx, minutes(66))
    await settle(ctx, minutes(80))
    expect(to(ctx, PRODUCTION)).toHaveLength(0)
    await say(ctx, REPORT_2, minutes(120))
    await settle(ctx, minutes(176))
    expect(to(ctx, PRODUCTION)).toHaveLength(0)
    await settle(ctx, minutes(186))
    expect(to(ctx, PRODUCTION)).toHaveLength(1)
    expect(to(ctx, PRODUCTION)[0]!.text).toContain('The last production report was at 11:45, 1 h 6 min ago.')
  })

  it('a report whose header closes the run ends the asks', async () => {
    const ctx = await setup()
    await say(ctx, REPORT_1, minutes(90))
    await say(ctx, REPORT_2.replace('to till now', 'to 11:45 pm'), minutes(150))
    await settle(ctx, minutes(600))
    expect(to(ctx, PRODUCTION)).toHaveLength(0)
    expect(to(ctx, OUTPUT).at(-1)?.text).toContain('Last report of this run.')
    expect([...ctx.hourly.runs.values()].map((run) => run.status)).toEqual(['closed'])
  })

  it('DMs the admin or manager when they are not in the production group', async () => {
    const ctx = await setup({ participants: [{ lid: null, phoneJid: `${ADMIN_PHONE}@s.whatsapp.net` }, { lid: null, phoneJid: '919800000099@s.whatsapp.net' }] })
    await say(ctx, 'Production started', T0, { remoteJid: QC })
    await settle(ctx, minutes(75))
    expect(to(ctx, PRODUCTION).at(-1)).toMatchObject({ text: expect.stringContaining(`@${ADMIN_PHONE} Production started at 09:45`), mentions: [ADMIN_PHONE] })
    expect(to(ctx, MANAGER_PHONE)).toEqual([
      {
        number: MANAGER_PHONE,
        text: ensureTierraPrefix('Tierra - Production: Production started at 09:45 and no production report has been posted for 1 h 15 min.'),
        mentions: [],
      },
    ])
  })

  it('flags a total lower than the last report instead of posting negative output', async () => {
    const ctx = await setup()
    await say(ctx, REPORT_2, minutes(90))
    await say(ctx, REPORT_1, minutes(150))
    await settle(ctx)
    const text = to(ctx, OUTPUT).at(-1)?.text
    expect(text).toContain('*11:15 AM–12:15 PM: total 399 kg lower*')
    expect(text).toContain('⚠️ 12:15 PM total 398 kg is lower than 797 kg at 11:15 AM: a correction?')
  })

  it('counts a report sent twice once, ignores other groups and its own posts, and posts nothing without an output group', async () => {
    const ctx = await setup({ outputGroup: false })
    const message = post(REPORT_1, { at: minutes(90) })
    ctx.clock.now = minutes(90)
    await noteHourlyPost(ctx.deps, message)
    await noteHourlyPost(ctx.deps, message)
    await say(ctx, REPORT_2, minutes(100), { remoteJid: QC })
    await noteHourlyPost(ctx.deps, { ...post(ensureTierraPrefix(REPORT_2), { at: minutes(110) }) })
    await settle(ctx)
    expect(ctx.hourly.reports.size).toBe(1)
    expect(ctx.sent).toHaveLength(0)
  })

  it('a "Production started" while a run is open, or a restart, opens nothing new', async () => {
    const ctx = await setup()
    await say(ctx, 'Production started', T0, { remoteJid: QC })
    await say(ctx, 'Restarted', minutes(20), { remoteJid: QC })
    await say(ctx, 'Production started', minutes(40), { remoteJid: QC })
    expect(ctx.hourly.runs.size).toBe(1)
  })
})

// 4 Dec 2026 as posted: Let's Try ran from 09:41, finished at 16:58, then Too Yumm Korean went on the line
const LETS_TRY = (pouches: number, kg: number) =>
  `*Production report from 09:41 am to till now*\n\nLet's try\n\n54g -  ${pouches}  pouches = ${kg} kg\n\n#Bulkbag - 0 bag  (Approx.12 kg)\n\n*Total production = ${kg} kg*\n\nMachine count may vary due to power failure`
const WITH_KOREAN = `*Production report from 09:41 am to till now*\n\nLet's try\n\n54g -  28634  pouches = 1546.24 kg\n\nToo Yumm Korean\n\n60g - 2330 pouches = 139.8 kg\n\n#Bulkbag - 5 bags = 60 kg\n\n*Total production = 1746.04 kg*`
const day4 = (time: string) => new Date(`2026-12-04T${time}:00+05:30`)

describe('with reminders paused in Settings (8 Dec 2026)', () => {
  it('sends no ask and no admin/manager message, but still posts the output; once resumed, asks start from the next report', async () => {
    const ctx = await setup()
    const first = new Date('2026-11-19T11:18:00+05:30')
    const later = (n: number) => new Date(first.getTime() + n * 60_000)
    await say(ctx, REPORT_1, first)
    await settle(ctx)
    expect(to(ctx, OUTPUT)).toHaveLength(1)
    await setRemindersPaused(ctx.store, true, later(10), null)
    for (const n of [65, 75, 130, 195, 260]) await settle(ctx, later(n))
    expect(to(ctx, PRODUCTION)).toHaveLength(0)
    expect(ctx.sent.filter((row) => row.number !== OUTPUT)).toHaveLength(0)

    // a report while paused is still posted, and still asks nothing
    await say(ctx, REPORT_2, later(270))
    await settle(ctx, later(271))
    expect(to(ctx, OUTPUT)).toHaveLength(2)
    await settle(ctx, later(340))
    await settle(ctx, later(346))
    expect(to(ctx, PRODUCTION)).toHaveLength(0)

    // resumed: the asks for the report before are not sent late; the next report's are
    await setRemindersPaused(ctx.store, false, later(350), null)
    await settle(ctx, later(400))
    expect(to(ctx, PRODUCTION)).toHaveLength(0)
    await say(ctx, REPORT_2, later(410))
    await settle(ctx, later(476))
    expect(to(ctx, PRODUCTION).map((row) => row.text)).toEqual([
      ensureTierraPrefix('@919800000012 The last production report was at 18:08, 1 h 6 min ago. Please post the production report.'),
    ])
  })
})

describe('a product posted as completed', () => {
  it('pauses the asks once every product of the latest report is completed, until the next report', async () => {
    const ctx = await setup({ participants: [{ lid: null, phoneJid: `${ADMIN_PHONE}@s.whatsapp.net` }, { lid: null, phoneJid: `${MANAGER_PHONE}@s.whatsapp.net` }] })
    await say(ctx, LETS_TRY(24000, 1368.54), day4('15:47'))
    await say(ctx, LETS_TRY(28634, 1546.24), day4('16:57'))
    // the photo caption and the reply to the report, as posted
    await say(ctx, "P3 Let's Try production completed", day4('16:58'))
    await say(ctx, "Let's Try production completed", day4('16:58'))
    await settle(ctx, day4('19:10'))
    expect(to(ctx, PRODUCTION)).toHaveLength(0)
    expect(to(ctx, ADMIN_PHONE)).toHaveLength(0)
    expect([...ctx.hourly.runs.values()][0]).toMatchObject({ status: 'open', pausedAt: day4('16:58'), completed: [{ name: 'letstry', grams: null }] })

    // the next product's first report ends the pause: a report is due 65 min after it
    await say(ctx, WITH_KOREAN, day4('19:14'))
    await settle(ctx, day4('20:18'))
    expect(to(ctx, PRODUCTION)).toHaveLength(0)
    await settle(ctx, day4('20:20'))
    expect(to(ctx, PRODUCTION)).toHaveLength(1)
    expect(to(ctx, PRODUCTION)[0]!.text).toContain('The last production report was at 19:14')
  })

  it('does not pause while another product of the report is still running', async () => {
    const ctx = await setup()
    await say(ctx, WITH_KOREAN, day4('19:14'))
    await say(ctx, "P3 Let's Try 54g completed", day4('19:20'))
    await settle(ctx, day4('20:20'))
    expect(to(ctx, PRODUCTION)).toHaveLength(1)
    expect([...ctx.hourly.runs.values()][0]!.pausedAt).toBeNull()
  })

  it('stays paused through a report of the completed products only; "Production started" restarts the clock', async () => {
    const ctx = await setup()
    await say(ctx, LETS_TRY(28634, 1546.24), day4('16:57'))
    await say(ctx, "P3 Let's Try 54g completed", day4('16:58'))
    // the final figures, posted after the completion
    await say(ctx, LETS_TRY(28634, 1546.24).replace('till now', 'till now '), day4('17:05'))
    await settle(ctx, day4('18:30'))
    expect(to(ctx, PRODUCTION)).toHaveLength(0)
    await say(ctx, 'Production started', day4('18:40'), { remoteJid: QC })
    await settle(ctx, day4('19:44'))
    expect(to(ctx, PRODUCTION)).toHaveLength(0)
    await settle(ctx, day4('19:46'))
    expect(to(ctx, PRODUCTION)).toHaveLength(1)
  })

  it('a product packing again after its completion is running again', async () => {
    const ctx = await setup()
    await say(ctx, LETS_TRY(28000, 1512), day4('16:00'))
    await say(ctx, "P3 Let's Try 54g completed", day4('16:30'))
    await say(ctx, LETS_TRY(29500, 1593), day4('17:00'))
    expect([...ctx.hourly.runs.values()][0]).toMatchObject({ pausedAt: null, completed: [] })
    await settle(ctx, day4('18:06'))
    expect(to(ctx, PRODUCTION)).toHaveLength(1)
  })
})

describe('the run start time from the header', () => {
  it('is that time on the post\'s day, or the day before for a run past midnight', () => {
    expect(fromTime({ fromMinutes: 9 * 60 + 45 }, new Date('2026-11-19T11:18:00+05:30'))).toEqual(new Date('2026-11-19T09:45:00+05:30'))
    expect(fromTime({ fromMinutes: 22 * 60 + 40 }, new Date('2026-11-20T01:22:00+05:30'))).toEqual(new Date('2026-11-19T22:40:00+05:30'))
    expect(fromTime({ fromMinutes: null }, T0)).toBeNull()
  })
})

describe('a report QC deleted or edited (5 Dec 2026)', () => {
  const day5 = (time: string) => new Date(`2026-12-05T${time}:00+05:30`)
  /** QC's report from 10:15 am: Too yumm Korean 60 g pouches and bulk bags of 12 kg. */
  const korean = (pouches: number, bags: number) => {
    const kg = (pouches * 60) / 1000
    return `*Production report from 10:15  am to till now*

 *Too yumm Korean*

60 g -  ${pouches} pouches = ${kg.toFixed(2)} kg

# Bulk bags - ${bags}  bags = ${bags * 12} kg ( approx.12kg)

*Total production = ${(kg + bags * 12).toFixed(2)}kg*`
  }
  const gone = (id: string, at: Date) => ({ kind: 'delete' as const, targetId: id, remoteJid: PRODUCTION, text: null, at })
  const lastPost = (ctx: Ctx) => to(ctx, OUTPUT).at(-1)!.text

  it('leaves a deleted report out: the repost counts from the report before, and its post says so once', async () => {
    const ctx = await setup()
    const first = await say(ctx, korean(2406, 5), day5('11:25'))
    await settle(ctx)
    // 19,535 pouches was a typo (1,304.1 kg)
    const typo = await say(ctx, korean(19535, 11), day5('12:16'))
    await settle(ctx)
    await noteHourlyChange(ctx.deps, gone(typo.id, day5('12:20')))
    expect((await ctx.hourly.getReport(`phrep-${typo.id}`))?.deletedAt).toEqual(day5('12:20'))
    // the run's last report is the one before; its clock stays at the deleted post (QC is posting)
    expect(await ctx.hourly.latestRun(PRODUCTION)).toMatchObject({ lastReportId: `phrep-${first.id}`, anchorAt: day5('12:16') })

    const fixed = await say(ctx, korean(8526, 11), day5('12:38'))
    await settle(ctx)
    expect(await ctx.hourly.getReport(`phrep-${fixed.id}`)).toMatchObject({ previousId: `phrep-${first.id}`, deltaKg: 439.2, minutes: 73 })
    const text = lastPost(ctx)
    expect(text).toContain('ℹ️ QC deleted the 12:16 PM report, so it is left out.')
    expect(text).toContain('\n11:25|')
    expect(text).toContain('\n12:38|    367|   72|   439\n')
    expect(text).not.toContain('12:16|')
    expect(text).not.toContain('lower')

    await say(ctx, korean(11917, 16), day5('13:29'))
    await settle(ctx)
    expect(lastPost(ctx)).not.toContain('ℹ️')
    // a delete heard twice, or of a message that is not a report, changes nothing
    await noteHourlyChange(ctx.deps, gone(typo.id, day5('13:40')))
    await noteHourlyChange(ctx.deps, gone('not-a-report', day5('13:40')))
    expect((await ctx.hourly.getReport(`phrep-${typo.id}`))?.deletedAt).toEqual(day5('12:20'))
  })

  it('relinks the report after one deleted later, and the next post says so', async () => {
    const ctx = await setup()
    const first = await say(ctx, korean(2406, 5), day5('11:25'))
    const typo = await say(ctx, korean(19535, 11), day5('12:16'))
    const fixed = await say(ctx, korean(8526, 11), day5('12:38'))
    await settle(ctx)
    expect(await ctx.hourly.getReport(`phrep-${fixed.id}`)).toMatchObject({ previousId: `phrep-${typo.id}`, deltaKg: -660.54 })
    await noteHourlyChange(ctx.deps, gone(typo.id, day5('12:40')))
    expect(await ctx.hourly.getReport(`phrep-${fixed.id}`)).toMatchObject({ previousId: `phrep-${first.id}`, deltaKg: 439.2, minutes: 73 })
    expect((await ctx.hourly.latestRun(PRODUCTION))?.lastReportId).toBe(`phrep-${fixed.id}`)

    await say(ctx, korean(11917, 16), day5('13:29'))
    await settle(ctx)
    const text = lastPost(ctx)
    expect(text).toContain('ℹ️ QC deleted the 12:16 PM report, so it is left out.')
    expect(text.match(/^\d{1,2}:\d{2}\s*\|/gm)).toEqual(['11:25|', '12:38|', '1:29 |'])
  })

  it('reads an edited report again: its kg and the next report\'s follow, and the next post says so', async () => {
    const ctx = await setup()
    await say(ctx, korean(2406, 5), day5('11:25'))
    const typo = await say(ctx, korean(19535, 11), day5('12:16'))
    const after = await say(ctx, korean(11917, 16), day5('13:29'))
    await settle(ctx)
    await noteHourlyChange(ctx.deps, { kind: 'edit', targetId: typo.id, remoteJid: PRODUCTION, text: korean(8526, 11), at: day5('13:35') })
    expect(await ctx.hourly.getReport(`phrep-${typo.id}`)).toMatchObject({ totalKg: 643.56, deltaKg: 439.2, editedAt: day5('13:35'), deletedAt: null })
    expect((await ctx.hourly.getReport(`phrep-${typo.id}`))?.lines[0]).toMatchObject({ pouches: 8526 })
    expect(await ctx.hourly.getReport(`phrep-${after.id}`)).toMatchObject({ deltaKg: 263.46 })

    await say(ctx, korean(14741, 28), day5('14:42'))
    await settle(ctx)
    expect(lastPost(ctx)).toContain('ℹ️ QC edited the 12:16 PM report; the table has the new figures.')
    expect(lastPost(ctx)).toContain('\n12:16|    367|   72|   439\n')
  })

  it('takes an edit that is no longer a report as a delete; an edit it cannot read changes nothing', async () => {
    const ctx = await setup()
    await say(ctx, korean(2406, 5), day5('11:25'))
    const typo = await say(ctx, korean(19535, 11), day5('12:16'))
    await noteHourlyChange(ctx.deps, { kind: 'edit', targetId: typo.id, remoteJid: PRODUCTION, text: null, at: day5('12:18') })
    expect(await ctx.hourly.getReport(`phrep-${typo.id}`)).toMatchObject({ deletedAt: null, editedAt: null, totalKg: 1304.1 })
    await noteHourlyChange(ctx.deps, { kind: 'edit', targetId: typo.id, remoteJid: PRODUCTION, text: 'wrong group, sorry', at: day5('12:19') })
    expect((await ctx.hourly.getReport(`phrep-${typo.id}`))?.deletedAt).toEqual(day5('12:19'))
  })

  it('follows an edit WhatsApp sent sealed, as QC fixed the 6:44 PM report at 6:51 PM', async () => {
    const ctx = await setup()
    await say(ctx, korean(26452, 36), day5('17:45'))
    // 43,575 pouches was a typo for 31,347
    const typo = await say(ctx, korean(43575, 43), day5('18:44'))
    await settle(ctx)
    const editedAt = new Date('2026-12-05T13:21:33.477Z')
    const { original, upsert } = sealedEdit({
      targetId: typo.id,
      remoteJid: PRODUCTION,
      lid: typo.participantJid!,
      phone: typo.participantAltJid!,
      text: korean(31347, 43),
      at: editedAt,
    })
    const evolution = ctx.evolution as unknown as { findMessage: (id: string) => Promise<unknown> }
    evolution.findMessage = async (id) => (id === typo.id ? original : null)
    const answer = await acceptWebhook({ ...ctx.deps, webhookSecret: 'secret' }, JSON.stringify(upsert), 'secret')
    expect(answer.status).toBe(200)
    expect(await ctx.hourly.getReport(`phrep-${typo.id}`)).toMatchObject({ totalKg: 2396.82, deltaKg: 377.7, editedAt })

    await say(ctx, korean(35515, 41), day5('19:59'))
    await settle(ctx)
    const text = lastPost(ctx)
    expect(text).toContain('\n6:44 |    294|   84|   378\n')
    expect(text).toContain('\n7:59 |    250|  -24|   226\n')
    expect(text).not.toContain('lower')
  })
})
