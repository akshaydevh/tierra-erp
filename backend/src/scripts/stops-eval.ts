// Live check of the stop reply check (npm run stops-eval [-- --file <labels.json>]).
// Runs TypeSafe and the rules over labelled replies to Tierra Bot's two stop questions ("What was the reason for
// stopping?", "What was rectified?") and prints each miss and the totals. The replies below are made up in the
// group's style; real ones stay in Reference/ (confidential), passed with --file as a JSON array of
//   { "asked": "cause" | "fix", "reply": "...", "kind": "cause" | "fix" | "cause_and_fix" | "not_known_yet" | "question" | "other", "specific": true | false }
// Without TYPESAFE_API_KEY (backend/.env or the environment) only the rules run; with it each reply is one TypeSafe call.

import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { loadEnv } from '../env'
import { createReplyChecker, judgeReply, ruleJudgement, type Field, type ReplyKind } from '../stops/reply-check'

const labelSchema = z.object({
  asked: z.enum(['cause', 'fix']),
  reply: z.string().min(1),
  kind: z.enum(['cause', 'fix', 'cause_and_fix', 'not_known_yet', 'question', 'other']),
  specific: z.boolean(),
})
type Label = z.infer<typeof labelSchema>

const STOP = 'Production stopped'
const label = (asked: Field, reply: string, kind: ReplyKind, specific: boolean): Label => ({ asked, reply, kind, specific })

const LABELS: Label[] = [
  // specific reasons
  label('cause', 'Power failure', 'cause', true),
  label('cause', 'KSEB power cut', 'cause', true),
  label('cause', 'Slicer belt damaged', 'cause', true),
  label('cause', 'Slicer blade got blunt', 'cause', true),
  label('cause', 'Low gas pressure', 'cause', true),
  label('cause', 'Burner tripping', 'cause', true),
  label('cause', 'Flavour change', 'cause', true),
  label('cause', 'Bulk bags to complete', 'cause', true),
  label('cause', 'No infeed from peeling', 'cause', true),
  label('cause', 'Seasoning drum motor not working', 'cause', true),
  label('cause', 'Shortage of manpower in night shift', 'cause', true),
  label('cause', 'Oil temperature not reaching', 'cause', true),
  // vague reasons
  label('cause', 'Issue', 'cause', false),
  label('cause', 'Machine problem', 'cause', false),
  label('cause', 'Technical problem', 'cause', false),
  label('cause', 'Due to the above mentioned issue', 'cause', false),
  label('cause', 'Same issue', 'cause', false),
  label('cause', 'Some problem in the line', 'cause', false),
  label('cause', 'Error', 'cause', false),
  // specific fixes
  label('fix', 'Belt replaced', 'fix', true),
  label('fix', 'UPS reset and generator switched on', 'fix', true),
  label('fix', 'Gas cylinder changed', 'fix', true),
  label('fix', 'Slicer blade sharpened and refitted', 'fix', true),
  label('fix', 'Burner cleaned and restarted', 'fix', true),
  label('fix', 'Bearing replaced by maintenance', 'fix', true),
  label('fix', 'Sensor position adjusted', 'fix', true),
  label('fix', 'Conveyor chain tightened', 'fix', true),
  label('fix', 'Flavour changed over and line cleaned', 'fix', true),
  label('fix', 'Called two people from packing', 'fix', true),
  // vague fixes
  label('fix', 'Done', 'fix', false),
  label('fix', 'Rectified', 'fix', false),
  label('fix', 'Issue solved', 'fix', false),
  label('fix', 'Corrected', 'fix', false),
  label('fix', 'Corrective action initiated', 'fix', false),
  label('fix', 'Maintenance informed', 'fix', false),
  label('fix', 'Problem rectified by maintenance team', 'fix', false),
  label('fix', 'Working now', 'fix', false),
  // both
  label('cause', 'Power tripped, reset the UPS', 'cause_and_fix', true),
  label('cause', 'Slicer belt broke, replaced it', 'cause_and_fix', true),
  label('fix', 'Gas over, new cylinder connected', 'cause_and_fix', true),
  // not known yet
  label('cause', 'Checking', 'not_known_yet', false),
  label('cause', 'Maintenance is checking', 'not_known_yet', false),
  label('fix', 'Will update', 'not_known_yet', false),
  label('fix', 'Electrician is looking into it', 'not_known_yet', false),
  label('cause', 'Not known yet, checking with the operator', 'not_known_yet', false),
  // questions and chat
  label('cause', 'Who should answer this?', 'question', false),
  label('fix', 'Is this needed for P2 also?', 'question', false),
  label('fix', 'Thank you', 'other', false),
  label('cause', 'Good morning', 'other', false),
]

function argValue(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? (process.argv[index + 1] ?? null) : null
}

/** Whether a reading gets what matters: the answer is taken as given exactly when it is a specific answer. */
function takenRight(expected: Label, kind: ReplyKind, specific: boolean): boolean {
  const gives = (k: ReplyKind, s: boolean) => s && (k === 'cause' || k === 'fix' || k === 'cause_and_fix')
  return gives(expected.kind, expected.specific) === gives(kind, specific)
}

async function main(): Promise<number> {
  const env = loadEnv()
  const checker = createReplyChecker(env)
  const file = argValue('--file')
  const labels = file ? z.array(labelSchema).parse(JSON.parse(readFileSync(file, 'utf8'))) : LABELS
  console.log(`Stop reply eval: ${labels.length} replies${file ? ` from ${file}` : ''}${checker ? '' : '; no TYPESAFE_API_KEY, rules only'}\n`)

  const totals = { rules: 0, typesafe: 0, combined: 0, kind: 0, failed: 0 }
  for (const expected of labels) {
    const input = { asked: expected.asked, stopText: STOP, cause: expected.asked === 'fix' ? 'power failure' : null, reply: expected.reply }
    const rules = ruleJudgement(expected.asked, expected.reply)
    const rulesRight = takenRight(expected, rules.kind, rules.specific)
    if (rulesRight) totals.rules += 1
    let line = `${expected.asked.padEnd(5)} ${JSON.stringify(expected.reply)}`
    if (!checker) {
      console.log(rulesRight ? `${line}  ok` : `${line}  MISS: expected ${expected.kind}/${expected.specific ? 'specific' : 'vague'}, rules ${rules.kind}/${rules.specific ? 'specific' : 'vague'}`)
      continue
    }
    try {
      const started = performance.now()
      const verdict = await checker(input)
      const ms = Math.round(performance.now() - started)
      const combined = await judgeReply(async () => verdict, input)
      const typesafeRight = takenRight(expected, verdict.kind, verdict.specific)
      const combinedRight = takenRight(expected, combined.kind, combined.specific)
      if (typesafeRight) totals.typesafe += 1
      if (combinedRight) totals.combined += 1
      if (verdict.kind === expected.kind) totals.kind += 1
      const said = `${verdict.kind} ${verdict.kindConfidence.toFixed(2)}, ${verdict.specific ? 'specific' : 'vague'} ${verdict.specificConfidence.toFixed(2)}, ${verdict.category}`
      line += combinedRight ? `  ok (${said}; ${ms} ms)` : `  MISS: expected ${expected.kind}/${expected.specific ? 'specific' : 'vague'}, TypeSafe ${said}, used ${combined.source}`
    } catch (error) {
      totals.failed += 1
      line += `  TypeSafe failed: ${error instanceof Error ? error.message : String(error)}`
    }
    console.log(line)
  }
  const pct = (n: number) => `${n}/${labels.length} (${Math.round((100 * n) / labels.length)}%)`
  console.log(`\nTaken as a specific answer exactly when it is one:`)
  console.log(`  rules alone      ${pct(totals.rules)}`)
  if (!checker) return 0
  console.log(`  TypeSafe alone   ${pct(totals.typesafe)}`)
  console.log(`  as the bot runs  ${pct(totals.combined)} (TypeSafe where it is sure, the rules elsewhere)`)
  console.log(`TypeSafe's kind matched: ${pct(totals.kind)}${totals.failed ? `; ${totals.failed} calls failed` : ''}`)
  return 0
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error)
    process.exit(1)
  },
)
