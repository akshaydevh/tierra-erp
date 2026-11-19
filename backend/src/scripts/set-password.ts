import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from '../db/schema'
import { loadEnv } from '../env'
import { PasswordInputError, promptForPassword, readPassword, setPassword } from './accounts'

async function main(): Promise<number> {
  const [email, argvPassword] = process.argv.slice(2)
  if (!email) {
    console.error('Usage: npm run set-password -- <email>   (password from NEW_PASSWORD or stdin)')
    return 2
  }
  promptForPassword()
  const password = await readPassword({ argvPassword, envPassword: process.env.NEW_PASSWORD, stdin: process.stdin })
  const sql = postgres(loadEnv().databaseUrl, { max: 1 })
  try {
    const name = await setPassword(drizzle(sql, { schema }), email, password)
    if (!name) {
      console.error(`No user with email ${email}`)
      return 1
    }
    console.log(`Password updated for ${name} (${email}); existing sessions signed out`)
    return 0
  } finally {
    await sql.end()
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(error instanceof PasswordInputError ? 2 : 1)
  },
)
