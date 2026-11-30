import { describe, expect, it } from 'vitest'
import type { PeelingCategoryDay, PeelingDay } from '../queries/peeling'
import { askedDay, briefFigures, briefText, dueBriefSlot, isPeelingQuestion, slotTime } from './brief'
import { groupProcesses, hasProcess } from '../domain/group-processes'

const category = (id: string | null, name: string, infeedKg: number, peelers = 5): PeelingCategoryDay => ({
  id, name, people: peelers, peelers, count: 0, infeedKg, wasteKg: 0, stemKg: 0, unmaturedKg: 0, otherKg: 0,
})

const day = (categories: PeelingCategoryDay[]): PeelingDay & { date: string } => ({
  date: '2026-11-30', firstDay: '2026-11-01', lastDay: '2026-11-30', count: 120, lastWeighedAt: '2026-11-30T08:25:00.000Z',
  infeedKg: 2345.64, wasteKg: 1234.5, stemKg: 210, unmaturedKg: 12.25, otherKg: 4,
  products: [], people: [], categories, hours: [], reader: null,
})

describe('the peeling brief', () => {
  it('fills the plain template: date, time, infeed, peel waste, stem, unmatured, male and female infeed', () => {
    const figures = briefFigures(day([category('c1', 'Male', 820.5), category('c2', 'Female', 1525.14), category(null, 'Not in a category', 0)]))
    expect(briefText(figures, new Date('2026-11-30T08:30:00Z'))).toBe(
      [
        '*Peeling brief*',
        'Date: 30 Nov 2026',
        'Time: 2:00 PM',
        '',
        'Infeed: 2,345.6 kg',
        'Peel waste: 1,234.5 kg',
        'Stem: 210.0 kg',
        'Unmatured: 12.3 kg',
        'Male: 820.5 kg',
        'Female: 1,525.1 kg',
      ].join('\n'),
    )
  })

  it('reads Male / Female from the categories by name, and shows a dash when there is no such category', () => {
    expect(briefFigures(day([category('a', 'Gents', 100.5), category('b', 'Ladies team', 1200)]))).toMatchObject({ maleKg: 100.5, femaleKg: 1200 })
    // "Female" is not read as "Male", and a category with no infeed yet still shows 0 kg
    expect(briefFigures(day([category('b', 'Female', 0)]))).toMatchObject({ maleKg: null, femaleKg: 0 })
    expect(briefFigures(day([category('a', 'Shift A', 900)]))).toMatchObject({ maleKg: null, femaleKg: null })
    expect(briefText(briefFigures(day([])), new Date('2026-11-30T03:30:00Z'))).toContain('Male: —\nFemale: —')
  })
})

describe('peeling questions', () => {
  it.each([
    'peeling status?',
    'Peeling status',
    'infeed today',
    'how much peel waste yesterday',
    '@919876543210 peeling update',
    'Tierra Bot, what is the stem weight now',
    'unmatured?',
    'pls share peeling',
  ])('"%s" asks for peeling figures', (text) => {
    expect(isPeelingQuestion(text)).toBe(true)
  })

  it.each([
    'Infeed - 2586.078 ( manually counted)',
    'Peelwaste - 1589.33 / Stem - 310.05 (291 Nos) / Infeed - 3097.46',
    'Slizer waste - 97',
    'vehicle 2 finished',
    'Production started',
    'The peeling shed lights are not working since morning, electrician please check it today',
    '',
  ])('"%s" is not a peeling question', (text) => {
    expect(isPeelingQuestion(text)).toBe(false)
  })

  it('answers for the day named, else today in India', () => {
    const now = new Date('2026-11-30T02:00:00Z') // 07:30 IST
    expect(askedDay('peeling status', now)).toBe('2026-11-30')
    expect(askedDay('peeling yesterday?', now)).toBe('2026-11-29')
    expect(askedDay('infeed on 28/11/2026', now)).toBe('2026-11-28')
    // a day without a year is the latest one on or before today
    expect(askedDay('peeling on 5 Dec', now)).toBe('2025-12-05')
  })
})

describe('when a brief is due', () => {
  const ist = (time: string) => new Date(`2026-11-30T${time}+05:30`)

  it('posts as soon as peeling goes live, then once an hour while weighments keep coming', () => {
    expect(dueBriefSlot(ist('08:20:00'), ist('08:18:00').toISOString())).toEqual({ date: '2026-11-30', hour: 8 })
    expect(dueBriefSlot(ist('09:00:30'), ist('08:55:00').toISOString())).toEqual({ date: '2026-11-30', hour: 9 })
    expect(slotTime({ date: '2026-11-30', hour: 9 }).toISOString()).toBe(ist('09:00:00').toISOString())
  })

  it('posts one last brief the hour after peeling stops, then nothing', () => {
    expect(dueBriefSlot(ist('19:00:10'), ist('18:10:00').toISOString())).toEqual({ date: '2026-11-30', hour: 19 })
    expect(dueBriefSlot(ist('20:00:10'), ist('18:10:00').toISOString())).toBeNull()
  })

  it('needs a weighment today', () => {
    expect(dueBriefSlot(ist('00:30:00'), new Date('2026-11-29T23:50:00+05:30').toISOString())).toBeNull()
    expect(dueBriefSlot(ist('10:00:00'), null)).toBeNull()
  })
})

describe('group processes', () => {
  it('gives the Administration group the peeling brief until someone chooses', () => {
    expect(groupProcesses({ subject: 'TIERRA ADMINISTRATION', processes: null })).toEqual(['peeling_brief'])
    expect(groupProcesses({ subject: 'TIERRA ADMINISTRATION', processes: [] })).toEqual([])
    expect(groupProcesses({ subject: 'Qc Dept Tierra', processes: null })).toEqual([])
    expect(hasProcess({ subject: 'Qc Dept Tierra', processes: ['peeling_brief', 'retired_thing'] }, 'peeling_brief')).toBe(true)
    expect(groupProcesses({ subject: 'Qc Dept Tierra', processes: ['retired_thing'] })).toEqual([])
    expect(groupProcesses(null)).toEqual([])
  })
})
