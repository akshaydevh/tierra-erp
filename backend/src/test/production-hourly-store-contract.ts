import type { ExpectStatic } from 'vitest'
import type { HourlyReportRow, HourlyRun, ProductionHourlyStore } from '../hourly/store'

const PRODUCTION = 'production@g.us'
const OTHER = 'other@g.us'
const QC_PHONE = '919800000011@s.whatsapp.net'

const at = (minute: number) => new Date(Date.UTC(2026, 11, 3, 4, minute))

export function reportRow(id: string, minute: number, overrides: Partial<HourlyReportRow> = {}): HourlyReportRow {
  return {
    id,
    groupJid: PRODUCTION,
    messageId: `m-${id}`,
    postedAt: at(minute),
    istDate: '2026-12-03',
    senderJid: QC_PHONE,
    senderName: 'Vishnupriya',
    fromText: '9:45 am',
    closing: false,
    totalKg: 397.5,
    totalFromLines: false,
    bulkBags: 3,
    bulkKg: 30,
    bulkReasons: [],
    notes: [],
    lines: [{ brand: 'Tata Fabsta', grams: 170, variant: null, pouches: 650, kg: 110.5 }],
    previousId: null,
    deltaKg: 397.5,
    minutes: 93,
    deletedAt: null,
    editedAt: null,
    ...overrides,
  }
}

export function runRow(id: string, minute: number, overrides: Partial<HourlyRun> = {}): HourlyRun {
  return {
    id,
    groupJid: PRODUCTION,
    istDate: '2026-12-03',
    status: 'open',
    startedAt: at(minute),
    startSource: 'start_post',
    startMessageId: `start-${id}`,
    anchorAt: at(minute),
    lastReportId: null,
    lastReporterJid: null,
    lastReporterName: null,
    asks: 0,
    escalatedAt: null,
    closedAt: null,
    completed: [],
    pausedAt: null,
    ...overrides,
  }
}

/** The behaviour both hourly production stores share (memory in unit tests, Postgres in pg tests). */
export async function productionHourlyStoreContract(store: ProductionHourlyStore, expect: ExpectStatic): Promise<void> {
  // reports: one per message, read back whole
  expect(await store.reportBefore(PRODUCTION, at(500))).toBeNull()
  expect(await store.createReport(reportRow('r-1', 90))).toBe(true)
  expect(await store.createReport(reportRow('r-1', 90))).toBe(false)
  expect(await store.createReport(reportRow('r-other-id', 90, { messageId: 'm-r-1' }))).toBe(false)
  expect(await store.getReport('r-1')).toEqual(reportRow('r-1', 90))
  expect(await store.getReport('nope')).toBeNull()
  await store.createReport(
    reportRow('r-2', 150, {
      totalKg: 796.75,
      totalFromLines: true,
      bulkBags: 5,
      bulkKg: 60,
      bulkReasons: [{ reason: 'rippened chips for sorting', bags: 2 }],
      notes: ['Machine count shows variation after power failure'],
      closing: true,
      lines: [
        { brand: 'Too Yumm', grams: 65, variant: 'Export', pouches: 1818, kg: 118.17 },
        { brand: null, grams: 170, variant: null, pouches: 2060, kg: 350.2 },
      ],
      previousId: 'r-1',
      deltaKg: 399.25,
      minutes: 76,
    }),
  )
  await store.createReport(reportRow('r-x', 140, { groupJid: OTHER }))
  expect((await store.getReport('r-2'))?.lines).toEqual([
    { brand: 'Too Yumm', grams: 65, variant: 'Export', pouches: 1818, kg: 118.17 },
    { brand: null, grams: 170, variant: null, pouches: 2060, kg: 350.2 },
  ])
  expect(await store.getReport('r-2')).toMatchObject({
    totalKg: 796.75,
    totalFromLines: true,
    bulkBags: 5,
    bulkReasons: [{ reason: 'rippened chips for sorting', bags: 2 }],
    notes: ['Machine count shows variation after power failure'],
    closing: true,
    deltaKg: 399.25,
    minutes: 76,
  })
  // the latest report before a time, in that group only
  expect((await store.reportBefore(PRODUCTION, at(200)))?.id).toBe('r-2')
  expect((await store.reportBefore(PRODUCTION, at(150)))?.id).toBe('r-1')
  expect(await store.reportBefore(PRODUCTION, at(90))).toBeNull()
  expect((await store.reportBefore(OTHER, at(200)))?.id).toBe('r-x')

  // QC edits or deletes a post: found by its message, saved, and a deleted report is out of the run
  expect((await store.reportByMessage('m-r-2'))?.id).toBe('r-2')
  expect(await store.reportByMessage('nope')).toBeNull()
  expect((await store.reportAfter('r-1'))?.id).toBe('r-2')
  expect(await store.reportAfter('r-2')).toBeNull()
  expect(await store.changedSince(PRODUCTION, at(0))).toEqual([])
  const edited: HourlyReportRow = { ...(await store.getReport('r-1'))!, totalKg: 400, deltaKg: 400, notes: ['corrected'], editedAt: at(100) }
  await store.saveReport(edited)
  expect(await store.getReport('r-1')).toEqual(edited)
  await store.saveReport({ ...(await store.getReport('r-2'))!, deletedAt: at(160) })
  expect((await store.reportByMessage('m-r-2'))?.deletedAt).toEqual(at(160))
  expect(await store.reportAfter('r-1')).toBeNull()
  expect((await store.reportBefore(PRODUCTION, at(200)))?.id).toBe('r-1')
  expect((await store.changedSince(PRODUCTION, at(0))).map((row) => row.id)).toEqual(['r-1', 'r-2'])
  expect((await store.changedSince(PRODUCTION, at(100))).map((row) => row.id)).toEqual(['r-2'])
  expect(await store.changedSince(OTHER, at(0))).toEqual([])

  // runs
  expect(await store.latestRun(PRODUCTION)).toBeNull()
  expect(await store.createRun(runRow('run-1', 0))).toBe(true)
  expect(await store.createRun(runRow('run-1', 0))).toBe(false)
  expect(await store.getRun('run-1')).toEqual(runRow('run-1', 0))
  const moved = runRow('run-1', 0, {
    anchorAt: at(90),
    lastReportId: 'r-1',
    lastReporterJid: QC_PHONE,
    lastReporterName: 'Vishnupriya',
    asks: 2,
    escalatedAt: at(165),
    status: 'closed',
    closedAt: at(170),
    completed: [
      { name: 'letstry', grams: 54 },
      { name: '', grams: null },
    ],
    pausedAt: at(100),
  })
  await store.saveRun(moved)
  expect(await store.getRun('run-1')).toEqual(moved)
  await store.createRun(runRow('run-2', 600, { startSource: 'report', startMessageId: 'm-r-9' }))
  await store.createRun(runRow('run-x', 700, { groupJid: OTHER }))
  expect((await store.latestRun(PRODUCTION))?.id).toBe('run-2')
  expect((await store.latestRun(PRODUCTION))?.startSource).toBe('report')
  expect((await store.latestRun(OTHER))?.id).toBe('run-x')
  expect(await store.getRun('nope')).toBeNull()
}
