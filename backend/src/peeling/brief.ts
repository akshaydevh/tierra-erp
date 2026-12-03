import { findDates, istToday } from '../agent/refs'
import { peelingDay, type PeelingCategoryDay, type PeelingDay } from '../queries/peeling'
import type { SapSql } from '../sap/db'

// The peeling brief: the day so far at the peeling-shed scale, with the figures the shed used to type into the
// Administration group (infeed, peel waste, stem, unmatured, and the infeed peeled by men and women). Laid out like the
// thickness report (2026-12-03): the infeed in bold, then an aligned monospace table with each figure's share of infeed.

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
  /** Infeed (fruit given to peelers) of the Male / Female categories, in kg; null when there is no such category. */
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

/** 2:00 PM, India time */
export function briefTime(at: Date): string {
  return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: IST }).format(at)
}

/** A figure as the brief prints it: to 0.1 kg. Shares are worked out from these, so the text changes only with briefKey. */
const tenth = (value: number) => Math.round(value * 10) / 10

function share(part: number, whole: number): string {
  return whole > 0 ? `${(Math.round((tenth(part) / tenth(whole)) * 1000) / 10).toFixed(1)}%` : ''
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

/** The brief as posted on WhatsApp (the bot's header is added when it is sent). */
export function briefText(figures: BriefFigures, at: Date): string {
  const infeed = figures.infeedKg
  const row = (name: string, value: number | null): [string, string, string] =>
    value === null ? [name, '—', ''] : [name, kg(value), share(value, infeed)]
  const lines = [
    `*Peeling Brief* · ${briefDate(figures.date)}`,
    `🕑 As of ${briefTime(at)}`,
    `🍌 Infeed: *${kg(infeed)}*`,
    '```',
    table([
      row('Peel waste', figures.wasteKg),
      row('Stem', figures.stemKg),
      row('Unmatured', figures.unmaturedKg),
      null,
      row('Male', figures.maleKg),
      row('Female', figures.femaleKg),
    ]),
    '```',
  ]
  if (tenth(infeed) > 0) lines.push('_% of infeed_')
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

