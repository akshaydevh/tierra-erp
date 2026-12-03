import { findDates, istToday } from '../agent/refs'
import { peelingDay, type PeelingCategoryDay, type PeelingDay } from '../queries/peeling'
import type { SapSql } from '../sap/db'

// The peeling brief: the day so far at the peeling-shed scale, with the figures the shed used to type into the
// Administration group (infeed, peel waste, stem, unmatured, and the infeed peeled by men and women). Laid out as JP
// asked on 2026-12-03: date and time in the head, the infeed in bold, what changed since the group's last brief, then
// an aligned monospace table. Infeed is the peeled fruit, so peel waste, stem and unmatured are shares of the total
// weight in (infeed + peel waste + stem + unmatured, "wastage by net weight"); Male / Female are shares of the infeed.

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

/** Rows of label, kg and share, padded into columns; an empty row is a gap. */
function table(rows: Array<[string, string, string] | null>): string {
  const filled = rows.filter((row): row is [string, string, string] => row !== null)
  const width = (column: number) => Math.max(...filled.map((row) => row[column].length))
  const [label, weight, pct] = [width(0), width(1), width(2)]
  return rows
    .map((row) => {
      if (!row) return ''
      const line = `${row[0].padEnd(label)}  ${row[1].padStart(weight)}`
      return row[2] ? `${line}  ${row[2].padStart(pct)}` : line.trimEnd()
    })
    .join('\n')
}

/** +20.5 kg / -5.0 kg: a change as the brief prints it; null when it rounds to nothing. */
function change(now: number | null, before: number | null): string | null {
  const delta = tenth(tenth(now ?? 0) - tenth(before ?? 0))
  return delta === 0 ? null : `${delta > 0 ? '+' : '-'}${kg(Math.abs(delta))}`
}

/** What moved since the group's last brief of the day, one line per figure: "🍌 +20.5 kg peeled · Female". */
function changeLines(figures: BriefFigures, previous: BriefFigures): string[] {
  const lines: string[] = []
  const peeled = change(figures.infeedKg, previous.infeedKg)
  if (peeled) {
    const groups: Array<[string, string | null]> = [
      ['Male', change(figures.maleKg, previous.maleKg)],
      ['Female', change(figures.femaleKg, previous.femaleKg)],
    ]
    const by = groups.filter((entry): entry is [string, string] => entry[1] !== null)
    // one group peeled all of it: its name is enough; otherwise each group with its share of the change
    const who = by.length === 1 && by[0][1] === peeled ? by[0][0] : by.map(([name, delta]) => `${name} ${delta}`).join(', ')
    lines.push(`🍌 ${peeled} peeled${who ? ` · ${who}` : ''}`)
  }
  const others: Array<[string, string, number, number]> = [
    ['🗑️', 'peel waste', figures.wasteKg, previous.wasteKg],
    ['🌿', 'stem', figures.stemKg, previous.stemKg],
    ['🌱', 'unmatured', figures.unmaturedKg, previous.unmaturedKg],
  ]
  for (const [icon, name, now, before] of others) {
    const delta = change(now, before)
    if (delta) lines.push(`${icon} ${delta} ${name}`)
  }
  return lines
}

/**
 * The brief as posted on WhatsApp (the bot's header is added when it is sent). `previous`: the figures of the
 * group's last brief that day, for the lines on what changed; none on the first brief or an answer to a question.
 */
export function briefText(figures: BriefFigures, at: Date, previous: BriefFigures | null = null): string {
  const infeed = figures.infeedKg
  const total = totalIn(figures)
  const loss = (name: string, value: number): [string, string, string] => [name, kg(value), share(value, total)]
  const peeler = (name: string, value: number | null): [string, string, string] =>
    value === null ? [name, '—', ''] : [name, kg(value), share(value, infeed)]
  const lines = [`*Peeling Brief* · ${briefShortDate(figures.date)} ${briefTime(at)}`, '', `Infeed: *${kg(infeed)}*`]
  const changed = previous && previous.date === figures.date ? changeLines(figures, previous) : []
  if (changed.length) lines.push('', ...changed)
  lines.push(
    '',
    '```',
    table([
      loss('Peel waste', figures.wasteKg),
      loss('Stem', figures.stemKg),
      loss('Unmatured', figures.unmaturedKg),
      null,
      peeler('Male', figures.maleKg),
      peeler('Female', figures.femaleKg),
    ]),
    '```',
  )
  return lines.join('\n')
}

/** "Ripened" when every product outside infeed, peel waste, stem and unmatured is ripened fruit; else "Other". */
function otherLabel(day: PeelingDay): string {
  const others = day.products.filter((product) => product.kind === 'other' && product.kg !== 0)
  return others.length && others.every((product) => /ripen|riph/i.test(product.product)) ? 'Ripened' : 'Other'
}

function peelersOf(categories: PeelingCategoryDay[], pattern: RegExp): number | null {
  const matching = categories.filter((category) => category.id && pattern.test(category.name))
  return matching.length ? matching.reduce((sum, category) => sum + category.peelers, 0) : null
}

const count = (value: number) => new Intl.NumberFormat('en-IN').format(value)

/**
 * The day's peeling report, posted once the weighing PC has been off for a while (workflows/peeling-report.ts): the
 * brief's table for the whole day, with when weighing ran, how many weighments, ripened fruit, and how many peelers.
 * `updated`: the group already got a report for the day (the PC came back on and more was weighed).
 */
export function dayReportText(day: PeelingDay & { date: string }, updated = false): string {
  const figures = briefFigures(day)
  const total = totalIn(figures)
  const loss = (name: string, value: number): [string, string, string] => [name, kg(value), share(value, total)]
  const peeler = (name: string, value: number | null): [string, string, string] =>
    value === null ? [name, '—', ''] : [name, kg(value), share(value, figures.infeedKg)]
  const firstAt = day.people.reduce<string | null>((first, person) => (person.firstAt && (!first || person.firstAt < first) ? person.firstAt : first), null)
  const hours = firstAt && day.lastWeighedAt ? `${briefTime(new Date(firstAt))} – ${briefTime(new Date(day.lastWeighedAt))}` : null
  const lines = [
    `*Daily Peeling Report*${updated ? ' (updated)' : ''} · ${briefShortDate(figures.date)}`,
    [hours ? `Weighed ${hours}` : null, `${count(day.count)} weighment${day.count === 1 ? '' : 's'}`].filter(Boolean).join(' · '),
    '',
    `Infeed: *${kg(figures.infeedKg)}*`,
    '',
    '```',
    table([
      loss('Peel waste', figures.wasteKg),
      loss('Stem', figures.stemKg),
      loss('Unmatured', figures.unmaturedKg),
      // not part of the wastage by net weight: its weight alone
      ...(tenth(day.otherKg) !== 0 ? [[otherLabel(day), kg(day.otherKg), ''] as [string, string, string]] : []),
      null,
      peeler('Male', figures.maleKg),
      peeler('Female', figures.femaleKg),
    ]),
    '```',
  ]
  const peelers = day.people.filter((person) => person.infeedKg > 0).length
  if (peelers) {
    const split = [['Male', peelersOf(day.categories, MALE)], ['Female', peelersOf(day.categories, FEMALE)]] as const
    const by = split.filter(([, value]) => value !== null).map(([name, value]) => `${name} ${value}`)
    lines.push(`👥 ${peelers} peeler${peelers === 1 ? '' : 's'}${by.length ? ` · ${by.join(' · ')}` : ''}`)
  }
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
  if (!words || !PEELING_WORDS.test(words) || REPORTED.test(words)) return false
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
