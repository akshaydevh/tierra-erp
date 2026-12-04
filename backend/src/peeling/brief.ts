import { findDates, istToday } from '../agent/refs'
import { peelingDay, type PeelingCategoryDay, type PeelingDay } from '../queries/peeling'
import type { SapSql } from '../sap/db'

// The peeling brief: the day so far at the peeling-shed scale, with the figures the shed used to type into the
// Administration group (infeed, peel waste, stem, unmatured, and the infeed peeled by men and women). Laid out as JP
// asked on 2026-12-03: date and time in the head; in bold, the figure that changed since the group's last brief
// (infeed, then peel waste, unmatured, stem; infeed on the day's first brief); then the other weights in an aligned
// monospace table, each row with its emoji, and no percentages. Infeed is the peeled fruit;
// the daily report (dayReportText) adds peel waste, stem and unmatured as shares of the total weight in (infeed + peel
// waste + stem + unmatured, "wastage by net weight") and Male / Female as shares of the infeed.

const IST = 'Asia/Kolkata'

/** The Male / Female categories made on the Peeling page ("Male", "Men", "Gents"; "Female", "Ladies"). */
const MALE = /^\s*(male|men|gents?)\b/i
const FEMALE = /^\s*(female|women|ladies|lady)\b/i

export type BriefFigures = {
  date: string
  infeedKg: number
  wasteKg: number
  stemKg: number
  unmaturedKg: number
  /** Infeed (peeled fruit) of the Male / Female categories, in kg; null when there is no such category. */
  maleKg: number | null
  femaleKg: number | null
}

function infeedOf(categories: PeelingCategoryDay[], pattern: RegExp): number | null {
  const matching = categories.filter((category) => category.id && pattern.test(category.name))
  return matching.length ? Math.round(matching.reduce((sum, category) => sum + category.infeedKg, 0) * 1000) / 1000 : null
}

export function briefFigures(day: PeelingDay & { date: string }): BriefFigures {
  return {
    date: day.date,
    infeedKg: day.infeedKg,
    wasteKg: day.wasteKg,
    stemKg: day.stemKg,
    unmaturedKg: day.unmaturedKg,
    maleKg: infeedOf(day.categories, MALE),
    femaleKg: infeedOf(day.categories, FEMALE),
  }
}

const kg = (value: number) =>
  `${new Intl.NumberFormat('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value)} kg`


/** 30 Nov 2026 */
export function briefDate(isoDay: string): string {
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(`${isoDay}T00:00:00Z`),
  )
}

/** 30/11/26 */
export function briefShortDate(isoDay: string): string {
  const [year, month, day] = isoDay.split('-')
  return `${Number(day)}/${Number(month)}/${year.slice(2)}`
}

/** 2:00 PM, India time */
export function briefTime(at: Date): string {
  return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: IST }).format(at)
}

/** A figure as the brief prints it: to 0.1 kg. Shares are worked out from these, so the text changes only with briefKey. */
const tenth = (value: number) => Math.round(value * 10) / 10

/** part as % of whole to 0.1, from the figures as printed; null when the whole is nothing. */
function pct(part: number, whole: number): number | null {
  return tenth(whole) > 0 ? Math.round((tenth(part) / tenth(whole)) * 1000) / 10 : null
}

function share(part: number, whole: number): string {
  const value = pct(part, whole)
  return value === null ? '' : `${value.toFixed(1)}%`
}

type Weighed = Pick<BriefFigures, 'infeedKg' | 'wasteKg' | 'stemKg' | 'unmaturedKg'>

/** All that came in: infeed (the peeled fruit) + peel waste + stem + unmatured, as printed. */
function totalIn(figures: Weighed): number {
  return tenth(tenth(figures.infeedKg) + tenth(figures.wasteKg) + tenth(figures.stemKg) + tenth(figures.unmaturedKg))
}

/**
 * Wastage by net weight, the shares the brief prints: peel waste, stem and unmatured as % of the total weight in
 * (infeed + peel waste + stem + unmatured). Null before anything is weighed.
 */
export function netWeightShares(figures: Weighed): { totalInKg: number; peelWastePct: number; stemPct: number; unmaturedPct: number } | null {
  const total = totalIn(figures)
  if (total <= 0) return null
  return {
    totalInKg: total,
    peelWastePct: pct(figures.wasteKg, total)!,
    stemPct: pct(figures.stemKg, total)!,
    unmaturedPct: pct(figures.unmaturedKg, total)!,
  }
}

/** A table row: its emoji, label, weight and share (empty for none). */
type Row = [icon: string, label: string, weight: string, share: string]

/**
 * Rows padded into columns, for a monospace block; an empty row is a gap. Every row starts with one emoji, put in front
 * after the padding (an emoji is one character on screen but two or three in a string), so the columns still line up.
 */
function table(rows: Array<Row | null>): string {
  const filled = rows.filter((row): row is Row => row !== null)
  const width = (column: number) => Math.max(...filled.map((row) => row[column].length))
  const [label, weight, pct] = [width(1), width(2), width(3)]
  return rows
    .map((row) => {
      if (!row) return ''
      const line = `${row[0]} ${row[1].padEnd(label)}  ${row[2].padStart(weight)}`
      return row[3] ? `${line}  ${row[3].padStart(pct)}` : line.trimEnd()
    })
    .join('\n')
}

const ICON = { infeed: '🍌', waste: '🗑️', stem: '🌿', unmatured: '🌱', other: '🍂', male: '👨', female: '👩' } as const

/** The four weighed figures the brief can put on top. */
type Weight = 'infeed' | 'waste' | 'stem' | 'unmatured'
const WEIGHT: Record<Weight, { icon: string; label: string; of: (figures: Weighed) => number }> = {
  infeed: { icon: ICON.infeed, label: 'Infeed', of: (figures) => figures.infeedKg },
  waste: { icon: ICON.waste, label: 'Peel waste', of: (figures) => figures.wasteKg },
  stem: { icon: ICON.stem, label: 'Stem', of: (figures) => figures.stemKg },
  unmatured: { icon: ICON.unmatured, label: 'Unmatured', of: (figures) => figures.unmaturedKg },
}
/** Which changed figure goes on top when several moved (JP, 2026-12-03). */
const TOP_FIRST: Weight[] = ['infeed', 'waste', 'unmatured', 'stem']
/** The order of the rest in the table. */
const ROWS: Weight[] = ['infeed', 'waste', 'stem', 'unmatured']

/**
 * The figure the brief leads with: the first that changed since the group's last brief that day, in the order
 * infeed, peel waste, unmatured, stem. Infeed when there is no earlier brief that day, or none of them moved.
 */
export function briefTop(figures: BriefFigures, previous: BriefFigures | null): Weight {
  if (!previous || previous.date !== figures.date) return 'infeed'
  return TOP_FIRST.find((weight) => tenth(WEIGHT[weight].of(figures)) !== tenth(WEIGHT[weight].of(previous))) ?? 'infeed'
}

/**
 * The brief as posted on WhatsApp (the bot's header is added when it is sent). `previous`: the figures of the group's
 * last brief, so the figure that moved leads in bold (briefTop); the others follow in the table.
 */
export function briefText(figures: BriefFigures, at: Date, previous: BriefFigures | null = null): string {
  const row = (icon: string, name: string, value: number | null): Row => [icon, name, value === null ? '—' : kg(value), '']
  const top = briefTop(figures, previous)
  const lead = WEIGHT[top]
  return [
    `*Peeling Brief* · ${briefShortDate(figures.date)} ${briefTime(at)}`,
    '',
    `${lead.icon} ${lead.label}: *${kg(lead.of(figures))}*`,
    '',
    '```',
    table([
      ...ROWS.filter((weight) => weight !== top).map((weight) => row(WEIGHT[weight].icon, WEIGHT[weight].label, WEIGHT[weight].of(figures))),
      null,
      row(ICON.male, 'Male', figures.maleKg),
      row(ICON.female, 'Female', figures.femaleKg),
    ]),
    '```',
  ].join('\n')
}

/** "Ripened" unless something weighed outside infeed, peel waste, stem and unmatured is not ripened fruit ("Other"). */
function otherLabel(day: PeelingDay): string {
  const others = day.products.filter((product) => product.kind === 'other' && product.kg !== 0)
  return others.every((product) => /ripen|riph/i.test(product.product)) ? 'Ripened' : 'Other'
}

function peelersOf(categories: PeelingCategoryDay[], pattern: RegExp): number | null {
  const matching = categories.filter((category) => category.id && pattern.test(category.name))
  return matching.length ? matching.reduce((sum, category) => sum + category.peelers, 0) : null
}

const count = (value: number) => new Intl.NumberFormat('en-IN').format(value)

/** 3 Dec */
function dayMonth(isoDay: string): string {
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${isoDay}T00:00:00Z`))
}

/** 12,939.6: a weight in the report's table, where the column head says kg. */
const weight = (value: number) => new Intl.NumberFormat('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value)

/**
 * The report's table under a "kg  %" head, for a monospace block: labels padded, weights and shares right-aligned.
 * A row with no weight is a heading ("Peelers (32)"); a leading space in a label shows it is part of the row above.
 */
function reportTable(rows: Array<[label: string, kg: string, share: string]>): string {
  const weighed = rows.filter((row) => row[1])
  // never narrower than in JP's layout (" Female (27)"), so "Excl. stem" keeps its gap when there are no peeler groups
  const label = Math.max(12, ...weighed.map((row) => row[0].length))
  const kgWidth = Math.max(2, ...weighed.map((row) => row[1].length))
  const pctWidth = Math.max(1, ...weighed.map((row) => row[2].length))
  const line = ([name, kg, share]: [string, string, string]) =>
    kg ? `${name.padEnd(label)} ${kg.padStart(kgWidth)}${share ? `  ${share.padStart(pctWidth)}` : ''}` : name
  return [`${' '.repeat(label)} ${'kg'.padStart(kgWidth)}  ${'%'.padStart(pctWidth)}`, ...rows.map(line)].join('\n')
}

/**
 * The day's peeling report (workflows/peeling-report.ts: when peeling is said done, and 15 minutes after the weighing PC
 * goes off), laid out as JP gave it on 2026-12-04. Everything weighed is "Received"; stem comes off first (its share of
 * Received), and infeed, peel, ripened and unmatured are shares of what is left ("Excl. stem"). The yield is the infeed's
 * share of that. Male / Female are shares of the infeed, with how many of each peeled, and kg/hr is the infeed over
 * the hours from the first weighment to the last. `updated`: the group already got a report for the day.
 */
export function dayReportText(day: PeelingDay & { date: string }, updated = false): string {
  const figures = briefFigures(day)
  const [infeed, peel, stem, ripened, unmatured] = [day.infeedKg, day.wasteKg, day.stemKg, day.otherKg, day.unmaturedKg].map(tenth)
  const received = tenth(infeed + peel + stem + ripened + unmatured)
  const exclStem = tenth(received - stem)
  const firstAt = day.people.reduce<string | null>((first, person) => (person.firstAt && (!first || person.firstAt < first) ? person.firstAt : first), null)
  const lastAt = day.lastWeighedAt
  const span = firstAt && lastAt ? `${briefTime(new Date(firstAt))} – ${briefTime(new Date(lastAt))}` : null
  const hours = firstAt && lastAt ? (new Date(lastAt).getTime() - new Date(firstAt).getTime()) / 3_600_000 : 0
  const yieldPct = pct(infeed, exclStem)
  const ofKept = (value: number) => share(value, exclStem)
  const peeler = (name: string, people: number | null, kg: number | null): [string, string, string] => [
    people === null ? ` ${name}` : ` ${name} (${people})`,
    kg === null ? '—' : weight(kg),
    kg === null ? '' : share(kg, infeed),
  ]
  const lines = [
    `*Daily peeling report*${updated ? ' (updated)' : ''}`,
    `📅 ${[dayMonth(figures.date), span].filter(Boolean).join(' · ')}`,
    `${ICON.infeed} *Infeed: ${kg(infeed)}*`,
  ]
  if (yieldPct !== null) lines.push(`📈 *Yield: ${yieldPct.toFixed(1)}%* (excl. stem)`)
  lines.push(
    '```',
    reportTable([
      ['Received', weight(received), ''],
      ['Stem', weight(stem), share(stem, received)],
      ['Excl. stem', weight(exclStem), exclStem > 0 ? '100%' : ''],
      [' Infeed', weight(infeed), ofKept(infeed)],
      [' Peel', weight(peel), ofKept(peel)],
      [` ${otherLabel(day)}`, weight(ripened), ofKept(ripened)],
      [' Unmatured', weight(unmatured), ofKept(unmatured)],
      [`Peelers (${day.people.filter((person) => person.infeedKg > 0).length})`, '', ''],
      peeler('Male', peelersOf(day.categories, MALE), figures.maleKg),
      peeler('Female', peelersOf(day.categories, FEMALE), figures.femaleKg),
    ]),
    '```',
    [hours > 0 ? `⚡ ${weight(infeed / hours)} kg/hr` : null, `⚖️ ${count(day.count)} weighment${day.count === 1 ? '' : 's'}`].filter(Boolean).join(' · '),
  )
  return lines.join('\n')
}

/**
 * The brief for one day. Today (or no date): the day so far, timed now. Another day: the whole day, timed at its last
 * weighment. Null when nothing was weighed that day; `lastDay` then says when peeling last ran.
 */
export async function peelingBrief(
  sql: SapSql,
  date: string | null,
  now: Date,
): Promise<{ text: string; figures: BriefFigures; day: PeelingDay } | { text: null; date: string; lastDay: string | null }> {
  const today = istToday(now)
  const asked = date ?? today
  const day = await peelingDay(sql, asked)
  if (!day.date || day.count === 0) return { text: null, date: asked, lastDay: day.lastDay }
  const at = asked === today || !day.lastWeighedAt ? now : new Date(day.lastWeighedAt)
  const figures = briefFigures({ ...day, date: day.date })
  return { text: briefText(figures, at), figures, day }
}

/** "Peeling completed", "today peeling finished", "Peeling over ✅", "peeling done for today". */
const PEELING_DONE = /\bpeeling\b[^?]{0,40}?\b(complet\w*|finish\w*|over|done|closed|ended|stopped)\b/i
/** "peeling not completed", "peeling not yet finished", "peeling still not over": the opposite. */
const NOT_DONE = /\b(not|yet|nt|still)\b|n't\b/i
/** A line asking, not telling: "peeling completed?", "is peeling over", "when will peeling finish". */
const ASKING = /\?|^\s*(is|has|have|did|was|when|will|whether|any|can|could)\b/i

/**
 * Someone in a peeling group saying the day's peeling is done ("Peeling completed"), on a line of its own or in a longer
 * message: the daily report goes out then (workflows/peeling-report.ts). Not a lot of fruit being used up ("18/10/25
 * finished", which names no peeling), not a question, not "peeling not completed".
 */
export function isPeelingDone(text: string | null | undefined): boolean {
  return (text ?? '').split(/\n|(?<=[.!])\s/).some((line) => {
    const words = line.replace(ADDRESS, ' ').replace(/\s+/g, ' ').trim()
    const found = PEELING_DONE.exec(words)
    return Boolean(found) && !NOT_DONE.test(found![0]) && !ASKING.test(words)
  })
}

const PEELING_WORDS = /\b(peel(ing|ed)?|in ?feed|peel ?wa?ste?|stems?|un ?-?m[ae]t[ue]?u?red|immature)\b/i
/** A figure being reported ("Infeed - 2586.078", "Stem: 310"), not asked for. */
const REPORTED = /\b(in ?feed|peel ?wa?ste?|stems?|ripen\w*|riph\w*|un ?-?m[ae]t[ue]?u?red|total)\s*[-:=]\s*\d/i
const ASKS = /^(what|whats|what's|wat|how|hw|status|update|updates|send|share|give|tell|any|current|latest|today|todays|today's|yesterday|pls|plz|please|can|could|is|did|peeling|infeed)\b/i
/** The bot's name and @mentions are not part of the question. */
const ADDRESS = /(@\S+|\b(hey|hi|hello)\b|\btierra\s+bot\b|\btierra\b)/gi

/**
 * A message asking for peeling figures: it names peeling (infeed, peel waste, stem, unmatured) and reads as a question
 * ("peeling status?", "infeed today", "how much peel waste yesterday"), not as a report of figures.
 */
export function isPeelingQuestion(text: string | null | undefined): boolean {
  const words = (text ?? '').replace(ADDRESS, ' ').replace(/[,!.]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!words || !PEELING_WORDS.test(words) || REPORTED.test(words) || isPeelingDone(text)) return false
  return words.includes('?') || ASKS.test(words) || words.split(' ').length <= 4
}

/** The day a peeling question is about: a date in it ("yesterday", "28/11", "28 Nov"), else today (India time). */
export function askedDay(text: string, now: Date): string {
  const today = istToday(now)
  const found = findDates(text, today)[0]?.date
  return found && found <= today ? found : today
}

/** The answer to a peeling question: the brief for the day asked, or why there is none. */
export async function peelingReply(sql: SapSql, text: string, now: Date): Promise<string> {
  const date = askedDay(text, now)
  const brief = await peelingBrief(sql, date, now)
  if (brief.text !== null) return brief.text
  const today = istToday(now)
  const when = date === today ? 'today' : `on ${briefDate(date)}`
  const nothing = date === today ? 'Peeling has not started today: nothing has been weighed at the peeling scale yet.' : `Nothing was weighed at the peeling scale ${when}.`
  if (!brief.lastDay || brief.lastDay === date) return nothing
  const last = await peelingBrief(sql, brief.lastDay, now)
  return last.text ? `${nothing} The last day with peeling was ${briefDate(brief.lastDay)}:\n\n${last.text}` : nothing
}

/** Peeling is live today: the latest weighment at the scale is from today (India time). */
export function peelingLiveToday(now: Date, lastWeighed: string | null): boolean {
  return Boolean(lastWeighed) && istToday(new Date(lastWeighed!)) === istToday(now)
}

/**
 * The figures as the brief prints them (0.1 kg), one line: two states with the same key read the same in the group,
 * so a change smaller than the brief shows posts nothing.
 */
export function briefKey(figures: BriefFigures): string {
  // rounded the way kg() rounds for the brief, so the key changes exactly when the text does
  const tenth = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false })
  const shown = (value: number | null) => (value === null ? '-' : tenth.format(value))
  return [figures.date, figures.infeedKg, figures.wasteKg, figures.stemKg, figures.unmaturedKg, figures.maleKg, figures.femaleKg]
    .map((value) => (typeof value === 'string' ? value : shown(value)))
    .join('|')
}

/** The figures back from a briefKey (kept as the subject of each brief sent); null for anything else. */
export function figuresFromKey(key: string | null | undefined): BriefFigures | null {
  const parts = (key ?? '').split('|')
  if (parts.length !== 7 || !/^\d{4}-\d{2}-\d{2}$/.test(parts[0])) return null
  const values = parts.slice(1).map((part) => (part === '-' ? null : Number(part)))
  if (values.some((value) => value !== null && !Number.isFinite(value))) return null
  const [infeedKg, wasteKg, stemKg, unmaturedKg, maleKg, femaleKg] = values
  if (infeedKg === null || wasteKg === null || stemKg === null || unmaturedKg === null) return null
  return { date: parts[0], infeedKg, wasteKg, stemKg, unmaturedKg, maleKg, femaleKg }
}
