import { describe, expect, it } from 'vitest'
import type { SapSql } from '../sap/db'
import { productionStatusDay } from './production-status'

// The SQL itself runs against Postgres in the app; here a stand-in answers each query with rows as Postgres returns
// them, to check what the page is told.

type Row = Record<string, unknown>
const at = (hhmm: string, date = '2026-12-04') => new Date(`${date}T${hhmm}:00+05:30`)

function fakeSql(tables: { stops?: Row[]; runs?: Row[]; reports?: Row[]; firstDay?: string | null }): SapSql {
  const stops = tables.stops ?? []
  const runs = tables.runs ?? []
  const reports = tables.reports ?? []
  const latest = (rows: Row[], key: string) => [...rows].sort((a, b) => (b[key] as Date).getTime() - (a[key] as Date).getTime()).slice(0, 1)
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join('?')
    if (query.includes('least(')) return Promise.resolve([{ first_day: tables.firstDay ?? null }])
    if (query.includes('from production_stops where ist_date')) return Promise.resolve(stops.filter((row) => row.ist_date === values[0]))
    if (query.includes('from production_hourly_reports where ist_date')) return Promise.resolve(reports.filter((row) => row.ist_date === values[0]))
    if (query.includes('from production_stops order by')) return Promise.resolve(latest(stops, 'stopped_at'))
    if (query.includes('max(restarted_at)')) {
      const restarts = stops.map((row) => row.restarted_at as Date | null).filter((value): value is Date => Boolean(value))
      return Promise.resolve([{ restarted_at: restarts.sort((a, b) => b.getTime() - a.getTime())[0] ?? null }])
    }
    if (query.includes('from production_hourly_runs')) return Promise.resolve(latest(runs, 'started_at'))
    if (query.includes('from production_hourly_reports order by')) return Promise.resolve(latest(reports, 'posted_at'))
    throw new Error(`unexpected query: ${query}`)
  }
  return tag as unknown as SapSql
}

function stop(id: string, overrides: Row): Row {
  return {
    id,
    ist_date: '2026-12-04',
    status: 'restarted',
    stopped_at: at('10:00'),
    restarted_at: at('10:20'),
    closed_at: at('10:20'),
    minutes: '20',
    stopped_by_name: 'Anjali Suresh',
    restarted_by_name: 'Vishnupriya',
    cause: 'power failure',
    cause_clear: true,
    cause_category: 'power',
    fix: 'UPS reset',
    fix_clear: true,
    logged_at: at('10:25'),
    ...overrides,
  }
}

function report(id: string, postedAt: Date, overrides: Row = {}): Row {
  return {
    id,
    ist_date: '2026-12-04',
    posted_at: postedAt,
    sender_name: 'Albin',
    from_text: '9:45 am',
    closing: false,
    total_kg: '350.2',
    delta_kg: '350.2',
    minutes: '60',
    bulk_bags: null,
    lines: [{ brand: null, grams: 170, variant: null, pouches: 2060, kg: 350.2 }],
    ...overrides,
  }
}

describe("a day's production status", () => {
  it('sums the hourly output and the stops, and says what each stop still needs', async () => {
    const sql = fakeSql({
      firstDay: '2026-11-02',
      stops: [
        stop('ps-1', {}),
        stop('ps-2', { stopped_at: at('13:00'), restarted_at: at('13:45'), minutes: '45', cause: 'issue', cause_clear: false, cause_category: null, fix: null, fix_clear: null, logged_at: null }),
        stop('ps-3', { stopped_at: at('15:00'), status: 'superseded', restarted_at: null, minutes: null, cause: null, cause_clear: null, fix: null, logged_at: null }),
      ],
      runs: [{ status: 'open', started_at: at('09:45'), closed_at: null }],
      reports: [report('r-1', at('10:45')), report('r-2', at('11:50'), { total_kg: '700.4', delta_kg: '350.2', minutes: '65' }), report('r-0', at('23:00', '2026-12-03'), { ist_date: '2026-12-03' })],
    })
    const status = await productionStatusDay(sql, null, at('16:00'))

    expect(status).toMatchObject({ date: '2026-12-04', today: '2026-12-04', firstDay: '2026-11-02' })
    expect(status.output).toEqual({ kg: 700.4, minutes: 125, kgPerHour: 336.2, reports: 2, lastReportAt: at('11:50').toISOString(), runTotalKg: 700.4 })
    expect(status.reports[1]).toMatchObject({ deltaKg: 350.2, minutes: 65, kgPerHour: 323.3, by: 'Albin', lines: [{ grams: 170, pouches: 2060 }] })
    expect(status.stopped).toEqual({ count: 3, minutes: 65, restarted: 2, logged: 1, open: 0 })
    expect(status.stops.map((row) => [row.id, row.minutes, row.missing])).toEqual([
      ['ps-1', 20, []],
      ['ps-2', 45, ['reason', 'fix']],
      ['ps-3', null, []],
    ])
    expect(status.reasons).toEqual([
      { category: 'not_given', stops: 1, minutes: 45 },
      { category: 'power', stops: 1, minutes: 20 },
    ])
    // a run is open and the last stop was restarted at 13:45
    expect(status.now).toEqual({ state: 'running', since: at('13:45').toISOString(), cause: null, lastReportAt: at('11:50').toISOString(), endedAt: null })
  })

  it('says the line is stopped while a stop is open, counting its minutes so far', async () => {
    const sql = fakeSql({
      stops: [stop('ps-1', { status: 'open', stopped_at: at('14:10'), restarted_at: null, closed_at: null, minutes: null, cause: 'low gas pressure', fix: null, fix_clear: null, logged_at: null })],
      runs: [{ status: 'open', started_at: at('09:45'), closed_at: null }],
    })
    const status = await productionStatusDay(sql, '2026-12-04', at('14:40'))
    expect(status.now).toMatchObject({ state: 'stopped', since: at('14:10').toISOString(), cause: 'low gas pressure' })
    expect(status.stops[0]).toMatchObject({ status: 'open', minutes: 30, missing: [] })
    expect(status.stopped).toMatchObject({ minutes: 30, open: 1 })
  })

  it('says the line is idle once the run has closed, and gives no line state for another day', async () => {
    const sql = fakeSql({
      stops: [stop('ps-1', {})],
      runs: [{ status: 'closed', started_at: at('09:45'), closed_at: at('23:45', '2026-12-03') }],
    })
    // the restart at 10:20 came after the run closed: running
    expect((await productionStatusDay(sql, null, at('16:00'))).now?.state).toBe('running')

    const closedLater = fakeSql({ stops: [stop('ps-1', {})], runs: [{ status: 'closed', started_at: at('09:45'), closed_at: at('18:00') }] })
    expect((await productionStatusDay(closedLater, null, at('19:00'))).now).toMatchObject({ state: 'idle', endedAt: at('18:00').toISOString() })

    const yesterday = await productionStatusDay(closedLater, '2026-12-03', at('19:00'))
    expect(yesterday).toMatchObject({ date: '2026-12-03', now: null, stops: [], reports: [], output: { kg: 0, kgPerHour: null, reports: 0 } })
  })

  it('an old open stop is not the line state now', async () => {
    const sql = fakeSql({ stops: [stop('ps-1', { status: 'open', stopped_at: at('01:00', '2026-12-03'), ist_date: '2026-12-03', restarted_at: null, minutes: null })] })
    expect((await productionStatusDay(sql, null, at('16:00'))).now).toMatchObject({ state: 'idle', since: null })
  })
})
