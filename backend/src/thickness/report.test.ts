import { describe, expect, it } from 'vitest'
import { reportText, type ReportInput } from './report'
import { checkStats } from './stats'

// The FG album Achuu posted at 4:41 PM on 2026-12-02, laid out as JP asked on 2026-12-03.
const VALUES = [1.58, 1.6, 1.8, 1.61, 1.79, 1.84, 1.34, 1.58, 1.86, 1.65, 1.79, 1.75, 1.66, 1.66]

function input(stageTarget: ReportInput['stageTarget']): ReportInput {
  return {
    stage: 'fg',
    at: new Date('2026-12-02T16:41:00+05:30'),
    senderName: 'Achuu😈',
    istDate: '2026-12-02',
    target: { brands: 'Tata Fabsta', istDate: '2026-12-02' },
    stageTarget,
    readings: VALUES.map((valueMm, index) => ({ photo: index + 1, valueMm })),
    leftOut: [{ photo: 15, note: 'not clear' }],
    stats: checkStats(VALUES, stageTarget),
    captionNote: null,
  }
}

describe('the thickness report', () => {
  it('lays out a check against a single target: no mean, and the SD around the target', () => {
    expect(reportText(input({ min: null, max: null, mean: 1.7 }))).toBe(
      [
        '*FG Thickness* · Tata Fabsta',
        '4:41 PM · Achuu😈',
        '🎯 Target: 1.70 mm',
        'Readings (14)',
        '```',
        '1.58  1.60  1.80  1.61  1.79',
        '1.84  1.34  1.58  1.86  1.65',
        '1.79  1.75  1.66  1.66',
        '',
        'Low   1.34  (photo 7)',
        'High  1.86  (photo 9)',
        'SD    0.14',
        '```',
        '⚠️ Photo Id skipped: 15 (not clear)',
      ].join('\n'),
    )
  })

  it('shows the range with its mean and the band against a range', () => {
    const text = reportText(input({ min: 1.5, max: 1.8, mean: 1.65 }))
    expect(text).toContain('🎯 Target: 1.50–1.80 mm (mean 1.65)\n📊 Mean: 1.68 mm\n📏 Band: 3 of 14 outside · about 29% expected off-band ⚠️\nReadings (14)')
  })

  it('names the photo a lowest or highest reading came from when photos before it were skipped', () => {
    const text = reportText({
      ...input({ min: null, max: null, mean: 1.7 }),
      readings: [
        { photo: 2, valueMm: 1.7 },
        { photo: 3, valueMm: 1.62 },
        { photo: 5, valueMm: 1.81 },
      ],
      leftOut: [
        { photo: 1, note: 'not clear' },
        { photo: 4, note: 'shown in in' },
      ],
      stats: checkStats([1.7, 1.62, 1.81], { min: null, max: null, mean: 1.7 }),
    })
    expect(text).toContain('Low   1.62  (photo 3)\nHigh  1.81  (photo 5)')
    expect(text.endsWith('⚠️ Photo Id skipped: 1 (not clear), 4 (shown in in)')).toBe(true)
  })
})
