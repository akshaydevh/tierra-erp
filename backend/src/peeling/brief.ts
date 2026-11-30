import { findDates, istToday } from '../agent/refs'
import { peelingDay, type PeelingCategoryDay, type PeelingDay } from '../queries/peeling'
import type { SapSql } from '../sap/db'

// The peeling brief: the day so far at the peeling-shed scale, in the plain template the shed used to type into
// the Administration group (date, time, infeed, peel waste, stem, unmatured, male and female peelers).

const IST = 'Asia/Kolkata'

/** Peelers in the Male / Female categories made on the Peeling page ("Male", "Men", "Gents"; "Female", "Ladies"). */
const MALE = /^\s*(male|men|gents?)\b/i
const FEMALE = /^\s*(female|women|ladies|lady)\b/i

export type BriefFigures = {
  date: string
  infeedKg: number
  wasteKg: number
  stemKg: number
  unmaturedKg: number
  /** Peelers (people given fruit) in the Male / Female categories; null when there is no such category. */
  male: number | null
  female: number | null
}

function peelersIn(categories: PeelingCategoryDay[], pattern: RegExp): number | null {
  const matching = categories.filter((category) => category.id && pattern.test(category.name))
  return matching.length ? matching.reduce((sum, category) => sum + category.peelers, 0) : null
}

export function briefFigures(day: PeelingDay & { date: string }): BriefFigures {
  return {
    date: day.date,
    infeedKg: day.infeedKg,
    wasteKg: day.wasteKg,
    stemKg: day.stemKg,
    unmaturedKg: day.unmaturedKg,
    male: peelersIn(day.categories, MALE),
    female: peelersIn(day.categories, FEMALE),
  }
}

const kg = (value: number) =>
  `${new Intl.NumberFormat('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value)} kg`

function peelers(value: number | null): string {
  if (value === null) return '—'
  return `${value} ${value === 1 ? 'peeler' : 'peelers'}`
}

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

/** The brief as posted on WhatsApp (the bot's header is added when it is sent). */
export function briefText(figures: BriefFigures, at: Date): string {
  return [
    '*Peeling brief*',
    `Date: ${briefDate(figures.date)}`,
    `Time: ${briefTime(at)}`,
    '',
    `Infeed: ${kg(figures.infeedKg)}`,
    `Peel waste: ${kg(figures.wasteKg)}`,
    `Stem: ${kg(figures.stemKg)}`,
    `Unmatured: ${kg(figures.unmaturedKg)}`,
    `Male: ${peelers(figures.male)}`,
    `Female: ${peelers(figures.female)}`,
  ].join('\n')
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

/** The hour a brief is due for: peeling is live when something was weighed today in the hour before this one began. */
export function dueBriefSlot(now: Date, lastWeighed: string | null): { date: string; hour: number } | null {
  if (!lastWeighed) return null
  const weighed = new Date(lastWeighed)
  const today = istToday(now)
  if (istToday(weighed) !== today || weighed.getTime() > now.getTime() + 5 * 60_000) return null
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: IST }).format(now))
  const slotStart = new Date(`${today}T${String(hour).padStart(2, '0')}:00:00+05:30`)
  return weighed.getTime() >= slotStart.getTime() - 60 * 60_000 ? { date: today, hour } : null
}

/** The moment a slot stands for (14:00 India time on its day). */
export function slotTime(slot: { date: string; hour: number }): Date {
  return new Date(`${slot.date}T${String(slot.hour).padStart(2, '0')}:00:00+05:30`)
}

