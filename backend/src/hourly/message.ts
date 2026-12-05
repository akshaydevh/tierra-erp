import { reasonKey, type BulkReason } from './parse'
import type { HourlyReportRow } from './store'

// The hourly output post, laid out as JP gave it (2026-12-04): title, day and start, the latest hour's packed kg in
// bold, then a monospace table of the run so far, one row per report (Packed, Bulk, Total kg), the run's total
// ("Shift") and kg per hour, then the bulk bags added with the reason QC gave and QC's notes. A row covers the time from
// the report before it (or the run's start) to its own report: reports come 50-95 min apart, so rows are not rounded to
// clock hours. Packed is the row's total less its bulk kg, so each row adds up as the table shows it; bulk goes down when
// bags are packed into pouches. Rows are labelled with the report's time ("Till 10:49") rather than a range.
//
// Readable on a phone (first post, 2026-12-04 19:15): WhatsApp turned rows of figures one space apart ("49 133.4 24.0
// 157.4") into phone-number links, and a phone shows about 27 monospace characters before wrapping. So the columns are
// split by "|", which no phone number has, and the figures are whole kg (the kg are nominal, pouches x pack weight):
// the grid is 26 characters wide.

const IST = 'Asia/Kolkata'
const KG = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 })
const CLOCK = new Intl.DateTimeFormat('en-US', { timeZone: IST, hour: 'numeric', minute: '2-digit', hour12: true })
const DAY = new Intl.DateTimeFormat('en-GB', { timeZone: IST, day: 'numeric', month: 'short' })

/** To the kg, halves away from zero (-399.5 is -400, as 399.5 is 400). */
const whole = (value: number) => Math.sign(value) * Math.round(Math.abs(value))

/** "9:41" / "11" (on the hour) and "AM" / "PM", India time. */
function clockParts(at: Date): { time: string; half: string } {
  const parts = CLOCK.formatToParts(at)
  const hour = parts.find((part) => part.type === 'hour')?.value ?? ''
  const minute = parts.find((part) => part.type === 'minute')?.value ?? '00'
  const half = (parts.find((part) => part.type === 'dayPeriod')?.value ?? '').toUpperCase()
  return { time: minute === '00' ? hour : `${hour}:${minute}`, half }
}

/** "1:45–2:59 PM", "11:50 AM–12:55 PM", "10:49 AM" when the start is not known. */
export function span(from: Date | null, to: Date): string {
  const end = clockParts(to)
  if (!from) return `${end.time} ${end.half}`
  const start = clockParts(from)
  return start.half === end.half ? `${start.time}–${end.time} ${end.half}` : `${start.time} ${start.half}–${end.time} ${end.half}`
}

/** "9:41 am" (the header's from time) as "9:41 AM", "11:00 am" as "11 AM". */
function startText(fromText: string): string {
  return fromText.replace(/:00(?=\s)/, '').toUpperCase()
}

export type OutputRow = {
  /** The report before this one, or the run's start; null when neither is known. */
  from: Date | null
  to: Date
  packedKg: number
  bulkKg: number
  totalKg: number
  /** Bulk bags added in this row, per reason QC gave. */
  bagsAdded: BulkReason[]
  /** The report's total is lower than the one before it. */
  lower: boolean
}

/** One row per report of the run, oldest first, each to the kg. */
export function outputRows(chain: HourlyReportRow[]): OutputRow[] {
  return chain.map((report, index) => {
    const previous = index > 0 ? chain[index - 1]! : null
    const totalKg = whole(report.deltaKg ?? report.totalKg)
    const bulkKg = whole((report.bulkKg ?? 0) - (previous?.bulkKg ?? 0))
    const from = report.minutes !== null ? new Date(report.postedAt.getTime() - report.minutes * 60_000) : (previous?.postedAt ?? null)
    const before = new Map((previous?.bulkReasons ?? []).map((entry) => [reasonKey(entry.reason), entry.bags]))
    const bagsAdded = report.bulkReasons
      .map((entry) => ({ reason: entry.reason, bags: entry.bags - (before.get(reasonKey(entry.reason)) ?? 0) }))
      .filter((entry) => entry.bags > 0)
    return { from, to: report.postedAt, packedKg: totalKg - bulkKg, bulkKg, totalKg, bagsAdded, lower: Boolean(previous) && totalKg < 0 }
  })
}

/** A table figure: 1,686, or "-" for nothing. */
const cell = (value: number) => (whole(value) === 0 ? '-' : KG.format(whole(value)))

/**
 *   Till | Packed| Bulk| Total
 *   -----+-------+-----+------
 *   10:49|    133|   24|   157
 *   -----+-------+-----+------
 *   Shift|  1,686|   60| 1,746
 *   Avg/h|    176|    6|   183
 */
function table(rows: OutputRow[]): string {
  const sum = (pick: (row: OutputRow) => number) => rows.reduce((total, row) => total + pick(row), 0)
  const shift = { packed: sum((row) => row.packedKg), bulk: sum((row) => row.bulkKg), total: sum((row) => row.totalKg) }
  const first = rows[0]!.from
  const hours = first ? (rows.at(-1)!.to.getTime() - first.getTime()) / 3_600_000 : 0
  const header = ['Till', 'Packed', 'Bulk', 'Total']
  const body = rows.map((row) => [clockParts(row.to).time, cell(row.packedKg), cell(row.bulkKg), cell(row.totalKg)])
  const totals = [
    ['Shift', cell(shift.packed), cell(shift.bulk), cell(shift.total)],
    // kg per hour of the run so far (not per row: rows are not an hour each)
    ...(hours >= 0.5 ? [['Avg/h', cell(shift.packed / hours), cell(shift.bulk / hours), cell(shift.total / hours)]] : []),
  ]
  const all = [header, ...body, ...totals]
  // the label column as wide as its longest; each figure column one wider, so a figure never touches the bar before it
  const widths = [0, 1, 2, 3].map((column) => Math.max(...all.map((row) => row[column]!.length)) + (column ? 1 : 0))
  const line = (row: string[]) => [row[0]!.padEnd(widths[0]!), ...row.slice(1).map((value, index) => value.padStart(widths[index + 1]!))].join('|')
  const rule = widths.map((width) => '-'.repeat(width)).join('+')
  return [line(header), rule, ...body.map(line), rule, ...totals.map(line)].join('\n')
}

const bagWord = (bags: number) => `${KG.format(bags)} bag${bags === 1 ? '' : 's'}`

/** A report of the run QC deleted or edited since the last post. */
export type ReportChange = { postedAt: Date; kind: 'deleted' | 'edited' }

/** The post for the latest report of `chain` (the run's reports, oldest first). */
export function hourlyText(chain: HourlyReportRow[], changes: ReportChange[] = []): string {
  const report = chain.at(-1)!
  const rows = outputRows(chain)
  const latest = rows.at(-1)!
  const start = rows[0]!.from
  const started = report.fromText ? startText(report.fromText) : start ? span(null, start) : null
  const lines = ['🏭 *Production hourly report*', `${DAY.format(start ?? report.postedAt)}${started ? ` · started ${started}` : ''}`]
  const window = span(latest.from, latest.to)
  // one line on a phone: the hour's bulk kg are in the table
  lines.push(latest.lower ? `*${window}: total ${KG.format(-latest.totalKg)} kg lower*` : `*${window}: ${KG.format(latest.packedKg)} kg packed*`)
  lines.push('```', table(rows), '```')
  for (const change of changes) {
    const when = span(null, change.postedAt)
    lines.push(change.kind === 'deleted' ? `ℹ️ QC deleted the ${when} report, so it is left out.` : `ℹ️ QC edited the ${when} report; the table has the new figures.`)
  }
  if (latest.lower) {
    const previous = chain.at(-2)!
    lines.push(
      `⚠️ ${span(null, report.postedAt)} total ${KG.format(whole(report.totalKg))} kg is lower than ${KG.format(whole(previous.totalKg))} kg at ${span(null, previous.postedAt)}: a correction?`,
    )
  }
  for (const row of rows) {
    if (!row.bagsAdded.length) continue
    lines.push(`⚠️ Bulk ${span(row.from, row.to)}: ${row.bagsAdded.map((entry) => `${bagWord(entry.bags)}, ${entry.reason}`).join(' · ')}`)
  }
  for (const note of report.notes) lines.push(`📝 ${note}`)
  if (report.closing) lines.push('✅ Last report of this run.')
  return lines.join('\n')
}
