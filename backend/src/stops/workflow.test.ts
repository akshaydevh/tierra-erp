import { describe, expect, it, vi } from 'vitest'
import type { AgentDeps } from '../agent/deps'
import { ensureTierraPrefix } from '../agent/send'
import { MemoryStore } from '../db/memory'
import { setRemindersPaused } from '../domain/reminders'
import { runDueJobs } from '../jobs/worker'
import type { EvolutionClient, GroupParticipant } from '../whatsapp/evolution'
import type { IncomingMessage } from '../whatsapp/parse'
import type { ReplyChecker, ReplyInput, ReplyVerdict } from './reply-check'
import { MemoryProductionStopStore } from './store'
import { clockTime, duration, noteProductionStop, PRODUCTION_STOP_PURPOSE } from './workflow'

const QC = '120363000000002@g.us'
const OTHER = '120363000000005@g.us'
const ANJALI = '919800000011@s.whatsapp.net'
const VISHNU = '919800000012@s.whatsapp.net'
const ALBIN = '919800000013@s.whatsapp.net'
const T0 = new Date('2026-12-03T14:10:00+05:30')
const minutes = (n: number) => new Date(T0.getTime() + n * 60_000)

type Sent = { number: string; text: string; mentions: string[] }

async function setup(options: { processes?: string[]; participants?: GroupParticipant[]; checkReply?: ReplyChecker } = {}) {
  const store = new MemoryStore('hash')
  const stops = new MemoryProductionStopStore()
  const sent: Sent[] = []
  const reactions: Array<{ jid: string; id: string; emoji: string }> = []
  const clock = { now: new Date(T0) }
  const evolution = {
    fetchAllGroups: async () => [
      { id: QC, subject: 'Qc Dept Tierra', size: 30 },
      { id: OTHER, subject: 'Tierra - Production', size: 40 },
    ],
    fetchGroupParticipants: vi.fn(async () => options.participants ?? []),
    sendText: async (number: string, text: string, mentions: string[] = []) => {
      sent.push({ number, text, mentions })
      return { messageId: `out-${sent.length}` }
    },
    sendReaction: async (jid: string, id: string, _fromMe: boolean, emoji: string) => {
      reactions.push({ jid, id, emoji })
    },
  } as unknown as EvolutionClient
  const deps = {
    store,
    evolution,
    sapSql: (() => []) as unknown as AgentDeps['sapSql'],
    enqueue: async (job) => Boolean(await store.enqueueJob(job)),
    botMode: 'dedicated',
    now: () => clock.now,
    productionStops: { store: stops, checkReply: options.checkReply ?? null },
  } as AgentDeps
  await store.saveWaGroup(QC, { subject: 'Qc Dept Tierra', processes: options.processes ?? ['thickness_watch', 'production_stops'] })
  return { deps, store, stops, sent, reactions, clock, evolution }
}

type Ctx = Awaited<ReturnType<typeof setup>>

let counter = 0
function post(
  text: string,
  options: { at?: Date; sender?: string; lid?: string; name?: string; quotedId?: string; remoteJid?: string; noPhone?: boolean } = {},
): IncomingMessage {
  counter += 1
  const at = options.at ?? T0
  const sender = options.sender ?? ANJALI
  return {
    id: `msg-${counter}`,
    remoteJid: options.remoteJid ?? QC,
    fromMe: false,
    text,
    quotedText: null,
    quotedId: options.quotedId ?? null,
    quotedParticipant: null,
    mentionedJids: [],
    participantJid: options.lid ?? `21${sender.slice(2, 12)}@lid`,
    participantAltJid: options.noPhone ? null : sender,
    aliasJid: null,
    control: false,
    kind: 'text',
    reaction: null,
    pdf: null,
    raw: { key: { id: `msg-${counter}` }, pushName: options.name ?? '~ Anjali Suresh', messageTimestamp: Math.floor(at.getTime() / 1000), message: { conversation: text } },
    embeddedBase64: null,
  }
}

/** A QC post arriving at `at`. */
async function say(ctx: Ctx, text: string, at: Date, options: Parameters<typeof post>[1] = {}) {
  ctx.clock.now = at
  return noteProductionStop(ctx.deps, post(text, { ...options, at }))
}

async function settle(ctx: Ctx, at = new Date(ctx.clock.now.getTime() + 1000)) {
  ctx.clock.now = at
  await runDueJobs(ctx.deps, at)
}

const last = (ctx: Ctx) => ctx.sent[ctx.sent.length - 1]
const texts = (ctx: Ctx) => ctx.sent.map((message) => message.text)
const lastId = () => `msg-${counter}`
const LOGGED_AT = expect.any(Date)

/** A TypeSafe stand-in: the verdict for each reply, sure of it; anything else is a specific answer to what was asked. */
function fakeChecker(verdicts: Record<string, Partial<ReplyVerdict>>) {
  return vi.fn(async (input: ReplyInput): Promise<ReplyVerdict> => ({
    kind: input.asked,
    kindConfidence: 0.9,
    specific: true,
    specificConfidence: 0.9,
    category: 'other',
    categoryConfidence: 0.9,
    ...verdicts[input.reply],
  }))
}
const only = (ctx: Ctx) => {
  const all = [...ctx.stops.stops.values()]
  expect(all).toHaveLength(1)
  return all[0]
}

describe('production stop log in the QC group', () => {
  it('formats times and durations as the group reads them', () => {
    expect(clockTime(T0)).toBe('14:10')
    expect(clockTime(new Date('2026-12-03T23:50:00+05:30'), new Date('2026-12-04T00:20:00+05:30'))).toBe('3 Dec 23:50')
    expect(duration(0.4)).toBe('under 1 min')
    expect(duration(25)).toBe('25 min')
    expect(duration(95)).toBe('1 h 35 min')
    expect(duration(120)).toBe('2 h')
  })

  it('a stop with its reason: on the restart, tags both posters with the time stopped, asks what was rectified, then logs it', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped due to burner tripping', T0)
    await say(ctx, 'Restarted', minutes(25), { sender: VISHNU, name: 'Vishnupriya' })
    await settle(ctx)

    expect(ctx.sent).toHaveLength(1)
    expect(last(ctx)).toEqual({
      number: QC,
      text: ensureTierraPrefix(
        '@919800000011 @919800000012 Production stopped 14:10, restarted 14:35: *25 min*.\nReason: burner tripping.\nWhat was rectified? Reply to this message.',
      ),
      mentions: ['919800000011', '919800000012'],
    })
    const registered = await ctx.store.findMessage('out-1')
    expect(registered).toMatchObject({ fromMe: true, purpose: PRODUCTION_STOP_PURPOSE, subjectType: 'production_stop', subjectId: only(ctx).id })

    // the fix comes as a reply: recorded, ✅, the stop is logged, and the reply does not go on to the agent
    const consumed = await say(ctx, 'Burner nozzle cleaned and gas line purged', minutes(30), { quotedId: 'out-1' })
    expect(consumed).toBe(true)
    await settle(ctx)
    expect(ctx.reactions).toEqual([{ jid: QC, id: lastId(), emoji: '✅' }])
    expect(ctx.sent).toHaveLength(2)
    expect(last(ctx)).toEqual({
      number: QC,
      text: ensureTierraPrefix(
        '✅ *Stop logged*: stopped 14:10, restarted 14:35, *25 min*.\nReason: burner tripping.\nRectified: Burner nozzle cleaned and gas line purged.',
      ),
      mentions: [],
    })
    expect(only(ctx)).toMatchObject({
      status: 'restarted',
      minutes: 25,
      cause: 'burner tripping',
      causeSource: 'stop_post',
      fix: 'Burner nozzle cleaned and gas line purged',
      fixByJid: ANJALI,
      stoppedByJid: ANJALI,
      stoppedByName: 'Anjali Suresh',
      restartedByJid: VISHNU,
      restartedByName: 'Vishnupriya',
      causeClear: true,
      causeCategory: 'gas_burner',
      fixClear: true,
      causeAsks: 0,
      fixAsks: 1,
      lastQuestion: null,
      loggedAt: LOGGED_AT,
    })
  })

  it('no reason posted: asks for it, then what was rectified, and logs both answers', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped', T0)
    await say(ctx, 'Production restarted', minutes(12))
    await settle(ctx)
    expect(last(ctx).text).toBe(
      ensureTierraPrefix('@919800000011 Production stopped 14:10, restarted 14:22: *12 min*.\nWhat was the reason for stopping? Reply to this message.'),
    )
    expect(last(ctx).mentions).toEqual(['919800000011'])

    await say(ctx, 'Slicer bearing damage', minutes(15), { quotedId: 'out-1', sender: ALBIN, name: 'Albin' })
    await settle(ctx)
    expect(ctx.sent).toHaveLength(2)
    expect(last(ctx).text).toBe(ensureTierraPrefix('@919800000013 Noted: Slicer bearing damage. What was rectified? Reply to this message.'))

    await say(ctx, 'Bearing replaced.', minutes(20), { quotedId: 'out-2', sender: ALBIN, name: 'Albin' })
    await settle(ctx)
    expect(ctx.sent).toHaveLength(3)
    expect(last(ctx).text).toBe(
      ensureTierraPrefix('✅ *Stop logged*: stopped 14:10, restarted 14:22, *12 min*.\nReason: Slicer bearing damage.\nRectified: Bearing replaced.'),
    )
    expect(ctx.reactions.map((reaction) => reaction.emoji)).toEqual(['✅', '✅'])
    expect(only(ctx)).toMatchObject({
      cause: 'Slicer bearing damage',
      causeSource: 'reply',
      causeByJid: ALBIN,
      causeCategory: 'slicer',
      fix: 'Bearing replaced',
      fixByJid: ALBIN,
      loggedAt: LOGGED_AT,
    })
  })

  it('takes the cause from a follow-up post or a second stop post before the restart', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped', T0)
    await say(ctx, 'Due to gas supply interruption', minutes(2))
    await say(ctx, 'Restarted', minutes(9))
    await settle(ctx)
    expect(only(ctx)).toMatchObject({ cause: 'gas supply interruption', causeSource: 'follow_up' })
    expect(last(ctx).text).toContain('Reason: gas supply interruption.\nWhat was rectified?')

    const again = await setup()
    await say(again, 'Production stopped', T0)
    await say(again, 'Production stopped due to burner tripping', minutes(3))
    expect(only(again)).toMatchObject({ cause: 'burner tripping', causeSource: 'stop_post', stopText: 'Production stopped' })
  })

  it('a reason posted right after the bot asked still gets the fix question, once', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped', T0)
    await say(ctx, 'Restarted', minutes(10))
    await settle(ctx)
    await say(ctx, 'Due to slicer block', minutes(11))
    await settle(ctx)
    expect(ctx.sent).toHaveLength(2)
    expect(last(ctx).text).toBe(ensureTierraPrefix('@919800000011 Noted: slicer block. What was rectified? Reply to this message.'))
    expect(ctx.reactions).toEqual([])
  })

  it('a stop and restart that say why and what was done are logged at once', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped due to slicer block', T0)
    await say(ctx, 'Restarted after resetting slicer', minutes(6))
    await settle(ctx)
    expect(last(ctx).text).toBe(
      ensureTierraPrefix('@919800000011 ✅ *Stop logged*: stopped 14:10, restarted 14:16, *6 min*.\nReason: slicer block.\nRectified: resetting slicer.'),
    )
    expect(only(ctx)).toMatchObject({ fix: 'resetting slicer', causeClear: true, fixClear: true, lastQuestion: null, loggedAt: LOGGED_AT })
    await settle(ctx, minutes(120))
    expect(ctx.sent).toHaveLength(1)
  })

  it('asks once about a stop with no restart after 60 minutes, then handles the restart', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped', T0)
    await settle(ctx, minutes(59))
    expect(ctx.sent).toHaveLength(0)
    await settle(ctx, minutes(61))
    expect(last(ctx).text).toBe(
      ensureTierraPrefix(
        '@919800000011 Production stopped at 14:10 and no restart has been posted for 1 h 1 min. Has it restarted? Post "Production restarted" when it does.\nWhat was the reason for stopping? Reply to this message.',
      ),
    )
    await settle(ctx, minutes(180))
    expect(ctx.sent).toHaveLength(1)

    // the reason as a reply to the question while still stopped: ✅ only; the restart then asks the fix
    await say(ctx, 'Gas cylinder change', minutes(70), { quotedId: 'out-1' })
    await settle(ctx)
    expect(ctx.sent).toHaveLength(1)
    await say(ctx, 'Restarted', minutes(95), { sender: VISHNU, name: 'Vishnupriya' })
    await settle(ctx)
    expect(last(ctx).text).toContain('Production stopped 14:10, restarted 15:45: *1 h 35 min*.\nReason: Gas cylinder change.\nWhat was rectified?')
    expect(only(ctx)).toMatchObject({ status: 'restarted', minutes: 95, lastQuestion: 'fix', causeAsks: 1, fixAsks: 1 })
  })

  it('a stop restarted within the hour gets no 60-minute question', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped due to burner tripping', T0)
    await say(ctx, 'Restarted', minutes(8))
    await settle(ctx, minutes(120))
    expect(ctx.sent).toHaveLength(1)
  })

  it('closes a stop on "Production completed" or a later stop, without a message', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped', T0)
    await say(ctx, 'Production completed', minutes(30))
    await say(ctx, 'Restarted', minutes(40))
    await settle(ctx, minutes(120))
    expect(only(ctx)).toMatchObject({ status: 'completed' })
    expect(ctx.sent).toHaveLength(0)

    const next = await setup()
    await say(next, 'Production stopped', T0)
    await say(next, 'Production stopped due to burner tripping', minutes(20))
    const [first, second] = [...next.stops.stops.values()].sort((a, b) => a.stoppedAt.getTime() - b.stoppedAt.getTime())
    expect(first).toMatchObject({ status: 'superseded', cause: null })
    expect(second).toMatchObject({ status: 'open', cause: 'burner tripping' })
  })

  it('ignores other groups, groups without the process, and webhooks sent twice', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped', T0, { remoteJid: OTHER })
    await say(ctx, 'Airleak observed in P2', T0, { remoteJid: OTHER })
    expect(ctx.stops.stops.size).toBe(0)

    const off = await setup({ processes: ['thickness_watch'] })
    await say(off, 'Production stopped', T0)
    expect(off.stops.stops.size).toBe(0)

    const twice = await setup()
    const message = post('Production stopped', { at: T0 })
    await noteProductionStop(twice.deps, message)
    await noteProductionStop(twice.deps, message)
    const restart = post('Restarted', { at: minutes(5) })
    twice.clock.now = minutes(5)
    await noteProductionStop(twice.deps, restart)
    await noteProductionStop(twice.deps, restart)
    await settle(twice)
    expect(twice.stops.stops.size).toBe(1)
    expect(twice.sent).toHaveLength(1)
  })

  it('tags a member known only by their LID once the group members are learned', async () => {
    const ctx = await setup({ participants: [{ lid: '211234567890@lid', phoneJid: '919800000044@s.whatsapp.net' }] })
    await say(ctx, 'Production stopped', T0, { lid: '211234567890@lid', noPhone: true, name: 'Sharika' })
    await say(ctx, 'Restarted', minutes(4), { lid: '211234567890@lid', noPhone: true, name: 'Sharika' })
    await settle(ctx)
    expect(ctx.evolution.fetchGroupParticipants).toHaveBeenCalledWith(QC)
    expect(last(ctx).text).toContain('@919800000044 Production stopped 14:10, restarted 14:14: *4 min*.')
    expect(last(ctx).mentions).toEqual(['919800000044'])

    // no phone to be found: named instead of tagged
    const unknown = await setup()
    await say(unknown, 'Production stopped', T0, { lid: '219999999999@lid', noPhone: true, name: '~ Sharika' })
    await say(unknown, 'Restarted', minutes(4), { lid: '219999999999@lid', noPhone: true, name: '~ Sharika' })
    await settle(unknown)
    expect(last(unknown).text).toContain('Sharika Production stopped 14:10')
    expect(last(unknown).mentions).toEqual([])
  })

  it('leaves the bot\'s own echoes and other replies alone', async () => {
    const ctx = await setup()
    expect(await say(ctx, ensureTierraPrefix('Production stopped 14:10, restarted 14:35'), T0)).toBe(false)
    expect(await say(ctx, 'ok', minutes(1), { quotedId: 'someone-elses-message' })).toBe(false)
    expect(ctx.stops.stops.size).toBe(0)
  })
})

describe('making sure each stop has its time, a specific reason and what was rectified', () => {
  const POINTED_CAUSE = 'What exactly caused the stop? For example: power failure, slicer belt damage, low gas pressure. Reply to this message.'
  const POINTED_FIX = 'What exactly was rectified? For example: a part replaced, a setting changed, a machine reset or cleaned. Reply to this message.'

  it('asks again, pointedly, after a vague reason or a vague fix', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped due to issue', T0)
    await say(ctx, 'Restarted', minutes(10))
    await settle(ctx)
    expect(last(ctx).text).toBe(
      ensureTierraPrefix(`@919800000011 Production stopped 14:10, restarted 14:20: *10 min*.\nReason posted: issue.\n${POINTED_CAUSE}`),
    )
    expect(only(ctx)).toMatchObject({ cause: 'issue', causeClear: false, causeAsks: 1, lastQuestion: 'cause' })

    await say(ctx, 'Rectified', minutes(12), { quotedId: 'out-1' })
    await settle(ctx)
    expect(last(ctx).text).toBe(ensureTierraPrefix(`@919800000011 ${POINTED_CAUSE}`))
    expect(ctx.reactions).toEqual([])

    await say(ctx, 'Slicer belt damage', minutes(14), { quotedId: 'out-2' })
    await settle(ctx)
    expect(last(ctx).text).toBe(ensureTierraPrefix('@919800000011 Noted: Slicer belt damage. What was rectified? Reply to this message.'))

    await say(ctx, 'done', minutes(16), { quotedId: 'out-3' })
    await settle(ctx)
    expect(last(ctx).text).toBe(ensureTierraPrefix(`@919800000011 ${POINTED_FIX}`))
    expect(only(ctx)).toMatchObject({ fix: 'done', fixClear: false, fixAsks: 2, loggedAt: null })

    await say(ctx, 'Belt replaced', minutes(18), { quotedId: 'out-4' })
    await settle(ctx)
    expect(last(ctx).text).toBe(ensureTierraPrefix('✅ *Stop logged*: stopped 14:10, restarted 14:20, *10 min*.\nReason: Slicer belt damage.\nRectified: Belt replaced.'))
    expect(ctx.sent).toHaveLength(5)
    expect(only(ctx)).toMatchObject({ cause: 'Slicer belt damage', causeClear: true, causeCategory: 'slicer', causeAsks: 2, fix: 'Belt replaced', fixClear: true, fixAsks: 2, loggedAt: LOGGED_AT })
  })

  it('asks about each at most 3 times', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped', T0)
    await say(ctx, 'Restarted', minutes(10))
    await settle(ctx)
    for (const [index, reply] of ['issue', 'same issue', 'problem'].entries()) {
      await say(ctx, reply, minutes(11 + index), { quotedId: `out-${index + 1}` })
      await settle(ctx)
    }
    // three questions about the reason, then it moves on to the fix
    expect(texts(ctx)).toHaveLength(4)
    expect(last(ctx).text).toBe(ensureTierraPrefix('@919800000011 What was rectified? Reply to this message.'))
    for (const [index, reply] of ['ok', 'ok', 'ok'].entries()) {
      await say(ctx, reply, minutes(20 + index), { quotedId: `out-${index + 4}` })
      await settle(ctx)
    }
    expect(texts(ctx)).toHaveLength(6)
    expect(only(ctx)).toMatchObject({ causeAsks: 3, fixAsks: 3, lastQuestion: null, loggedAt: null })
    await settle(ctx, minutes(300))
    expect(texts(ctx)).toHaveLength(6)
  })

  it('asks again 30 minutes after a question nobody answered, and 30 minutes after "still checking"', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped due to burner tripping', T0)
    await say(ctx, 'Restarted', minutes(10), { sender: VISHNU, name: 'Vishnupriya' })
    await settle(ctx)
    await settle(ctx, minutes(39))
    expect(ctx.sent).toHaveLength(1)
    await settle(ctx, minutes(41))
    expect(last(ctx)).toEqual({
      number: QC,
      text: ensureTierraPrefix('@919800000011 @919800000012 No reply yet about the stop at 14:10 (10 min). What was rectified? Reply to this message.'),
      mentions: ['919800000011', '919800000012'],
    })

    // "still checking": 👍, and the next nudge waits 30 minutes from then
    await say(ctx, 'Maintenance checking', minutes(50), { quotedId: 'out-2', sender: VISHNU })
    await settle(ctx)
    expect(ctx.reactions).toEqual([{ jid: QC, id: lastId(), emoji: '👍' }])
    await settle(ctx, minutes(72))
    expect(ctx.sent).toHaveLength(2)
    await settle(ctx, minutes(81))
    expect(ctx.sent).toHaveLength(3)
    expect(only(ctx)).toMatchObject({ fixAsks: 3, fix: null })
    // asked 3 times: no more
    await settle(ctx, minutes(300))
    expect(ctx.sent).toHaveLength(3)
  })

  it('a later post can replace a vague reason before the restart', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped due to technical problem', T0)
    await say(ctx, 'Due to slicer blade damage', minutes(3))
    await say(ctx, 'Restarted', minutes(9))
    await settle(ctx)
    expect(only(ctx)).toMatchObject({ cause: 'slicer blade damage', causeSource: 'follow_up', causeClear: true })
    expect(last(ctx).text).toContain('Reason: slicer blade damage.\nWhat was rectified?')
  })

  it('a question to Tierra AI goes to the agent where it answers in the group; elsewhere the question is asked again', async () => {
    const withAgent = await setup({ processes: ['agent', 'production_stops'] })
    await say(withAgent, 'Production stopped', T0)
    await say(withAgent, 'Restarted', minutes(5))
    await settle(withAgent)
    expect(await say(withAgent, 'What should we write here?', minutes(6), { quotedId: 'out-1' })).toBe(false)

    const without = await setup()
    await say(without, 'Production stopped', T0)
    await say(without, 'Restarted', minutes(5))
    await settle(without)
    expect(await say(without, 'What should we write here?', minutes(6), { quotedId: 'out-1' })).toBe(true)
    await settle(without)
    expect(last(without).text).toBe(ensureTierraPrefix(`@919800000011 ${POINTED_CAUSE}`))
    expect(only(without)).toMatchObject({ cause: null, causeAsks: 2 })
  })

  it('with TypeSafe: a reply with both the reason and the fix logs the stop', async () => {
    const checkReply = fakeChecker({ 'Burner tripped, cleaned the nozzle': { kind: 'cause_and_fix', category: 'gas_burner' } })
    const ctx = await setup({ checkReply })
    await say(ctx, 'Production stopped', T0)
    await say(ctx, 'Restarted', minutes(15))
    await settle(ctx)
    await say(ctx, 'Burner tripped, cleaned the nozzle', minutes(16), { quotedId: 'out-1' })
    await settle(ctx)
    expect(checkReply).toHaveBeenCalledWith({ asked: 'cause', stopText: 'Production stopped', cause: null, reply: 'Burner tripped, cleaned the nozzle' })
    expect(last(ctx).text).toBe(ensureTierraPrefix('✅ *Stop logged*: stopped 14:10, restarted 14:25, *15 min*.\nReason and fix: Burner tripped, cleaned the nozzle.'))
    expect(only(ctx)).toMatchObject({ causeCategory: 'gas_burner', causeClear: true, fixClear: true, loggedAt: LOGGED_AT })
  })

  it('with TypeSafe: a vague fix the rules would take is asked about again, and "checking" waits', async () => {
    const checkReply = fakeChecker({
      'Corrective action initiated as per SOP': { specific: false },
      'checking with the electrician': { kind: 'not_known_yet', specific: false },
      'burner tripping': { category: 'gas_burner' },
    })
    const ctx = await setup({ checkReply })
    await say(ctx, 'Production stopped due to burner tripping', T0)
    await say(ctx, 'Restarted', minutes(20))
    await settle(ctx)
    // the stop post's reason is checked on the restart
    expect(checkReply).toHaveBeenCalledWith({ asked: 'cause', stopText: 'Production stopped due to burner tripping', cause: null, reply: 'burner tripping' })
    expect(only(ctx)).toMatchObject({ causeClear: true, causeCategory: 'gas_burner' })

    await say(ctx, 'Corrective action initiated as per SOP', minutes(22), { quotedId: 'out-1' })
    await settle(ctx)
    expect(last(ctx).text).toBe(ensureTierraPrefix(`@919800000011 ${POINTED_FIX}`))
    await say(ctx, 'checking with the electrician', minutes(24), { quotedId: 'out-2' })
    await settle(ctx)
    expect(ctx.sent).toHaveLength(2)
    expect(ctx.reactions.at(-1)?.emoji).toBe('👍')
    expect(only(ctx)).toMatchObject({ fix: 'Corrective action initiated as per SOP', fixClear: false, loggedAt: null })
  })

  it('with TypeSafe unsure or failing, the rules decide', async () => {
    const unsure = fakeChecker({ done: { specific: true, specificConfidence: 0.3 } })
    const ctx = await setup({ checkReply: unsure })
    await say(ctx, 'Production stopped due to burner tripping', T0)
    await say(ctx, 'Restarted', minutes(5))
    await settle(ctx)
    await say(ctx, 'done', minutes(6), { quotedId: 'out-1' })
    await settle(ctx)
    expect(last(ctx).text).toBe(ensureTierraPrefix(`@919800000011 ${POINTED_FIX}`))

    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const failing = await setup({ checkReply: vi.fn(async () => Promise.reject(new Error('timeout'))) })
    await say(failing, 'Production stopped due to burner tripping', T0)
    await say(failing, 'Restarted', minutes(5))
    await settle(failing)
    await say(failing, 'Burner nozzle cleaned and reset', minutes(6), { quotedId: 'out-1' })
    await settle(failing)
    expect(last(failing).text).toContain('✅ *Stop logged*')
    errors.mockRestore()
  })
})

describe('production incidents beyond the line stopping (JP 2026-12-04)', () => {
  it('a power cut: no question, one line on the restart, and no 60-minute question', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped due to power failure', T0)
    await say(ctx, 'Restarted', minutes(25), { sender: VISHNU, name: 'Vishnupriya' })
    await settle(ctx)
    expect(ctx.sent).toEqual([
      { number: QC, text: ensureTierraPrefix('⚡ *Power failure logged*: production stopped 14:10, restarted 14:35, *25 min*.'), mentions: [] },
    ])
    expect(only(ctx)).toMatchObject({ status: 'restarted', minutes: 25, causeClear: true, causeCategory: 'power', fix: null, loggedAt: LOGGED_AT })
    await settle(ctx, minutes(120))
    expect(ctx.sent).toHaveLength(1)

    const long = await setup()
    await say(long, 'Production stopped', T0)
    await say(long, 'Due to power failure', minutes(2))
    await settle(long, minutes(70))
    expect(long.sent).toHaveLength(0)
    expect(only(long)).toMatchObject({ status: 'open', remindedAt: expect.any(Date) })
  })

  it('a reason given as a power cut after the question logs the stop with no fix question', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped', T0)
    await say(ctx, 'Restarted', minutes(12))
    await settle(ctx)
    await say(ctx, 'Power failure, KSEB line', minutes(14), { quotedId: 'out-1' })
    await settle(ctx)
    expect(last(ctx).text).toBe(ensureTierraPrefix('⚡ *Power failure logged*: production stopped 14:10, restarted 14:22, *12 min*.'))
    expect(only(ctx)).toMatchObject({ cause: 'Power failure, KSEB line', causeCategory: 'power', fix: null, loggedAt: LOGGED_AT })
  })

  it('a packing machine stop is logged like the line\'s: a bare "Restarted" closes the latest stop', async () => {
    const ctx = await setup()
    await say(ctx, 'P2 stopped', T0)
    await say(ctx, 'Restarted', minutes(15), { sender: VISHNU, name: 'Vishnupriya' })
    await settle(ctx)
    expect(last(ctx).text).toBe(
      ensureTierraPrefix('@919800000011 @919800000012 P2 stopped 14:10, restarted 14:25: *15 min*.\nWhat was the reason for stopping? Reply to this message.'),
    )
    await say(ctx, 'Film roll changed, eye mark sensor not reading', minutes(16), { quotedId: 'out-1' })
    await settle(ctx)
    await say(ctx, 'Cleaned the eye mark sensor and reset', minutes(18), { quotedId: 'out-2' })
    await settle(ctx)
    expect(last(ctx).text).toBe(
      ensureTierraPrefix(
        '✅ *Stop logged*: P2 stopped 14:10, restarted 14:25, *15 min*.\nReason: Film roll changed, eye mark sensor not reading.\nRectified: Cleaned the eye mark sensor and reset.',
      ),
    )
    expect(only(ctx)).toMatchObject({ kind: 'machine_stop', machine: 'P2', status: 'restarted', loggedAt: LOGGED_AT })
  })

  it('"P1 restarted" closes P1, "Production restarted" the line, and "Production completed" both', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped due to slicer blade damage', T0)
    await say(ctx, 'P1 stopped due to printer error', minutes(5))
    await say(ctx, 'P1 restarted', minutes(9))
    let all = [...ctx.stops.stops.values()]
    expect(all.find((stop) => stop.kind === 'machine_stop')).toMatchObject({ machine: 'P1', status: 'restarted', minutes: 4, cause: 'printer error' })
    expect(all.find((stop) => stop.kind === 'production_stop')).toMatchObject({ status: 'open' })
    await say(ctx, 'Production restarted', minutes(20))
    all = [...ctx.stops.stops.values()]
    expect(all.find((stop) => stop.kind === 'production_stop')).toMatchObject({ status: 'restarted', minutes: 20 })

    const done = await setup()
    await say(done, 'P3 stopped', T0)
    await say(done, 'Production completed', minutes(30))
    expect(only(done)).toMatchObject({ kind: 'machine_stop', status: 'completed' })
  })

  it('an incident with no restart: asked 15 minutes after the post, then what was done, then logged', async () => {
    const ctx = await setup()
    await say(ctx, 'Airleak observed in P2', T0)
    await settle(ctx, minutes(14))
    expect(ctx.sent).toHaveLength(0)
    await settle(ctx, minutes(15))
    expect(last(ctx)).toEqual({
      number: QC,
      text: ensureTierraPrefix('@919800000011 About "Airleak observed in P2" at 14:10.\nWhat caused it? Reply to this message.'),
      mentions: ['919800000011'],
    })
    expect(await ctx.store.findMessage('out-1')).toMatchObject({ purpose: PRODUCTION_STOP_PURPOSE, subjectId: only(ctx).id })

    await say(ctx, 'Jaw temperature dropped to 150', minutes(17), { quotedId: 'out-1' })
    await settle(ctx)
    expect(last(ctx).text).toBe(ensureTierraPrefix('@919800000011 Noted: Jaw temperature dropped to 150. What was done about it? Reply to this message.'))
    // "Corrective action initiated" is vague: asked again, pointedly
    await say(ctx, 'Corrective action initiated', minutes(18), { quotedId: 'out-2' })
    await settle(ctx)
    expect(last(ctx).text).toBe(
      ensureTierraPrefix(
        '@919800000011 What exactly was done? For example: a part replaced, a setting changed, the pouches repacked, staff put on sorting. Reply to this message.',
      ),
    )
    await say(ctx, 'Raised the jaw temperature to 180 and repacked 40 pouches', minutes(20), { quotedId: 'out-3' })
    await settle(ctx)
    expect(last(ctx).text).toBe(
      ensureTierraPrefix(
        '✅ *Logged*: "Airleak observed in P2" at 14:10.\nReason: Jaw temperature dropped to 150.\nDone: Raised the jaw temperature to 180 and repacked 40 pouches.',
      ),
    )
    expect(only(ctx)).toMatchObject({ kind: 'air_leak', machine: 'P2', status: 'reported', causeAsks: 1, fixAsks: 2, loggedAt: LOGGED_AT })
  })

  it('an incident whose reason and fix QC posts unprompted is logged quietly', async () => {
    const ctx = await setup()
    await say(ctx, 'Underweight observing in P1', T0)
    await say(ctx, 'Due to auger speed drop', minutes(4))
    await say(ctx, 'Changed the auger speed setting to 42', minutes(9))
    await settle(ctx, minutes(16))
    expect(ctx.sent).toHaveLength(0)
    expect(only(ctx)).toMatchObject({ kind: 'weight', cause: 'auger speed drop', fix: 'Changed the auger speed setting to 42', loggedAt: LOGGED_AT })
  })

  it('the same alert posted again within 2 hours is one incident; a power cut behind an incident is logged quietly', async () => {
    const ctx = await setup()
    await say(ctx, 'Clusters are getting', T0)
    await say(ctx, 'Clusters are getting continuously due to slicer conveyor water pump complaint', minutes(40))
    await settle(ctx, minutes(41))
    expect(only(ctx)).toMatchObject({ kind: 'clusters', cause: 'slicer conveyor water pump complaint' })
    expect(ctx.sent).toHaveLength(1)
    expect(last(ctx).text).toContain('About "Clusters are getting" at 14:10. Reason: slicer conveyor water pump complaint.\nWhat was done about it?')
    await say(ctx, 'Clusters are getting', minutes(130))
    expect(ctx.stops.stops.size).toBe(2)

    const power = await setup()
    await say(power, 'Drain conveyor is not working after power failure', T0)
    await settle(power, minutes(60))
    expect(power.sent).toHaveLength(0)
    expect(only(power)).toMatchObject({ kind: 'machine_fault', cause: 'power failure', causeCategory: 'power', loggedAt: LOGGED_AT })
  })

  it('asks again 30 minutes after an incident question nobody answered', async () => {
    const ctx = await setup()
    await say(ctx, 'Metal detected in P2', T0)
    await settle(ctx, minutes(15))
    await settle(ctx, minutes(45))
    expect(last(ctx).text).toBe(ensureTierraPrefix('@919800000011 No reply yet about "Metal detected in P2" at 14:10. What caused it? Reply to this message.'))
    expect(only(ctx)).toMatchObject({ kind: 'metal', causeAsks: 2 })
  })
})

describe('with reminders paused in Settings (8 Dec 2026)', () => {
  it('asks nothing about stops or incidents, but still logs them; once resumed, the next incident is asked about', async () => {
    const ctx = await setup()
    await setRemindersPaused(ctx.store, true, T0, null)
    await say(ctx, 'Production stopped', T0)
    await settle(ctx, minutes(61))
    await say(ctx, 'Restarted', minutes(95), { sender: VISHNU, name: 'Vishnupriya' })
    await settle(ctx, minutes(96))
    await say(ctx, 'Airleak observed in P2', minutes(100))
    await settle(ctx, minutes(160))
    expect(ctx.sent).toHaveLength(0)
    const logged = [...ctx.stops.stops.values()]
    expect(logged.map((stop) => [stop.kind, stop.status])).toEqual([
      ['production_stop', 'restarted'],
      ['air_leak', 'reported'],
    ])
    expect(logged[0]).toMatchObject({ minutes: 95, causeAsks: 0, fixAsks: 0, lastQuestion: null })

    await setRemindersPaused(ctx.store, false, minutes(170), null)
    await say(ctx, 'Airleak observed in P1', minutes(180))
    await settle(ctx, minutes(195))
    expect(texts(ctx)).toEqual([ensureTierraPrefix('@919800000011 About "Airleak observed in P1" at 17:10.\nWhat caused it? Reply to this message.')])
  })
})
