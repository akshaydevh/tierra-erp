import { ALERT_OFF_PCT, type CheckStats } from './stats'
import type { Stage, StageTarget } from './target'

// What the dedicated group sees for each check, and the alert the admin (Alex) gets when too many slices are
// expected off-band. WhatsApp formatting: *bold*.

export type ReportInput = {
  stage: Stage
  /** When the first photo was posted. */
  at: Date
  senderName: string | null
  /** The check's day, YYYY-MM-DD (IST). */
  istDate: string
  target: { brands: string | null; istDate: string } | null
  stageTarget: StageTarget | null
  /** The readings used, in photo order. */
  values: number[]
  /** Photos left out of the numbers, and why. */
  leftOut: Array<{ photo: number; note: string }>
  stats: CheckStats | null
  /** Set when the caption named the other stage than the photos show. */
  captionNote: string | null
}

const STAGE_NAME: Record<Stage, string> = { rm: 'RM thickness', fg: 'FG thickness' }

const IST_TIME = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true })
const SHORT_DATE = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' })

export function istTime(at: Date): string {
  return IST_TIME.format(at).replace(/\s*(am|pm)$/i, (_, half: string) => ` ${half.toUpperCase()}`)
}

function shortDate(isoDate: string): string {
  return SHORT_DATE.format(new Date(`${isoDate}T00:00:00Z`))
}

/** 1.5 → "1.5", 1.65 → "1.65": a target as QC writes it. */
function mm(value: number): string {
  return String(Math.round(value * 100) / 100)
}

const two = (value: number) => value.toFixed(2)

function targetLine(input: ReportInput): string {
  const { stageTarget, target } = input
  if (!stageTarget || !target) return 'No target posted yet, so the band is not checked.'
  const range =
    stageTarget.min !== null && stageTarget.max !== null
      ? `Target ${mm(stageTarget.min)}–${mm(stageTarget.max)} mm (middle ${mm(stageTarget.mean)})`
      : `Target ${mm(stageTarget.mean)} mm (no range given)`
  const parts = [range]
  if (target.brands) parts.push(target.brands)
  if (target.istDate !== input.istDate) parts.push(`posted ${shortDate(target.istDate)}, none today`)
  return parts.join(' · ')
}

function offTargetText(offTarget: number | null, label: string): string | null {
  if (offTarget === null || Math.abs(offTarget) < 0.005) return null
  return `${two(Math.abs(offTarget))} ${offTarget > 0 ? 'above' : 'below'} the ${label}`
}

function bandLine(stats: CheckStats, stageTarget: StageTarget | null): string | null {
  if (stats.outOfBand === null || stats.expectedOffPct === null) {
    const off = offTargetText(stats.offTarget, 'target')
    return off ? `Average is ${off}.` : null
  }
  const inBand = stats.outOfBand === 0 ? `All ${stats.n} in band` : `${stats.outOfBand} of ${stats.n} outside the band`
  const flag = stats.expectedOffPct > ALERT_OFF_PCT ? ' ⚠️' : ''
  const off = offTargetText(stats.offTarget, 'middle')
  return `${inBand} · about ${stats.expectedOffPct}% of slices expected off-band${flag}${off && stageTarget ? ` · average ${off}` : ''}`
}

function leftOutLine(leftOut: ReportInput['leftOut']): string | null {
  if (!leftOut.length) return null
  const items = leftOut.map((item) => `photo ${item.photo} (${item.note})`)
  return `Left out: ${items.join(', ')}`
}

/** The post for the dedicated group. */
export function reportText(input: ReportInput): string {
  const head = [`*${STAGE_NAME[input.stage]}*`, istTime(input.at), input.senderName].filter(Boolean).join(' · ')
  const lines = [head, targetLine(input)]
  if (input.captionNote) lines.push(input.captionNote)
  const readings = input.values.map(two).join(' ')
  if (!input.stats) {
    lines.push(
      input.values.length
        ? `Only ${input.values.length} photo${input.values.length === 1 ? '' : 's'} could be read (${readings}), so no average or SD.`
        : 'None of the photos could be read, so no average or SD.',
    )
  } else {
    const { stats } = input
    lines.push(`Readings (${stats.n}): ${readings}`)
    lines.push(`Average *${two(stats.mean)}* · SD *${two(stats.sd)}* · lowest ${two(stats.min)} · highest ${two(stats.max)}`)
    const band = bandLine(stats, input.stageTarget)
    if (band) lines.push(band)
  }
  const leftOut = leftOutLine(input.leftOut)
  if (leftOut) lines.push(leftOut)
  return lines.join('\n')
}

/** The admin's alert: more than ALERT_OFF_PCT % of slices expected outside the band. */
export function alertText(input: ReportInput & { groupName: string | null }): string {
  const stats = input.stats!
  const lines = [
    `⚠️ *Thickness alert* · ${input.stage.toUpperCase()} · ${istTime(input.at)}`,
    `About ${stats.expectedOffPct}% of slices are expected outside the band (alert above ${ALERT_OFF_PCT}%).`,
    targetLine(input),
    `Average ${two(stats.mean)}${stats.offTarget !== null && Math.abs(stats.offTarget) >= 0.005 ? ` (${offTargetText(stats.offTarget, 'middle')})` : ''} · SD ${two(stats.sd)}`,
    `Readings: ${input.values.map(two).join(' ')}`,
  ]
  const by = [input.senderName ? `Posted by ${input.senderName}` : 'Posted', input.groupName ? `in ${input.groupName}` : null]
  lines.push(`${by.filter(Boolean).join(' ')}.`)
  return lines.join('\n')
}
