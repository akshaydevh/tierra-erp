import { productionDay, productionDayWindow } from '../domain/production-day'
import type { ReportLine } from '../hourly/parse'
import { isIsoDay, num, numOrNull, text, timestamp, type SapSql } from '../sap/db'
import type { CauseCategory } from '../stops/reply-check'
import { isPowerFailure, type IncidentKind } from '../stops/rules'

// The production line as QC reports it on WhatsApp, one production day at a time (07:00 to 07:00 India time, see
// domain/production-day.ts): the production incidents (stops/, table production_stops: the line's stops, packing
// machine stops and QC's other incident posts) and the hourly production reports (hourly/, production_hourly_reports
// and _runs). An incident counts for the day it was posted, a report for the day it was posted. The line's state and
// its time stopped come from the line's own stops only. The tables' ist_date columns are calendar days and are not used here. For today, also whether the line
// is running or stopped now, read from the latest stop and the latest run.

/** A stop with no restart for this long is not taken as the line's state now (the stop log leaves it as stale). */
const STALE_MS = 12 * 60 * 60_000

export type LineState = 'stopped' | 'running' | 'idle'

export type LineNow = {
  state: LineState
  /** stopped: when it stopped; running: when the run started or production last restarted; idle: null. */
  since: string | null
  /** The reason posted for the stop the line is in. */
  cause: string | null
  /** The latest hourly report, any day. */
  lastReportAt: string | null
  /** idle: when production last ended (a closing report or "Production completed"). */
  endedAt: string | null
}

export type StopStatus = 'open' | 'restarted' | 'completed' | 'superseded' | 'stale' | 'reported'

export type StatusStop = {
  id: string
  kind: IncidentKind
  /** The packing machine(s): "P2", "P1+P2"; null for the line or when the post names none. */
  machine: string | null
  /** QC's post. */
  text: string
  status: StopStatus
  stoppedAt: string
  restartedAt: string | null
  /** Minutes stopped in this production day; for a stop still open, the minutes so far. Null when no restart was posted. */
  minutes: number | null
  /** Minutes stopped in all, when the stop ran past the day's end at 07:00 (a night stop restarted next morning). */
  minutesInAll: number | null
  stoppedBy: string | null
  restartedBy: string | null
  cause: string | null
  /** Whether the reason is specific; null until it is checked. */
  causeClear: boolean | null
  causeCategory: CauseCategory | null
  fix: string | null
  fixClear: boolean | null
  /** When the time stopped, a specific reason and a specific fix were all in. */
  loggedAt: string | null
  /** What is still needed for it to be logged. */
  missing: Array<'reason' | 'fix'>
  /** A power cut: kept with no question asked. */
  powerFailure: boolean
}

export type StatusReport = {
  id: string
  postedAt: string
  by: string | null
  /** "9:45 am": the run's start as the report's header gives it. */
  fromText: string | null
  closing: boolean
  /** The run's total so far. */
  totalKg: number
  /** kg since the run's previous report (or its start, for the first report). */
  deltaKg: number | null
  minutes: number | null
  kgPerHour: number | null
  bulkBags: number | null
  lines: ReportLine[]
}

export type ProductionStatusDay = {
  /** The production day shown: 07:00 that day to 07:00 the next, India time. */
  date: string
  /** The production day now: before 07:00, yesterday. */
  today: string
  from: string
  to: string
  /** The first production day with a stop or a report. */
  firstDay: string | null
  /** Null for a day other than today. */
  now: LineNow | null
  output: {
    /** kg reported in the production day: the sum of each report's kg since the one before. */
    kg: number
    minutes: number
    kgPerHour: number | null
    reports: number
    lastReportAt: string | null
    /** The latest report's run total. */
    runTotalKg: number | null
  }
  reports: StatusReport[]
  stops: StatusStop[]
  /** The line's stops. */
  stopped: {
    count: number
    /** Minutes stopped in the production day, counting a stop still open until now. */
    minutes: number
    restarted: number
    logged: number
    open: number
  }
  /** Packing machine stops: how many, and the minutes stopped of those restarted or still open. */
  machines: { count: number; minutes: number }
  /** Every incident: how many, how many can be logged (restarted stops and incidents with no restart), how many are. */
  incidents: { count: number; loggable: number; logged: number }
  /** The line's time stopped by kind of reason, most first. */
  reasons: Array<{ category: CauseCategory | 'not_given'; stops: number; minutes: number }>
}

const minutesBetween = (from: Date, to: Date) => Math.round((to.getTime() - from.getTime()) / 6_000) / 10
const rounded = (value: number) => Math.round(value * 10) / 10

function linesFrom(value: unknown): ReportLine[] {
  const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value
  return Array.isArray(parsed) ? (parsed as ReportLine[]) : []
}

function clear(value: unknown): boolean | null {
  return value === null || value === undefined ? null : Boolean(value)
}

/** A stop as the page shows it. Its minutes are cut at the day's end: a stop past 07:00 is mostly the night off. */
function stopFrom(row: Record<string, unknown>, now: Date, dayEnd: Date): StatusStop {
  const status = String(row.status) as StopStatus
  const stoppedAt = new Date(row.stopped_at as Date)
  const restartedAt = timestamp(row.restarted_at)
  const until = status === 'open' ? now : restartedAt ? new Date(restartedAt) : null
  const inAll = status === 'open' ? Math.max(0, minutesBetween(stoppedAt, now)) : numOrNull(row.minutes)
  const pastEnd = until !== null && inAll !== null && until > dayEnd
  const cause = text(row.cause)
  const causeClear = clear(row.cause_clear)
  const fix = text(row.fix)
  const fixClear = clear(row.fix_clear)
  const powerFailure = isPowerFailure(cause)
  const missing: StatusStop['missing'] = []
  if (!powerFailure && (status === 'open' || status === 'restarted' || status === 'reported') && (!cause || causeClear === false)) missing.push('reason')
  if (!powerFailure && (status === 'restarted' || status === 'reported') && (!fix || fixClear === false)) missing.push('fix')
  return {
    id: String(row.id),
    kind: (text(row.kind) ?? 'production_stop') as IncidentKind,
    machine: text(row.machine),
    text: text(row.stop_text) ?? '',
    status,
    stoppedAt: stoppedAt.toISOString(),
    restartedAt,
    minutes: pastEnd ? Math.max(0, minutesBetween(stoppedAt, dayEnd)) : inAll,
    minutesInAll: pastEnd ? inAll : null,
    stoppedBy: text(row.stopped_by_name),
    restartedBy: text(row.restarted_by_name),
    cause,
    causeClear,
    causeCategory: (text(row.cause_category) as CauseCategory | null) ?? null,
    fix,
    fixClear,
    loggedAt: timestamp(row.logged_at),
    missing,
    powerFailure,
  }
}

function reportFrom(row: Record<string, unknown>): StatusReport {
  const deltaKg = numOrNull(row.delta_kg)
  const minutes = numOrNull(row.minutes)
  return {
    id: String(row.id),
    postedAt: timestamp(row.posted_at) as string,
    by: text(row.sender_name),
    fromText: text(row.from_text),
    closing: Boolean(row.closing),
    totalKg: num(row.total_kg),
    deltaKg,
    minutes,
    kgPerHour: deltaKg !== null && minutes ? rounded((deltaKg / minutes) * 60) : null,
    bulkBags: numOrNull(row.bulk_bags),
    lines: linesFrom(row.lines),
  }
}

/** Whether the line is stopped, running or idle now, from the latest stop, restart, run and report in any group. */
export async function lineNow(sql: SapSql, now: Date): Promise<LineNow> {
  const [[stop], [restart], [run], [report]] = await Promise.all([
    sql`select status, stopped_at, closed_at, cause from production_stops where kind = 'production_stop' order by stopped_at desc limit 1`,
    sql`select max(restarted_at) as restarted_at from production_stops where kind = 'production_stop'`,
    sql`select status, started_at, closed_at from production_hourly_runs order by started_at desc limit 1`,
    sql`select posted_at from production_hourly_reports where deleted_at is null order by posted_at desc limit 1`,
  ])
  const lastReportAt = timestamp(report?.posted_at)
  const recent = (at: unknown) => at != null && now.getTime() - new Date(at as Date).getTime() < STALE_MS
  if (stop?.status === 'open' && recent(stop.stopped_at)) {
    return { state: 'stopped', since: timestamp(stop.stopped_at), cause: text(stop.cause), lastReportAt, endedAt: null }
  }
  const restartedAt = recent(restart?.restarted_at) ? new Date(restart.restarted_at as Date) : null
  if (run?.status === 'open') {
    const startedAt = new Date(run.started_at as Date)
    const since = restartedAt && restartedAt > startedAt ? restartedAt : startedAt
    return { state: 'running', since: since.toISOString(), cause: null, lastReportAt, endedAt: null }
  }
  // production ended: the run's closing report, or "Production completed" during a stop
  const ends = [run?.closed_at, stop?.status === 'completed' ? stop.closed_at : null]
    .filter((at) => at != null)
    .map((at) => new Date(at as Date))
    .sort((a, b) => b.getTime() - a.getTime())
  const ended = ends[0] ?? null
  if (restartedAt && (!ended || ended < restartedAt)) {
    return { state: 'running', since: restartedAt.toISOString(), cause: null, lastReportAt, endedAt: null }
  }
  return { state: 'idle', since: null, cause: null, lastReportAt, endedAt: ended ? ended.toISOString() : null }
}

/** One production day as QC posted it (07:00 to 07:00 India time). Without a date: the production day now. */
export async function productionStatusDay(sql: SapSql, asked: string | null | undefined, now: Date = new Date()): Promise<ProductionStatusDay> {
  const today = productionDay(now)
  const date = isIsoDay(asked) ? asked : today
  const { from, to } = productionDayWindow(date)
  // times go as ISO text cast to timestamptz (drizzle swaps the client's timestamp serializers, see stops/store.ts)
  const [[range], stopRows, reportRows, current] = await Promise.all([
    sql`select least((select min(stopped_at) from production_stops), (select min(posted_at) from production_hourly_reports where deleted_at is null)) as first_at`,
    sql`
      select * from production_stops
      where stopped_at >= ${from.toISOString()}::timestamptz and stopped_at < ${to.toISOString()}::timestamptz
      order by stopped_at`,
    sql`
      select id, posted_at, sender_name, from_text, closing, total_kg, delta_kg, minutes, bulk_bags, lines
      from production_hourly_reports
      where posted_at >= ${from.toISOString()}::timestamptz and posted_at < ${to.toISOString()}::timestamptz and deleted_at is null
      order by posted_at`,
    date === today ? lineNow(sql, now) : Promise.resolve(null),
  ])
  const incidents = stopRows.map((row) => stopFrom(row, now, to))
  const stops = incidents.filter((stop) => stop.kind === 'production_stop')
  const machineStops = incidents.filter((stop) => stop.kind === 'machine_stop')
  const counts = (stop: StatusStop) => stop.status === 'open' || stop.status === 'restarted'
  const reports = reportRows.map(reportFrom)

  const counted = reports.filter((report) => report.deltaKg !== null)
  const outputKg = counted.reduce((sum, report) => sum + (report.deltaKg ?? 0), 0)
  const outputMinutes = counted.reduce((sum, report) => sum + (report.minutes ?? 0), 0)
  const last = reports.at(-1) ?? null

  const reasons = new Map<CauseCategory | 'not_given', { stops: number; minutes: number }>()
  for (const stop of stops) {
    if (stop.status === 'superseded' || stop.status === 'stale' || stop.status === 'completed') continue
    const key = stop.cause && stop.causeClear !== false ? (stop.causeCategory ?? 'other') : 'not_given'
    const entry = reasons.get(key) ?? { stops: 0, minutes: 0 }
    entry.stops += 1
    entry.minutes += stop.minutes ?? 0
    reasons.set(key, entry)
  }

  return {
    date,
    today,
    from: from.toISOString(),
    to: to.toISOString(),
    firstDay: range?.first_at != null ? productionDay(new Date(range.first_at as Date)) : null,
    now: current,
    output: {
      kg: rounded(outputKg),
      minutes: rounded(outputMinutes),
      kgPerHour: outputMinutes > 0 ? rounded((outputKg / outputMinutes) * 60) : null,
      reports: reports.length,
      lastReportAt: last?.postedAt ?? null,
      runTotalKg: last?.totalKg ?? null,
    },
    reports,
    stops: incidents,
    stopped: {
      count: stops.length,
      minutes: rounded(stops.reduce((sum, stop) => sum + (counts(stop) ? (stop.minutes ?? 0) : 0), 0)),
      restarted: stops.filter((stop) => stop.status === 'restarted').length,
      logged: stops.filter((stop) => stop.loggedAt).length,
      open: stops.filter((stop) => stop.status === 'open').length,
    },
    machines: {
      count: machineStops.length,
      minutes: rounded(machineStops.reduce((sum, stop) => sum + (counts(stop) ? (stop.minutes ?? 0) : 0), 0)),
    },
    incidents: {
      count: incidents.length,
      loggable: incidents.filter((stop) => stop.status === 'restarted' || stop.status === 'reported').length,
      logged: incidents.filter((stop) => stop.loggedAt).length,
    },
    reasons: [...reasons.entries()]
      .map(([category, entry]) => ({ category, stops: entry.stops, minutes: rounded(entry.minutes) }))
      .sort((a, b) => b.minutes - a.minutes || b.stops - a.stops),
  }
}
