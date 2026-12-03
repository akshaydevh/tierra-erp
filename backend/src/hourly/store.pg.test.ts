import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connect, runMigrations, startPostgres, type Connection } from '../test/postgres'
import { productionHourlyStoreContract } from '../test/production-hourly-store-contract'
import { PgProductionHourlyStore } from './store'

const harness = await startPostgres()
if (harness.skipReason) console.warn(harness.skipReason)
const pg = harness.postgres

describe.skipIf(!pg)('the Postgres hourly production store (migration 0024)', () => {
  let conn: Connection

  beforeAll(async () => {
    const url = await pg!.createDatabase('production_hourly')
    await runMigrations(url)
    conn = connect(url)
  }, 120_000)

  afterAll(async () => {
    await conn?.close()
    await pg?.stop()
  })

  it('keeps reports and runs as the in-memory store does', async () => {
    await productionHourlyStoreContract(new PgProductionHourlyStore(conn.sql), expect)
  })
})
