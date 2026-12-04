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
        '*2–3 PM: 269 kg packed*',
        '```',
        // each row is the output till that report (JP's sample had clock hours "11-12"), in whole kg with the columns
        // split by bars, so WhatsApp does not read a row of figures as a phone number (see message.ts)
        'Till | Packed| Bulk| Total',
        '-----+-------+-----+------',
        '12   |    294|   12|   306',
        '1    |    312|    -|   312',
        '2    |    287|   10|   297',
        '3    |    269|    -|   269',
        '-----+-------+-----+------',
        'Shift|  1,162|   22| 1,184',
        'Avg/h|    291|    6|   296',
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
      ['9:41–10:49 AM', 133, 24, 157],
      // the bulk bags are gone from the next report's total: the row says so rather than hiding it
      ['10:49 AM–12:24 PM', 474, -24, 450],
      ['12:24–1:45 PM', 156, 0, 156],
    ])
    const text = hourlyText(chain)
    expect(text).toContain('*12:24–1:45 PM: 156 kg packed*')
    expect(text).toContain('\n10:49|    133|   24|   157\n')
    // 763 kg in 4 h 4 min; the bulk bags came and went
    expect(text).toContain('\nShift|    763|    -|   763\nAvg/h|    188|    -|   188\n')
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
    expect(text).toContain('*9–10:05 PM: 255 kg packed*')
    expect(text).toContain('\n10:05|    255|   45|   300\n')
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
    expect(text).toContain('\n12:05|     40|    -|    40\n')
    expect(text).not.toContain('Avg/h')
  })
})
