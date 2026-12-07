import { describe, expect, it } from 'vitest'
import { checkStats, needsAlert, normalCdf, sdFlagged, type CheckStats } from './stats'

const BAND_RM = { min: 1.5, max: 1.8, mean: 1.65 }

describe('a thickness check', () => {
  it('works out the 4 Nov 2026 Let\'s Try RM album (read from the caliper photos)', () => {
    const stats = checkStats([1.66, 1.7, 1.62, 1.79, 1.64, 1.63, 1.66, 1.59, 1.64, 1.57], BAND_RM)
    expect(stats).toEqual({ n: 10, mean: 1.65, sd: 0.061, min: 1.57, max: 1.79, outOfBand: 0, expectedOffPct: 1.4, offTarget: 0 })
    expect(needsAlert(stats)).toBe(false)
  })

  it('flags an album whose spread is tight but whose average sits high (JP\'s sample, over 5%)', () => {
    const stats = checkStats([1.65, 1.74, 1.76, 1.76, 1.71, 1.74, 1.71, 1.71, 1.63, 1.79], BAND_RM)
    expect(stats).toMatchObject({ n: 10, mean: 1.72, sd: 0.05, outOfBand: 0, expectedOffPct: 5.4, offTarget: 0.07 })
    expect(needsAlert(stats)).toBe(true)
  })

  it('counts readings outside the band', () => {
    const stats = checkStats([1.44, 1.42, 1.46, 1.37, 1.34, 1.44, 1.3, 1.31, 1.39], { min: 1.1, max: 1.4, mean: 1.25 })
    expect(stats).toMatchObject({ n: 9, mean: 1.386, sd: 0.059, outOfBand: 4, expectedOffPct: 40.4 })
  })

  it('has no band share with a single target value, and no target at all', () => {
    expect(checkStats([1.6, 1.7, 1.8], { min: null, max: null, mean: 1.65 })).toMatchObject({ outOfBand: null, expectedOffPct: null, offTarget: 0.05 })
    expect(checkStats([1.6, 1.7, 1.8], null)).toMatchObject({ outOfBand: null, expectedOffPct: null, offTarget: null, sd: 0.1 })
  })

  it('takes the SD around a single target value, and around the average with a range or no target', () => {
    // prabhath's FG album, 3 Dec 2026 1:22 PM, against FG 1.70 mm: √(0.157 / 11) = 0.119
    const fg = [1.64, 1.76, 1.54, 1.59, 1.67, 1.73, 1.58, 1.47, 1.73, 1.85, 1.56]
    expect(checkStats(fg, { min: null, max: null, mean: 1.7 })).toMatchObject({ n: 11, mean: 1.647, sd: 0.119 })
    expect(checkStats(fg, null)).toMatchObject({ mean: 1.647, sd: 0.112 })
    expect(checkStats(fg, { min: 1.5, max: 1.8, mean: 1.65 })).toMatchObject({ mean: 1.647, sd: 0.112 })
    // readings all on the target: no spread around it, even though their own SD is also 0
    expect(checkStats([1.7, 1.7, 1.7], { min: null, max: null, mean: 1.7 })).toMatchObject({ sd: 0 })
    // tight readings away from the target spread widely around it
    expect(checkStats([1.9, 1.9, 1.9], { min: null, max: null, mean: 1.7 })).toMatchObject({ sd: 0.2 })
  })

  it('needs three readings, and copes with identical ones', () => {
    expect(checkStats([1.6, 1.7], BAND_RM)).toBeNull()
    expect(checkStats([1.7, 1.7, 1.7], BAND_RM)).toMatchObject({ sd: 0, expectedOffPct: 0 })
    expect(checkStats([1.9, 1.9, 1.9], BAND_RM)).toMatchObject({ sd: 0, expectedOffPct: 100, outOfBand: 3 })
  })

  it('flags an SD above 0.05 mm as the report prints it', () => {
    const withSd = (sd: number) => ({ n: 10, mean: 1.7, sd, min: 1.6, max: 1.8, outOfBand: null, expectedOffPct: null, offTarget: null }) satisfies CheckStats
    expect(sdFlagged(withSd(0.05))).toBe(false)
    expect(sdFlagged(withSd(0.054))).toBe(false) // prints 0.05
    expect(sdFlagged(withSd(0.056))).toBe(true) // prints 0.06
    expect(sdFlagged(withSd(0.119))).toBe(true)
    expect(sdFlagged(null)).toBe(false)
  })

  it('uses the standard normal curve', () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 6)
    expect(normalCdf(1.96)).toBeCloseTo(0.975, 3)
    expect(normalCdf(-1.96)).toBeCloseTo(0.025, 3)
  })
})
