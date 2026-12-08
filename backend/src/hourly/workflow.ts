import type { AgentDeps } from '../agent/deps'
import { knownGroup } from '../agent/groups'
import { istToday } from '../agent/refs'
import { ensureTierraPrefix, sendDm } from '../agent/send'
import type { Role } from '../db/types'
import { hasProcess } from '../domain/group-processes'
import { remindersPaused } from '../domain/reminders'
import { clockTime, duration, tagsFor } from '../stops/workflow'
import { messageTime } from '../thickness/workflow'
import { isBotEcho } from '../whatsapp/brand'
import { lidKey } from '../whatsapp/identity'
import { deliveryAddress, isGroupJid, type IncomingMessage, type MessageChange } from '../whatsapp/parse'
import { phoneDigits } from '../whatsapp/qr'
import { hourlyText, type ReportChange } from './message'
import { allCompleted, completesLine, isProductionStart, lineKey, readCompletion, readHourlyReport, type Completion, type HourlyReport } from './parse'
import type { HourlyReportRow, HourlyRun, ProductionHourlyStore } from './store'

// Hourly production output (agreed with JP 2026-12-03; Settings → WhatsApp groups):
// - "Hourly production reports" on the Tierra - Production group: Tierra AI reads QC's cumulative "Production report
//   from 9:45am to till now" posts. A run starts at QC's "Production started" (posted in the QC group, which has
//   production stops on, or in the production group) or at its first report, and ends at a report whose header closes
//   it ("to 11:45 pm").
// - Each report's output since the run's previous report (kg, pouches per pack, bulk bags) goes to every group with
//   "Hourly output report" — the dedicated group.
// - While a run is open the clock runs from its latest report (or the start): 65 min with no report, Tierra AI asks
//   in the production group, tagging who posted the last report; it asks again every 65 min, 3 times at most. At
//   75 min it tags the admin and the manager there (a DM for anyone not in the group), once per missing report.
// - QC deletes a report (a typo, posted again) or edits it: a deleted report leaves its run, and the next report is
//   linked to the one before it; an edited one is read again. The next post says so; the clock is not moved.

export const HOURLY_PURPOSE = 'production_hourly'
export const JOB_HOURLY_REPORT = 'production_hourly.report'
export const JOB_HOURLY_ASK = 'production_hourly.ask'
export const JOB_HOURLY_ESCALATE = 'production_hourly.escalate'

/** No report this long after the last one (or the start): Tierra AI asks for it, and again every as long. */
export const ASK_AFTER_MS = 65 * 60_000
/** No report this long after the last one: the admin and the manager are told. */
export const ESCALATE_AFTER_MS = 75 * 60_000
/** Asks per missing report, so a run nobody closed does not ask all night. */
export const MAX_ASKS = 3
/** Who hears about a missing report at 75 min (JP: Alex, the admin, and Joshy, the manager). */
export const ESCALATE_ROLES: readonly Role[] = ['admin', 'manager']
/** A report pairs with the previous one of its run only within this long. */
export const SAME_RUN_MS = 16 * 60 * 60_000
/** A run with no report for this long is left as stale; nothing more is asked. */
export const STALE_RUN_MS = 20 * 60 * 60_000

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function pushName(raw: unknown): string | null {
  const name = record(raw)?.pushName
  return typeof name === 'string' && name.trim() ? name.trim().replace(/^~\s*/, '').slice(0, 80) : null
}

/** When the run started, from the report header's "from 9:45am": that time on the post's IST day (or the day before). */
export function fromTime(report: Pick<HourlyReport, 'fromMinutes'>, postedAt: Date): Date | null {
  if (report.fromMinutes === null) return null
  const hours = String(Math.floor(report.fromMinutes / 60)).padStart(2, '0')
  const minutes = String(report.fromMinutes % 60).padStart(2, '0')
  const same = new Date(`${istToday(postedAt)}T${hours}:${minutes}:00+05:30`)
  return same.getTime() > postedAt.getTime() + 5 * 60_000 ? new Date(same.getTime() - 24 * 60 * 60_000) : same
}

async function watchGroups(deps: AgentDeps): Promise<string[]> {
  return (await deps.store.listWaGroups()).filter((group) => hasProcess(group, 'production_hourly')).map((group) => group.jid)
}

async function reportGroups(deps: AgentDeps): Promise<string[]> {
  return (await deps.store.listWaGroups()).filter((group) => hasProcess(group, 'production_hourly_report')).map((group) => group.jid)
}

/**
 * Called for every webhook message before the audience check: an hourly report in a production_hourly group, or QC's
 * "Production started" or a product's "completed" in that group or a production_stops group. Never consumes the
 * message; never throws.
 */
export async function noteHourlyPost(deps: AgentDeps, message: IncomingMessage): Promise<void> {
  const store = deps.productionHourly
  if (!store || !isGroupJid(message.remoteJid) || message.control || message.reaction) return
  const text = message.text
  if (!text?.trim() || isBotEcho(text)) return
  // the bot's own number: in personal mode it is a person's phone, and what they type counts
  if (message.fromMe && deps.botMode !== 'personal') return
  const senderJid = message.participantAltJid ?? message.participantJid
  if (!senderJid) return
  try {
    const report = readHourlyReport(text)
    const start = !report && isProductionStart(text)
    const done = !report && !start ? readCompletion(text) : null
    if (!report && !start && !done) return
    const group = await knownGroup(deps, message.remoteJid)
    const at = messageTime(message.raw) ?? deps.now()
    if (report) {
      if (hasProcess(group, 'production_hourly')) await noteReport(deps, store, message, senderJid, at, report)
      return
    }
    if (!hasProcess(group, 'production_hourly') && !hasProcess(group, 'production_stops')) return
    for (const jid of await watchGroups(deps)) {
      if (done) await noteCompletion(store, jid, done, at)
      else await noteStart(deps, store, jid, message, at)
    }
  } catch (error) {
    console.error('Could not note an hourly production post', error)
  }
}

/**
 * QC's "P3 Let's Try 54g completed": noted on the open run. Once every product of the latest report is completed the run
 * is paused: no ask, no admin/manager message, until the next report or "Production started". In 2026 that was always a
 * changeover (35 of 955 asks would have waited; the next report came a median 41 min after), never the end of the day.
 */
async function noteCompletion(store: ProductionHourlyStore, groupJid: string, done: Completion, at: Date): Promise<void> {
  const run = await store.latestRun(groupJid)
  if (!run || run.status !== 'open') return
  const known = run.completed.some((entry) => entry.name === done.name && entry.grams === done.grams)
  const completed = known ? run.completed : [...run.completed, done]
  const report = run.lastReportId ? await store.getReport(run.lastReportId) : null
  const paused = !done.name || (report !== null && allCompleted(report.lines, completed))
  await store.saveRun({ ...run, completed, pausedAt: paused ? (run.pausedAt ?? at) : run.pausedAt })
}

/** QC's "Production started": opens a run in the production group unless one is running; restarts a paused one's clock. */
async function noteStart(deps: AgentDeps, store: ProductionHourlyStore, groupJid: string, message: IncomingMessage, at: Date): Promise<void> {
  const latest = await store.latestRun(groupJid)
  if (latest && at.getTime() <= latest.startedAt.getTime()) return
  if (latest?.status === 'open') {
    if (at.getTime() - latest.anchorAt.getTime() < STALE_RUN_MS) {
      // the next product is on the line after a changeover: a report is due an hour from now
      if (latest.pausedAt && at.getTime() > latest.pausedAt.getTime()) {
        const resumed: HourlyRun = { ...latest, pausedAt: null, anchorAt: at, asks: 0, escalatedAt: null }
        await store.saveRun(resumed)
        await schedule(deps, resumed)
      }
      return
    }
    await store.saveRun({ ...latest, status: 'stale', closedAt: at })
  }
  const run: HourlyRun = {
    id: `phr-${message.id}${groupJid === message.remoteJid ? '' : `-${groupJid.split('@')[0]}`}`,
    groupJid,
    istDate: istToday(at),
    status: 'open',
    startedAt: at,
    startSource: 'start_post',
    startMessageId: message.id,
    anchorAt: at,
    lastReportId: null,
    lastReporterJid: null,
    lastReporterName: null,
    asks: 0,
    escalatedAt: null,
    closedAt: null,
    completed: [],
    pausedAt: null,
  }
  if (await store.createRun(run)) await schedule(deps, run)
}

async function noteReport(
  deps: AgentDeps,
  store: ProductionHourlyStore,
  message: IncomingMessage,
  senderJid: string,
  at: Date,
  report: HourlyReport,
): Promise<void> {
  const groupJid = message.remoteJid
  const previous = await store.reportBefore(groupJid, at)
  const paired = Boolean(
    previous && report.fromText && previous.fromText === report.fromText && at.getTime() - previous.postedAt.getTime() < SAME_RUN_MS,
  )
  const startedAt = fromTime(report, at)
  const minutes = paired
    ? (at.getTime() - (previous as HourlyReportRow).postedAt.getTime()) / 60_000
    : startedAt
      ? (at.getTime() - startedAt.getTime()) / 60_000
      : null
  const row: HourlyReportRow = {
    id: `phrep-${message.id}`,
    groupJid,
    messageId: message.id,
    postedAt: at,
    istDate: istToday(at),
    senderJid,
    senderName: pushName(message.raw),
    fromText: report.fromText,
    closing: report.closing,
    totalKg: report.totalKg,
    totalFromLines: report.totalFromLines,
    bulkBags: report.bulkBags,
    bulkKg: report.bulkKg,
    bulkReasons: report.bulkReasons,
    notes: report.notes,
    lines: report.lines,
    previousId: paired ? (previous as HourlyReportRow).id : null,
    deltaKg: kg(paired ? report.totalKg - (previous as HourlyReportRow).totalKg : report.totalKg),
    minutes: minutes === null ? null : tenths(minutes),
    deletedAt: null,
    editedAt: null,
  }
  if (!(await store.createReport(row))) return
  await deps.enqueue({
    kind: JOB_HOURLY_REPORT,
    payload: { reportId: row.id },
    runAfter: deps.now(),
    idempotencyKey: `production-hourly-report:${row.id}`,
    maxAttempts: 3,
  })
  await moveRun(deps, store, row, startedAt, paired ? (previous as HourlyReportRow) : null)
}

const kg = (value: number) => Math.round(value * 1000) / 1000
const tenths = (value: number) => Math.round(value * 10) / 10

/**
 * QC deleted or edited a post on WhatsApp. A report deleted (5 Dec 2026: a typo at 12:16, deleted and posted again at
 * 12:38) is kept with deleted_at and leaves its run: the report after it is linked to the one before it, with its kg
 * and minutes since then. A report edited is read again from the new text, and its kg and the next report's follow;
 * an edit that is no longer a report counts as a delete. The run's clock stays where it is: QC is posting. Never throws.
 */
export async function noteHourlyChange(deps: AgentDeps, change: MessageChange): Promise<void> {
  const store = deps.productionHourly
  if (!store) return
  try {
    const row = await store.reportByMessage(change.targetId)
    if (!row || row.deletedAt) return
    const at = change.at ?? deps.now()
    if (change.kind === 'edit') {
      // an edit whose text could not be read changes nothing
      if (!change.text?.trim()) return
      const report = readHourlyReport(change.text)
      if (report) return await editReport(store, row, report, at)
    }
    await deleteReport(store, row, at)
  } catch (error) {
    console.error('Could not note a deleted or edited hourly production report', error)
  }
}

async function deleteReport(store: ProductionHourlyStore, row: HourlyReportRow, at: Date): Promise<void> {
  const previous = row.previousId ? await store.getReport(row.previousId) : null
  const next = await store.reportAfter(row.id)
  await store.saveReport({ ...row, deletedAt: at })
  if (next) {
    // with no report before, the next one counts from the run's start: its minutes and the deleted one's
    const minutes = previous
      ? tenths((next.postedAt.getTime() - previous.postedAt.getTime()) / 60_000)
      : next.minutes !== null && row.minutes !== null
        ? tenths(next.minutes + row.minutes)
        : null
    await store.saveReport({ ...next, previousId: previous?.id ?? null, deltaKg: kg(next.totalKg - (previous?.totalKg ?? 0)), minutes })
  }
  const run = await store.latestRun(row.groupJid)
  if (run?.lastReportId === row.id && previous) await store.saveRun({ ...run, lastReportId: previous.id })
}

async function editReport(store: ProductionHourlyStore, row: HourlyReportRow, report: HourlyReport, at: Date): Promise<void> {
  const previous = row.previousId ? await store.getReport(row.previousId) : null
  const edited: HourlyReportRow = {
    ...row,
    fromText: report.fromText,
    closing: report.closing,
    totalKg: report.totalKg,
    totalFromLines: report.totalFromLines,
    bulkBags: report.bulkBags,
    bulkKg: report.bulkKg,
    bulkReasons: report.bulkReasons,
    notes: report.notes,
    lines: report.lines,
    deltaKg: kg(report.totalKg - (previous?.totalKg ?? 0)),
    editedAt: at,
  }
  await store.saveReport(edited)
  const next = await store.reportAfter(row.id)
  if (next) await store.saveReport({ ...next, deltaKg: kg(next.totalKg - edited.totalKg) })
}

/** The run's completed products, less any the report shows packing again (more pouches than the report before). */
function stillCompleted(completed: Completion[], row: HourlyReportRow, previous: HourlyReportRow | null): Completion[] {
  if (!previous) return completed
  const before = new Map(previous.lines.map((line) => [lineKey(line), line.pouches]))
  return completed.filter((done) => !row.lines.some((line) => completesLine(done, line, row.lines) && line.pouches > (before.get(lineKey(line)) ?? 0)))
}

/** The report restarts the run's clock (and closes the run when its header does); the first report opens a run. */
async function moveRun(
  deps: AgentDeps,
  store: ProductionHourlyStore,
  row: HourlyReportRow,
  startedAt: Date | null,
  previous: HourlyReportRow | null,
): Promise<void> {
  const paired = previous !== null
  const at = row.postedAt
  let run = await store.latestRun(row.groupJid)
  if (run?.status === 'open' && at.getTime() - run.anchorAt.getTime() >= STALE_RUN_MS) {
    await store.saveRun({ ...run, status: 'stale', closedAt: at })
    run = null
  }
  if (run?.status !== 'open') {
    // a repost of a run that already closed: its output is posted, but no new run starts
    if (run && paired && at.getTime() - run.anchorAt.getTime() < SAME_RUN_MS) return
    if (row.closing) return
    const opened: HourlyRun = {
      id: `phr-${row.messageId}`,
      groupJid: row.groupJid,
      istDate: row.istDate,
      status: 'open',
      startedAt: startedAt ?? at,
      startSource: 'report',
      startMessageId: row.messageId,
      anchorAt: at,
      lastReportId: null,
      lastReporterJid: null,
      lastReporterName: null,
      asks: 0,
      escalatedAt: null,
      closedAt: null,
      completed: [],
      pausedAt: null,
    }
    if (!(await store.createRun(opened))) return
    run = opened
  }
  // a report that came in late (an older post) does not move the clock back
  if (at.getTime() < run.anchorAt.getTime()) return
  // still paused when the report shows only completed products (their final figures); a new product ends the pause
  const completed = stillCompleted(run.completed, row, previous)
  const moved: HourlyRun = {
    ...run,
    completed,
    pausedAt: allCompleted(row.lines, completed) ? (run.pausedAt ?? at) : null,
    anchorAt: at,
    lastReportId: row.id,
    lastReporterJid: row.senderJid,
    lastReporterName: row.senderName,
    asks: 0,
    escalatedAt: null,
    status: row.closing ? 'closed' : 'open',
    closedAt: row.closing ? at : null,
  }
  await store.saveRun(moved)
  if (moved.status === 'open') await schedule(deps, moved)
}

/** The first ask at 65 min and the admin/manager message at 75 min, both from the run's anchor. */
async function schedule(deps: AgentDeps, run: HourlyRun): Promise<void> {
  const anchor = run.anchorAt.toISOString()
  const now = deps.now().getTime()
  await deps.enqueue({
    kind: JOB_HOURLY_ASK,
    payload: { runId: run.id, anchor, ask: 1 },
    runAfter: new Date(Math.max(now, run.anchorAt.getTime() + ASK_AFTER_MS)),
    idempotencyKey: `production-hourly-ask:${run.id}:${anchor}:1`,
    maxAttempts: 3,
  })
  await deps.enqueue({
    kind: JOB_HOURLY_ESCALATE,
    payload: { runId: run.id, anchor },
    runAfter: new Date(Math.max(now, run.anchorAt.getTime() + ESCALATE_AFTER_MS)),
    idempotencyKey: `production-hourly-escalate:${run.id}:${anchor}`,
    maxAttempts: 3,
  })
}

/** The run's longest stretch of reports a post shows: about two days of hourly reports. */
const CHAIN_LIMIT = 48

/** The run's reports up to `report`, oldest first, following each report's link to the one before it. */
export async function runChain(store: ProductionHourlyStore, report: HourlyReportRow): Promise<HourlyReportRow[]> {
  const chain = [report]
  let cursor = report
  while (cursor.previousId && chain.length < CHAIN_LIMIT) {
    const previous = await store.getReport(cursor.previousId)
    if (!previous) break
    chain.unshift(previous)
    cursor = previous
  }
  return chain
}

/**
 * The run's reports QC deleted or edited since the post before this one (made when the report before it came), for the
 * post to say so. A report of the same run: the same "from" time, within a run's length before this one.
 */
async function changesToTell(store: ProductionHourlyStore, chain: HourlyReportRow[]): Promise<ReportChange[]> {
  const report = chain.at(-1)!
  const since = chain.at(-2)?.postedAt ?? new Date(report.postedAt.getTime() - SAME_RUN_MS)
  const changed = await store.changedSince(report.groupJid, since)
  return changed
    .filter((row) => row.id !== report.id && row.fromText === report.fromText)
    .filter((row) => row.postedAt.getTime() < report.postedAt.getTime() && report.postedAt.getTime() - row.postedAt.getTime() < SAME_RUN_MS)
    .map((row) => ({ postedAt: row.postedAt, kind: row.deletedAt ? 'deleted' : 'edited' }))
}

async function postReport(deps: AgentDeps, reportId: string): Promise<void> {
  const store = deps.productionHourly
  const report = await store?.getReport(reportId)
  if (!store || !report) return
  const chain = await runChain(store, report)
  const body = ensureTierraPrefix(hourlyText(chain, await changesToTell(store, chain)))
  for (const jid of await reportGroups(deps)) {
    const sent = await deps.evolution.sendText(deliveryAddress(jid), body)
    if (!sent.messageId) continue
    await deps.store.claimMessage({
      evolutionMessageId: sent.messageId,
      remoteJid: jid,
      fromMe: true,
      hasPdf: false,
      body,
      kind: 'text',
      purpose: HOURLY_PURPOSE,
      subjectType: 'production_hourly_report',
      subjectId: report.id,
      status: 'sent',
    })
  }
}

async function sendInGroup(deps: AgentDeps, run: HourlyRun, body: string, phones: string[]): Promise<void> {
  const text = ensureTierraPrefix(body)
  const sent = await deps.evolution.sendText(deliveryAddress(run.groupJid), text, phones)
  if (!sent.messageId) return
  await deps.store.claimMessage({
    evolutionMessageId: sent.messageId,
    remoteJid: run.groupJid,
    fromMe: true,
    hasPdf: false,
    body: text,
    kind: 'text',
    purpose: HOURLY_PURPOSE,
    subjectType: 'production_hourly_run',
    subjectId: run.id,
    status: 'sent',
  })
}

/** The run is still waiting on the report this job was queued for; stale runs are closed here. */
async function waitingRun(deps: AgentDeps, runId: string, anchor: string): Promise<HourlyRun | null> {
  const store = deps.productionHourly
  const run = await store?.getRun(runId)
  if (!store || !run || run.status !== 'open' || run.anchorAt.toISOString() !== anchor) return null
  // every product is completed: a changeover (or the end), nothing to report until the next product runs
  if (run.pausedAt) return null
  if (deps.now().getTime() - run.anchorAt.getTime() >= STALE_RUN_MS) {
    await store.saveRun({ ...run, status: 'stale', closedAt: deps.now() })
    return null
  }
  // reminders paused in Settings: this ask (or the admin/manager message) is dropped; asks start again at the next report
  if (await remindersPaused(deps.store)) return null
  return run
}

/** "The last production report was at 12:34" / "Production started at 09:45 and no report has been posted". */
function lastReportLine(run: HourlyRun, now: Date): string {
  const minutes = (now.getTime() - run.anchorAt.getTime()) / 60_000
  return run.lastReportId
    ? `The last production report was at ${clockTime(run.anchorAt, now)}, ${duration(minutes)} ago.`
    : `Production started at ${clockTime(run.startedAt, now)} and no production report has been posted for ${duration(minutes)}.`
}

async function sendAsk(deps: AgentDeps, payload: { runId: string; anchor: string; ask: number }): Promise<void> {
  const store = deps.productionHourly
  const run = await waitingRun(deps, payload.runId, payload.anchor)
  if (!store || !run || payload.ask <= run.asks) return
  const now = deps.now()
  const tags = run.lastReporterJid
    ? await tagsFor(deps, run.groupJid, [{ jid: run.lastReporterJid, name: run.lastReporterName }])
    : { text: '', phones: [] }
  await sendInGroup(deps, run, `${tags.text} ${lastReportLine(run, now)} Please post the production report.`.trim(), tags.phones)
  const latest = (await store.getRun(run.id)) ?? run
  await store.saveRun({ ...latest, asks: Math.max(latest.asks, payload.ask) })
  if (payload.ask >= MAX_ASKS) return
  const next = payload.ask + 1
  await deps.enqueue({
    kind: JOB_HOURLY_ASK,
    payload: { runId: run.id, anchor: payload.anchor, ask: next },
    runAfter: new Date(Math.max(now.getTime(), run.anchorAt.getTime() + next * ASK_AFTER_MS)),
    idempotencyKey: `production-hourly-ask:${run.id}:${payload.anchor}:${next}`,
    maxAttempts: 3,
  })
}

/** Phones of the group's members; null when Evolution cannot say (then everyone is taken to be in the group). */
async function memberPhones(deps: AgentDeps, groupJid: string): Promise<Set<string> | null> {
  const participants = await deps.evolution.fetchGroupParticipants(groupJid).catch(() => [])
  if (!participants.length) return null
  const phones = new Set<string>()
  for (const participant of participants) {
    if (participant.phoneJid) phones.add(phoneDigits(participant.phoneJid))
    else if (participant.lid) {
      const phone = await deps.store.phoneForLid(lidKey(participant.lid))
      if (phone) phones.add(phoneDigits(phone))
    }
  }
  return phones
}

async function sendEscalation(deps: AgentDeps, payload: { runId: string; anchor: string }): Promise<void> {
  const store = deps.productionHourly
  const run = await waitingRun(deps, payload.runId, payload.anchor)
  if (!store || !run || run.escalatedAt) return
  const now = deps.now()
  const holders = (await deps.store.listAccountLinks()).filter((account) => ESCALATE_ROLES.includes(account.role) && account.phoneNumber)
  const phones = [...new Set(holders.map((account) => phoneDigits(account.phoneNumber as string)))]
  if (!phones.length) console.log(`production hourly run ${run.id}: no admin or manager with a WhatsApp number to tell`)
  const reporter = run.lastReporterName ? ` (posted by ${run.lastReporterName})` : ''
  const facts = run.lastReportId
    ? `No production report for ${duration((now.getTime() - run.anchorAt.getTime()) / 60_000)}: the last one was at ${clockTime(run.anchorAt, now)}${reporter}.`
    : `Production started at ${clockTime(run.startedAt, now)} and no production report has been posted for ${duration((now.getTime() - run.anchorAt.getTime()) / 60_000)}.`
  const members = phones.length ? await memberPhones(deps, run.groupJid) : null
  const inGroup = phones.filter((phone) => !members || members.has(phone))
  const outside = phones.filter((phone) => members && !members.has(phone))
  if (inGroup.length) await sendInGroup(deps, run, `${inGroup.map((phone) => `@${phone}`).join(' ')} ${facts}`, inGroup)
  if (outside.length) {
    const subject = (await deps.store.getWaGroup(run.groupJid))?.subject ?? 'the production group'
    for (const phone of outside) {
      await sendDm(deps, phone, `${subject}: ${facts}`, { purpose: HOURLY_PURPOSE, subjectType: 'production_hourly_run', subjectId: run.id })
    }
  }
  const latest = (await store.getRun(run.id)) ?? run
  await store.saveRun({ ...latest, escalatedAt: now })
}

/** Runs an hourly production job; false when the kind is not one of them. */
export async function runHourlyJob(deps: AgentDeps, kind: string, payload: Record<string, unknown>): Promise<boolean> {
  if (kind === JOB_HOURLY_REPORT) {
    await postReport(deps, String(payload.reportId ?? ''))
    return true
  }
  if (kind === JOB_HOURLY_ASK) {
    await sendAsk(deps, { runId: String(payload.runId ?? ''), anchor: String(payload.anchor ?? ''), ask: Number(payload.ask ?? 1) })
    return true
  }
  if (kind === JOB_HOURLY_ESCALATE) {
    await sendEscalation(deps, { runId: String(payload.runId ?? ''), anchor: String(payload.anchor ?? '') })
    return true
  }
  return false
}
