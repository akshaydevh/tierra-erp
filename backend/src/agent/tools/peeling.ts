import { z } from 'zod/v4'
import { netWeightShares, peelingBrief } from '../../peeling/brief'
import { istToday } from '../refs'
import { defineTool, isoDay } from './types'

/** Peeling at the peeling-shed scale (the factory reader's weighments): live during the day, India time. */
export const peelingTools = [
  defineTool({
    name: 'peeling_day',
    description:
      'Peeling at the peeling-shed scale for one day, live during the day (India time): infeed (the peeled fruit), peel waste, stem, unmatured and other (ripened) in kg; wastage by net weight (peel waste, stem and unmatured as % of the total weight in: infeed + peel waste + stem + unmatured, the same % the peeling brief shows); the infeed peeled by the Male and Female categories (kg), each category, hour by hour and the top peelers, plus the peeling brief text. Use it for any peeling, infeed, peel waste, stem or unmatured question; give waste % by net weight, never as a share of infeed. Without a date: today; if nothing is weighed yet today it says so and gives the last day that had peeling. Not in SAP.',
    scope: 'internal',
    args: z.object({ date: isoDay.optional() }),
    async run(ctx, args) {
      const now = ctx.deps.now()
      const today = istToday(now)
      const date = args.date ?? today
      const brief = await peelingBrief(ctx.deps.sapSql, date, now)
      if (brief.text === null) {
        const last = brief.lastDay && brief.lastDay !== date ? await peelingBrief(ctx.deps.sapSql, brief.lastDay, now) : null
        return {
          date,
          weighed: false,
          message: date === today ? 'Nothing has been weighed at the peeling scale today yet.' : `Nothing was weighed at the peeling scale on ${date}.`,
          lastDayWithPeeling: brief.lastDay,
          lastDayBrief: last?.text ?? null,
        }
      }
      const { day, figures } = brief
      return {
        date,
        weighed: true,
        today: date === today,
        lastWeighedAt: day.lastWeighedAt,
        totals: { infeedKg: day.infeedKg, peelWasteKg: day.wasteKg, stemKg: day.stemKg, unmaturedKg: day.unmaturedKg, otherKg: day.otherKg },
        // peel waste, stem and unmatured ÷ (infeed + peel waste + stem + unmatured), as the brief prints them
        wastageByNetWeight: netWeightShares(figures),
        maleInfeedKg: figures.maleKg,
        femaleInfeedKg: figures.femaleKg,
        categories: day.categories.map((row) => ({
          name: row.name,
          peelers: row.peelers,
          infeedKg: row.infeedKg,
          infeedPerPeelerKg: row.peelers > 0 ? Math.round((row.infeedKg / row.peelers) * 10) / 10 : null,
          peelWasteKg: row.wasteKg,
        })),
        hours: day.hours.map((row) => ({
          hour: `${String(row.hour).padStart(2, '0')}:00`,
          infeedKg: row.infeedKg,
          peelWasteKg: row.wasteKg,
          stemKg: row.stemKg,
          unmaturedKg: row.unmaturedKg,
        })),
        topPeelers: day.people
          .filter((row) => row.infeedKg > 0)
          .slice(0, 10)
          .map((row) => ({ name: row.name, infeedKg: row.infeedKg, peelWasteKg: row.wasteKg })),
        brief: brief.text,
        reader: day.reader ? { weighingPc: day.reader.pcState, lastSeenAt: day.reader.lastSeenAt } : null,
      }
    },
  }),
]
