import type postgres from 'postgres'
import { describe, expect, it } from 'vitest'
import { reportRow, runRow } from '../test/production-hourly-store-contract'
import { PgProductionHourlyStore } from './store'

// The app builds drizzle on the same postgres client as this store, and drizzle swaps the client's timestamp
// serializers for pass-through ones: a Date (or an object) sent as a parameter reaches the wire as is and the query
// throws (see thickness/store.params.test.ts). This runs without Postgres and checks every parameter is plain.

function recordingSql() {
  const params: unknown[] = []
  const tag = (_strings: TemplateStringsArray, ...values: unknown[]) => {
    params.push(...values)
    return Promise.resolve([])
  }
  return { sql: tag as unknown as postgres.Sql, params }
}

const at = new Date('2026-12-03T08:40:00Z')

describe('the Postgres hourly production store parameters', () => {
  it('sends times as ISO text and lines as JSON text, never a Date or an object', async () => {
    const { sql, params } = recordingSql()
    const store = new PgProductionHourlyStore(sql)
    await store.createReport(reportRow('r-1', 0))
    await store.getReport('r-1')
    await store.reportBefore('production@g.us', at)
    const run = runRow('run-1', 0, { escalatedAt: at, closedAt: at, lastReportId: 'r-1', asks: 1 })
    await store.createRun(run)
    await store.saveRun(run)
    await store.getRun('run-1')
    await store.latestRun('production@g.us')
    expect(params.length).toBeGreaterThan(40)
    for (const value of params) expect(value === null || ['string', 'number', 'boolean'].includes(typeof value)).toBe(true)
    expect(params).toContain(at.toISOString())
    expect(params).toContain(JSON.stringify(reportRow('r-1', 0).lines))
  })
})
