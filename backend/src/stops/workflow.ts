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
import { judgeReply, ruleJudgement, type Field, type Judgement, type ReplyChecker, type ReplyKind } from './reply-check'
import { followUpCause, plain, readProductionPost, type ProductionPost } from './rules'
import type { ProductionStop, ProductionStopStore } from './store'

// Production stop log (agreed with JP 2026-12-03; Settings → WhatsApp groups → "Production stops"):
// - In a group with the production_stops process, QC's "Production stopped (due to …)" opens a stop and "Restarted"
//   (or "Production restarted / started") closes it. Packing machine stops (P1–P3) are not counted.
// - A stop is logged only with three things: the time stopped (stop post to restart post), a specific reason for
//   stopping and what was specifically rectified. Each reason and fix is checked (reply-check.ts: TypeSafe, or the
//   rules without it): "issue", "done" or "rectified" is vague and is asked about again.
// - On the restart Tierra Bot replies in the same group, tagging whoever posted the stop and the restart, with the
//   time stopped and the first thing missing: the reason, then what was rectified. Answers are replies to its
//   messages; each is checked, and a vague one gets a pointed question. A question with no answer is asked again
//   30 min later; each is asked at most 3 times. Once all three are in it posts "✅ Stop logged" with them.
// - A stop with no restart 60 min later gets one question in the group, tagging who posted the stop.
// - Every stop is kept in production_stops.

export const PRODUCTION_STOP_PURPOSE = 'production_stop'
export const JOB_STOP_RESTARTED = 'production_stop.restarted'
export const JOB_STOP_REMIND = 'production_stop.remind'
export const JOB_STOP_ANSWERED = 'production_stop.answered'
export const JOB_STOP_NUDGE = 'production_stop.nudge'

export type ProductionStopDeps = {
  store: ProductionStopStore
  /** Null without TYPESAFE_API_KEY: the rules in reply-check.ts decide whether an answer is specific. */
  checkReply: ReplyChecker | null
}

/** A stop with no restart is asked about this long after it was posted. */
export const REMIND_AFTER_MS = 60 * 60_000
/** A second stop post this soon after the first is the same stop ("Production stopped", then "... due to power failure"). */
export const SAME_STOP_MS = 10 * 60_000
/** How long after the stop (or the restart) a separate post can still give the cause ("Due to power failure"). */
export const FOLLOW_UP_MS = 15 * 60_000
/** A stop with no restart for this long is left as stale; a later "Restarted" is not paired with it. */
export const STALE_MS = 12 * 60 * 60_000
/** A question about a restarted stop with no answer is asked again this long after. */
export const NUDGE_AFTER_MS = 30 * 60_000
/** Tierra Bot asks about the reason, and about the fix, at most this many times each. */
export const MAX_ASKS = 3

const MAX_ANSWER = 500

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
  const stops = deps.productionStops?.store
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
        return stop ? await noteAnswer(deps, stops, stop, message, senderJid, post) : true
      }
      if (!post) {
        // a reply to QC's own stop post that is not a stop or restart gives its cause
        const quoted = await stops.stopByMessage(message.quotedId)
        if (quoted && causeMissing(quoted)) {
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
      if (cause && causeMissing(latest)) await setCause(deps, stops, latest, cause, message.id, senderJid, 'stop_post')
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
    causeClear: null,
    causeCategory: null,
    causeAsks: 0,
    restartedAt: null,
    restartMessageId: null,
    restartText: null,
    restartedByJid: null,
    restartedByName: null,
    minutes: null,
    fix: null,
    fixMessageId: null,
    fixByJid: null,
    fixClear: null,
    fixAsks: 0,
    loggedAt: null,
    lastQuestion: null,
    askedAt: null,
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

/** No reason yet, or only a vague one ("issue"): a later post can still give it. */
function causeMissing(stop: ProductionStop): boolean {
  if (!stop.cause) return true
  return stop.causeClear === false || (stop.causeClear === null && !ruleJudgement('cause', stop.cause).specific)
}

/** "Due to power failure" from whoever posted the stop or the restart, soon after it, while no clear cause is known. */
async function noteFollowUp(deps: AgentDeps, stops: ProductionStopStore, message: IncomingMessage, at: Date, cause: string): Promise<void> {
  const latest = await stops.latestStop(message.remoteJid)
  if (!latest || !causeMissing(latest)) return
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
  await stops.saveStop({ ...stop, cause, causeSource: source, causeMessageId: messageId, causeByJid: byJid, causeClear: null, causeCategory: null })
  // Tierra Bot already asked why it stopped: check the reason and ask what is still missing
  if (stop.lastQuestion === 'cause') await queueAnswered(deps, stop.id, messageId)
}

/**
 * A reply to one of Tierra Bot's stop messages. It is checked in a job (TypeSafe can take seconds); true when the
 * webhook should stop here, false for a question to Tierra Bot in a group where the agent answers.
 */
async function noteAnswer(
  deps: AgentDeps,
  stops: ProductionStopStore,
  stop: ProductionStop,
  message: IncomingMessage,
  senderJid: string,
  post: ProductionPost,
): Promise<boolean> {
  if (stop.status === 'open' && post?.kind === 'restart') {
    // "Restarted" sent as a reply to the 60-minute question
    await noteRestart(deps, stops, message, senderJid, messageTime(message.raw) ?? deps.now(), post.fix)
    return true
  }
  const answer = answerText(message.text)
  if (!answer || message.id === stop.causeMessageId || message.id === stop.fixMessageId) return true
  if (ruleJudgement('cause', answer).kind === 'question' && hasProcess(await knownGroup(deps, stop.groupJid), 'agent')) return false
  if (stop.loggedAt) return true
  await queueAnswered(deps, stop.id, message.id, { text: answer, byJid: senderJid, byName: pushName(message.raw) })
  return true
}

type Answer = { text: string; byJid: string; byName: string | null }

/** With an answer: a reply to check and record. Without: a reason posted some other way, to check. */
async function queueAnswered(deps: AgentDeps, stopId: string, messageId: string, answer?: Answer): Promise<void> {
  await deps.enqueue({
    kind: JOB_STOP_ANSWERED,
    payload: { stopId, messageId, ...answer },
    runAfter: deps.now(),
    idempotencyKey: `production-stop-answered:${stopId}:${messageId}`,
    maxAttempts: 3,
  })
}

async function queueNudge(deps: AgentDeps, stopId: string, askedAt: Date): Promise<void> {
  await deps.enqueue({
    kind: JOB_STOP_NUDGE,
    payload: { stopId, askedAt: askedAt.toISOString() },
    runAfter: new Date(askedAt.getTime() + NUDGE_AFTER_MS),
    idempotencyKey: `production-stop-nudge:${stopId}:${askedAt.toISOString()}`,
    maxAttempts: 3,
  })
}

const needs = (value: string | null, clear: boolean | null): boolean => !value || clear === false

/** All three are in: the time stopped, a specific reason and a specific fix. */
export function isComplete(stop: ProductionStop): boolean {
  return stop.status === 'restarted' && Boolean(stop.cause && stop.causeClear && stop.fix && stop.fixClear)
}

/**
 * What Tierra Bot asks next: the reason (also while production is still stopped), then what was rectified (after
 * the restart). Null when nothing is missing, or it has asked enough times. Unchecked answers count as given.
 */
export function nextField(stop: ProductionStop): Field | null {
  if (stop.status !== 'open' && stop.status !== 'restarted') return null
  if (needs(stop.cause, stop.causeClear) && stop.causeAsks < MAX_ASKS) return 'cause'
  if (stop.status !== 'restarted') return null
  if (needs(stop.fix, stop.fixClear) && stop.fixAsks < MAX_ASKS) return 'fix'
  return null
}

/** Whether a checked answer gives what was asked: specific, and not "still checking", a question or chat. */
function gives(judgement: Judgement): boolean {
  return judgement.specific && judgement.kind !== 'not_known_yet' && judgement.kind !== 'question' && judgement.kind !== 'other'
}

/** Checks a reason or fix from QC's own posts (the stop, a follow-up, "Restarted after …") not checked yet. */
async function judgePending(deps: AgentDeps, stop: ProductionStop): Promise<ProductionStop> {
  const stops = deps.productionStops
  if (!stops) return stop
  const checkCause = Boolean(stop.cause && stop.causeClear === null)
  const checkFix = Boolean(stop.fix && stop.fixClear === null)
  if (!checkCause && !checkFix) return stop
  const [cause, fix] = await Promise.all([
    checkCause ? judgeReply(stops.checkReply, { asked: 'cause', stopText: stop.stopText, cause: null, reply: stop.cause as string }) : null,
    checkFix ? judgeReply(stops.checkReply, { asked: 'fix', stopText: stop.stopText, cause: stop.cause, reply: stop.fix as string }) : null,
  ])
  // read again: an answer may have come in during the check
  const latest = (await stops.store.getStop(stop.id)) ?? stop
  const judged: ProductionStop = { ...latest }
  if (cause && latest.cause === stop.cause && latest.causeClear === null) {
    judged.causeClear = gives(cause)
    judged.causeCategory = cause.category
  }
  if (fix && latest.fix === stop.fix && latest.fixClear === null) judged.fixClear = gives(fix)
  await stops.store.saveStop(judged)
  return judged
}

/** Which fields a reply fills: what it gives that is still missing. */
function fieldsFor(kind: ReplyKind, stop: ProductionStop): Field[] {
  const offered: Field[] = kind === 'cause' ? ['cause'] : kind === 'fix' ? ['fix'] : kind === 'cause_and_fix' ? ['cause', 'fix'] : []
  return offered.filter((field) => (field === 'cause' ? needs(stop.cause, stop.causeClear) : needs(stop.fix, stop.fixClear)))
}

async function react(deps: AgentDeps, stop: ProductionStop, messageId: string, emoji: string): Promise<void> {
  await deps.evolution.sendReaction(stop.groupJid, messageId, false, emoji).catch(() => undefined)
}

/** A reply to Tierra Bot: checked, recorded where it gives something missing, then the next question or the log. */
async function recordAnswer(deps: AgentDeps, stopId: string, messageId: string, answer: Answer): Promise<void> {
  const stops = deps.productionStops
  const found = await stops?.store.getStop(stopId)
  if (!stops || !found || found.loggedAt || messageId === found.causeMessageId || messageId === found.fixMessageId) return
  const stop = await judgePending(deps, found)
  const asked: Field = stop.lastQuestion ?? (needs(stop.cause, stop.causeClear) ? 'cause' : 'fix')
  const verdict = await judgeReply(stops.checkReply, { asked, stopText: stop.stopText, cause: stop.cause, reply: answer.text })
  const latest = (await stops.store.getStop(stopId)) ?? stop
  if (verdict.kind === 'not_known_yet') {
    // "still checking": ask again 30 min from now rather than at once
    await react(deps, latest, messageId, '👍')
    if (latest.lastQuestion && latest.status === 'restarted') {
      const askedAt = deps.now()
      await stops.store.saveStop({ ...latest, askedAt })
      await queueNudge(deps, stopId, askedAt)
    }
    return
  }
  const fields = fieldsFor(verdict.kind, latest)
  let updated = latest
  for (const field of fields) {
    updated =
      field === 'cause'
        ? {
            ...updated,
            cause: answer.text,
            causeSource: 'reply',
            causeMessageId: messageId,
            causeByJid: answer.byJid,
            causeClear: verdict.specific,
            causeCategory: verdict.category,
          }
        : { ...updated, fix: answer.text, fixMessageId: messageId, fixByJid: answer.byJid, fixClear: verdict.specific }
  }
  if (fields.length) await stops.store.saveStop(updated)
  if (fields.length && verdict.specific) await react(deps, updated, messageId, '✅')
  await askNext(deps, updated, {
    to: [{ jid: answer.byJid, name: answer.byName }],
    answered: asked,
    noted: fields.includes('cause') && verdict.specific,
  })
}

/** A reason posted some other way after Tierra Bot asked for it (a follow-up post, a reply to QC's stop post). */
async function recheck(deps: AgentDeps, stopId: string): Promise<void> {
  const found = await deps.productionStops?.store.getStop(stopId)
  if (!found || found.loggedAt) return
  const stop = await judgePending(deps, found)
  const by = stop.causeByJid ?? stop.stoppedByJid
  const name = by === stop.stoppedByJid ? stop.stoppedByName : by === stop.restartedByJid ? stop.restartedByName : null
  await askNext(deps, stop, { to: [{ jid: by, name }], answered: 'cause', noted: stop.causeClear === true })
}

type AskContext = {
  /** Who to tag. */
  to: Person[]
  /** What the last reply was taken to answer: asking it again, the question is the pointed one. */
  answered: Field
  /** The reply gave a specific reason: the fix question starts "Noted: <reason>." */
  noted: boolean
}

async function askNext(deps: AgentDeps, stop: ProductionStop, context: AskContext): Promise<void> {
  const stops = deps.productionStops
  if (!stops) return
  if (isComplete(stop)) {
    await sendLogged(deps, stop, null)
    return
  }
  const field = nextField(stop)
  if (!field) {
    if (stop.lastQuestion) await stops.store.saveStop({ ...stop, lastQuestion: null })
    return
  }
  const tags = await tagsFor(deps, stop.groupJid, context.to)
  const noted = field === 'fix' && context.noted ? `Noted: ${stop.cause}. ` : ''
  await sendInGroup(deps, stop, `${tags.text} ${noted}${askText(stop, field, field === context.answered)}`, tags.phones)
  await markAsked(deps, stop.id, field)
}

/** Records a question that went out; a restarted stop's question is asked again if nothing comes in 30 min. */
async function markAsked(deps: AgentDeps, stopId: string, field: Field, extra: Partial<ProductionStop> = {}): Promise<void> {
  const stops = deps.productionStops
  const latest = await stops?.store.getStop(stopId)
  if (!stops || !latest) return
  const askedAt = deps.now()
  await stops.store.saveStop({
    ...latest,
    ...extra,
    lastQuestion: field,
    askedAt,
    causeAsks: latest.causeAsks + (field === 'cause' ? 1 : 0),
    fixAsks: latest.fixAsks + (field === 'fix' ? 1 : 0),
  })
  if (latest.status === 'restarted') await queueNudge(deps, stopId, askedAt)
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

/** Whoever posted the stop and the restart. */
function stopPeople(stop: ProductionStop): Person[] {
  const people: Person[] = [{ jid: stop.stoppedByJid, name: stop.stoppedByName }]
  if (stop.restartedByJid) people.push({ jid: stop.restartedByJid, name: stop.restartedByName })
  return people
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

/** The question for a field; the pointed one after a vague answer or a reply that did not answer it. */
export function askText(stop: ProductionStop, field: Field, pointed: boolean): string {
  if (field === 'cause') {
    return pointed || (stop.cause && stop.causeClear === false)
      ? `What exactly caused the stop? For example: power failure, slicer belt damage, low gas pressure. ${REPLY_HINT}`
      : `What was the reason for stopping? ${REPLY_HINT}`
  }
  return pointed || (stop.fix && stop.fixClear === false)
    ? `What exactly was rectified? For example: a part replaced, a setting changed, a machine reset or cleaned. ${REPLY_HINT}`
    : `What was rectified? ${REPLY_HINT}`
}

function stoppedLine(stop: ProductionStop): { from: string; to: string; length: string } {
  const restartedAt = stop.restartedAt ?? stop.stoppedAt
  return {
    from: clockTime(stop.stoppedAt, restartedAt),
    to: clockTime(restartedAt, stop.stoppedAt),
    length: duration(stop.minutes ?? 0),
  }
}

/** "✅ Stop logged" with the time stopped, the reason and what was rectified. */
export function loggedText(stop: ProductionStop, tags: string | null): string {
  const { from, to, length } = stoppedLine(stop)
  const lines = [`${tags ? `${tags} ` : ''}✅ *Stop logged*: stopped ${from}, restarted ${to}, *${length}*.`]
  if (stop.cause === stop.fix) lines.push(`Reason and fix: ${stop.cause}.`)
  else lines.push(`Reason: ${stop.cause}.`, `Rectified: ${stop.fix}.`)
  return lines.join('\n')
}

/** The message on a restart: how long production was stopped and what is known, then the first thing missing. */
export function restartText(stop: ProductionStop, tags: string): { text: string; asks: Field | null; logged: boolean } {
  if (isComplete(stop)) return { text: loggedText(stop, tags), asks: null, logged: true }
  const { from, to, length } = stoppedLine(stop)
  const lines = [`${tags} Production stopped ${from}, restarted ${to}: *${length}*.`]
  const asks = nextField(stop)
  if (stop.cause) lines.push(stop.causeClear ? `Reason: ${stop.cause}.` : `Reason posted: ${stop.cause}.`)
  if (stop.fix) lines.push(stop.fixClear ? `Rectified: ${stop.fix}.` : `Fix posted: ${stop.fix}.`)
  if (asks) lines.push(askText(stop, asks, false))
  return { text: lines.join('\n'), asks, logged: false }
}

async function sendLogged(deps: AgentDeps, stop: ProductionStop, tags: { text: string; phones: string[] } | null): Promise<void> {
  const stops = deps.productionStops
  const latest = await stops?.store.getStop(stop.id)
  if (!stops || !latest || latest.loggedAt) return
  await sendInGroup(deps, stop, loggedText(stop, tags?.text ?? null), tags?.phones ?? [])
  await stops.store.saveStop({ ...((await stops.store.getStop(stop.id)) ?? latest), loggedAt: deps.now(), lastQuestion: null })
}

async function sendRestarted(deps: AgentDeps, stopId: string): Promise<void> {
  const stops = deps.productionStops
  const found = await stops?.store.getStop(stopId)
  if (!stops || !found || found.status !== 'restarted' || found.loggedAt) return
  const stop = await judgePending(deps, found)
  const tags = await tagsFor(deps, stop.groupJid, stopPeople(stop))
  if (isComplete(stop)) {
    await sendLogged(deps, stop, tags)
    return
  }
  const { text, asks } = restartText(stop, tags.text)
  await sendInGroup(deps, stop, text, tags.phones)
  if (asks) await markAsked(deps, stopId, asks)
  else await stops.store.saveStop({ ...((await stops.store.getStop(stopId)) ?? stop), lastQuestion: null })
  // read again: a reason may have come in while the message went out; it is checked and the next question follows
  const latest = await stops.store.getStop(stopId)
  if (asks === 'cause' && latest?.cause && latest.cause !== stop.cause && latest.causeMessageId) {
    await queueAnswered(deps, stopId, latest.causeMessageId)
  }
}

async function sendReminder(deps: AgentDeps, stopId: string): Promise<void> {
  const stops = deps.productionStops
  const found = await stops?.store.getStop(stopId)
  if (!stops || !found || found.status !== 'open' || found.remindedAt) return
  const now = deps.now()
  // a webhook that came in late queued this early
  if (now.getTime() - found.stoppedAt.getTime() < REMIND_AFTER_MS - 60_000) return
  const stop = await judgePending(deps, found)
  const tags = await tagsFor(deps, stop.groupJid, [{ jid: stop.stoppedByJid, name: stop.stoppedByName }])
  const minutes = (now.getTime() - stop.stoppedAt.getTime()) / 60_000
  const lines = [
    `${tags.text} Production stopped at ${clockTime(stop.stoppedAt, now)} and no restart has been posted for ${duration(minutes)}. Has it restarted? Post "Production restarted" when it does.`,
  ]
  const asks = nextField(stop) === 'cause'
  if (asks && stop.cause) lines.push(`Reason posted: ${stop.cause}.`)
  if (asks) lines.push(askText(stop, 'cause', false))
  await sendInGroup(deps, stop, lines.join('\n'), tags.phones)
  if (asks) await markAsked(deps, stopId, 'cause', { remindedAt: now })
  else await stops.store.saveStop({ ...((await stops.store.getStop(stopId)) ?? stop), remindedAt: now })
}

/** A question about a restarted stop with no answer 30 min on: asked again, while it is still the open question. */
async function sendNudge(deps: AgentDeps, stopId: string, askedAt: string): Promise<void> {
  const stop = await deps.productionStops?.store.getStop(stopId)
  if (!stop || stop.status !== 'restarted' || stop.loggedAt || !stop.lastQuestion) return
  if (stop.askedAt?.toISOString() !== askedAt || nextField(stop) !== stop.lastQuestion) return
  const field = stop.lastQuestion
  const tags = await tagsFor(deps, stop.groupJid, stopPeople(stop))
  const { from, length } = stoppedLine(stop)
  await sendInGroup(deps, stop, `${tags.text} No reply yet about the stop at ${from} (${length}). ${askText(stop, field, false)}`, tags.phones)
  await markAsked(deps, stopId, field)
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
    const messageId = String(payload.messageId ?? '')
    // jobs queued before the reply check had no text: the answer was saved already and only needs checking
    if (typeof payload.text === 'string' && payload.text) {
      const byName = typeof payload.byName === 'string' ? payload.byName : null
      await recordAnswer(deps, stopId, messageId, { text: payload.text, byJid: String(payload.byJid ?? ''), byName })
    } else {
      await recheck(deps, stopId)
    }
    return true
  }
  if (kind === JOB_STOP_NUDGE) {
    await sendNudge(deps, stopId, String(payload.askedAt ?? ''))
    return true
  }
  return false
}
