// How QC's production stop posts read, measured on the Qc Dept group (Jan – Nov 2026: ~400 stops). Typical posts:
//   "Production stopped" · "Production stopped due to power failure" · "Production stopped for slicer blade cleaning"
//   "Production stopped to complete the bulk bags" · "Production stopped and packing continuing with line chips"
//   "Again stopped due to burner tripping" · then "Restarted" / "Production restarted" (rarely "Production started").
// A packing machine stop ("P2 stopped due to improper jaw cutting") is not a production stop (JP 2026-12-03).

/** Strips WhatsApp bold/italic/strike marks and folds whitespace. */
export function plain(text: string | null | undefined): string {
  return (text ?? '').replace(/[*_~]/g, '').replace(/\s+/g, ' ').trim()
}

const PRODUCTION_STOP = /\bproduction\s+(?:is\s+|was\s+|has\s+been\s+|got\s+)?(?:stopped|halted|paused|stop)\b/i
/** "Stopped", "Again stopped", "Stopped to set the salt application": a stop that names no machine is production's. */
const BARE_STOP = /^(?:again\s+)?stopped\b/i
const RESTART = /\b(?:re-?started|restarted|resumed)\b|^started[.!]*$/i
const STARTED = /\bproduction\s+(?:is\s+|has\s+)?started\b/i
const COMPLETED = /\bproduction\s+(?:is\s+|has\s+been\s+)?(?:completed|finished|ended|over)\b/i
const MACHINE = /\b(?:p\s?[1-4]|packing|packaging)\b/i
/** "... and packing continuing with line chips and bulk bags": what goes on during the stop, not why it stopped. */
const PACKING_GOES_ON = /(?:,|\.|\band\b|\bbut\b)?\s*(?:packing|packaging)\s+(?:is\s+)?continu.*$/i
const CONNECTOR = /^(?:due\s+to|because\s+of|because|bcz|bcoz|cause|reason\s*(?:is|:)?|for|to|as|by)\b[\s:,-]*/i
/** A separate post that gives the cause, from the person who posted the stop ("Due to power failure", "For gas valve replacing"). */
const CAUSE_LEAD = /^(?:due\s+to|because|bcz|bcoz|reason|cause|for|to)\b/i

export type StopPost = { kind: 'stop'; cause: string | null }
export type RestartPost = { kind: 'restart'; fix: string | null }
export type ProductionPost = StopPost | RestartPost | { kind: 'completed' } | null

function hasWords(text: string): boolean {
  return /[a-z]{3,}/i.test(text)
}

/** What follows the stop words, as the cause; null when the post gives none. */
export function causeIn(text: string, stopMatch: RegExpMatchArray): string | null {
  const after = text.slice((stopMatch.index ?? 0) + stopMatch[0].length)
  let rest = after.replace(PACKING_GOES_ON, '').replace(/^[\s.,:;!-]+/, '').trim()
  // "the past 15 mins due to the above mentioned issue": the cause starts at the connector when there is one
  const inner = rest.match(/\b(?:due\s+to|because\s+of|because|for)\b/i)
  if (inner && inner.index && inner.index > 0) rest = rest.slice(inner.index)
  rest = rest.replace(CONNECTOR, '').replace(/[\s.,;!]+$/, '').trim()
  return hasWords(rest) ? rest : null
}

/** Reads a QC post in a production-stops group: a production stop, a restart, the day's production completed, or nothing. */
export function readProductionPost(raw: string | null | undefined): ProductionPost {
  const text = plain(raw)
  if (!text) return null
  if (RESTART.test(text)) {
    // "P1 restarted" is a packing machine; "Restarted after resetting slicer" carries the fix
    if (MACHINE.test(text.replace(PACKING_GOES_ON, ''))) return null
    // only "after / by / once ..." says what was done ("Restarted due to insufficient FG" is not a fix)
    const match = text.match(RESTART) as RegExpMatchArray
    const rest = text.slice((match.index ?? 0) + match[0].length).replace(/^[\s.,:;!-]+/, '')
    const fix = /^(?:after|by|once)\b/i.test(rest) ? rest.replace(/^(?:after|by|once)\b\s*/i, '').replace(/[\s.,;!]+$/, '').trim() : ''
    return { kind: 'restart', fix: hasWords(fix) ? fix : null }
  }
  const stop = text.match(PRODUCTION_STOP)
  if (stop) return { kind: 'stop', cause: causeIn(text, stop) }
  const bare = text.match(BARE_STOP)
  if (bare && !MACHINE.test(text)) return { kind: 'stop', cause: causeIn(text, bare) }
  if (STARTED.test(text)) return { kind: 'restart', fix: null }
  if (COMPLETED.test(text)) return { kind: 'completed' }
  return null
}

/** A follow-up post giving the cause ("Due to power failure"): the cause, or null. */
export function followUpCause(raw: string | null | undefined): string | null {
  const text = plain(raw)
  if (!CAUSE_LEAD.test(text) || text.length > 160) return null
  const cause = text.replace(CONNECTOR, '').replace(/[\s.,;!]+$/, '').trim()
  return hasWords(cause) ? cause : null
}
