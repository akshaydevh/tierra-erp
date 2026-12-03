import { createHash } from 'node:crypto'
import type { AgentDeps } from '../agent/deps'
import { knownGroup } from '../agent/groups'
import { istToday } from '../agent/refs'
import { ensureTierraPrefix } from '../agent/send'
import { hasProcess } from '../domain/group-processes'
import { briefFigures, briefKey, dayReportText, isPeelingDone } from '../peeling/brief'
import { isNotImported } from '../queries/meta'
import { lastWeighedAt, peelingDay, peelingReader } from '../queries/peeling'
import { isBotEcho } from '../whatsapp/brand'
import { deliveryAddress, isGroupJid, type IncomingMessage } from '../whatsapp/parse'
import { peelingBriefGroups } from './peeling-brief'

// The daily peeling report (JP, 2026-12-03): 15 minutes after the weighing PC is switched off for the day, the day's
// figures go to every group that takes the peeling brief. The factory reader checks the PC every 2 minutes and says
// "off since …" once it stops answering (tools/peeling-reader). The report is for the day of the last weighment, and
// only when that was not long before the PC went off, so a PC switched on and off again next morning, before any
// weighing, does not post yesterday again. Each day's figures post once: if the PC comes back on and more is weighed,
// the next time it goes off the groups get the report again, marked updated.
//
// It also goes when someone in a peeling-brief group says the day's peeling is done ("Peeling completed", JP
// 2026-12-03), whether or not they name the bot: 3 minutes later, so the scale's last weighments are in (the reader sends
// every 2 minutes). Figures already reported are not posted again, so the report 15 minutes after the PC goes off
// follows only if more was weighed in between.

export const JOB_PEELING_REPORT = 'peeling.report'
export const JOB_PEELING_REPORT_SEND = 'peeling.report.send'
/** "Peeling completed" in a peeling-brief group: read the day and queue the report. */
export const JOB_PEELING_DONE = 'peeling.report.done'
export const PEELING_REPORT_PURPOSE = 'peeling_report'

/** How long the PC stays off before the report goes. */
export const REPORT_AFTER_OFF_MS = 15 * 60_000
/** Past this after the PC went off, the report is not sent at all (the worker was down): too late to be news. */
const REPORT_UNTIL_MS = 12 * 60 * 60_000
/** The last weighment must be at most this long before the PC went off (or peeling was said done), or that day has ended. */
const LAST_WEIGHED_WITHIN_MS = 12 * 60 * 60_000
/** How long after "Peeling completed" the day is read: the reader sends the scale's new rows every 2 minutes. */
export const DONE_WAIT_MS = 3 * 60_000

/** A day to report: its figures key, and what set it off (the PC going off, or someone saying peeling is done) and when. */
type ReportState = { date: string; key: string; reason: 'pc_off' | 'done'; at: string }

const stateId = (key: string) => createHash('sha1').update(key).digest('hex').slice(0, 16)

/** The day to report, once the PC has been off long enough; null otherwise. */
async function dueReport(deps: AgentDeps): Promise<ReportState | null> {
  const now = deps.now().getTime()
  let reader: Awaited<ReturnType<typeof peelingReader>>
  let last: string | null
  try {
    reader = await peelingReader(deps.sapSql)
    if (!reader || reader.pcState !== 'off' || !reader.pcSince) return null
    last = await lastWeighedAt(deps.sapSql)
  } catch (error) {
    // no peeling tables yet (a fresh database): nothing to report
    if (isNotImported(error)) return null
    throw error
  }
  const offAt = new Date(reader.pcSince).getTime()
  if (now < offAt + REPORT_AFTER_OFF_MS || now > offAt + REPORT_UNTIL_MS) return null
  return reportedDay(deps, last, new Date(offAt), 'pc_off')
}

/** The day of the last weighment, if that was not long before `at`; null when there is nothing to report. */
async function reportedDay(deps: AgentDeps, last: string | null, at: Date, reason: ReportState['reason']): Promise<ReportState | null> {
  if (!last || at.getTime() - new Date(last).getTime() > LAST_WEIGHED_WITHIN_MS) return null
  const date = istToday(new Date(last))
  const day = await peelingDay(deps.sapSql, date)
  if (!day.date || day.count === 0) return null
  return { date, key: briefKey(briefFigures({ ...day, date: day.date })), reason, at: at.toISOString() }
}

/**
 * Called for every webhook message before the audience check: "Peeling completed" in a peeling-brief group queues the
 * day's report for 3 minutes later. Never throws into the webhook.
 */
export async function notePeelingDone(deps: AgentDeps, message: IncomingMessage): Promise<void> {
  if (!isGroupJid(message.remoteJid) || message.control || message.reaction) return
  if (!isPeelingDone(message.text) || isBotEcho(message.text)) return
  // the bot's own number: in personal mode it is a person's phone, and what they type counts
  if (message.fromMe && deps.botMode !== 'personal') return
  try {
    const group = await knownGroup(deps, message.remoteJid)
    if (!hasProcess(group, 'peeling_brief')) return
    const at = deps.now()
    await deps.enqueue({
      kind: JOB_PEELING_DONE,
      payload: { jid: message.remoteJid, messageId: message.id, at: at.toISOString() },
      runAfter: new Date(at.getTime() + DONE_WAIT_MS),
      idempotencyKey: `peeling-done:${message.id}`,
      maxAttempts: 3,
    })
  } catch (error) {
    console.error('Could not note a peeling-completed message', error)
  }
}

/** Peeling was said done: the day's report to every peeling-brief group, or a line to the group when nothing was weighed. */
async function reportOnDone(deps: AgentDeps, jid: string, at: Date): Promise<void> {
  let last: string | null
  try {
    last = await lastWeighedAt(deps.sapSql)
  } catch (error) {
    if (!isNotImported(error)) throw error
    last = null
  }
  const state = await reportedDay(deps, last, at, 'done')
  if (state) return queuePeelingReportSends(deps, state)
  await deps.evolution.sendText(
    deliveryAddress(jid),
    ensureTierraPrefix('Nothing has been weighed at the peeling scale today, so there is no peeling report to send.'),
  )
}

/** One worker tick: queues the day's report once the PC has been off 15 minutes (once per state of the figures). */
export async function peelingReportTick(deps: AgentDeps): Promise<boolean> {
  const state = await dueReport(deps)
  if (!state) return false
  return deps.enqueue({
    kind: JOB_PEELING_REPORT,
    payload: state,
    idempotencyKey: `peeling-report:${state.date}:${stateId(state.key)}`,
    maxAttempts: 1,
  })
}

/** The report's job: one send per group that takes the peeling brief. */
export async function queuePeelingReportSends(deps: AgentDeps, state: ReportState): Promise<void> {
  const groups = await peelingBriefGroups(deps)
  if (!groups.length) {
    console.log(`peeling report ${state.date}: no WhatsApp group takes the peeling brief`)
    return
  }
  for (const group of groups) {
    await deps.enqueue({
      kind: JOB_PEELING_REPORT_SEND,
      payload: { ...state, jid: group.jid },
      idempotencyKey: `peeling-report:${state.date}:${stateId(state.key)}:${group.jid}`,
      maxAttempts: 3,
    })
  }
}

/** Posts the day's report in one group, with the figures as they stand now. */
export async function sendPeelingReport(deps: AgentDeps, state: ReportState & { jid: string }): Promise<void> {
  const day = await peelingDay(deps.sapSql, state.date)
  if (!day.date || day.count === 0) return
  const dated = { ...day, date: day.date }
  const key = briefKey(briefFigures(dated))
  // the group already has a report for this day: this one follows more weighing, so it says it is updated
  const last = await deps.store.latestSentMessage(state.jid, PEELING_REPORT_PURPOSE)
  if (last?.subjectId === key) return
  const updated = Boolean(last?.subjectId?.startsWith(`${state.date}|`))
  const body = ensureTierraPrefix(dayReportText(dated, updated))
  const sent = await deps.evolution.sendText(deliveryAddress(state.jid), body)
  if (!sent.messageId) return
  await deps.store.claimMessage({
    evolutionMessageId: sent.messageId,
    remoteJid: state.jid,
    fromMe: true,
    hasPdf: false,
    body,
    kind: 'text',
    purpose: PEELING_REPORT_PURPOSE,
    subjectType: PEELING_REPORT_PURPOSE,
    // the day's figures key: the next report that day knows it is an update, and the same figures are not posted twice
    subjectId: key,
    status: 'sent',
  })
}

function reportState(payload: Record<string, unknown>): ReportState {
  return {
    date: String(payload.date ?? ''),
    key: String(payload.key ?? ''),
    reason: payload.reason === 'done' ? 'done' : 'pc_off',
    // the first jobs (2026-12-03) carried the PC's off time as offAt
    at: String(payload.at ?? payload.offAt ?? ''),
  }
}

/** Runs a peeling-report job; false when the kind is not one of them. */
export async function runPeelingReportJob(deps: AgentDeps, kind: string, payload: Record<string, unknown>): Promise<boolean> {
  if (kind === JOB_PEELING_REPORT) await queuePeelingReportSends(deps, reportState(payload))
  else if (kind === JOB_PEELING_REPORT_SEND) await sendPeelingReport(deps, { ...reportState(payload), jid: String(payload.jid ?? '') })
  else if (kind === JOB_PEELING_DONE) await reportOnDone(deps, String(payload.jid ?? ''), new Date(String(payload.at ?? '')))
  else return false
  return true
}
