import { ALERT_OFF_PCT, SD_FLAG_MM, sdFlagged, type CheckStats } from './stats'
import type { Stage, StageTarget } from './target'

// What the dedicated group sees for each check, and the alert the admin (Alex) gets when too many slices are
// expected off-band. WhatsApp formatting: *bold*, ``` monospace block. The group post follows the layout JP gave on
// 2026-12-03: stage and brand, time and sender, target, mean, the readings five to a row with low / high / SD in a
// monospace block, then the photos skipped. The mean shows only with a range or no target: against a single target
// value the SD is taken around that target (stats.ts), and the mean adds nothing (JP, 2026-12-03). An SD above
// 0.05 mm gets a ⚠️ on its line (JP, 2026-12-07).

export type ReportInput = {
  stage: Stage
  /** When the first photo was posted. */
  at: Date
  senderName: string | null
  /** The check's day, YYYY-MM-DD (IST). */
  istDate: string
  target: { brands: string | null; istDate: string } | null
  stageTarget: StageTarget | null
  /** The readings used, in photo order, with the photo each came from (1-based, as QC sent them). */
  readings: Array<{ photo: number; valueMm: number }>
  /** Photos left out of the numbers, and why. */
  leftOut: Array<{ photo: number; note: string }>
  stats: CheckStats | null
}

const STAGE_NAME: Record<Stage, string> = { rm: 'RM Thickness', fg: 'FG Thickness' }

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

/** The alert's target sentence. */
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

const ROW = 5

/** "🎯 Target: 1.70 mm", or "🎯 Target: 1.50–1.80 mm (mean 1.65)" for a range; yesterday's is labelled. */
function targetText(input: ReportInput): string {
  const { stageTarget, target } = input
  if (!stageTarget || !target) return '🎯 Target: none posted yet'
  const value =
    stageTarget.min !== null && stageTarget.max !== null
      ? `${two(stageTarget.min)}–${two(stageTarget.max)} mm (mean ${two(stageTarget.mean)})`
      : `${two(stageTarget.mean)} mm`
  const stale = target.istDate !== input.istDate ? ` · posted ${shortDate(target.istDate)}, none today` : ''
  return `🎯 Target: ${value}${stale}`
}

/** Only with a range: how many slices fell outside it and the share expected off-band. */
function bandText(stats: CheckStats): string | null {
  if (stats.outOfBand === null || stats.expectedOffPct === null) return null
  const inBand = stats.outOfBand === 0 ? `all ${stats.n} inside` : `${stats.outOfBand} of ${stats.n} outside`
  const flag = stats.expectedOffPct > ALERT_OFF_PCT ? ' ⚠️' : ''
  return `📏 Band: ${inBand} · about ${stats.expectedOffPct}% expected off-band${flag}`
}

/** The first photo holding a value (the lowest or the highest reading). */
function photoOf(readings: ReportInput['readings'], value: number): number | null {
  return readings.find((reading) => Math.abs(reading.valueMm - value) < 1e-9)?.photo ?? null
}

function readingsBlock(readings: ReportInput['readings'], stats: CheckStats): string {
  const rows: string[] = []
  for (let index = 0; index < readings.length; index += ROW) {
    rows.push(readings.slice(index, index + ROW).map((reading) => two(reading.valueMm)).join('  '))
  }
  const at = (value: number) => {
    const photo = photoOf(readings, value)
    return photo === null ? '' : `  (photo ${photo})`
  }
  return ['```', ...rows, '', `Low   ${two(stats.min)}${at(stats.min)}`, `High  ${two(stats.max)}${at(stats.max)}`, `SD    ${two(stats.sd)}${sdFlagged(stats) ? `  ⚠️ above ${two(SD_FLAG_MM)}` : ''}`, '```'].join('\n')
}

function skippedText(leftOut: ReportInput['leftOut']): string | null {
  if (!leftOut.length) return null
  return `⚠️ Photo Id skipped: ${leftOut.map((item) => `${item.photo} (${item.note})`).join(', ')}`
}

/** The post for the dedicated group. */
export function reportText(input: ReportInput): string {
  const lines = [
    [`*${STAGE_NAME[input.stage]}*`, input.target?.brands].filter(Boolean).join(' · '),
    [istTime(input.at), input.senderName].filter(Boolean).join(' · '),
  ]
  lines.push(targetText(input))
  if (!input.stats) {
    const count = input.readings.length
    lines.push(
      count
        ? `Only ${count} photo${count === 1 ? '' : 's'} could be read (${input.readings.map((reading) => two(reading.valueMm)).join('  ')}), so no mean or SD.`
        : 'None of the photos could be read, so no mean or SD.',
    )
  } else {
    const { stats, stageTarget } = input
    const singleTarget = stageTarget !== null && (stageTarget.min === null || stageTarget.max === null)
    if (!singleTarget) lines.push(`📊 Mean: ${two(stats.mean)} mm`)
    const band = bandText(stats)
    if (band) lines.push(band)
    lines.push(`Readings (${stats.n})`)
    lines.push(readingsBlock(input.readings, stats))
  }
  const skipped = skippedText(input.leftOut)
  if (skipped) lines.push(skipped)
  return lines.join('\n')
}

/** For the report groups and the group the photos came in: caliper photos without RM or FG in the caption, not read. */
export function noCaptionText(input: { at: Date; senderName: string | null; photos: number; caption: string | null }): string {
  const photos = `${input.photos} photo${input.photos === 1 ? '' : 's'}`
  const said = input.caption ? `the caption "${input.caption}" does not say RM or FG` : 'there was no caption'
  return [
    '*Thickness* · caption missing',
    [istTime(input.at), input.senderName].filter(Boolean).join(' · '),
    `⚠️ ${photos} of thickness readings, but ${said}, so they were not read.`,
    'Please send them again with the caption *RM thickness* or *FG thickness*.',
  ].join('\n')
}

/** The admin's alert: more than ALERT_OFF_PCT % of slices expected outside the band. */
export function alertText(input: ReportInput & { groupName: string | null }): string {
  const stats = input.stats!
  const lines = [
    `⚠️ *Thickness alert* · ${input.stage.toUpperCase()} · ${istTime(input.at)}`,
    `About ${stats.expectedOffPct}% of slices are expected outside the band (alert above ${ALERT_OFF_PCT}%).`,
    targetLine(input),
    `Average ${two(stats.mean)}${stats.offTarget !== null && Math.abs(stats.offTarget) >= 0.005 ? ` (${offTargetText(stats.offTarget, 'middle')})` : ''} · SD ${two(stats.sd)}${sdFlagged(stats) ? ' ⚠️' : ''}`,
    `Readings: ${input.readings.map((reading) => two(reading.valueMm)).join(' ')}`,
  ]
  const by = [input.senderName ? `Posted by ${input.senderName}` : 'Posted', input.groupName ? `in ${input.groupName}` : null]
  lines.push(`${by.filter(Boolean).join(' ')}.`)
  return lines.join('\n')
}
