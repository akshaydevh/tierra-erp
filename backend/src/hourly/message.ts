import { reasonKey, type BulkReason } from './parse'
import type { HourlyReportRow } from './store'

// The hourly output post, laid out as JP gave it (2026-12-04): title, day and start, the latest hour's packed kg in
// bold, then a monospace table of the run so far, one row per report (Packed, Bulk, Total kg), the run's total
// ("Shift") and kg per hour, then the bulk bags added with the reason QC gave and QC's notes. A row covers the time from
// the report before it (or the run's start) to its own report: reports come 50-95 min apart, so rows are not rounded to
// clock hours. Packed is the row's total less its bulk kg, so each row adds up as the table shows it; bulk goes down when
// bags are packed into pouches. Rows are labelled with the report's time ("Till 10:49") rather than a range, and columns
// are one space apart: on the 2026 reports that keeps 98% of tables within 30 characters, what a phone shows unwrapped
// (ranges such as "10:49-12:24" made the median table 34 wide).

const IST = 'Asia/Kolkata'
const KG = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
const SHORT_KG = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 1 })
const CLOCK = new Intl.DateTimeFormat('en-US', { timeZone: IST, hour: 'numeric', minute: '2-digit', hour12: true })
const DAY = new Intl.DateTimeFormat('en-GB', { timeZone: IST, day: 'numeric', month: 'short' })

/** To 0.1, halves away from zero (-399.25 is -399.3, as 399.25 is 399.3). */
const tenth = (value: number) => (Math.sign(value) * Math.round(Math.abs(value) * 10)) / 10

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

/** One row per report of the run, oldest first, each to 0.1 kg. */
export function outputRows(chain: HourlyReportRow[]): OutputRow[] {
  return chain.map((report, index) => {
    const previous = index > 0 ? chain[index - 1]! : null
    const totalKg = tenth(report.deltaKg ?? report.totalKg)
    const bulkKg = tenth((report.bulkKg ?? 0) - (previous?.bulkKg ?? 0))
    const from = report.minutes !== null ? new Date(report.postedAt.getTime() - report.minutes * 60_000) : (previous?.postedAt ?? null)
    const before = new Map((previous?.bulkReasons ?? []).map((entry) => [reasonKey(entry.reason), entry.bags]))
    const bagsAdded = report.bulkReasons
      .map((entry) => ({ reason: entry.reason, bags: entry.bags - (before.get(reasonKey(entry.reason)) ?? 0) }))
      .filter((entry) => entry.bags > 0)
    return { from, to: report.postedAt, packedKg: tenth(totalKg - bulkKg), bulkKg, totalKg, bagsAdded, lower: Boolean(previous) && totalKg < -0.5 }
  })
}

/** A table figure: 1,161.8, or "-" for nothing. */
const cell = (value: number) => (Math.abs(value) < 0.05 ? '-' : KG.format(value))

function table(rows: OutputRow[]): string {
  const sum = (pick: (row: OutputRow) => number) => tenth(rows.reduce((total, row) => total + pick(row), 0))
  const shift = { packed: sum((row) => row.packedKg), bulk: sum((row) => row.bulkKg), total: sum((row) => row.totalKg) }
  const first = rows[0]!.from
  const hours = first ? (rows.at(-1)!.to.getTime() - first.getTime()) / 3_600_000 : 0
  const cells: Array<string[] | null> = [
    ['Till', 'Packed', 'Bulk', 'Total'],
    ...rows.map((row) => [clockParts(row.to).time, cell(row.packedKg), cell(row.bulkKg), cell(row.totalKg)]),
    null,
    ['Shift', cell(shift.packed), cell(shift.bulk), cell(shift.total)],
    // kg per hour of the run so far (not per row: rows are not an hour each)
    ...(hours >= 0.5 ? [null, ['Avg/hr', cell(shift.packed / hours), cell(shift.bulk / hours), cell(shift.total / hours)]] : []),
  ]
  const widths = [0, 1, 2, 3].map((column) => Math.max(...cells.map((row) => row?.[column]?.length ?? 0)))
  return cells
    .map((row) => (row ? [row[0]!.padEnd(widths[0]!), ...row.slice(1).map((value, index) => value.padStart(widths[index + 1]!))].join(' ') : ''))
    .join('\n')
}

const bagWord = (bags: number) => `${SHORT_KG.format(bags)} bag${bags === 1 ? '' : 's'}`

/** The post for the latest report of `chain` (the run's reports, oldest first). */
export function hourlyText(chain: HourlyReportRow[]): string {
  const report = chain.at(-1)!
  const rows = outputRows(chain)
  const latest = rows.at(-1)!
  const start = rows[0]!.from
  const started = report.fromText ? startText(report.fromText) : start ? span(null, start) : null
  const lines = ['🏭 *Production hourly report*', `${DAY.format(start ?? report.postedAt)}${started ? ` · started ${started}` : ''}`]
  const window = span(latest.from, latest.to)
  if (latest.lower) {
    lines.push(`*${window}: total ${KG.format(-latest.totalKg)} kg lower*`)
  } else {
    const bulk = latest.bulkKg >= 0.05 ? ` + ${SHORT_KG.format(latest.bulkKg)} kg bulk` : ''
    lines.push(`*${window}: ${SHORT_KG.format(latest.packedKg)} kg packed${bulk}*`)
  }
  lines.push('```', table(rows), '```')
  if (latest.lower) {
    const previous = chain.at(-2)!
    lines.push(
      `⚠️ ${span(null, report.postedAt)} total ${SHORT_KG.format(report.totalKg)} kg is lower than ${SHORT_KG.format(previous.totalKg)} kg at ${span(null, previous.postedAt)}: a correction?`,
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
