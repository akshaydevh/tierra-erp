import type postgres from 'postgres'
import type { BulkReason, Completion, ReportLine } from './parse'

// Hourly production reports and the runs they belong to (migration 0024). Postgres in the app; in memory for tests.
// A report QC deleted stays, with deleted_at set, and is skipped wherever the run's reports are read.

/** One hourly production report read from the production group. */
export type HourlyReportRow = {
  id: string
  groupJid: string
  messageId: string
  /** WhatsApp's time of the post. */
  postedAt: Date
  /** YYYY-MM-DD in IST, of the post. */
  istDate: string
  senderJid: string
  senderName: string | null
  /** "9:45 am" from the header: when this run started. */
  fromText: string | null
  closing: boolean
  totalKg: number
  totalFromLines: boolean
  bulkBags: number | null
  bulkKg: number | null
  /** Bulk bags whose line says why they were filled, one per reason (migration 0026). */
  bulkReasons: BulkReason[]
  /** QC's remarks beside the figures ("machine count shows variation after power failure"). */
  notes: string[]
  lines: ReportLine[]
  /** The run's report before this one; null for the run's first report. */
  previousId: string | null
  /** kg since the previous report (or since the run started, for the first). */
  deltaKg: number | null
  /** Minutes the delta covers. */
  minutes: number | null
  /** QC deleted the post: the report is out of its run (migration 0029). */
  deletedAt: Date | null
  /** QC edited the post: the report was read again from the new text. */
  editedAt: Date | null
}

/** open: reports are due (asks at 65 min, admin and manager told at 75 min); closed: a closing report came; stale. */
export type RunStatus = 'open' | 'closed' | 'stale'

/** One production run in the production group: from "Production started" (or its first report) to its closing report. */
export type HourlyRun = {
  id: string
  groupJid: string
  istDate: string
  status: RunStatus
  startedAt: Date
  /** start_post: QC's "Production started"; report: the run's first report came with no start post. */
  startSource: 'start_post' | 'report'
  startMessageId: string
  /** What the 65/75-minute clock runs from: the latest report, or the start while there is none. */
  anchorAt: Date
  lastReportId: string | null
  lastReporterJid: string | null
  lastReporterName: string | null
  /** Asks sent since the anchor. */
  asks: number
  /** When the admin and manager were told since the anchor. */
  escalatedAt: Date | null
  closedAt: Date | null
  /** Products QC posted as completed in this run ("P3 Let's Try 54g completed"), migration 0028. */
  completed: Completion[]
  /** Set while every product of the latest report is completed (a changeover, or the end): no asks until the next report or "Production started". */
  pausedAt: Date | null
}

export interface ProductionHourlyStore {
  /** False when that message was saved before (a webhook sent twice). */
  createReport(report: HourlyReportRow): Promise<boolean>
  getReport(id: string): Promise<HourlyReportRow | null>
  /** The report read from that WhatsApp message, deleted or not. */
  reportByMessage(messageId: string): Promise<HourlyReportRow | null>
  /** The report linked to `id` as the one before it (not deleted). */
  reportAfter(id: string): Promise<HourlyReportRow | null>
  /** Saves a report's figures, links, deletion and edit after QC deleted or edited a post. */
  saveReport(report: HourlyReportRow): Promise<void>
  /** The group's reports QC deleted or edited after `since`, oldest post first. */
  changedSince(groupJid: string, since: Date): Promise<HourlyReportRow[]>
  /** The group's latest report posted before `before`, not deleted. */
  reportBefore(groupJid: string, before: Date): Promise<HourlyReportRow | null>
  /** False when a run with that id exists. */
  createRun(run: HourlyRun): Promise<boolean>
  saveRun(run: HourlyRun): Promise<void>
  getRun(id: string): Promise<HourlyRun | null>
  /** The group's latest run, open or not. */
  latestRun(groupJid: string): Promise<HourlyRun | null>
}

// index.ts builds drizzle on the same postgres client, and drizzle swaps the client's timestamp serializers for
// pass-through ones (see thickness/store.ts): times go as ISO text cast to timestamptz, JSON as text cast to jsonb.
const iso = (value: Date | null): string | null => (value ? value.toISOString() : null)
const time = (value: unknown): Date | null => (value === null || value === undefined ? null : new Date(value as Date))
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value))
const number = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value))
const dateText = (value: unknown): string => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10))

function listFrom<T>(value: unknown): T[] {
  const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value
  return Array.isArray(parsed) ? (parsed as T[]) : []
}

function reportFromRow(row: Record<string, unknown>): HourlyReportRow {
  return {
    id: String(row.id),
    groupJid: String(row.group_jid),
    messageId: String(row.message_id),
    postedAt: new Date(row.posted_at as Date),
    istDate: dateText(row.ist_date),
    senderJid: String(row.sender_jid),
    senderName: text(row.sender_name),
    fromText: text(row.from_text),
    closing: Boolean(row.closing),
    totalKg: Number(row.total_kg),
    totalFromLines: Boolean(row.total_from_lines),
    bulkBags: number(row.bulk_bags),
    bulkKg: number(row.bulk_kg),
    bulkReasons: listFrom<BulkReason>(row.bulk_reasons),
    notes: listFrom<string>(row.notes),
    lines: listFrom<ReportLine>(row.lines),
    previousId: text(row.previous_id),
    deltaKg: number(row.delta_kg),
    minutes: number(row.minutes),
    deletedAt: time(row.deleted_at),
    editedAt: time(row.edited_at),
  }
}

function runFromRow(row: Record<string, unknown>): HourlyRun {
  return {
    id: String(row.id),
    groupJid: String(row.group_jid),
    istDate: dateText(row.ist_date),
    status: row.status as RunStatus,
    startedAt: new Date(row.started_at as Date),
    startSource: row.start_source as HourlyRun['startSource'],
    startMessageId: String(row.start_message_id),
    anchorAt: new Date(row.anchor_at as Date),
    lastReportId: text(row.last_report_id),
    lastReporterJid: text(row.last_reporter_jid),
    lastReporterName: text(row.last_reporter_name),
    asks: Number(row.asks ?? 0),
    escalatedAt: time(row.escalated_at),
    closedAt: time(row.closed_at),
    completed: listFrom<Completion>(row.completed),
    pausedAt: time(row.paused_at),
  }
}

export class PgProductionHourlyStore implements ProductionHourlyStore {
  constructor(private readonly sql: postgres.Sql) {}

  async createReport(report: HourlyReportRow): Promise<boolean> {
    const rows = await this.sql`
      insert into production_hourly_reports
        (id, group_jid, message_id, posted_at, ist_date, sender_jid, sender_name, from_text, closing, total_kg,
         total_from_lines, bulk_bags, bulk_kg, bulk_reasons, notes, lines, previous_id, delta_kg, minutes)
      values (${report.id}, ${report.groupJid}, ${report.messageId}, ${iso(report.postedAt)}::timestamptz,
        ${report.istDate}, ${report.senderJid}, ${report.senderName}, ${report.fromText}, ${report.closing},
        ${report.totalKg}, ${report.totalFromLines}, ${report.bulkBags}, ${report.bulkKg},
        ${JSON.stringify(report.bulkReasons)}::text::jsonb, ${JSON.stringify(report.notes)}::text::jsonb,
        ${JSON.stringify(report.lines)}::text::jsonb, ${report.previousId}, ${report.deltaKg}, ${report.minutes})
      on conflict do nothing
      returning id`
    return rows.length > 0
  }

  async getReport(id: string): Promise<HourlyReportRow | null> {
    const [row] = await this.sql<Array<Record<string, unknown>>>`select * from production_hourly_reports where id = ${id}`
    return row ? reportFromRow(row) : null
  }

  async reportByMessage(messageId: string): Promise<HourlyReportRow | null> {
    const [row] = await this.sql<Array<Record<string, unknown>>>`select * from production_hourly_reports where message_id = ${messageId}`
    return row ? reportFromRow(row) : null
  }

  async reportAfter(id: string): Promise<HourlyReportRow | null> {
    const [row] = await this.sql<Array<Record<string, unknown>>>`
      select * from production_hourly_reports where previous_id = ${id} and deleted_at is null
      order by posted_at, created_at limit 1`
    return row ? reportFromRow(row) : null
  }

  async saveReport(report: HourlyReportRow): Promise<void> {
    await this.sql`
      update production_hourly_reports set
        from_text = ${report.fromText}, closing = ${report.closing}, total_kg = ${report.totalKg},
        total_from_lines = ${report.totalFromLines}, bulk_bags = ${report.bulkBags}, bulk_kg = ${report.bulkKg},
        bulk_reasons = ${JSON.stringify(report.bulkReasons)}::text::jsonb, notes = ${JSON.stringify(report.notes)}::text::jsonb,
        lines = ${JSON.stringify(report.lines)}::text::jsonb, previous_id = ${report.previousId}, delta_kg = ${report.deltaKg},
        minutes = ${report.minutes}, deleted_at = ${iso(report.deletedAt)}::timestamptz, edited_at = ${iso(report.editedAt)}::timestamptz
      where id = ${report.id}`
  }

  async changedSince(groupJid: string, since: Date): Promise<HourlyReportRow[]> {
    const rows = await this.sql<Array<Record<string, unknown>>>`
      select * from production_hourly_reports
      where group_jid = ${groupJid}
        and (deleted_at > ${iso(since)}::timestamptz or edited_at > ${iso(since)}::timestamptz)
      order by posted_at`
    return rows.map(reportFromRow)
  }

  async reportBefore(groupJid: string, before: Date): Promise<HourlyReportRow | null> {
    const [row] = await this.sql<Array<Record<string, unknown>>>`
      select * from production_hourly_reports
      where group_jid = ${groupJid} and posted_at < ${iso(before)}::timestamptz and deleted_at is null
      order by posted_at desc, created_at desc limit 1`
    return row ? reportFromRow(row) : null
  }

  async createRun(run: HourlyRun): Promise<boolean> {
    const rows = await this.sql`
      insert into production_hourly_runs
        (id, group_jid, ist_date, status, started_at, start_source, start_message_id, anchor_at, last_report_id,
         last_reporter_jid, last_reporter_name, asks, escalated_at, closed_at, completed, paused_at)
      values (${run.id}, ${run.groupJid}, ${run.istDate}, ${run.status}, ${iso(run.startedAt)}::timestamptz,
        ${run.startSource}, ${run.startMessageId}, ${iso(run.anchorAt)}::timestamptz, ${run.lastReportId},
        ${run.lastReporterJid}, ${run.lastReporterName}, ${run.asks}, ${iso(run.escalatedAt)}::timestamptz,
        ${iso(run.closedAt)}::timestamptz, ${JSON.stringify(run.completed)}::text::jsonb, ${iso(run.pausedAt)}::timestamptz)
      on conflict do nothing
      returning id`
    return rows.length > 0
  }

  async saveRun(run: HourlyRun): Promise<void> {
    await this.sql`
      update production_hourly_runs set
        status = ${run.status}, anchor_at = ${iso(run.anchorAt)}::timestamptz, last_report_id = ${run.lastReportId},
        last_reporter_jid = ${run.lastReporterJid}, last_reporter_name = ${run.lastReporterName}, asks = ${run.asks},
        escalated_at = ${iso(run.escalatedAt)}::timestamptz, closed_at = ${iso(run.closedAt)}::timestamptz,
        completed = ${JSON.stringify(run.completed)}::text::jsonb, paused_at = ${iso(run.pausedAt)}::timestamptz,
        updated_at = now()
      where id = ${run.id}`
  }

  async getRun(id: string): Promise<HourlyRun | null> {
    const [row] = await this.sql<Array<Record<string, unknown>>>`select * from production_hourly_runs where id = ${id}`
    return row ? runFromRow(row) : null
  }

  async latestRun(groupJid: string): Promise<HourlyRun | null> {
    const [row] = await this.sql<Array<Record<string, unknown>>>`
      select * from production_hourly_runs where group_jid = ${groupJid} order by started_at desc, created_at desc limit 1`
    return row ? runFromRow(row) : null
  }
}

/** The same store in memory (tests). */
export class MemoryProductionHourlyStore implements ProductionHourlyStore {
  readonly reports = new Map<string, HourlyReportRow>()
  readonly runs = new Map<string, HourlyRun>()

  async createReport(report: HourlyReportRow): Promise<boolean> {
    if (this.reports.has(report.id) || [...this.reports.values()].some((row) => row.messageId === report.messageId)) return false
    this.reports.set(report.id, structuredClone(report))
    return true
  }

  async getReport(id: string): Promise<HourlyReportRow | null> {
    const report = this.reports.get(id)
    return report ? structuredClone(report) : null
  }

  async reportByMessage(messageId: string): Promise<HourlyReportRow | null> {
    const found = [...this.reports.values()].find((row) => row.messageId === messageId)
    return found ? structuredClone(found) : null
  }

  async reportAfter(id: string): Promise<HourlyReportRow | null> {
    const found = [...this.reports.values()]
      .filter((row) => row.previousId === id && !row.deletedAt)
      .sort((a, b) => a.postedAt.getTime() - b.postedAt.getTime())[0]
    return found ? structuredClone(found) : null
  }

  async saveReport(report: HourlyReportRow): Promise<void> {
    const current = this.reports.get(report.id)
    if (current) this.reports.set(report.id, structuredClone({ ...report, messageId: current.messageId, postedAt: current.postedAt }))
  }

  async changedSince(groupJid: string, since: Date): Promise<HourlyReportRow[]> {
    const after = (at: Date | null) => at !== null && at.getTime() > since.getTime()
    return [...this.reports.values()]
      .filter((row) => row.groupJid === groupJid && (after(row.deletedAt) || after(row.editedAt)))
      .sort((a, b) => a.postedAt.getTime() - b.postedAt.getTime())
      .map((row) => structuredClone(row))
  }

  async reportBefore(groupJid: string, before: Date): Promise<HourlyReportRow | null> {
    const found = [...this.reports.values()]
      .filter((row) => row.groupJid === groupJid && row.postedAt.getTime() < before.getTime() && !row.deletedAt)
      .sort((a, b) => b.postedAt.getTime() - a.postedAt.getTime())[0]
    return found ? structuredClone(found) : null
  }

  async createRun(run: HourlyRun): Promise<boolean> {
    if (this.runs.has(run.id)) return false
    this.runs.set(run.id, structuredClone(run))
    return true
  }

  async saveRun(run: HourlyRun): Promise<void> {
    if (this.runs.has(run.id)) this.runs.set(run.id, structuredClone(run))
  }

  async getRun(id: string): Promise<HourlyRun | null> {
    const run = this.runs.get(id)
    return run ? structuredClone(run) : null
  }

  async latestRun(groupJid: string): Promise<HourlyRun | null> {
    const found = [...this.runs.values()]
      .filter((row) => row.groupJid === groupJid)
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0]
    return found ? structuredClone(found) : null
  }
}
