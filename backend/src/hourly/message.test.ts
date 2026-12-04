import { describe, expect, it } from 'vitest'
import { reportRow } from '../test/production-hourly-store-contract'
import { hourlyText, outputRows, span } from './message'
import type { HourlyReportRow } from './store'

const ist = (time: string, day = '2026-12-04') => new Date(`${day}T${time}:00+05:30`)

/** A run's reports, each cumulative since `fromText`, linked to the one before as the workflow saves them. */
function run(fromText: string, start: Date, reports: Array<{ at: Date } & Partial<HourlyReportRow>>): HourlyReportRow[] {
  const chain: HourlyReportRow[] = []
  reports.forEach((report, index) => {
    const previous = chain[index - 1]
    const totalKg = report.totalKg ?? 0
    chain.push(
      reportRow(`r${index + 1}`, 0, {
        postedAt: report.at,
        fromText,
        bulkBags: null,
        bulkKg: null,
        lines: [],
        ...report,
        previousId: previous?.id ?? null,
        deltaKg: Math.round((totalKg - (previous?.totalKg ?? 0)) * 1000) / 1000,
        minutes: (report.at.getTime() - (previous?.postedAt ?? start).getTime()) / 60_000,
      }),
    )
  })
  return chain
}

describe('the hourly output post', () => {
  it('lays out the run as JP gave it: the latest hour packed, a row per report, the shift and kg per hour', () => {
    const chain = run('11:00 am', ist('11:00'), [
      { at: ist('12:00'), totalKg: 305.9, bulkBags: 1, bulkKg: 12 },
      { at: ist('13:00'), totalKg: 618.3, bulkBags: 1, bulkKg: 12 },
      { at: ist('14:00'), totalKg: 915.3, bulkBags: 2, bulkKg: 22, bulkReasons: [{ reason: 'low flavour', bags: 1 }] },
      { at: ist('15:00'), totalKg: 1183.8, bulkBags: 2, bulkKg: 22, bulkReasons: [{ reason: 'low flavour', bags: 1 }] },
    ])
    expect(hourlyText(chain)).toBe(
      [
        '🏭 *Production hourly report*',
        '4 Dec · started 11 AM',
        '*2–3 PM: 268.5 kg packed*',
        '```',
        // each row is the output till that report (JP's sample had clock hours "11-12": see message.ts on width)
        'Till    Packed Bulk   Total',
        '12       293.9 12.0   305.9',
        '1        312.4    -   312.4',
        '2        287.0 10.0   297.0',
        '3        268.5    -   268.5',
        '',
        'Shift  1,161.8 22.0 1,183.8',
        '',
        // 1,161.8 / 4 h = 290.45 and 1,183.8 / 4 = 295.95, rounded (the sample had them cut to 290.4 and 295.9)
        'Avg/hr   290.5  5.5   296.0',
        '```',
        // the bag added in that hour, with the reason QC gave; the reason repeated in later reports is not news
        '⚠️ Bulk 1–2 PM: 1 bag, low flavour',
      ].join('\n'),
    )
  })

  it('shows each row as the time it covers, however far apart the reports came', () => {
    const chain = run('9:41 am', ist('09:41'), [
      { at: ist('10:49'), totalKg: 157.38, bulkBags: 2, bulkKg: 24 },
      { at: ist('12:24'), totalKg: 607.446, bulkBags: 0, bulkKg: null },
      { at: ist('13:45'), totalKg: 763.18, bulkBags: 0, bulkKg: null },
    ])
    expect(outputRows(chain).map((row) => [span(row.from, row.to), row.packedKg, row.bulkKg, row.totalKg])).toEqual([
      ['9:41–10:49 AM', 133.4, 24, 157.4],
      // the bulk bags are gone from the next report's total: the row says so rather than hiding it
      ['10:49 AM–12:24 PM', 474.1, -24, 450.1],
      ['12:24–1:45 PM', 155.7, 0, 155.7],
    ])
    const text = hourlyText(chain)
    expect(text).toContain('*12:24–1:45 PM: 155.7 kg packed*')
    expect(text).toContain('\n10:49   133.4  24.0 157.4\n')
    // 763.2 kg in 4 h 4 min; the bulk bags came and went
    expect(text).toContain('\nShift   763.2     - 763.2\n\nAvg/hr  187.7     - 187.7\n')
  })

  it('adds the bags of each reason added in an hour, the latest notes and the last report of the run', () => {
    const chain = run('8:00 pm', ist('20:00'), [
      { at: ist('21:00'), totalKg: 300, bulkBags: 2, bulkKg: 30, bulkReasons: [{ reason: 'rippened chips for sorting', bags: 2 }], notes: ['old note'] },
      {
        at: ist('22:05'),
        totalKg: 600,
        bulkBags: 5,
        bulkKg: 75,
        bulkReasons: [
          { reason: 'Rippened chips for sorting', bags: 3 },
          { reason: 'oily chips', bags: 2 },
        ],
        notes: ['Machine count shows variation after power failure'],
        closing: true,
      },
    ])
    const text = hourlyText(chain)
    expect(text).toContain('*9–10:05 PM: 255 kg packed + 45 kg bulk*')
    expect(text.split('\n').slice(-4)).toEqual([
      '⚠️ Bulk 8–9 PM: 2 bags, rippened chips for sorting',
      '⚠️ Bulk 9–10:05 PM: 1 bag, Rippened chips for sorting · 2 bags, oily chips',
      '📝 Machine count shows variation after power failure',
      '✅ Last report of this run.',
    ])
  })

  it('crosses midnight, and leaves out kg per hour before half an hour of production', () => {
    const night = run('11:40 pm', ist('23:40', '2026-12-03'), [{ at: ist('00:05'), totalKg: 40 }])
    const text = hourlyText(night)
    expect(text.split('\n').slice(0, 3)).toEqual(['🏭 *Production hourly report*', '3 Dec · started 11:40 PM', '*11:40 PM–12:05 AM: 40 kg packed*'])
    expect(text).toContain('\n12:05   40.0    -  40.0\n')
    expect(text).not.toContain('Avg/hr')
  })
})
