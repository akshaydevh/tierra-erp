// How QC's production incident posts read, measured on the Qc Dept group (Apr – Nov 2026). Typical posts:
//   the line:  "Production stopped (due to power failure)" · "Again stopped due to burner tripping" · "Restarted"
//   a packing machine: "P2 stopped" · "P1 Stopped More than 10min" · "P3 stopped due to printing issues" · "Restarted"
//   packing defects: "Airleak observed in P2" · "P3 shows under weight" · "wrinkles and inadequate sealing" · "poor printing"
//   faults and late starts: "Drain conveyor is not working" · "P1 not yet started" · "Delay to production started was …"
//   chips: "Clusters are getting" · "Ripened chips are getting continuously" · "Oily chips observed due to burner tripping"
//   product lost: "Pouches are dumped due to insufficient manpower" · "1 bulk bag of over cooked chips kept near …"
// Routine checks ("No airleaks observed in P2", "Sealing strength … is okay", "Oily chips % = 7.3%", "QC rejection =
// 19 kg", "P2 jaw cleaning") are not incidents. Until JP widened the log to production incidents (2026-12-04), packing
// machine stops were left out (2026-12-03).

/** Strips WhatsApp bold/italic/strike marks and folds whitespace. */
export function plain(text: string | null | undefined): string {
  return (text ?? '').replace(/[*_~]/g, '').replace(/\s+/g, ' ').trim()
}

/** Incidents that stop something and restart: the time stopped counts. */
export type StopKind = 'production_stop' | 'machine_stop'
/** Incidents with no restart: the reason and what was done are asked about 15 min after the post. */
export type ReportKind =
  | 'late_start'
  | 'metal'
  | 'air_leak'
  | 'weight'
  | 'sealing'
  | 'print'
  | 'machine_fault'
  | 'clusters'
  | 'ripened_chips'
  | 'oily_chips'
  | 'overcooked_chips'
  | 'undercooked_chips'
  | 'pouches_dumped'
  | 'chips_held'
export type IncidentKind = StopKind | ReportKind

export const STOP_KINDS: readonly IncidentKind[] = ['production_stop', 'machine_stop']
export const isStopKind = (kind: IncidentKind): kind is StopKind => STOP_KINDS.includes(kind)

const PRODUCTION_STOP = /\bproduction\s+(?:is\s+|was\s+|has\s+been\s+|got\s+)?(?:stopped|halted|paused|stop)\b/i
/** "Stopped", "Again stopped", "Stopped to set the salt application": a stop that names no machine is production's. */
const BARE_STOP = /^(?:again\s+)?stopped\b/i
/** "P2 stopped", "P1 & P2 stopped for past 15 mins", "Packing machine stopped for metal detector fixation in P3", "Packing stopped". */
const MACHINE_STOP = /\b(?:p\s?-?[1-4]|pack(?:ing|aging)(?:\s+machine)?)\b[^.?]{0,40}?\b(?:stopped|stoped|stop|halted)\b/i
const RESTART = /\b(?:re-?started|restarted|resumed)\b|^started[.!]*$/i
const STARTED = /\bproduction\s+(?:is\s+|has\s+)?started\b/i
/** "P3 started", "P1 and P2 started": a packing machine running again. */
const MACHINE_STARTED = /^(?:p\s?-?[1-4](?:\s*(?:,|&|and)\s*p?\s?-?[1-4])*)\s+(?:is\s+|has\s+)?(?:re-?)?started\b/i
const COMPLETED = /\bproduction\s+(?:is\s+|has\s+been\s+)?(?:completed|finished|ended|over)\b/i
const MACHINE = /\b(?:p\s?[1-4]|packing|packaging)\b/i
/** "P2", "p 1", "Packing machine 1". */
const MACHINE_NUMBER = /\b(?:p|pack(?:ing|aging)\s+machine)\s?-?([1-4])\b/gi
/** "... and packing continuing with line chips and bulk bags": what goes on during the stop, not why it stopped. */
const PACKING_GOES_ON = /(?:,|\.|\band\b|\bbut\b)?\s*(?:packing|packaging)\s+(?:is\s+)?continu.*$/i
const CONNECTOR = /^(?:due(?:\s+to)?|because\s+of|because|bcz|bcoz|cause|reason\s*(?:is|:)?|for|to|as|by)\b[\s:,.-]*/i
/** "More than 10min", "for past 15 mins", ">10 min": how long, not why. */
const DURATION = /^(?:for\s+)?(?:the\s+)?(?:past|last|more\s+than|over|above|>)\s*\d+\s*(?:min(?:ute)?s?|hrs?|hours?)\b[\s.:,;-]*/i
/** A separate post that gives the cause, from the person who posted the stop ("Due to power failure", "For gas valve replacing"). */
const CAUSE_LEAD = /^(?:due(?:\s+to)?|because|bcz|bcoz|reason|cause|for|to)\b/i
/** A separate post that says what was done ("Rectified", "Corrective action initiated", "Replaced the vacuum motor belt"). */
const FIX_LEAD =
  /^(?:now\s+)?(?:it\s+is\s+|it's\s+)?(?:rectified|rectifying|corrected|correcting|corrective\s+actions?|resolved|fixed|repaired|replaced|adjusted|changed|cleaned|reset|sorted|assigned|removed|set\s+right|solved|cleared)\b/i

// The incident posts with no restart. A post that only reports a check ("No air leak observed", "Sealing strength is
// okay", "= 7.3%") or asks a question is none of them.
const NOT_STARTED = /\bnot\s+(?:yet\s+)?started\b(?:\s+yet\b)?|\bdel(?:a)?y\s+(?:to|in|of)\s+(?:the\s+)?(?:production|packing)(?:\s+start(?:ed|ing)?)?(?:\s+was\b)?/i
const NEGATED =
  /\b(?:no|nil|ni|zero|not|without)\s+(?:any\s+)?(?:air\s*-?\s*leaks?|leaks?|leakage|wrinkles?|metal|weight\s+variation)|\b(?:air\s*leaks?|wrinkles?|leakage)\s+(?:not|nil)\b|\b(?:okay|ok)\b/i
const ROUTINE = /=|%|\bjaw\s+clean|\breq(?:uired)?\.?\s*w(?:eigh)?t\b|^qc\s+rejection/i
const METAL = /\bmetal\s+(?:piece\s+)?(?:detected|observed|found|pieces?\b)|\bforeign\s+(?:matter|material|body|particle|object)s?\b|\bglove\s+pieces?\b/i
const AIR_LEAK = /\bair\s*-?\s*leak(?:s|age)?\b/i
const WEIGHT = /\b(?:under|over|less|low|excess)\s*-?\s*weight\b|\bweight\s+variation\b/i
const SEALING =
  /\bwrinkl|\b(?:improper|inadequate|poor|weak|bad)\s+seal|\bseal(?:ing)?\s+(?:issue|problem|fail\w*|not\s+(?:ok|proper)|open|leak\w*)|\bproduct\s+in\s+(?:the\s+)?seal|\bbody\s+cut\b|\bleakage\b/i
const PRINT =
  /\bprint(?:er|ing)?\s*(?:unit|head|ribbon|cassette)?\s*(?:error|issue|problem|fault|not\s+working|fail\w*|turned\s+off|overheat\w*)|\bpoor\s+print|\b(?:eye|register)\s*mark\s+error|\bbatch\s+code\s+(?:missing|wrong|not|error)|\bprint\s+(?:missing|wrong|faded|unclear|not\s+clear)/i
const POUCHES_DUMPED = /\bpouch(?:es)?\b[^.]{0,30}\bdump(?:ed|ing)?\b|\bdump(?:ed|ing)\s+(?:the\s+)?pouch/i
const CHIPS_HELD =
  /\bbulk\s*bags?\b[^.]{0,40}\bof\s+(?:the\s+)?(?:over\s*-?\s*cooked|oily|burnt|over\s*-?\s*burn\w*|ripened|rejected|black|clusters?)|\bkept\s+(?:near|in|at)\s+(?:the\s+)?inspection/i
const CHIPS_TOPICS: Array<[ReportKind, RegExp]> = [
  ['clusters', /\bclusters?\b/i],
  ['ripened_chips', /\bripen\w*/i],
  ['oily_chips', /\boil(?:y|ed)\b/i],
  ['overcooked_chips', /\bover\s*-?\s*(?:cook|burn|fri)\w*|\bburnt\b|\b(?:black|dark)\s+chips\b/i],
  ['undercooked_chips', /\bunder\s*-?\s*cook\w*|\buncooked\b|\braw\s+chips\b/i],
]
const CHIPS_ALERT = /\b(?:getting|observed|observing|found|coming|increas\w*|noticed|seen)\b|\bchips\s+(?:are|were|is)\b/i
const MACHINE_FAULT =
  /\bnot\s+working\b|\bdamaged?\b|\btripp(?:ing|ed)\b|\bmalfunction\w*|\bbreak\s*-?\s*down\b|\bfailure\s+of\b|\b(?:motor|sensor|drive|vfd|panel|pump|conveyor|machine|display|compressor|hopper|belt|bearing|burner|blower)\s+(?:error|fault|failure|problem|issue|complaint?s?)\b|\berror\b/i
/** Faults are short posts ("Drain conveyor is not working"); a longer one is a note or a discussion. */
const MAX_FAULT_POST = 120
/** Where the reason starts in an incident post. */
const REASON = /\b(?:due\s+to|because\s+of|because|bcz|bcoz|caused\s+by|as\s+a\s+result\s+of)\b[\s:,.-]*/i
const AFTER_POWER = /\bafter\s+(?:the\s+|a\s+)?power\s+(?:failure|cut|outage)\b/i
/** "…, corrective action taken" or "…, assigned 2 ladies to sort the ripened banana": what was done, in the same post. */
const FIX_CLAUSE =
  /(?:,|\.|;|\band\b)\s*((?:corrective\s+actions?|rectified|replaced|adjusted|changed|cleaned|reset|assigned|sorted|removed)\b.*)$/i
/** A power cut: the reason is plain, and Tierra AI asks nothing about it (JP 2026-12-04). */
const POWER_FAILURE =
  /\bpower\s*(?:supply\s+)?(?:failure|failed|fail|cut|off|outage|gone|went\s+off|trip(?:ped|ping)?|shut\s*down|interruption|fluctuation)\b|\bcurrent\s+(?:gone|cut|failure|went)\b|\bkseb\b|\bno\s+power\b/i
const MAX_INCIDENT_POST = 250

export type StopPost = { kind: 'stop'; cause: string | null; machine: string | null; stopKind: StopKind }
/** scope: "Production restarted" (production), "P2 restarted" (machine), a bare "Restarted" (any: the latest stop). */
export type RestartPost = { kind: 'restart'; fix: string | null; scope: 'production' | 'machine' | 'any'; machine: string | null }
export type IncidentPost = { kind: 'incident'; type: ReportKind; machine: string | null; cause: string | null; fix: string | null }
export type ProductionPost = StopPost | RestartPost | IncidentPost | { kind: 'completed' } | null

function hasWords(text: string): boolean {
  return /[a-z]{3,}/i.test(text)
}

/** Whether a reason is a power cut. */
export function isPowerFailure(text: string | null | undefined): boolean {
  return POWER_FAILURE.test(plain(text))
}

/** The packing machines a post names: "P1", "P1+P2"; null when it names none. */
export function machinesIn(text: string): string | null {
  const numbers = [...text.matchAll(MACHINE_NUMBER)].map((match) => match[1])
  const unique = [...new Set(numbers)].sort()
  return unique.length ? unique.map((number) => `P${number}`).join('+') : null
}

/** Whether two machine labels share a machine ("P1+P2" and "P2"). */
export function sameMachine(a: string | null, b: string | null): boolean {
  if (!a || !b) return a === b
  const left = a.split('+')
  return b.split('+').some((machine) => left.includes(machine))
}

/** What follows the stop words, as the cause; null when the post gives none. */
export function causeIn(text: string, stopMatch: RegExpMatchArray): string | null {
  const after = text.slice((stopMatch.index ?? 0) + stopMatch[0].length)
  let rest = after.replace(PACKING_GOES_ON, '').replace(/^[\s.,:;!-]+/, '').replace(DURATION, '').trim()
  // "the past 15 mins due to the above mentioned issue": the cause starts at the connector when there is one
  const inner = rest.match(/\b(?:due\s+to|because\s+of|because|for)\b/i)
  if (inner && inner.index && inner.index > 0) rest = rest.slice(inner.index)
  rest = rest.replace(CONNECTOR, '').replace(/^[\s.,:;!-]+/, '').replace(/[\s.,;!]+$/, '').trim()
  return hasWords(rest) ? rest : null
}

/** The reason an incident post gives ("… due to drain conveyor failure", "… after power failure"); null when none. */
export function reasonIn(text: string): string | null {
  const body = text.replace(FIX_CLAUSE, '')
  const match = body.match(REASON)
  if (match) {
    const rest = body
      .slice((match.index ?? 0) + match[0].length)
      .replace(/[\s.,;!]+$/, '')
      .trim()
    if (hasWords(rest)) return rest
  }
  return AFTER_POWER.test(body) ? 'power failure' : null
}

function fixIn(text: string): string | null {
  const fix = text.match(FIX_CLAUSE)?.[1]?.replace(/[\s.,;!]+$/, '').trim()
  return fix && hasWords(fix) ? fix : null
}

/** An incident post with no restart, or null. */
function readReport(text: string): IncidentPost | null {
  if (text.length > MAX_INCIDENT_POST || /\?\s*$/.test(text) || CAUSE_LEAD.test(text) || FIX_LEAD.test(text)) return null
  const incident = (type: ReportKind): IncidentPost => ({ kind: 'incident', type, machine: machinesIn(text), cause: reasonIn(text), fix: fixIn(text) })
  const late = text.match(NOT_STARTED)
  if (late) return { kind: 'incident', type: 'late_start', machine: machinesIn(text), cause: causeIn(text, late), fix: null }
  if (ROUTINE.test(text)) return null
  if (METAL.test(text)) return incident('metal')
  if (!NEGATED.test(text)) {
    if (AIR_LEAK.test(text)) return incident('air_leak')
    if (WEIGHT.test(text)) return incident('weight')
    if (SEALING.test(text)) return incident('sealing')
  }
  if (PRINT.test(text)) return incident('print')
  if (POUCHES_DUMPED.test(text)) return incident('pouches_dumped')
  if (CHIPS_HELD.test(text)) return incident('chips_held')
  if (CHIPS_ALERT.test(text)) {
    // the first defect the post names: "Ripened and oily chips are getting" is about ripened chips
    const topic = CHIPS_TOPICS.map(([kind, pattern]) => ({ kind, at: text.search(pattern) }))
      .filter((found) => found.at >= 0)
      .sort((a, b) => a.at - b.at)[0]
    if (topic) return incident(topic.kind)
  }
  if (text.length <= MAX_FAULT_POST && MACHINE_FAULT.test(text) && !isPowerFailure(text.replace(AFTER_POWER, ''))) return incident('machine_fault')
  return null
}

/**
 * Reads a QC post in a production incidents group: a stop of the line or a packing machine, a restart, the day's
 * production completed, another incident (a defect, fault, late start, poor chips, pouches dumped), or nothing.
 */
export function readProductionPost(raw: string | null | undefined): ProductionPost {
  const text = plain(raw)
  if (!text) return null
  const stop = text.match(PRODUCTION_STOP)
  // "Production stopped as packing not started" is a stop; "Production stopped … restarted" a restart
  if (stop && !RESTART.test(text)) return { kind: 'stop', cause: causeIn(text, stop), machine: null, stopKind: 'production_stop' }
  // "Delay to production started was burner tripping" and "P2 not yet started" are late starts, not starts
  if (NOT_STARTED.test(text)) return readReport(text)
  if (RESTART.test(text)) {
    const rest = text.replace(PACKING_GOES_ON, '')
    const machine = machinesIn(rest)
    const scope = machine || MACHINE.test(rest) ? 'machine' : /\bproduction\b/i.test(rest) ? 'production' : 'any'
    // only "after / by / once ..." says what was done ("Restarted due to insufficient FG" is not a fix)
    const match = text.match(RESTART) as RegExpMatchArray
    const after = text.slice((match.index ?? 0) + match[0].length).replace(/^[\s.,:;!-]+/, '')
    const fix = /^(?:after|by|once)\b/i.test(after) ? after.replace(/^(?:after|by|once)\b\s*/i, '').replace(/[\s.,;!]+$/, '').trim() : ''
    return { kind: 'restart', fix: hasWords(fix) ? fix : null, scope, machine }
  }
  const bare = text.match(BARE_STOP)
  if (bare && !MACHINE.test(text)) return { kind: 'stop', cause: causeIn(text, bare), machine: null, stopKind: 'production_stop' }
  const machineStop = text.match(MACHINE_STOP)
  if (machineStop) return { kind: 'stop', cause: causeIn(text, machineStop), machine: machinesIn(text), stopKind: 'machine_stop' }
  if (STARTED.test(text)) return { kind: 'restart', fix: null, scope: 'production', machine: null }
  if (MACHINE_STARTED.test(text)) return { kind: 'restart', fix: null, scope: 'machine', machine: machinesIn(text) }
  if (COMPLETED.test(text)) return { kind: 'completed' }
  return readReport(text)
}

/** A follow-up post giving the cause ("Due to power failure"): the cause, or null. */
export function followUpCause(raw: string | null | undefined): string | null {
  const text = plain(raw)
  if (!CAUSE_LEAD.test(text) || text.length > 160) return null
  const cause = text.replace(CONNECTOR, '').replace(/[\s.,;!]+$/, '').trim()
  return hasWords(cause) ? cause : null
}

/** A follow-up post saying what was done ("Rectified. No air leak observed in P3"): the post, or null. */
export function followUpFix(raw: string | null | undefined): string | null {
  const text = plain(raw)
  if (!FIX_LEAD.test(text) || text.length > 200) return null
  const fix = text.replace(/[\s.!]+$/, '').trim()
  return hasWords(fix) ? fix : null
}
