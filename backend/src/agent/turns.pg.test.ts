import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { agentTurnStoreContract, turnRow } from '../test/agent-turn-store-contract'
import { connect, runMigrations, startPostgres, type Connection } from '../test/postgres'
import { PgAgentTurnStore } from './turns'

const harness = await startPostgres()
if (harness.skipReason) console.warn(harness.skipReason)
const pg = harness.postgres

describe.skipIf(!pg)('the Postgres agent turn store (migration 0030)', () => {
  let conn: Connection

  beforeAll(async () => {
    const url = await pg!.createDatabase('agent_turns')
    await runMigrations(url)
    conn = connect(url)
  }, 120_000)

  afterAll(async () => {
    await conn?.close()
    await pg?.stop()
  })

  it('keeps, finds, lists, counts and prunes turns as the in-memory store does', async () => {
    await agentTurnStoreContract(new PgAgentTurnStore(conn.sql), expect)
  })

  it('refuses a status, channel or audience the table does not know', async () => {
    const store = new PgAgentTurnStore(conn.sql)
    await expect(store.record(turnRow('trn_bad', new Date(), { status: 'maybe' as never }))).rejects.toThrow(/agent_turns_status_check/)
    await expect(store.record(turnRow('trn_bad2', new Date(), { via: 'sms' as never }))).rejects.toThrow(/agent_turns_via_check/)
  })

  it('drops NUL characters, which Postgres refuses in text and jsonb', async () => {
    const store = new PgAgentTurnStore(conn.sql)
    await store.record(
      turnRow('trn_nul', new Date(), {
        question: 'stock\u0000?',
        reply: 'Tierra AI: none\u0000',
        transcript: [{ role: 'tool', tool_call_id: 'c1', content: '{"note":"PDF\u0000text"}' }],
      }),
    )
    expect(await store.find('trn_nul')).toMatchObject({
      question: 'stock?',
      reply: 'Tierra AI: none',
      transcript: [{ role: 'tool', tool_call_id: 'c1', content: '{"note":"PDFtext"}' }],
    })
  })
})
