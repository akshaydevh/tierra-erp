import type { StageTarget } from './target'

// The numbers for one thickness check: QC measures about 10 slices with a caliper. The SD depends on the target
// (agreed with JP 2026-12-03):
// - a single target value (FG 1.7 mm): the spread around that target, √(Σ(x − target)² / n), since that is the
//   thickness QC is cutting to; n, not n − 1, because the centre is given rather than worked out from the readings
// - a range, or no target yet: the sample standard deviation around the readings' average (n − 1)
// "Expected off-band" (a range only) assumes the slices spread normally around their average and gives the share of
// all slices that fall outside the day's band, which a 10-slice range check cannot show.

export type CheckStats = {
  n: number
  mean: number
  /** Around the target with a single target value, else around the mean (see above). */
  sd: number
  min: number
  max: number
  /** Readings outside the band; null without a band. */
  outOfBand: number | null
  /** % of slices expected outside the band; null without a band. */
  expectedOffPct: number | null
  /** Average minus the target (the band's middle, or QC's single value); null without a target. */
  offTarget: number | null
}

/** Too few readings for an SD worth reporting. */
export const MIN_READINGS = 3

/** Alex is told when more than this share of slices is expected outside the band (agreed with JP 2026-12-01). */
export const ALERT_OFF_PCT = 5

/** The report flags an SD above this, whatever the target (JP 2026-12-07). */
export const SD_FLAG_MM = 0.05

/** The SD as the report prints it (two decimals) is above SD_FLAG_MM: 0.06 and up, so "0.05" never shows flagged. */
export function sdFlagged(stats: CheckStats | null): boolean {
  return Boolean(stats && Number(stats.sd.toFixed(2)) > SD_FLAG_MM)
}

/** Standard normal CDF (Abramowitz–Stegun 26.2.17, error below 7.5e-8). */
export function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z))
  const d = 0.3989423 * Math.exp((-z * z) / 2)
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))))
  return z > 0 ? 1 - p : p
}

const round = (value: number, places: number) => {
  const factor = 10 ** places
  return Math.round(value * factor) / factor
}

/** The check's numbers, or null when there are fewer than MIN_READINGS. */
export function checkStats(values: readonly number[], target: StageTarget | null): CheckStats | null {
  if (values.length < MIN_READINGS) return null
  const n = values.length
  const mean = values.reduce((sum, value) => sum + value, 0) / n
  const band = target && target.min !== null && target.max !== null ? { min: target.min, max: target.max } : null
  const sd =
    target && !band
      ? Math.sqrt(values.reduce((sum, value) => sum + (value - target.mean) ** 2, 0) / n)
      : Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1))
  let expectedOffPct: number | null = null
  if (band) {
    // all ten identical: no spread, so off-band is all or nothing
    expectedOffPct =
      sd === 0
        ? mean < band.min || mean > band.max
          ? 100
          : 0
        : (normalCdf((band.min - mean) / sd) + (1 - normalCdf((band.max - mean) / sd))) * 100
  }
  return {
    n,
    mean: round(mean, 3),
    sd: round(sd, 3),
    min: Math.min(...values),
    max: Math.max(...values),
    outOfBand: band ? values.filter((value) => value < band.min || value > band.max).length : null,
    expectedOffPct: expectedOffPct === null ? null : round(expectedOffPct, 1),
    offTarget: target ? round(mean - target.mean, 3) : null,
  }
}

export function needsAlert(stats: CheckStats | null): boolean {
  return Boolean(stats && stats.expectedOffPct !== null && stats.expectedOffPct > ALERT_OFF_PCT)
}
