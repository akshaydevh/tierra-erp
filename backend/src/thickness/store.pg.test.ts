import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connect, runMigrations, startPostgres, type Connection } from '../test/postgres'
import { thicknessStoreContract } from '../test/thickness-store-contract'
import { PgThicknessStore } from './store'

const harness = await startPostgres()
if (harness.skipReason) console.warn(harness.skipReason)
const pg = harness.postgres

describe.skipIf(!pg)('the Postgres thickness store (migration 0022)', () => {
  let conn: Connection

  beforeAll(async () => {
    const url = await pg!.createDatabase('thickness')
    await runMigrations(url)
    conn = connect(url)
  }, 120_000)

  afterAll(async () => {
    await conn?.close()
    await pg?.stop()
  })

  it('keeps targets, posts and checks as the in-memory store does', async () => {
    await thicknessStoreContract(new PgThicknessStore(conn.sql), expect)
  })
})
