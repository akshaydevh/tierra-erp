import type { AgentDeps } from '../agent/deps'
import { knownGroup } from '../agent/groups'
import { istToday } from '../agent/refs'
import { ensureTierraPrefix } from '../agent/send'
import { hasProcess } from '../domain/group-processes'
import { messageTime } from '../thickness/workflow'
import { isBotEcho } from '../whatsapp/brand'
import { learnParticipants, lidKey } from '../whatsapp/identity'
import { deliveryAddress, isGroupJid, type IncomingMessage } from '../whatsapp/parse'
import { phoneDigits } from '../whatsapp/qr'
import { followUpCause, plain, readProductionPost } from './rules'
import type { ProductionStop, ProductionStopStore } from './store'

// Production stop log (agreed with JP 2026-12-03; Settings → WhatsApp groups → "Production stops"):
// - In a group with the production_stops process, QC's "Production stopped (due to …)" opens a stop and "Restarted"
//   (or "Production restarted / started") closes it. Packing machine stops (P1–P3) are not counted.
// - On the restart Tierra Bot replies in the same group, tagging whoever posted the stop and the restart, with the
//   minutes stopped. No cause posted: it asks why production stopped. A cause: it asks what was done to fix it.
//   Answers are replies to its message; a cause answer is followed by the fix question.
// - A stop with no restart 60 min later gets one question in the group, tagging who posted the stop.
// - Every stop is kept in production_stops.

export const PRODUCTION_STOP_PURPOSE = 'production_stop'
export const JOB_STOP_RESTARTED = 'production_stop.restarted'
export const JOB_STOP_REMIND = 'production_stop.remind'
export const JOB_STOP_ANSWERED = 'production_stop.answered'

/** A stop with no restart is asked about this long after it was posted. */
export const REMIND_AFTER_MS = 60 * 60_000
/** A second stop post this soon after the first is the same stop ("Production stopped", then "... due to power failure"). */
export const SAME_STOP_MS = 10 * 60_000
/** How long after the stop (or the restart) a separate post can still give the cause ("Due to power failure"). */
export const FOLLOW_UP_MS = 15 * 60_000
/** A stop with no restart for this long is left as stale; a later "Restarted" is not paired with it. */
export const STALE_MS = 12 * 60 * 60_000

const MAX_ANSWER = 500

type Field = 'cause' | 'fix'

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function pushName(raw: unknown): string | null {
  const name = record(raw)?.pushName
  return typeof name === 'string' && name.trim() ? name.trim().replace(/^~\s*/, '').slice(0, 80) : null
}

function senderOf(message: IncomingMessage): string | null {
  return message.participantAltJid ?? message.participantJid
}

/** The same person as a stored sender: the stored id may be their LID or their phone, whichever was known then. */
function sameSender(jid: string | null, message: IncomingMessage): boolean {
  return Boolean(jid && (jid === message.participantAltJid || jid === message.participantJid))
}

function answerText(text: string | null): string {
  return plain(text).replace(/[\s.!]+$/, '').slice(0, MAX_ANSWER)
}

const HHMM = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const DAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' })

/** 14:10 in IST; with the day ("2 Dec 23:50") when `other` falls on another IST day. */
export function clockTime(at: Date, other?: Date): string {
  const time = HHMM.format(at)
  return other && istToday(other) !== istToday(at) ? `${DAY.format(at)} ${time}` : time
}

/** "25 min", "1 h 35 min", "under 1 min". */
export function duration(minutes: number): string {
  const whole = Math.round(minutes)
  if (whole < 1) return 'under 1 min'
  if (whole < 60) return `${whole} min`
  const hours = Math.floor(whole / 60)
  const rest = whole % 60
  return rest ? `${hours} h ${rest} min` : `${hours} h`
}

/**
 * Called for every webhook message before the audience check. Notes production stop, restart and cause posts in a
 * group with the production_stops process. True when the message answers one of Tierra Bot's stop questions: it is
 * recorded here and must not go on to the agent. Never throws into the webhook.
 */
export async function noteProductionStop(deps: AgentDeps, message: IncomingMessage): Promise<boolean> {
  const stops = deps.productionStops
  if (!stops || !isGroupJid(message.remoteJid) || message.control || message.reaction) return false
  const text = message.text
  if (!text?.trim() || isBotEcho(text)) return false
  // the bot's own number: in personal mode it is a person's phone, and what they type counts
  if (message.fromMe && deps.botMode !== 'personal') return false
  const senderJid = senderOf(message)
  if (!senderJid) return false
  try {
    const post = readProductionPost(text)
    if (message.quotedId) {
      const target = await deps.store.findMessage(message.quotedId)
      if (target?.fromMe && target.purpose === PRODUCTION_STOP_PURPOSE && target.subjectId) {
        const stop = await stops.getStop(target.subjectId)
        if (stop) await noteAnswer(deps, stops, stop, message, senderJid)
        return true
      }
      if (!post) {
        // a reply to QC's own stop post that is not a stop or restart gives its cause
        const quoted = await stops.stopByMessage(message.quotedId)
        if (quoted && !quoted.cause) {
          await setCause(deps, stops, quoted, answerText(text), message.id, senderJid, 'follow_up')
          return false
        }
      }
    }
    const cause = post ? null : followUpCause(text)
    if (!post && !cause) return false
    const group = await knownGroup(deps, message.remoteJid)
    if (!hasProcess(group, 'production_stops')) return false
    const at = messageTime(message.raw) ?? deps.now()
    if (post?.kind === 'stop') await noteStop(deps, stops, message, senderJid, at, post.cause)
    else if (post?.kind === 'restart') await noteRestart(deps, stops, message, senderJid, at, post.fix)
    else if (post?.kind === 'completed') await noteCompleted(stops, message.remoteJid, at)
    else if (cause) await noteFollowUp(deps, stops, message, at, cause)
    return false
  } catch (error) {
    console.error('Could not note a production stop post', error)
    return false
  }
}

async function noteStop(
  deps: AgentDeps,
  stops: ProductionStopStore,
  message: IncomingMessage,
  senderJid: string,
  at: Date,
  cause: string | null,
): Promise<void> {
  const latest = await stops.latestStop(message.remoteJid)
  if (latest?.status === 'open') {
    const age = at.getTime() - latest.stoppedAt.getTime()
    if (latest.stopMessageId === message.id) return
    if (age >= 0 && age < SAME_STOP_MS) {
      // the same stop posted again, perhaps now with its cause
      if (!latest.cause && cause) await setCause(deps, stops, latest, cause, message.id, senderJid, 'stop_post')
      return
    }
    // no restart was posted for the earlier stop
    await stops.saveStop({ ...latest, status: age > STALE_MS ? 'stale' : 'superseded', closedAt: at })
  }
  const stop: ProductionStop = {
    id: `ps-${message.id}`,
    groupJid: message.remoteJid,
    istDate: istToday(at),
    status: 'open',
    stoppedAt: at,
    stopMessageId: message.id,
    stopText: plain(message.text).slice(0, MAX_ANSWER),
    stoppedByJid: senderJid,
    stoppedByName: pushName(message.raw),
    cause,
    causeSource: cause ? 'stop_post' : null,
    causeMessageId: cause ? message.id : null,
    causeByJid: cause ? senderJid : null,
    restartedAt: null,
    restartMessageId: null,
    restartText: null,
    restartedByJid: null,
    restartedByName: null,
    minutes: null,
    fix: null,
    fixMessageId: null,
    fixByJid: null,
    lastQuestion: null,
    remindedAt: null,
    closedAt: null,
  }
  if (!(await stops.createStop(stop))) return
  await deps.enqueue({
    kind: JOB_STOP_REMIND,
    payload: { stopId: stop.id },
    runAfter: new Date(Math.max(deps.now().getTime(), at.getTime() + REMIND_AFTER_MS)),
    idempotencyKey: `production-stop-remind:${stop.id}`,
    maxAttempts: 3,
  })
}

async function noteRestart(
  deps: AgentDeps,
  stops: ProductionStopStore,
  message: IncomingMessage,
  senderJid: string,
  at: Date,
  fix: string | null,
): Promise<void> {
  const latest = await stops.latestStop(message.remoteJid)
  if (!latest || latest.status !== 'open') return
  const age = at.getTime() - latest.stoppedAt.getTime()
  if (age < 0) return
  if (age > STALE_MS) {
    await stops.saveStop({ ...latest, status: 'stale', closedAt: at })
    return
  }
  const claimed = await stops.claimRestart(latest.id, {
    restartedAt: at,
    restartMessageId: message.id,
    restartText: plain(message.text).slice(0, MAX_ANSWER),
    restartedByJid: senderJid,
    restartedByName: pushName(message.raw),
    minutes: Math.round(age / 6_000) / 10,
    fix,
    fixMessageId: fix ? message.id : null,
    fixByJid: fix ? senderJid : null,
    closedAt: at,
  })
  if (!claimed) return
  await deps.enqueue({
    kind: JOB_STOP_RESTARTED,
    payload: { stopId: latest.id },
    runAfter: deps.now(),
    idempotencyKey: `production-stop-restarted:${latest.id}`,
    maxAttempts: 3,
  })
}

async function noteCompleted(stops: ProductionStopStore, groupJid: string, at: Date): Promise<void> {
  const latest = await stops.latestStop(groupJid)
  if (latest?.status === 'open' && at.getTime() >= latest.stoppedAt.getTime()) {
    await stops.saveStop({ ...latest, status: 'completed', closedAt: at })
  }
}

/** "Due to power failure" from whoever posted the stop or the restart, soon after it, while no cause is known. */
async function noteFollowUp(deps: AgentDeps, stops: ProductionStopStore, message: IncomingMessage, at: Date, cause: string): Promise<void> {
  const latest = await stops.latestStop(message.remoteJid)
  if (!latest || latest.cause) return
  if (!sameSender(latest.stoppedByJid, message) && !sameSender(latest.restartedByJid, message)) return
  const since = latest.status === 'open' ? latest.stoppedAt : latest.status === 'restarted' ? latest.restartedAt : null
  if (!since || at.getTime() - since.getTime() > FOLLOW_UP_MS || at.getTime() < latest.stoppedAt.getTime()) return
  await setCause(deps, stops, latest, cause, message.id, senderOf(message) as string, 'follow_up')
}

async function setCause(
  deps: AgentDeps,
  stops: ProductionStopStore,
  stop: ProductionStop,
  cause: string,
  messageId: string,
  byJid: string,
  source: ProductionStop['causeSource'],
): Promise<void> {
  if (!cause) return
  await stops.saveStop({ ...stop, cause, causeSource: source, causeMessageId: messageId, causeByJid: byJid })
  // Tierra Bot already asked why it stopped: go on to the fix question
  if (stop.lastQuestion === 'cause') await queueAnswered(deps, stop.id, messageId, 'cause', false)
}

/** A reply to one of Tierra Bot's stop messages: the cause when none is known, else what was done to fix it. */
async function noteAnswer(deps: AgentDeps, stops: ProductionStopStore, stop: ProductionStop, message: IncomingMessage, senderJid: string): Promise<void> {
  if (message.id === stop.causeMessageId || message.id === stop.fixMessageId) return
  const post = readProductionPost(message.text)
  if (stop.status === 'open' && post?.kind === 'restart') {
    // "Restarted" sent as a reply to the 60-minute question
    await noteRestart(deps, stops, message, senderJid, messageTime(message.raw) ?? deps.now(), post.fix)
    return
  }
  const answer = answerText(message.text)
  if (!answer) return
  let field: Field
  if (!stop.cause) {
    field = 'cause'
    await stops.saveStop({ ...stop, cause: answer, causeSource: 'reply', causeMessageId: message.id, causeByJid: senderJid })
  } else if (!stop.fix) {
    field = 'fix'
    await stops.saveStop({ ...stop, fix: answer, fixMessageId: message.id, fixByJid: senderJid })
  } else {
    return
  }
  await queueAnswered(deps, stop.id, message.id, field, true)
}

async function queueAnswered(deps: AgentDeps, stopId: string, messageId: string, field: Field, reply: boolean): Promise<void> {
  await deps.enqueue({
    kind: JOB_STOP_ANSWERED,
    payload: { stopId, messageId, field, reply },
    runAfter: deps.now(),
    idempotencyKey: `production-stop-answered:${stopId}:${messageId}`,
    maxAttempts: 3,
  })
}

type Person = { jid: string; name: string | null }

async function phoneOf(deps: AgentDeps, jid: string): Promise<string | null> {
  if (jid.endsWith('@lid')) return deps.store.phoneForLid(lidKey(jid))
  const phone = phoneDigits(jid)
  return phone.length >= 8 ? phone : null
}

/** "@919800000011 @919800000012" and the phones to mention; a person whose phone is not known is named instead. */
export async function tagsFor(deps: AgentDeps, groupJid: string, people: Person[]): Promise<{ text: string; phones: string[] }> {
  const unique = people.filter((person, index) => people.findIndex((other) => other.jid === person.jid) === index)
  let phones = await Promise.all(unique.map((person) => phoneOf(deps, person.jid)))
  if (phones.some((phone) => !phone)) {
    // a LID never seen with its phone: learn the group's members once, as for an @mention
    const participants = await deps.evolution.fetchGroupParticipants(groupJid).catch(() => [])
    if (participants.length) {
      await learnParticipants(deps.store, participants)
      phones = await Promise.all(unique.map((person) => phoneOf(deps, person.jid)))
    }
  }
  // two ids of one person (their LID, then their phone) end up as one tag
  const labels = unique.map((person, index) => (phones[index] ? `@${phones[index]}` : (person.name ?? 'QC')))
  return {
    text: labels.filter((label, index) => labels.indexOf(label) === index).join(' '),
    phones: [...new Set(phones.filter((phone): phone is string => Boolean(phone)))],
  }
}

async function sendInGroup(deps: AgentDeps, stop: ProductionStop, body: string, phones: string[]): Promise<void> {
  const text = ensureTierraPrefix(body)
  const sent = await deps.evolution.sendText(deliveryAddress(stop.groupJid), text, phones)
  if (!sent.messageId) return
  await deps.store.claimMessage({
    evolutionMessageId: sent.messageId,
    remoteJid: stop.groupJid,
    fromMe: true,
    hasPdf: false,
    body: text,
    kind: 'text',
    purpose: PRODUCTION_STOP_PURPOSE,
    subjectType: 'production_stop',
    subjectId: stop.id,
    status: 'sent',
  })
}

const REPLY_HINT = 'Reply to this message.'

/** The message on a restart: how long production was stopped, and the next question (cause, then fix). */
export function restartText(stop: ProductionStop, tags: string): { text: string; asks: Field | null } {
  const stoppedAt = stop.stoppedAt
  const restartedAt = stop.restartedAt ?? stoppedAt
  const lines = [
    `${tags} Production stopped ${clockTime(stoppedAt, restartedAt)}, restarted ${clockTime(restartedAt, stoppedAt)}: *${duration(stop.minutes ?? 0)}*.`,
  ]
  if (!stop.cause) {
    lines.push(`No reason was posted. Why did production stop? ${REPLY_HINT}`)
    return { text: lines.join('\n'), asks: 'cause' }
  }
  lines.push(`Cause: ${stop.cause}.`)
  if (stop.fix) {
    lines.push(`Fix: ${stop.fix}.`)
    return { text: lines.join('\n'), asks: null }
  }
  lines.push(`What was done to fix it? ${REPLY_HINT}`)
  return { text: lines.join('\n'), asks: 'fix' }
}

async function sendRestarted(deps: AgentDeps, stopId: string): Promise<void> {
  const stops = deps.productionStops
  const stop = await stops?.getStop(stopId)
  if (!stops || !stop || stop.status !== 'restarted') return
  const people: Person[] = [{ jid: stop.stoppedByJid, name: stop.stoppedByName }]
  if (stop.restartedByJid) people.push({ jid: stop.restartedByJid, name: stop.restartedByName })
  const tags = await tagsFor(deps, stop.groupJid, people)
  const { text, asks } = restartText(stop, tags.text)
  await sendInGroup(deps, stop, text, tags.phones)
  // read again: a cause may have come in while the message went out, and then the fix question follows
  const latest = (await stops.getStop(stopId)) ?? stop
  await stops.saveStop({ ...latest, lastQuestion: asks })
  if (asks === 'cause' && latest.cause && latest.causeMessageId) {
    await queueAnswered(deps, stop.id, latest.causeMessageId, 'cause', false)
  }
}

async function sendReminder(deps: AgentDeps, stopId: string): Promise<void> {
  const stops = deps.productionStops
  const stop = await stops?.getStop(stopId)
  if (!stops || !stop || stop.status !== 'open' || stop.remindedAt) return
  const now = deps.now()
  // a webhook that came in late queued this early
  if (now.getTime() - stop.stoppedAt.getTime() < REMIND_AFTER_MS - 60_000) return
  const tags = await tagsFor(deps, stop.groupJid, [{ jid: stop.stoppedByJid, name: stop.stoppedByName }])
  const minutes = (now.getTime() - stop.stoppedAt.getTime()) / 60_000
  const lines = [
    `${tags.text} Production stopped at ${clockTime(stop.stoppedAt, now)} and no restart has been posted for ${duration(minutes)}. Has it restarted? Post "Production restarted" when it does.`,
  ]
  if (!stop.cause) lines.push(`Why did it stop? ${REPLY_HINT}`)
  await sendInGroup(deps, stop, lines.join('\n'), tags.phones)
  const latest = (await stops.getStop(stopId)) ?? stop
  await stops.saveStop({ ...latest, remindedAt: now, lastQuestion: latest.cause ? latest.lastQuestion : 'cause' })
}

/** An answer was recorded: ✅ on a reply, and the fix question once the cause is in (after the restart). */
async function sendAnswered(deps: AgentDeps, payload: { stopId: string; messageId: string; field: string; reply: boolean }): Promise<void> {
  const stops = deps.productionStops
  const stop = await stops?.getStop(payload.stopId)
  if (!stops || !stop) return
  if (payload.reply) await deps.evolution.sendReaction(stop.groupJid, payload.messageId, false, '✅').catch(() => undefined)
  if (payload.field !== 'cause' || stop.fix || stop.status !== 'restarted' || stop.lastQuestion !== 'cause') {
    // the cause came while production was still stopped: the restart message asks the fix
    if (payload.field === 'fix' && stop.lastQuestion === 'fix') await stops.saveStop({ ...stop, lastQuestion: null })
    return
  }
  const answeredBy = stop.causeByJid ?? stop.restartedByJid ?? stop.stoppedByJid
  const name = answeredBy === stop.restartedByJid ? stop.restartedByName : answeredBy === stop.stoppedByJid ? stop.stoppedByName : null
  const tags = await tagsFor(deps, stop.groupJid, [{ jid: answeredBy, name }])
  await sendInGroup(deps, stop, `${tags.text} Noted: ${stop.cause}. What was done to fix it? ${REPLY_HINT}`, tags.phones)
  const latest = (await stops.getStop(stop.id)) ?? stop
  await stops.saveStop({ ...latest, lastQuestion: 'fix' })
}

/** Runs a production stop job; false when the kind is not one of them. */
export async function runProductionStopJob(deps: AgentDeps, kind: string, payload: Record<string, unknown>): Promise<boolean> {
  const stopId = String(payload.stopId ?? '')
  if (kind === JOB_STOP_RESTARTED) {
    await sendRestarted(deps, stopId)
    return true
  }
  if (kind === JOB_STOP_REMIND) {
    await sendReminder(deps, stopId)
    return true
  }
  if (kind === JOB_STOP_ANSWERED) {
    await sendAnswered(deps, {
      stopId,
      messageId: String(payload.messageId ?? ''),
      field: String(payload.field ?? ''),
      reply: payload.reply === true,
    })
    return true
  }
  return false
}
