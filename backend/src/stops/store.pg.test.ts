import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connect, runMigrations, startPostgres, type Connection } from '../test/postgres'
import { productionStopStoreContract } from '../test/production-stop-store-contract'
import { PgProductionStopStore } from './store'

const harness = await startPostgres()
if (harness.skipReason) console.warn(harness.skipReason)
const pg = harness.postgres

describe.skipIf(!pg)('the Postgres production stop store (migration 0023)', () => {
  let conn: Connection

  beforeAll(async () => {
    const url = await pg!.createDatabase('production_stops')
    await runMigrations(url)
    conn = connect(url)
  }, 120_000)

  afterAll(async () => {
    await conn?.close()
    await pg?.stop()
  })

  it('keeps stops as the in-memory store does', async () => {
    await productionStopStoreContract(new PgProductionStopStore(conn.sql), expect)
  })
})
