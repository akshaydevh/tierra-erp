import { describe, expect, it } from 'vitest'
import type { SapSql } from '../sap/db'
import { productionStatusDay } from './production-status'

// The SQL itself runs against Postgres in the app; here a stand-in answers each query with rows as Postgres returns
// them, to check what the page is told.

type Row = Record<string, unknown>
const at = (hhmm: string, date = '2026-12-04') => new Date(`${date}T${hhmm}:00+05:30`)

function fakeSql(tables: { stops?: Row[]; runs?: Row[]; reports?: Row[]; firstAt?: Date | null }): SapSql {
  const stops = tables.stops ?? []
  const runs = tables.runs ?? []
  const reports = tables.reports ?? []
  const latest = (rows: Row[], key: string) => [...rows].sort((a, b) => (b[key] as Date).getTime() - (a[key] as Date).getTime()).slice(0, 1)
  // from <= key < to, with the times sent as ISO text
  const within = (rows: Row[], key: string, [from, to]: unknown[]) =>
    rows
      .filter((row) => (row[key] as Date) >= new Date(from as string) && (row[key] as Date) < new Date(to as string))
      .sort((a, b) => (a[key] as Date).getTime() - (b[key] as Date).getTime())
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join('?')
    // reports QC deleted are left out (deleted_at is null in every reports query)
    const live = query.includes('deleted_at is null') ? reports.filter((row) => !row.deleted_at) : reports
    if (query.includes('least(')) return Promise.resolve([{ first_at: tables.firstAt ?? null }])
    if (query.includes('where stopped_at >=')) return Promise.resolve(within(stops, 'stopped_at', values))
    if (query.includes('where posted_at >=')) return Promise.resolve(within(live, 'posted_at', values))
    const line = stops.filter((row) => (row.kind ?? 'production_stop') === 'production_stop')
    if (query.includes("from production_stops where kind = 'production_stop' order by")) return Promise.resolve(latest(line, 'stopped_at'))
    if (query.includes("max(restarted_at) as restarted_at from production_stops where kind = 'production_stop'")) {
      const restarts = line.map((row) => row.restarted_at as Date | null).filter((value): value is Date => Boolean(value))
      return Promise.resolve([{ restarted_at: restarts.sort((a, b) => b.getTime() - a.getTime())[0] ?? null }])
    }
    if (query.includes('from production_hourly_runs')) return Promise.resolve(latest(runs, 'started_at'))
    if (query.includes('from production_hourly_reports where deleted_at is null order by')) return Promise.resolve(latest(live, 'posted_at'))
    throw new Error(`unexpected query: ${query}`)
  }
  return tag as unknown as SapSql
}

function stop(id: string, overrides: Row): Row {
  return {
    id,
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

describe("a production day's status", () => {
  it('sums the hourly output and the stops, and says what each stop still needs', async () => {
    const sql = fakeSql({
      // the first post, at 01:30 on 3 Nov, was in the production day of 2 Nov
      firstAt: at('01:30', '2026-11-03'),
      stops: [
        stop('ps-1', {}),
        stop('ps-2', { stopped_at: at('13:00'), restarted_at: at('13:45'), minutes: '45', cause: 'issue', cause_clear: false, cause_category: null, fix: null, fix_clear: null, logged_at: null }),
        stop('ps-3', { stopped_at: at('15:00'), status: 'superseded', restarted_at: null, minutes: null, cause: null, cause_clear: null, fix: null, logged_at: null }),
      ],
      runs: [{ status: 'open', started_at: at('09:45'), closed_at: null }],
      reports: [
        report('r-1', at('10:45')),
        // QC deleted this one (a typo) and posted it again at 11:50: it does not count
        report('r-x', at('11:20'), { total_kg: '1304.1', delta_kg: '953.9', minutes: '35', deleted_at: at('11:30') }),
        report('r-2', at('11:50'), { total_kg: '700.4', delta_kg: '350.2', minutes: '65' }),
        report('r-0', at('23:00', '2026-12-03')),
      ],
    })
    const status = await productionStatusDay(sql, null, at('16:00'))

    expect(status).toMatchObject({
      date: '2026-12-04',
      today: '2026-12-04',
      from: at('07:00').toISOString(),
      to: at('07:00', '2026-12-05').toISOString(),
      firstDay: '2026-11-02',
    })
    expect(status.output).toEqual({ kg: 700.4, minutes: 125, kgPerHour: 336.2, reports: 2, lastReportAt: at('11:50').toISOString(), runTotalKg: 700.4 })
    expect(status.reports[1]).toMatchObject({ deltaKg: 350.2, minutes: 65, kgPerHour: 323.3, by: 'Albin', lines: [{ grams: 170, pouches: 2060 }] })
    expect(status.stopped).toEqual({ count: 3, minutes: 65, restarted: 2, logged: 1, open: 0 })
    expect(status.stops.map((row) => [row.id, row.minutes, row.minutesInAll, row.missing])).toEqual([
      ['ps-1', 20, null, []],
      ['ps-2', 45, null, ['reason', 'fix']],
      ['ps-3', null, null, []],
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
    const sql = fakeSql({ stops: [stop('ps-1', { status: 'open', stopped_at: at('01:00', '2026-12-03'), restarted_at: null, minutes: null })] })
    expect((await productionStatusDay(sql, null, at('16:00'))).now).toMatchObject({ state: 'idle', since: null })
  })

  it('runs from 07:00 to 07:00, so production past midnight counts for the day it started on', async () => {
    const sql = fakeSql({
      stops: [
        stop('before', { stopped_at: at('06:50'), restarted_at: at('06:55'), minutes: '5' }),
        stop('morning', { stopped_at: at('07:10'), restarted_at: at('07:30'), minutes: '20' }),
        // a night stop restarted the next morning: only the time up to 07:00 counts for the day
        stop('night', { stopped_at: at('01:00', '2026-12-05'), restarted_at: at('10:30', '2026-12-05'), minutes: '570', cause: 'no gas', fix: 'cylinder changed' }),
        stop('next', { stopped_at: at('07:00', '2026-12-05'), restarted_at: at('07:15', '2026-12-05'), minutes: '15' }),
      ],
      reports: [
        report('r-06', at('06:50'), { delta_kg: '100' }),
        report('r-23', at('23:00'), { delta_kg: '300' }),
        report('r-00', at('00:45', '2026-12-05'), { delta_kg: '200', closing: true }),
        report('r-07', at('07:00', '2026-12-05'), { delta_kg: '50' }),
      ],
      runs: [{ status: 'closed', started_at: at('21:45'), closed_at: at('00:45', '2026-12-05') }],
    })
    const status = await productionStatusDay(sql, '2026-12-04', at('16:00', '2026-12-05'))
    expect(status).toMatchObject({ date: '2026-12-04', today: '2026-12-05', now: null })
    expect(status.reports.map((row) => row.id)).toEqual(['r-23', 'r-00'])
    expect(status.output).toMatchObject({ kg: 500, reports: 2, lastReportAt: at('00:45', '2026-12-05').toISOString() })
    expect(status.stops.map((row) => [row.id, row.minutes, row.minutesInAll])).toEqual([
      ['morning', 20, null],
      ['night', 360, 570],
    ])
    expect(status.stopped).toMatchObject({ count: 2, minutes: 380 })
    expect(status.reasons).toEqual([{ category: 'power', stops: 2, minutes: 380 }])
  })

  it('before 07:00 the day shown, and the line state, are still the day before', async () => {
    const sql = fakeSql({
      stops: [stop('night', { status: 'open', stopped_at: at('01:00', '2026-12-05'), restarted_at: null, closed_at: null, minutes: null, fix: null, logged_at: null })],
      runs: [{ status: 'open', started_at: at('21:45'), closed_at: null }],
    })
    const status = await productionStatusDay(sql, null, at('02:30', '2026-12-05'))
    expect(status).toMatchObject({ date: '2026-12-04', today: '2026-12-04' })
    expect(status.now).toMatchObject({ state: 'stopped', since: at('01:00', '2026-12-05').toISOString() })
    expect(status.stops[0]).toMatchObject({ id: 'night', status: 'open', minutes: 90, minutesInAll: null })
  })

  it('lists every incident of the day; the line state, time stopped and reasons stay the line\'s own', async () => {
    const sql = fakeSql({
      stops: [
        stop('ps-1', {}),
        stop('pm-1', { kind: 'machine_stop', machine: 'P2', stop_text: 'P2 stopped', stopped_at: at('11:00'), restarted_at: at('11:15'), minutes: '15', cause: 'printer error', cause_category: 'machine_fault', fix: null, fix_clear: null, logged_at: null }),
        stop('pi-1', { kind: 'air_leak', machine: 'P1', status: 'reported', stop_text: 'Airleak observed in P1', stopped_at: at('12:00'), restarted_at: null, minutes: null, cause: null, cause_clear: null, fix: null, fix_clear: null, logged_at: null }),
        stop('pi-2', { kind: 'machine_fault', machine: null, status: 'reported', stop_text: 'Drain conveyor is not working after power failure', stopped_at: at('13:00'), restarted_at: null, minutes: null, cause: 'power failure', cause_clear: true, fix: null, fix_clear: null, logged_at: at('13:00') }),
        // the line stopped later, but this P3 stop is the latest post: the line state reads the line's own stops
        stop('pm-2', { kind: 'machine_stop', machine: 'P3', stop_text: 'P3 stopped', status: 'open', stopped_at: at('15:30'), restarted_at: null, closed_at: null, minutes: null, cause: null, fix: null, fix_clear: null, logged_at: null }),
      ],
      runs: [{ status: 'open', started_at: at('09:45'), closed_at: null }],
    })
    const status = await productionStatusDay(sql, null, at('16:00'))
    expect(status.stops.map((row) => [row.id, row.kind, row.machine, row.missing, row.powerFailure])).toEqual([
      ['ps-1', 'production_stop', null, [], true],
      ['pm-1', 'machine_stop', 'P2', ['fix'], false],
      ['pi-1', 'air_leak', 'P1', ['reason', 'fix'], false],
      ['pi-2', 'machine_fault', null, [], true],
      ['pm-2', 'machine_stop', 'P3', ['reason'], false],
    ])
    expect(status.stops[2]).toMatchObject({ text: 'Airleak observed in P1', status: 'reported', minutes: null })
    expect(status.stopped).toEqual({ count: 1, minutes: 20, restarted: 1, logged: 1, open: 0 })
    expect(status.machines).toEqual({ count: 2, minutes: 45 })
    expect(status.incidents).toEqual({ count: 5, loggable: 4, logged: 2 })
    expect(status.reasons).toEqual([{ category: 'power', stops: 1, minutes: 20 }])
    expect(status.now).toMatchObject({ state: 'running', since: at('10:20').toISOString() })
  })
})
