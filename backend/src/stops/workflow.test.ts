import { describe, expect, it, vi } from 'vitest'
import type { AgentDeps } from '../agent/deps'
import { ensureTierraPrefix } from '../agent/send'
import { MemoryStore } from '../db/memory'
import { runDueJobs } from '../jobs/worker'
import type { EvolutionClient, GroupParticipant } from '../whatsapp/evolution'
import type { IncomingMessage } from '../whatsapp/parse'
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

async function setup(options: { processes?: string[]; participants?: GroupParticipant[] } = {}) {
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
    productionStops: stops,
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

  it('a stop with its cause: on the restart, tags both posters with the minutes stopped and asks what was done', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped due to power failure', T0)
    await say(ctx, 'Restarted', minutes(25), { sender: VISHNU, name: 'Vishnupriya' })
    await settle(ctx)

    expect(ctx.sent).toHaveLength(1)
    expect(last(ctx)).toEqual({
      number: QC,
      text: ensureTierraPrefix(
        '@919800000011 @919800000012 Production stopped 14:10, restarted 14:35: *25 min*.\nCause: power failure.\nWhat was done to fix it? Reply to this message.',
      ),
      mentions: ['919800000011', '919800000012'],
    })
    const registered = await ctx.store.findMessage('out-1')
    expect(registered).toMatchObject({ fromMe: true, purpose: PRODUCTION_STOP_PURPOSE, subjectType: 'production_stop', subjectId: only(ctx).id })

    // the fix comes as a reply: recorded, ✅, nothing more is asked, and the reply does not go on to the agent
    const consumed = await say(ctx, 'UPS reset and generator put on auto', minutes(30), { quotedId: 'out-1' })
    expect(consumed).toBe(true)
    await settle(ctx)
    expect(ctx.sent).toHaveLength(1)
    expect(ctx.reactions).toEqual([{ jid: QC, id: `msg-${counter}`, emoji: '✅' }])
    expect(only(ctx)).toMatchObject({
      status: 'restarted',
      minutes: 25,
      cause: 'power failure',
      causeSource: 'stop_post',
      fix: 'UPS reset and generator put on auto',
      fixByJid: ANJALI,
      stoppedByJid: ANJALI,
      stoppedByName: 'Anjali Suresh',
      restartedByJid: VISHNU,
      restartedByName: 'Vishnupriya',
      lastQuestion: null,
    })
  })

  it('no cause posted: asks why, then what was done, and keeps both answers', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped', T0)
    await say(ctx, 'Production restarted', minutes(12))
    await settle(ctx)
    expect(last(ctx).text).toBe(
      ensureTierraPrefix('@919800000011 Production stopped 14:10, restarted 14:22: *12 min*.\nNo reason was posted. Why did production stop? Reply to this message.'),
    )
    expect(last(ctx).mentions).toEqual(['919800000011'])

    await say(ctx, 'Slicer bearing damage', minutes(15), { quotedId: 'out-1', sender: ALBIN, name: 'Albin' })
    await settle(ctx)
    expect(ctx.sent).toHaveLength(2)
    expect(last(ctx).text).toBe(ensureTierraPrefix('@919800000013 Noted: Slicer bearing damage. What was done to fix it? Reply to this message.'))

    await say(ctx, 'Bearing replaced.', minutes(20), { quotedId: 'out-2', sender: ALBIN, name: 'Albin' })
    await settle(ctx)
    expect(ctx.sent).toHaveLength(2)
    expect(ctx.reactions.map((reaction) => reaction.emoji)).toEqual(['✅', '✅'])
    expect(only(ctx)).toMatchObject({ cause: 'Slicer bearing damage', causeSource: 'reply', causeByJid: ALBIN, fix: 'Bearing replaced', fixByJid: ALBIN })
  })

  it('takes the cause from a follow-up post or a second stop post before the restart', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped', T0)
    await say(ctx, 'Due to gas supply interruption', minutes(2))
    await say(ctx, 'Restarted', minutes(9))
    await settle(ctx)
    expect(only(ctx)).toMatchObject({ cause: 'gas supply interruption', causeSource: 'follow_up' })
    expect(last(ctx).text).toContain('Cause: gas supply interruption.\nWhat was done to fix it?')

    const again = await setup()
    await say(again, 'Production stopped', T0)
    await say(again, 'Production stopped due to burner tripping', minutes(3))
    expect(only(again)).toMatchObject({ cause: 'burner tripping', causeSource: 'stop_post', stopText: 'Production stopped' })
  })

  it('a cause posted right after the bot asked still gets the fix question, once', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped', T0)
    await say(ctx, 'Restarted', minutes(10))
    await settle(ctx)
    await say(ctx, 'Due to slicer block', minutes(11))
    await settle(ctx)
    expect(ctx.sent).toHaveLength(2)
    expect(last(ctx).text).toContain('Noted: slicer block. What was done to fix it?')
    expect(ctx.reactions).toEqual([])
  })

  it('a restart that says what was done needs no question', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped due to slicer block', T0)
    await say(ctx, 'Restarted after resetting slicer', minutes(6))
    await settle(ctx)
    expect(last(ctx).text).toBe(
      ensureTierraPrefix('@919800000011 Production stopped 14:10, restarted 14:16: *6 min*.\nCause: slicer block.\nFix: resetting slicer.'),
    )
    expect(only(ctx)).toMatchObject({ fix: 'resetting slicer', lastQuestion: null })
  })

  it('asks once about a stop with no restart after 60 minutes, then handles the restart', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped', T0)
    await settle(ctx, minutes(59))
    expect(ctx.sent).toHaveLength(0)
    await settle(ctx, minutes(61))
    expect(last(ctx).text).toBe(
      ensureTierraPrefix(
        '@919800000011 Production stopped at 14:10 and no restart has been posted for 1 h 1 min. Has it restarted? Post "Production restarted" when it does.\nWhy did it stop? Reply to this message.',
      ),
    )
    await settle(ctx, minutes(180))
    expect(ctx.sent).toHaveLength(1)

    // the cause as a reply to the question while still stopped: ✅ only; the restart then asks the fix
    await say(ctx, 'Gas cylinder change', minutes(70), { quotedId: 'out-1' })
    await settle(ctx)
    expect(ctx.sent).toHaveLength(1)
    await say(ctx, 'Restarted', minutes(95), { sender: VISHNU, name: 'Vishnupriya' })
    await settle(ctx)
    expect(last(ctx).text).toContain('Production stopped 14:10, restarted 15:45: *1 h 35 min*.\nCause: Gas cylinder change.\nWhat was done to fix it?')
    expect(only(ctx)).toMatchObject({ status: 'restarted', minutes: 95, lastQuestion: 'fix' })
  })

  it('a stop restarted within the hour gets no 60-minute question', async () => {
    const ctx = await setup()
    await say(ctx, 'Production stopped due to power failure', T0)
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
    await say(next, 'Production stopped due to power failure', minutes(20))
    const [first, second] = [...next.stops.stops.values()].sort((a, b) => a.stoppedAt.getTime() - b.stoppedAt.getTime())
    expect(first).toMatchObject({ status: 'superseded', cause: null })
    expect(second).toMatchObject({ status: 'open', cause: 'power failure' })
  })

  it('ignores packing machine stops, other groups, groups without the process, and webhooks sent twice', async () => {
    const ctx = await setup()
    await say(ctx, 'P2 stopped due to improper jaw cutting', T0)
    await say(ctx, 'P2 restarted', minutes(5))
    await say(ctx, 'Production stopped', T0, { remoteJid: OTHER })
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
