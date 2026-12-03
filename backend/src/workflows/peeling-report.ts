import { createHash } from 'node:crypto'
import type { AgentDeps } from '../agent/deps'
import { istToday } from '../agent/refs'
import { ensureTierraPrefix } from '../agent/send'
import { briefFigures, briefKey, dayReportText } from '../peeling/brief'
import { isNotImported } from '../queries/meta'
import { lastWeighedAt, peelingDay, peelingReader } from '../queries/peeling'
import { deliveryAddress } from '../whatsapp/parse'
import { peelingBriefGroups } from './peeling-brief'

// The daily peeling report (JP, 2026-12-03): 15 minutes after the weighing PC is switched off for the day, the day's
// figures go to every group that takes the peeling brief. The factory reader checks the PC every 2 minutes and says
// "off since …" once it stops answering (tools/peeling-reader). The report is for the day of the last weighment, and
// only when that was not long before the PC went off, so a PC switched on and off again next morning, before any
// weighing, does not post yesterday again. Each day's figures post once: if the PC comes back on and more is weighed,
// the next time it goes off the groups get the report again, marked updated.

export const JOB_PEELING_REPORT = 'peeling.report'
export const JOB_PEELING_REPORT_SEND = 'peeling.report.send'
export const PEELING_REPORT_PURPOSE = 'peeling_report'

/** How long the PC stays off before the report goes. */
export const REPORT_AFTER_OFF_MS = 15 * 60_000
/** Past this after the PC went off, the report is not sent at all (the worker was down): too late to be news. */
const REPORT_UNTIL_MS = 12 * 60 * 60_000
/** The last weighment must be at most this long before the PC went off, or that day has already ended. */
const LAST_WEIGHED_WITHIN_MS = 12 * 60 * 60_000

type ReportState = { date: string; key: string; offAt: string }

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
  if (!last || offAt - new Date(last).getTime() > LAST_WEIGHED_WITHIN_MS) return null
  const date = istToday(new Date(last))
  const day = await peelingDay(deps.sapSql, date)
  if (!day.date || day.count === 0) return null
  return { date, key: briefKey(briefFigures({ ...day, date: day.date })), offAt: reader.pcSince }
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
  return { date: String(payload.date ?? ''), key: String(payload.key ?? ''), offAt: String(payload.offAt ?? '') }
}

/** Runs a peeling-report job; false when the kind is not one of them. */
export async function runPeelingReportJob(deps: AgentDeps, kind: string, payload: Record<string, unknown>): Promise<boolean> {
  if (kind !== JOB_PEELING_REPORT && kind !== JOB_PEELING_REPORT_SEND) return false
  if (kind === JOB_PEELING_REPORT) await queuePeelingReportSends(deps, reportState(payload))
  else await sendPeelingReport(deps, { ...reportState(payload), jid: String(payload.jid ?? '') })
  return true
}
