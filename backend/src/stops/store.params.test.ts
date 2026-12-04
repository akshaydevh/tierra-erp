import type postgres from 'postgres'
import { describe, expect, it } from 'vitest'
import { stopRow } from '../test/production-stop-store-contract'
import { PgProductionStopStore } from './store'

// The app builds drizzle on the same postgres client as this store, and drizzle swaps the client's timestamp
// serializers for pass-through ones: a Date sent as a parameter reaches the wire as is and the query throws (see
// thickness/store.params.test.ts). This runs without Postgres and checks every parameter is text, a number, a boolean
// or null.

function recordingSql() {
  const params: unknown[] = []
  const tag = (_strings: TemplateStringsArray, ...values: unknown[]) => {
    params.push(...values)
    return Promise.resolve([])
  }
  return { sql: tag as unknown as postgres.Sql, params }
}

const at = new Date('2026-12-03T08:40:00Z')

describe('the Postgres production stop store parameters', () => {
  it('sends times as ISO text, never a Date or an object', async () => {
    const { sql, params } = recordingSql()
    const store = new PgProductionStopStore(sql)
    const stop = stopRow('ps-1', 0, {
      restartedAt: at,
      remindedAt: at,
      closedAt: at,
      loggedAt: at,
      askedAt: at,
      minutes: 25,
      lastQuestion: 'fix',
      causeClear: true,
      causeCategory: 'power',
      fixClear: false,
    })
    await store.createStop(stop)
    await store.saveStop(stop)
    await store.claimRestart('ps-1', {
      restartedAt: at,
      restartMessageId: 'm2',
      restartText: 'Restarted',
      restartedByJid: 'x@s.whatsapp.net',
      restartedByName: null,
      minutes: 25,
      fix: null,
      fixMessageId: null,
      fixByJid: null,
      closedAt: at,
    })
    await store.getStop('ps-1')
    await store.latestStop('qc@g.us')
    await store.latestStop('qc@g.us', 'machine_stop', 'P2')
    await store.recentStops('qc@g.us', at)
    await store.stopByMessage('m1')
    expect(params.length).toBeGreaterThan(40)
    for (const value of params) expect(value === null || ['string', 'number', 'boolean'].includes(typeof value)).toBe(true)
    expect(params).toContain(at.toISOString())
  })
})
