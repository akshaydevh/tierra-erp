import type { AgentDeps } from '../agent/deps'
import { knownGroup } from '../agent/groups'
import { istToday } from '../agent/refs'
import { ensureTierraPrefix } from '../agent/send'
import { hasProcess } from '../domain/group-processes'
import { remindersPaused } from '../domain/reminders'
import { messageTime } from '../thickness/workflow'
import { isBotEcho } from '../whatsapp/brand'
import { learnParticipants, lidKey } from '../whatsapp/identity'
import { deliveryAddress, isGroupJid, type IncomingMessage } from '../whatsapp/parse'
import { phoneDigits } from '../whatsapp/qr'
import { judgeReply, ruleJudgement, type Field, type Judgement, type ReplyChecker, type ReplyKind } from './reply-check'
import {
  followUpCause,
  followUpFix,
  isPowerFailure,
  isStopKind,
  plain,
  readProductionPost,
  sameMachine,
  type IncidentKind,
  type IncidentPost,
  type ProductionPost,
  type RestartPost,
  type StopPost,
} from './rules'
import type { ProductionStop, ProductionStopStore } from './store'

// Production incident log (agreed with JP 2026-12-03, widened 2026-12-04; Settings → WhatsApp groups → "Production
// incidents"). In a group with the production_stops process:
// - Stops. QC's "Production stopped (due to …)" opens a stop of the line, "P2 stopped" one of a packing machine;
//   "Production restarted" / "P2 restarted" closes it, and a bare "Restarted" closes the latest open stop.
//   A stop is logged only with three things: the time stopped (stop post to restart post), a specific reason for
//   stopping and what was specifically rectified. On the restart Tierra AI replies in the same group, tagging whoever
//   posted the stop and the restart, with the time stopped and the first thing missing: the reason, then what was
//   rectified. Once all three are in it posts "✅ Stop logged". A stop with no restart 60 min later gets one question.
// - Other incidents (rules.ts): packing defects (air leak, weight, sealing, print), machine faults, late starts,
//   metal detected, poor chips (clusters, ripened, oily, overcooked) and product lost (pouches dumped, chips held in
//   bulk bags). 15 min after the post, if the reason or what was done is still missing, Tierra AI asks the poster in
//   the group; when both are in after it asked, it posts "✅ Logged". Given unprompted, the incident is logged quietly.
//   The same kind of incident on the same machine posted again within 2 h is the same incident.
// - Power cuts: kept with the time stopped, and no question is asked. A stop is closed with one line,
//   "⚡ Power failure logged"; another incident caused by a power cut is logged quietly.
// - Each reason and fix is checked (reply-check.ts: TypeSafe, or the rules without it): "issue", "done", "rectified"
//   or "corrective action initiated" is vague and is asked about again. Answers are replies to Tierra AI's messages,
//   or a "Due to …" / "Rectified …" post by the same person soon after. A question with no answer is asked again
//   30 min later; each is asked at most 3 times.
// - Every incident is kept in production_stops.

export const PRODUCTION_STOP_PURPOSE = 'production_stop'
export const JOB_STOP_RESTARTED = 'production_stop.restarted'
export const JOB_STOP_REMIND = 'production_stop.remind'
export const JOB_STOP_ANSWERED = 'production_stop.answered'
export const JOB_STOP_NUDGE = 'production_stop.nudge'
export const JOB_INCIDENT_CHECK = 'production_stop.check'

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
/** Tierra AI asks about the reason, and about the fix, at most this many times each. */
export const MAX_ASKS = 3
/** An incident with no restart is asked about this long after it was posted, if something is still missing. */
export const INCIDENT_ASK_AFTER_MS = 15 * 60_000
/** The same kind of incident on the same machine posted again this soon is the same incident ("Clusters are getting continuously"). */
export const SAME_INCIDENT_MS = 2 * 60 * 60_000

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
 * group with the production_stops process. True when the message answers one of Tierra AI's stop questions: it is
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
        // a reply to QC's own incident post that is not a post of its own gives its reason, or what was done
        const quoted = await stops.stopByMessage(message.quotedId)
        const fix = followUpFix(text)
        if (quoted && !quoted.loggedAt && fix && takesFix(quoted) && fixMissing(quoted)) {
          await setFix(deps, stops, quoted, answerText(text), message.id, senderJid)
          return false
        }
        if (quoted && !quoted.loggedAt && !fix && causeMissing(quoted)) {
          await setCause(deps, stops, quoted, answerText(text), message.id, senderJid, 'follow_up')
          return false
        }
      }
    }
    const fix = post ? null : followUpFix(text)
    const cause = post || fix ? null : followUpCause(text)
    if (!post && !cause && !fix) return false
    const group = await knownGroup(deps, message.remoteJid)
    if (!hasProcess(group, 'production_stops')) return false
    const at = messageTime(message.raw) ?? deps.now()
    if (post?.kind === 'stop') await noteStop(deps, stops, message, senderJid, at, post)
    else if (post?.kind === 'restart') await noteRestart(deps, stops, message, senderJid, at, post)
    else if (post?.kind === 'incident') await noteIncident(deps, stops, message, senderJid, at, post)
    else if (post?.kind === 'completed') await noteCompleted(stops, message.remoteJid, at)
    else if (cause) await noteFollowUp(deps, stops, message, at, 'cause', cause)
    else if (fix) await noteFollowUp(deps, stops, message, at, 'fix', answerText(fix))
    return false
  } catch (error) {
    console.error('Could not note a production stop post', error)
    return false
  }
}

/** A new incident from its post: open for a stop, reported for the rest. */
function newIncident(
  message: IncomingMessage,
  senderJid: string,
  at: Date,
  fields: Pick<ProductionStop, 'kind' | 'machine' | 'status' | 'cause'> & Partial<ProductionStop>,
): ProductionStop {
  const { cause } = fields
  return {
    id: `${isStopKind(fields.kind) ? 'ps' : 'pi'}-${message.id}`,
    groupJid: message.remoteJid,
    istDate: istToday(at),
    stoppedAt: at,
    stopMessageId: message.id,
    stopText: plain(message.text).slice(0, MAX_ANSWER),
    stoppedByJid: senderJid,
    stoppedByName: pushName(message.raw),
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
    ...fields,
  }
}

async function noteStop(
  deps: AgentDeps,
  stops: ProductionStopStore,
  message: IncomingMessage,
  senderJid: string,
  at: Date,
  post: StopPost,
): Promise<void> {
  const { cause, machine, stopKind: kind } = post
  const latest = await stops.latestStop(message.remoteJid, kind, machine)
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
  const stop = newIncident(message, senderJid, at, { kind, machine, status: 'open', cause })
  if (!(await stops.createStop(stop))) return
  await deps.enqueue({
    kind: JOB_STOP_REMIND,
    payload: { stopId: stop.id },
    runAfter: new Date(Math.max(deps.now().getTime(), at.getTime() + REMIND_AFTER_MS)),
    idempotencyKey: `production-stop-remind:${stop.id}`,
    maxAttempts: 3,
  })
}

/**
 * The open stop a restart closes: "Production restarted" the line's, "P2 restarted" P2's, a bare "Restarted" the
 * latest one posted. `asked` is the stop when the restart was a reply to Tierra AI's question about it.
 */
async function stopRestarted(stops: ProductionStopStore, groupJid: string, at: Date, post: RestartPost, asked?: ProductionStop): Promise<ProductionStop | null> {
  const open = (await stops.recentStops(groupJid, new Date(at.getTime() - STALE_MS))).filter(
    (stop) => stop.status === 'open' && isStopKind(stop.kind) && stop.stoppedAt.getTime() <= at.getTime(),
  )
  if (asked) return open.find((stop) => stop.id === asked.id) ?? null
  if (post.scope === 'production') return open.find((stop) => stop.kind === 'production_stop') ?? null
  if (post.scope === 'machine') {
    return open.find((stop) => stop.kind === 'machine_stop' && (!post.machine || !stop.machine || sameMachine(stop.machine, post.machine))) ?? null
  }
  return open[0] ?? null
}

async function noteRestart(
  deps: AgentDeps,
  stops: ProductionStopStore,
  message: IncomingMessage,
  senderJid: string,
  at: Date,
  post: RestartPost,
  asked?: ProductionStop,
): Promise<void> {
  const latest = await stopRestarted(stops, message.remoteJid, at, post, asked)
  if (!latest) {
    // the line's last stop is older than 12 h: it is left as stale, and this restart is not paired with it
    const old = post.scope === 'machine' ? null : await stops.latestStop(message.remoteJid)
    if (old?.status === 'open' && at.getTime() - old.stoppedAt.getTime() > STALE_MS) await stops.saveStop({ ...old, status: 'stale', closedAt: at })
    return
  }
  const age = at.getTime() - latest.stoppedAt.getTime()
  const { fix } = post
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

/** "Production completed" during a stop: the line's stop and any packing machine stop end there. */
async function noteCompleted(stops: ProductionStopStore, groupJid: string, at: Date): Promise<void> {
  const latest = await stops.latestStop(groupJid)
  if (latest?.status === 'open' && at.getTime() >= latest.stoppedAt.getTime()) {
    await stops.saveStop({ ...latest, status: 'completed', closedAt: at })
  }
  const machines = (await stops.recentStops(groupJid, new Date(at.getTime() - STALE_MS))).filter(
    (stop) => stop.kind === 'machine_stop' && stop.status === 'open' && stop.stoppedAt.getTime() <= at.getTime(),
  )
  for (const stop of machines) await stops.saveStop({ ...stop, status: 'completed', closedAt: at })
}

/**
 * An incident with no restart. The same kind on the same machine posted again within 2 h is the same incident, and
 * only what the new post adds counts. A power cut is logged at once; anything else is checked 15 min after the post.
 */
async function noteIncident(
  deps: AgentDeps,
  stops: ProductionStopStore,
  message: IncomingMessage,
  senderJid: string,
  at: Date,
  post: IncidentPost,
): Promise<void> {
  const since = new Date(at.getTime() - SAME_INCIDENT_MS)
  const same = (await stops.recentStops(message.remoteJid, since)).find(
    (stop) => stop.kind === post.type && stop.machine === post.machine && stop.stoppedAt.getTime() >= since.getTime() && stop.stoppedAt.getTime() <= at.getTime(),
  )
  if (same) {
    if (same.stopMessageId === message.id || same.loggedAt) return
    if (post.cause && causeMissing(same)) await setCause(deps, stops, same, post.cause, message.id, senderJid, 'follow_up')
    const latest = (await stops.getStop(same.id)) ?? same
    if (post.fix && fixMissing(latest)) await setFix(deps, stops, latest, post.fix, message.id, senderJid)
    return
  }
  const power = isPowerFailure(post.cause)
  const incident = newIncident(message, senderJid, at, {
    kind: post.type,
    machine: post.machine,
    status: 'reported',
    cause: post.cause,
    fix: post.fix,
    fixMessageId: post.fix ? message.id : null,
    fixByJid: post.fix ? senderJid : null,
    ...(power ? { causeClear: true, causeCategory: 'power' as const, loggedAt: at } : {}),
  })
  if (!(await stops.createStop(incident)) || power) return
  await deps.enqueue({
    kind: JOB_INCIDENT_CHECK,
    payload: { stopId: incident.id },
    runAfter: new Date(Math.max(deps.now().getTime(), at.getTime() + INCIDENT_ASK_AFTER_MS)),
    idempotencyKey: `production-incident-check:${incident.id}`,
    maxAttempts: 3,
  })
}

/** No reason yet, or only a vague one ("issue"): a later post can still give it. */
function causeMissing(stop: ProductionStop): boolean {
  if (!stop.cause) return true
  return stop.causeClear === false || (stop.causeClear === null && !ruleJudgement('cause', stop.cause).specific)
}

/** No fix yet, or only a vague one ("rectified", "corrective action initiated"): a later post can still give it. */
function fixMissing(stop: ProductionStop): boolean {
  if (!stop.fix) return true
  return stop.fixClear === false || (stop.fixClear === null && !ruleJudgement('fix', stop.fix).specific)
}

/** What was done is asked after the restart, or about an incident with no restart. */
const takesFix = (stop: ProductionStop) => stop.status === 'restarted' || stop.status === 'reported'
/** A question about it is asked again 30 min later if nothing comes in. */
const asksAgain = (stop: ProductionStop) => stop.status === 'restarted' || stop.status === 'reported'

/**
 * "Due to power failure" or "Rectified, changed the jaw heater" from whoever posted the incident (or the restart),
 * soon after it or after Tierra AI asked, while that is still missing: the latest such incident of theirs.
 */
async function noteFollowUp(deps: AgentDeps, stops: ProductionStopStore, message: IncomingMessage, at: Date, field: Field, text: string): Promise<void> {
  const recent = await stops.recentStops(message.remoteJid, new Date(at.getTime() - FOLLOW_UP_MS))
  const target = recent.find((stop) => {
    if (stop.loggedAt || stop.stoppedAt.getTime() > at.getTime()) return false
    if (!sameSender(stop.stoppedByJid, message) && !sameSender(stop.restartedByJid, message)) return false
    const since = Math.max(stop.stoppedAt.getTime(), stop.restartedAt?.getTime() ?? 0, stop.askedAt?.getTime() ?? 0)
    if (at.getTime() - since > FOLLOW_UP_MS) return false
    if (field === 'fix') return takesFix(stop) && fixMissing(stop)
    return (stop.status === 'open' || takesFix(stop)) && causeMissing(stop)
  })
  if (!target) return
  const byJid = senderOf(message) as string
  if (field === 'fix') await setFix(deps, stops, target, text, message.id, byJid)
  else await setCause(deps, stops, target, text, message.id, byJid, 'follow_up')
}

async function setFix(deps: AgentDeps, stops: ProductionStopStore, stop: ProductionStop, fix: string, messageId: string, byJid: string): Promise<void> {
  if (!fix) return
  await stops.saveStop({ ...stop, fix, fixMessageId: messageId, fixByJid: byJid, fixClear: null })
  // Tierra AI already asked what was done: check it and ask what is still missing
  if (stop.lastQuestion === 'fix') await queueAnswered(deps, stop.id, messageId)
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
  // Tierra AI already asked why it stopped: check the reason and ask what is still missing
  if (stop.lastQuestion === 'cause') await queueAnswered(deps, stop.id, messageId)
}

/**
 * A reply to one of Tierra AI's stop messages. It is checked in a job (TypeSafe can take seconds); true when the
 * webhook should stop here, false for a question to Tierra AI in a group where the agent answers.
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
    await noteRestart(deps, stops, message, senderJid, messageTime(message.raw) ?? deps.now(), post, stop)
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

/**
 * All in: for a stop, the time stopped (it restarted), a specific reason and a specific fix; for another incident,
 * the reason and what was done. A power cut needs nothing more.
 */
export function isComplete(stop: ProductionStop): boolean {
  if (stop.status !== 'restarted' && stop.status !== 'reported') return false
  if (isPowerFailure(stop.cause)) return true
  return Boolean(stop.cause && stop.causeClear && stop.fix && stop.fixClear)
}

/**
 * What Tierra AI asks next: the reason (for a stop also while it is still stopped), then what was rectified (after
 * the restart, or about an incident with no restart). Null when nothing is missing, it has asked enough times, or
 * it was a power cut. Unchecked answers count as given.
 */
export function nextField(stop: ProductionStop): Field | null {
  if (isPowerFailure(stop.cause)) return null
  if (stop.status === 'reported') {
    if (needs(stop.cause, stop.causeClear) && stop.causeAsks < MAX_ASKS) return 'cause'
    if (needs(stop.fix, stop.fixClear) && stop.fixAsks < MAX_ASKS) return 'fix'
    return null
  }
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

/** A reply to Tierra AI: checked, recorded where it gives something missing, then the next question or the log. */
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
    if (latest.lastQuestion && asksAgain(latest)) {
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

/** A reason or fix posted some other way after Tierra AI asked for it (a follow-up post, a reply to QC's post). */
async function recheck(deps: AgentDeps, stopId: string): Promise<void> {
  const found = await deps.productionStops?.store.getStop(stopId)
  if (!found || found.loggedAt) return
  const answered: Field = found.lastQuestion ?? 'cause'
  const stop = await judgePending(deps, found)
  const by = (answered === 'fix' ? stop.fixByJid : stop.causeByJid) ?? stop.stoppedByJid
  const name = by === stop.stoppedByJid ? stop.stoppedByName : by === stop.restartedByJid ? stop.restartedByName : null
  await askNext(deps, stop, { to: [{ jid: by, name }], answered, noted: answered === 'cause' && stop.causeClear === true })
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
  if (!stops || (await remindersPaused(deps.store))) return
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
  if (asksAgain(latest)) await queueNudge(deps, stopId, askedAt)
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

/** What stopped: "Production", "P2", "P1 and P2", "Packing". */
function subject(stop: ProductionStop): string {
  if (stop.kind === 'production_stop') return 'Production'
  return stop.machine ? stop.machine.replace(/\+/g, ' and ') : 'Packing'
}

/** QC's incident post as Tierra AI quotes it: "Airleak observed in P2". */
function quoted(stop: ProductionStop): string {
  const text = stop.stopText.length > 70 ? `${stop.stopText.slice(0, 69).trimEnd()}…` : stop.stopText
  return `"${text}"`
}

/** The question for a field; the pointed one after a vague answer or a reply that did not answer it. */
export function askText(stop: ProductionStop, field: Field, pointed: boolean): string {
  if (!isStopKind(stop.kind)) {
    if (field === 'cause') {
      return pointed || (stop.cause && stop.causeClear === false)
        ? `What exactly caused it? For example: a worn jaw, a wrong machine setting, low gas pressure, ripened banana in the infeed. ${REPLY_HINT}`
        : `What caused it? ${REPLY_HINT}`
    }
    return pointed || (stop.fix && stop.fixClear === false)
      ? `What exactly was done? For example: a part replaced, a setting changed, the pouches repacked, staff put on sorting. ${REPLY_HINT}`
      : `What was done about it? ${REPLY_HINT}`
  }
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

/** Whether the stop closes with the one power failure line and no tags. */
const powerStop = (stop: ProductionStop) => isStopKind(stop.kind) && isPowerFailure(stop.cause)

/**
 * "✅ Stop logged" with the time stopped, the reason and what was rectified; "⚡ Power failure logged" with the time
 * stopped; "✅ Logged" for an incident with no restart, with its reason and what was done.
 */
export function loggedText(stop: ProductionStop, tags: string | null): string {
  const tagged = tags ? `${tags} ` : ''
  if (!isStopKind(stop.kind)) {
    const lines = [`${tagged}✅ *Logged*: ${quoted(stop)} at ${clockTime(stop.stoppedAt)}.`, `Reason: ${stop.cause}.`]
    if (!isPowerFailure(stop.cause)) lines.push(`Done: ${stop.fix}.`)
    return lines.join('\n')
  }
  const { from, to, length } = stoppedLine(stop)
  if (powerStop(stop)) {
    return `⚡ *Power failure logged*: ${stop.kind === 'production_stop' ? 'production' : subject(stop)} stopped ${from}, restarted ${to}, *${length}*.`
  }
  const what = stop.kind === 'production_stop' ? '' : `${subject(stop)} `
  const lines = [`${tagged}✅ *Stop logged*: ${what}stopped ${from}, restarted ${to}, *${length}*.`]
  if (stop.cause === stop.fix) lines.push(`Reason and fix: ${stop.cause}.`)
  else lines.push(`Reason: ${stop.cause}.`, `Rectified: ${stop.fix}.`)
  return lines.join('\n')
}

/** The message on a restart: how long production (or the machine) was stopped and what is known, then the first thing missing. */
export function restartText(stop: ProductionStop, tags: string): { text: string; asks: Field | null; logged: boolean } {
  if (isComplete(stop)) return { text: loggedText(stop, tags), asks: null, logged: true }
  const { from, to, length } = stoppedLine(stop)
  const lines = [`${tags} ${subject(stop)} stopped ${from}, restarted ${to}: *${length}*.`]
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
  // a power cut is announced in one line, tagging nobody
  await sendInGroup(deps, stop, loggedText(stop, powerStop(stop) ? null : (tags?.text ?? null)), powerStop(stop) ? [] : (tags?.phones ?? []))
  await stops.store.saveStop({ ...markPower((await stops.store.getStop(stop.id)) ?? latest), loggedAt: deps.now(), lastQuestion: null })
}

/** A power cut's reason counts as specific, whatever the check made of it. */
function markPower(stop: ProductionStop): ProductionStop {
  return isPowerFailure(stop.cause) ? { ...stop, causeClear: true, causeCategory: 'power' } : stop
}

async function sendRestarted(deps: AgentDeps, stopId: string): Promise<void> {
  const stops = deps.productionStops
  const found = await stops?.store.getStop(stopId)
  if (!stops || !found || found.status !== 'restarted' || found.loggedAt) return
  // reminders paused in Settings: no restart reply or question (the restart is recorded all the same)
  if (await remindersPaused(deps.store)) return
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
  if (await remindersPaused(deps.store)) return
  const now = deps.now()
  // a webhook that came in late queued this early
  if (now.getTime() - found.stoppedAt.getTime() < REMIND_AFTER_MS - 60_000) return
  // no question about a power cut
  if (isPowerFailure(found.cause)) {
    await stops.store.saveStop({ ...found, remindedAt: now })
    return
  }
  const stop = await judgePending(deps, found)
  const tags = await tagsFor(deps, stop.groupJid, [{ jid: stop.stoppedByJid, name: stop.stoppedByName }])
  const minutes = (now.getTime() - stop.stoppedAt.getTime()) / 60_000
  const lines = [
    `${tags.text} ${subject(stop)} stopped at ${clockTime(stop.stoppedAt, now)} and no restart has been posted for ${duration(minutes)}. Has it restarted? Post "${subject(stop)} restarted" when it does.`,
  ]
  const asks = nextField(stop) === 'cause'
  if (asks && stop.cause) lines.push(`Reason posted: ${stop.cause}.`)
  if (asks) lines.push(askText(stop, 'cause', false))
  await sendInGroup(deps, stop, lines.join('\n'), tags.phones)
  if (asks) await markAsked(deps, stopId, 'cause', { remindedAt: now })
  else await stops.store.saveStop({ ...((await stops.store.getStop(stopId)) ?? stop), remindedAt: now })
}

/** A question about a restarted stop or another incident with no answer 30 min on: asked again, while it is still the open question. */
async function sendNudge(deps: AgentDeps, stopId: string, askedAt: string): Promise<void> {
  const stop = await deps.productionStops?.store.getStop(stopId)
  if (!stop || !asksAgain(stop) || stop.loggedAt || !stop.lastQuestion) return
  if (stop.askedAt?.toISOString() !== askedAt || nextField(stop) !== stop.lastQuestion) return
  if (await remindersPaused(deps.store)) return
  const field = stop.lastQuestion
  const tags = await tagsFor(deps, stop.groupJid, stopPeople(stop))
  let about: string
  if (isStopKind(stop.kind)) {
    const { from, length } = stoppedLine(stop)
    about = `the ${stop.kind === 'production_stop' ? '' : `${subject(stop)} `}stop at ${from} (${length})`
  } else {
    about = `${quoted(stop)} at ${clockTime(stop.stoppedAt, deps.now())}`
  }
  await sendInGroup(deps, stop, `${tags.text} No reply yet about ${about}. ${askText(stop, field, false)}`, tags.phones)
  await markAsked(deps, stopId, field)
}

/**
 * 15 min after an incident with no restart: if the reason or what was done is still missing (or vague), Tierra AI
 * asks whoever posted it. Both in, unprompted: it is logged without a message.
 */
async function sendIncidentCheck(deps: AgentDeps, stopId: string): Promise<void> {
  const stops = deps.productionStops
  const found = await stops?.store.getStop(stopId)
  if (!stops || !found || found.status !== 'reported' || found.loggedAt || found.lastQuestion) return
  if (await remindersPaused(deps.store)) return
  const now = deps.now()
  // a webhook that came in late queued this early
  if (now.getTime() - found.stoppedAt.getTime() < INCIDENT_ASK_AFTER_MS - 60_000) return
  const stop = await judgePending(deps, found)
  if (isComplete(stop)) {
    await stops.store.saveStop({ ...markPower((await stops.store.getStop(stopId)) ?? stop), loggedAt: now })
    return
  }
  const field = nextField(stop)
  if (!field) return
  const tags = await tagsFor(deps, stop.groupJid, [{ jid: stop.stoppedByJid, name: stop.stoppedByName }])
  const known = field === 'fix' && stop.cause ? ` Reason: ${stop.cause}.` : ''
  await sendInGroup(deps, stop, `${tags.text} About ${quoted(stop)} at ${clockTime(stop.stoppedAt, now)}.${known}\n${askText(stop, field, false)}`, tags.phones)
  await markAsked(deps, stopId, field)
}

/** Runs a production incident job; false when the kind is not one of them. */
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
  if (kind === JOB_INCIDENT_CHECK) {
    await sendIncidentCheck(deps, stopId)
    return true
  }
  return false
}
