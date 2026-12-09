/**
 * Reads back the agent turns the bot recorded (agent/turns.ts) from the database in DATABASE_URL:
 *
 *   npm run turns                          the last 20 turns, and the last 7 days' figures
 *   npm run turns -- --failed              only the turns that did not answer
 *   npm run turns -- --limit 50 --days 3
 *   npm run turns -- <turn or message id>  one turn in full: timings, tokens, tools, transcript, the reply
 *   npm run turns -- <id> --case           that turn as an eval case to finish and add to cases.real.yaml
 *
 * Read only. Turns hold what people asked and what the tools returned (payroll included), so print them on your own
 * machine and keep the output there.
 */
import postgres from 'postgres'
import { loadEnv } from '../env'
import { evalCase, statsLine, turnDetail, turnLine } from '../agent/turn-view'
import { PgAgentTurnStore, type TurnStatus } from '../agent/turns'

function argValue(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? (process.argv[index + 1] ?? null) : null
}

function positiveNumber(name: string, fallback: number): number {
  const raw = argValue(name)
  if (raw === null) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} takes a positive number, not "${raw}"`)
  return value
}

/** The first argument that is neither a flag nor a flag's value. */
function idArgument(): string | null {
  const args = process.argv.slice(2)
  const valued = new Set(['--limit', '--days'])
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (valued.has(arg)) {
      index += 1
      continue
    }
    if (!arg.startsWith('--')) return arg
  }
  return null
}

const NOT_ANSWERED: TurnStatus[] = ['failed', 'unavailable', 'crashed']

async function main(): Promise<number> {
  const env = loadEnv()
  const sql = postgres(env.databaseUrl, { max: 1, onnotice: () => {} })
  const store = new PgAgentTurnStore(sql)
  try {
    const id = idArgument()
    if (id) {
      const turn = await store.find(id)
      if (!turn) {
        console.error(`No recorded turn has the id or message id ${id}.`)
        return 1
      }
      console.log(process.argv.includes('--case') ? evalCase(turn) : turnDetail(turn))
      return 0
    }
    const limit = positiveNumber('--limit', 20)
    const days = positiveNumber('--days', 7)
    const since = new Date(Date.now() - days * 24 * 60 * 60_000)
    const failed = process.argv.includes('--failed')
    console.log(statsLine(await store.stats(since), days))
    const turns = await store.list({ since, limit, statuses: failed ? NOT_ANSWERED : undefined })
    console.log(turns.length ? `\n${turns.map(turnLine).join('\n')}` : `\nNo ${failed ? 'unanswered ' : ''}turns in that time.`)
    return 0
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === '42P01') {
      console.error('This database has no agent_turns table yet. The app adds it (migration 0030) when it next starts.')
      return 2
    }
    throw error
  } finally {
    await sql.end({ timeout: 5 })
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(error)
    process.exit(1)
  })
