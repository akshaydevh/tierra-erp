import { describe, expect, it } from 'vitest'
import { productionDay, productionDayWindow } from './production-day'

const at = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+05:30`)

describe('the production day', () => {
  it('starts at 07:00 India time', () => {
    expect(productionDay(at('2026-12-04', '07:00'))).toBe('2026-12-04')
    expect(productionDay(at('2026-12-04', '23:59'))).toBe('2026-12-04')
    // a run past midnight still counts for the day it started on
    expect(productionDay(at('2026-12-05', '01:30'))).toBe('2026-12-04')
    expect(productionDay(at('2026-12-05', '06:59'))).toBe('2026-12-04')
    expect(productionDay(at('2026-12-05', '07:00'))).toBe('2026-12-05')
  })

  it('crosses months and years', () => {
    expect(productionDay(at('2027-01-01', '02:00'))).toBe('2026-12-31')
    expect(productionDayWindow('2026-12-31')).toEqual({ from: at('2026-12-31', '07:00'), to: at('2027-01-01', '07:00') })
  })
})
