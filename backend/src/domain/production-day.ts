import { istToday } from '../agent/refs'

// A production day runs from 07:00 India time to 07:00 the next morning, so a run that goes past midnight (about four
// runs in ten) counts for the day it started on. QC's chats bear it out: no hourly report, stop, restart, "Production
// started" or "Production completed" is posted between about 03:00 and 09:00, and nothing at all at 07:00.

export const PRODUCTION_DAY_START_HOUR = 7

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS

/** The production day a moment falls in, as YYYY-MM-DD: before 07:00 India time, the day before. */
export function productionDay(at: Date): string {
  return istToday(new Date(at.getTime() - PRODUCTION_DAY_START_HOUR * HOUR_MS))
}

/** When a production day starts and ends: 07:00 India time that day to 07:00 the next. */
export function productionDayWindow(date: string): { from: Date; to: Date } {
  const hour = String(PRODUCTION_DAY_START_HOUR).padStart(2, '0')
  const from = new Date(`${date}T${hour}:00:00+05:30`)
  return { from, to: new Date(from.getTime() + DAY_MS) }
}
