import { TypeSafeClient, choice } from '@typesafe-ai/sdk'
import { withTimeout } from '../agent/approval-intent'
import { CONFIDENCE_FLOOR } from '../agent/classifiers'
import { plain } from './rules'

// Is a reply to Tierra AI's question about a production incident an answer, and is it specific? (agreed with JP
// 2026-12-03, widened to all production incidents 2026-12-04). A stop is logged only with the time stopped, a specific
// reason for stopping and what was specifically rectified; another incident with a specific reason and what was done.
// TypeSafe answers three one-of-N questions about each reply in one call: what kind of reply it is, whether it is
// specific or vague, and the cause's category. Without TYPESAFE_API_KEY, on a failure, or below the confidence floor,
// the rules here decide. TypeSafe picks from the options only: it cannot cut a reply into its cause and its fix.

export type Field = 'cause' | 'fix'
export type ReplyKind = 'cause' | 'fix' | 'cause_and_fix' | 'not_known_yet' | 'question' | 'other'
export type CauseCategory = 'power' | 'slicer' | 'gas_burner' | 'machine_fault' | 'manpower' | 'material' | 'planned' | 'other'

export type ReplyInput = {
  /** What Tierra AI asked for. */
  asked: Field
  /** QC's incident post ("Production stopped", "Airleak observed in P2"), for context. */
  stopText: string
  /** The reason already known, when the bot asked what was rectified. */
  cause: string | null
  reply: string
}

export type ReplyVerdict = {
  kind: ReplyKind
  kindConfidence: number
  specific: boolean
  specificConfidence: number
  category: CauseCategory
  categoryConfidence: number
}

export type ReplyChecker = (input: ReplyInput) => Promise<ReplyVerdict>

export type Judgement = {
  kind: ReplyKind
  specific: boolean
  category: CauseCategory | null
  /** typesafe: TypeSafe was sure enough; rules: the rules here decided (no key, a failure, or TypeSafe unsure). */
  source: 'typesafe' | 'rules'
}

const KIND_CRITERIA: Record<ReplyKind, string> = {
  cause: 'Says why it happened: why production or the machine stopped, or what caused the problem; what failed, ran out or had to be done (power failure, slicer bearing damage, low gas pressure, a worn jaw, ripened banana, flavour change, bulk bags to complete). Not what was done about it.',
  fix: 'Says what was done to fix or deal with it (a part replaced, a machine reset, a setting changed, something cleaned, a cylinder changed, pouches repacked, staff put on sorting).',
  cause_and_fix: 'Says both why it happened and what was done about it.',
  not_known_yet: 'Says the reason or the fix is not known yet, or is still being checked or worked on ("checking", "maintenance is looking at it", "will update").',
  question: 'Asks Tierra AI or someone in the group a question instead of answering.',
  other: 'Anything else: thanks, an acknowledgement, a greeting or unrelated chat.',
}

const SPECIFIC_CRITERIA = {
  specific:
    'Says concretely what went wrong or what was done, and to what: names a machine, part, utility, material or action. For example "power failure", "slicer bearing damage", "low gas pressure", "flavour change", "replaced the slicer belt", "reset the UPS", "changed the gas cylinder", "cleaned the slicer blade", "raised the jaw temperature", "2 ladies put on sorting".',
  vague:
    'Does not say what: only that something was wrong or that it is done. For example "done", "ok", "rectified", "solved", "corrected", "corrective action initiated", "maintenance informed", "issue", "machine problem", "technical problem", "the above mentioned issue".',
} as const

const CATEGORY_CRITERIA: Record<CauseCategory, string> = {
  power: 'Power cut, power failure, UPS, generator, KSEB supply, voltage or electrical tripping.',
  slicer: 'The slicer: blade, belt, bearing, block, wheel, cleaning or adjusting the slicer.',
  gas_burner: 'Gas supply or pressure, LPG, burner tripping, fryer heating or oil temperature.',
  machine_fault: 'Any other machine or conveyor fault: fryer, seasoning or flavour machine, drum, motor, compressor, conveyor, sensor, error on a screen.',
  manpower: 'Not enough people, staff shortage, workers left, night manpower.',
  material: 'Raw material, infeed, oil, flavour, laminate or packing material short or bad, or no space for bulk bags.',
  planned: 'A planned stop: flavour or product change, completing bulk bags, cleaning, a break, a trial.',
  other: 'Anything else, or the reason is not clear.',
}

const ANSWER_FOR: Record<Field, string> = {
  cause: 'Tierra AI asked why it happened (the reason for the stop or the problem).',
  fix: 'Tierra AI asked what was rectified, that is what was done to fix or deal with it.',
}

/** The TypeSafe check; null without TYPESAFE_API_KEY. */
export function createReplyChecker(env: { typesafeApiKey: string }, timeoutMs = 10_000): ReplyChecker | null {
  if (!env.typesafeApiKey) return null
  const typesafe = new TypeSafeClient({ apiKey: env.typesafeApiKey })
  return async (input) => {
    const context =
      'At a banana and tapioca chips factory, the QC team posts production incidents in a WhatsApp group: the line or a packing machine stopping and restarting, packing defects (air leaks, weight, sealing, print), machine faults, late starts, poor chips (clusters, ripened, oily) and pouches dumped. ' +
      `${ANSWER_FOR[input.asked]} This is the reply to that question.`
    const response = await withTimeout(
      typesafe.systemOne({
        state: {
          incidentPost: input.stopText,
          reasonAlreadyGiven: input.cause ?? '(none)',
          reply: input.reply,
        },
        questions: {
          kind: choice(`${context} What kind of reply is it? Choose other when unsure.`, KIND_CRITERIA),
          specific: choice(
            `${context} Is the reply specific, or vague? Judge only the part that answers the question. Choose vague when unsure.`,
            SPECIFIC_CRITERIA,
          ),
          category: choice(
            `${context} Which kind of reason is it? Use the reason already given when the reply is about the fix.`,
            CATEGORY_CRITERIA,
          ),
        },
      }),
      timeoutMs,
    )
    const answers = response.answers
    return {
      kind: answers.kind.choice,
      kindConfidence: answers.kind.confidence,
      specific: answers.specific.choice === 'specific',
      specificConfidence: answers.specific.confidence,
      category: answers.category.choice,
      categoryConfidence: answers.category.confidence,
    }
  }
}

// The rules: obvious vague words, "still checking", a question mark. Everything else is taken as an answer to what
// was asked.
const VAGUE =
  /^(?:ok(?:ay)?|k|yes|yeah|noted|done|completed|finished|over|cleared|sorted|solved|resolved|rectified|corrected|fixed|repaired|checked|working(?:\s+now)?|(?:issue|problem|error)(?:\s+(?:is\s+)?(?:solved|resolved|rectified|cleared|fixed))?|(?:all\s+)?(?:issues?|problems?)\s+(?:solved|resolved|rectified|cleared)|corrective\s+actions?\s+(?:initiated|taken|done)|(?:informed|told)(?:\s+(?:to\s+)?(?:the\s+)?maintenance(?:\s+team)?)?|maintenance(?:\s+team)?\s+informed|technical\s+(?:issue|problem)|machine\s+(?:issue|problem)|some\s+(?:issue|problem)|the\s+above\s+mentioned\s+issue|same(?:\s+(?:issue|problem|reason))?)$/i
const NOT_KNOWN_YET = /^(?:checking|still\s+checking|(?:maintenance|electrician|team)\s+(?:is\s+)?(?:checking|looking)(?:\s+into\s+it)?|under\s+(?:checking|observation))$|^(?:will\s+(?:update|check|inform|let\s+you\s+know)|not\s+(?:known|sure)(?:\s+yet)?|(?:don'?t|do\s+not)\s+know)\b/i
const CHAT = /^(?:thanks?(?:\s+you)?|thank\s+u|tq|good\s+(?:morning|afternoon|evening|night)|hi|hello|ok(?:ay)?\s+thanks?)$/i
/** "Due to …" and "… by the maintenance team" around an answer say nothing more about it. */
const AROUND = /^(?:due\s+to|because\s+of|bcz|reason\s*:?)\s+|\s+by\s+(?:the\s+)?(?:maintenance|electrician|operator)(?:\s+team)?$/gi
const QUESTION = /\?\s*$|^(?:what|which|why|how|when|who|can|could|is|are|do|does)\b.*\b(?:tierra|bot)\b/i

const CATEGORY_RULES: Array<[CauseCategory, RegExp]> = [
  ['power', /\b(?:power|current|ups|generator|kseb|electric|voltage|trip(?:ped|ping)?\s+(?:of\s+)?(?:main|power))\b/i],
  ['slicer', /\bsli[cz]er\b/i],
  ['gas_burner', /\b(?:gas|lpg|burner|cylinder|heating|temperature)\b/i],
  ['manpower', /\b(?:man\s?power|staff|workers?|labou?r|people|bhayyas?)\b/i],
  ['planned', /\b(?:flavou?r\s+change|change\s?over|bulk\s+bags?|cleaning|break|trial|product\s+change)\b/i],
  ['material', /\b(?:infeed|raw\s+material|banana|tapioca|cassava|oil|laminate|roll|carton|space)\b/i],
  ['machine_fault', /\b(?:machine|motor|conveyor|drum|compressor|fryer|seasoning|sensor|error|bearing|belt|chain|shaft|pump|varilift)\b/i],
]

/** What the rules make of a reply. */
export function ruleJudgement(asked: Field, reply: string): Judgement {
  const text = plain(reply).replace(/[\s.!]+$/, '')
  const kind: ReplyKind =
    !text || CHAT.test(text) ? 'other' : NOT_KNOWN_YET.test(text) ? 'not_known_yet' : QUESTION.test(text) ? 'question' : asked
  return {
    kind,
    specific: kind === asked && !VAGUE.test(text.replace(AROUND, '')) && /[a-z]{3,}/i.test(text),
    category: categoryByRules(text),
    source: 'rules',
  }
}

export function categoryByRules(text: string): CauseCategory | null {
  return CATEGORY_RULES.find(([, pattern]) => pattern.test(text))?.[0] ?? null
}

/** TypeSafe's reading where it is sure enough, the rules for the rest. Never throws. */
export async function judgeReply(checker: ReplyChecker | null | undefined, input: ReplyInput): Promise<Judgement> {
  const rules = ruleJudgement(input.asked, input.reply)
  if (!checker) return rules
  let verdict: ReplyVerdict
  try {
    verdict = await checker(input)
  } catch (error) {
    console.error('TypeSafe could not check an incident reply; the rules decide', error)
    return rules
  }
  const kindSure = verdict.kindConfidence >= CONFIDENCE_FLOOR
  const specificSure = verdict.specificConfidence >= CONFIDENCE_FLOOR
  return {
    kind: kindSure ? verdict.kind : rules.kind,
    specific: specificSure ? verdict.specific : rules.specific,
    category: verdict.categoryConfidence >= CONFIDENCE_FLOOR ? verdict.category : rules.category,
    source: kindSure && specificSure ? 'typesafe' : 'rules',
  }
}
