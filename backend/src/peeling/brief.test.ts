import { describe, expect, it } from 'vitest'
import type { PeelingCategoryDay, PeelingDay, PeelingPerson } from '../queries/peeling'
import { askedDay, briefFigures, briefKey, briefText, briefTop, dayReportText, figuresFromKey, isPeelingDone, isPeelingQuestion, netWeightShares, peelingLiveToday, type BriefFigures } from './brief'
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
  it('shows the infeed, peel waste, stem, unmatured and the male / female infeed in kg, with no percentages', () => {
    const figures = briefFigures(day([category('c1', 'Male', 820.5), category('c2', 'Female', 1525.14), category(null, 'Not in a category', 0)]))
    expect(briefText(figures, new Date('2026-11-30T08:30:00Z'))).toBe(
      [
        '*Peeling Brief* · 30/11/26 2:00 PM',
        '',
        '🍌 Infeed: *2,345.6 kg*',
        '',
        '```',
        // each row's emoji goes in front, so the labels and weights still line up
        '🗑️ Peel waste  1,234.5 kg',
        '🌿 Stem          210.0 kg',
        '🌱 Unmatured      12.3 kg',
        '',
        '👨 Male          820.5 kg',
        '👩 Female      1,525.1 kg',
        '```',
      ].join('\n'),
    )
  })

  it('reads Male / Female from the categories by name, and shows a dash when there is no such category', () => {
    expect(briefFigures(day([category('a', 'Gents', 100.5), category('b', 'Ladies team', 1200)]))).toMatchObject({ maleKg: 100.5, femaleKg: 1200 })
    // "Female" is not read as "Male", and a category with no infeed yet still shows 0 kg
    expect(briefFigures(day([category('b', 'Female', 0)]))).toMatchObject({ maleKg: null, femaleKg: 0 })
    expect(briefFigures(day([category('a', 'Shift A', 900)]))).toMatchObject({ maleKg: null, femaleKg: null })
    expect(briefText(briefFigures(day([])), new Date('2026-11-30T03:30:00Z'))).toContain('👨 Male                 —\n👩 Female               —\n```')
  })

  it('shows 0.0 kg before anything has gone in', () => {
    const empty = { date: '2026-11-30', infeedKg: 0, wasteKg: 0, stemKg: 0, unmaturedKg: 0, maleKg: 0, femaleKg: null }
    const text = briefText(empty, new Date('2026-11-30T03:30:00Z'))
    expect(text).toContain('```\n🗑️ Peel waste  0.0 kg\n🌿 Stem        0.0 kg\n🌱 Unmatured   0.0 kg\n\n👨 Male        0.0 kg\n👩 Female           —\n```')
    expect(text).not.toContain('%')
  })

  // JP's 12:07 PM brief on 2026-12-03
  const now: BriefFigures = { date: '2026-12-03', infeedKg: 2604.2, wasteKg: 578.2, stemKg: 77.8, unmaturedKg: 0, maleKg: 836.7, femaleKg: 1767.5 }
  const at = new Date('2026-12-03T12:07:00+05:30')

  it('leads with the infeed on the day\'s first brief, or against another day\'s', () => {
    expect(briefText(now, at)).toBe(
      [
        '*Peeling Brief* · 3/12/26 12:07 PM',
        '',
        '🍌 Infeed: *2,604.2 kg*',
        '',
        '```',
        '🗑️ Peel waste    578.2 kg',
        '🌿 Stem           77.8 kg',
        '🌱 Unmatured       0.0 kg',
        '',
        '👨 Male          836.7 kg',
        '👩 Female      1,767.5 kg',
        '```',
      ].join('\n'),
    )
    expect(briefTop(now, { ...now, date: '2026-12-02', wasteKg: 1 })).toBe('infeed')
  })

  it('leads with the figure that changed, and puts the infeed in the table', () => {
    expect(briefText(now, at, { ...now, wasteKg: 543.3 })).toBe(
      [
        '*Peeling Brief* · 3/12/26 12:07 PM',
        '',
        '🗑️ Peel waste: *578.2 kg*',
        '',
        '```',
        '🍌 Infeed     2,604.2 kg',
        '🌿 Stem          77.8 kg',
        '🌱 Unmatured      0.0 kg',
        '',
        '👨 Male         836.7 kg',
        '👩 Female     1,767.5 kg',
        '```',
      ].join('\n'),
    )
  })

  it('picks infeed, then peel waste, then unmatured, then stem when several changed', () => {
    expect(briefTop(now, { ...now, infeedKg: 2583.7, femaleKg: 1747, wasteKg: 543.3, stemKg: 70 })).toBe('infeed')
    expect(briefTop(now, { ...now, wasteKg: 543.3, unmaturedKg: 1, stemKg: 70 })).toBe('waste')
    expect(briefTop(now, { ...now, unmaturedKg: 1, stemKg: 70 })).toBe('unmatured')
    expect(briefTop(now, { ...now, stemKg: 70 })).toBe('stem')
    // below what the brief prints, or only the male / female split moved: the infeed leads
    expect(briefTop(now, { ...now, wasteKg: 578.24 })).toBe('infeed')
    expect(briefTop(now, { ...now, maleKg: 800, femaleKg: 1804.2 })).toBe('infeed')
    expect(briefText(now, at, { ...now, stemKg: 70 })).toContain('🌿 Stem: *77.8 kg*\n\n```\n🍌 Infeed      2,604.2 kg\n🗑️ Peel waste    578.2 kg\n🌱 Unmatured       0.0 kg\n')
  })

  it('reads the figures back from the key each brief is sent with', () => {
    expect(figuresFromKey(briefKey(now))).toEqual(now)
    expect(figuresFromKey(briefKey({ ...now, maleKg: null, femaleKg: null }))).toMatchObject({ maleKg: null, femaleKg: null })
    // briefs sent before the key was kept carry a hash
    expect(figuresFromKey('2026-12-03:1f3a9c0d2b4e5f60')).toBeNull()
    expect(figuresFromKey(null)).toBeNull()
  })

  it('works out the wastage by net weight the agent and the daily report give', () => {
    expect(netWeightShares(now)).toEqual({ totalInKg: 3260.2, peelWastePct: 17.7, stemPct: 2.4, unmaturedPct: 0 })
    expect(netWeightShares({ infeedKg: 0, wasteKg: 0, stemKg: 0, unmaturedKg: 0 })).toBeNull()
  })
})

describe('peeling said done', () => {
  it.each([
    'Peeling completed',
    'peeling complete',
    'Today peeling finished',
    'Peeling over ✅',
    'PEELING COMPLETED 3/12/26',
    'Tierra Bot, peeling done for today',
    'Peeling completed\nCleaning pending',
    'Peeling completed. Any update on dispatch?',
  ])('"%s" says the day\'s peeling is done', (text) => {
    expect(isPeelingDone(text)).toBe(true)
    expect(isPeelingQuestion(text)).toBe(false)
  })

  it.each([
    'peeling completed?',
    'is peeling over',
    'when will peeling finish',
    'peeling not completed',
    'peeling not yet finished',
    "peeling isn't done",
    // a lot of fruit used up (the shed's "<date> finished"), not the day's peeling
    '18/10/25 finished',
    'vehicle 2 finished',
    'Peel waste - 1772 finished',
    '',
  ])('"%s" does not', (text) => {
    expect(isPeelingDone(text)).toBe(false)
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

describe('when a brief is posted', () => {
  const ist = (time: string) => new Date(`2026-11-30T${time}+05:30`)

  it('only while peeling is live: something weighed today', () => {
    expect(peelingLiveToday(ist('08:20:00'), ist('08:18:00').toISOString())).toBe(true)
    expect(peelingLiveToday(ist('20:00:00'), ist('18:10:00').toISOString())).toBe(true)
    expect(peelingLiveToday(ist('00:30:00'), new Date('2026-11-29T23:50:00+05:30').toISOString())).toBe(false)
    expect(peelingLiveToday(ist('10:00:00'), null)).toBe(false)
  })

  it('each time the figures change as the brief prints them, not for a change it cannot show', () => {
    const base = briefFigures(day([category('c1', 'Male', 820.5), category('c2', 'Female', 1525.1)]))
    expect(briefKey(base)).toBe('2026-11-30|2345.6|1234.5|210.0|12.3|820.5|1525.1')
    expect(briefKey({ ...base, infeedKg: 2345.62 })).toBe(briefKey(base))
    expect(briefKey({ ...base, infeedKg: 2361.2 })).not.toBe(briefKey(base))
    expect(briefKey({ ...base, unmaturedKg: 14 })).not.toBe(briefKey(base))
    expect(briefKey({ ...base, maleKg: null })).not.toBe(briefKey(base))
  })
})

describe('group processes', () => {
  it('gives the Administration group the peeling brief, and Qc Dept the thickness readings, until someone chooses', () => {
    expect(groupProcesses({ subject: 'TIERRA ADMINISTRATION', processes: null })).toEqual(['peeling_brief'])
    expect(groupProcesses({ subject: 'TIERRA ADMINISTRATION', processes: [] })).toEqual([])
    expect(groupProcesses({ subject: 'Qc Dept Tierra', processes: null })).toEqual(['thickness_watch'])
    expect(groupProcesses({ subject: 'Qc Dept Tierra', processes: [] })).toEqual([])
    expect(groupProcesses({ subject: 'Tierra - Production', processes: null })).toEqual([])
    expect(hasProcess({ subject: 'Qc Dept Tierra', processes: ['peeling_brief', 'retired_thing'] }, 'peeling_brief')).toBe(true)
    expect(groupProcesses({ subject: 'Qc Dept Tierra', processes: ['retired_thing'] })).toEqual([])
    expect(groupProcesses(null)).toEqual([])
  })
})

describe('the daily peeling report', () => {
  const person = (name: string, infeedKg: number, firstAt: string, categoryId: string | null): PeelingPerson => ({
    name, cardNo: null, count: 10, firstAt, lastAt: firstAt, categoryId, infeedKg, wasteKg: 0, stemKg: 0, unmaturedKg: 0, otherKg: 0,
  })
  const whole = (overrides: Partial<PeelingDay> = {}): PeelingDay & { date: string } => ({
    ...day([category('c1', 'Male', 820.5, 1), category('c2', 'Female', 1525.14, 2), category(null, 'Not in a category', 0, 0)]),
    count: 1240,
    lastWeighedAt: '2026-11-30T12:44:00.000Z',
    products: [{ product: 'Ripened', kind: 'other', count: 2, kg: 4 }],
    people: [
      person('Ravi', 820.5, '2026-11-30T02:35:00.000Z', 'c1'),
      person('Anitha', 800, '2026-11-30T02:41:00.000Z', 'c2'),
      person('Mini', 725.14, '2026-11-30T02:50:00.000Z', 'c2'),
      // the stem bin, weighed first: it opens the day but peels nothing
      person('Stem', 0, '2026-11-30T02:31:00.000Z', null),
    ],
    ...overrides,
  })

  it('gives the whole day: when weighing ran, the brief\'s table with ripened fruit, and how many peeled', () => {
    expect(dayReportText(whole())).toBe(
      [
        '*Daily Peeling Report* · 30/11/26',
        '🕒 Weighed 8:01 AM – 6:14 PM · 1,240 weighments',
        '',
        '🍌 Infeed: *2,345.6 kg*',
        '',
        '```',
        // 1,234.5 ÷ (2,345.6 + 1,234.5 + 210.0 + 12.3): wastage by net weight
        '🗑️ Peel waste  1,234.5 kg  32.5%',
        '🌿 Stem          210.0 kg   5.5%',
        '🌱 Unmatured      12.3 kg   0.3%',
        // not part of the wastage by net weight
        '🍂 Ripened         4.0 kg',
        '',
        // shares of the infeed
        '👨 Male          820.5 kg  35.0%',
        '👩 Female      1,525.1 kg  65.0%',
        '```',
        '👥 3 peelers · Male 1 · Female 2',
      ].join('\n'),
    )
  })

  it('says when it is an update, and leaves out what the day did not have', () => {
    const text = dayReportText(whole({ otherKg: 0, products: [], categories: [] }), true)
    expect(text.split('\n')[0]).toBe('*Daily Peeling Report* (updated) · 30/11/26')
    expect(text).not.toMatch(/Ripened|Other/)
    expect(text).toContain('👨 Male                 —\n👩 Female               —\n```\n👥 3 peelers')
    expect(text.endsWith('👥 3 peelers')).toBe(true)
    // something outside the known kinds that is not ripened fruit is "Other"
    expect(dayReportText(whole({ products: [{ product: 'Rejected', kind: 'other', count: 1, kg: 4 }] }))).toContain('\n🍂 Other           4.0 kg\n')
  })
})
