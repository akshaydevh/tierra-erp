import { describe, expect, it } from 'vitest'
import type { PeelingCategoryDay, PeelingDay, PeelingPerson } from '../queries/peeling'
import { askedDay, briefFigures, briefKey, briefText, dayReportText, figuresFromKey, isPeelingQuestion, netWeightShares, peelingLiveToday, type BriefFigures } from './brief'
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
  it('shows the infeed, peel waste, stem and unmatured as shares of the total weight in, and male / female as shares of infeed', () => {
    const figures = briefFigures(day([category('c1', 'Male', 820.5), category('c2', 'Female', 1525.14), category(null, 'Not in a category', 0)]))
    expect(briefText(figures, new Date('2026-11-30T08:30:00Z'))).toBe(
      [
        '*Peeling Brief* · 30/11/26 2:00 PM',
        '',
        'Infeed: *2,345.6 kg*',
        '',
        '```',
        // 1,234.5 ÷ (2,345.6 + 1,234.5 + 210.0 + 12.3): wastage by net weight
        'Peel waste  1,234.5 kg  32.5%',
        'Stem          210.0 kg   5.5%',
        'Unmatured      12.3 kg   0.3%',
        '',
        'Male          820.5 kg  35.0%',
        'Female      1,525.1 kg  65.0%',
        '```',
      ].join('\n'),
    )
  })

  it('reads Male / Female from the categories by name, and shows a dash when there is no such category', () => {
    expect(briefFigures(day([category('a', 'Gents', 100.5), category('b', 'Ladies team', 1200)]))).toMatchObject({ maleKg: 100.5, femaleKg: 1200 })
    // "Female" is not read as "Male", and a category with no infeed yet still shows 0 kg
    expect(briefFigures(day([category('b', 'Female', 0)]))).toMatchObject({ maleKg: null, femaleKg: 0 })
    expect(briefFigures(day([category('a', 'Shift A', 900)]))).toMatchObject({ maleKg: null, femaleKg: null })
    expect(briefText(briefFigures(day([])), new Date('2026-11-30T03:30:00Z'))).toContain('Male                 —\nFemale               —\n```')
  })

  it('leaves out the shares when nothing has gone in yet', () => {
    const empty = { date: '2026-11-30', infeedKg: 0, wasteKg: 0, stemKg: 0, unmaturedKg: 0, maleKg: 0, femaleKg: null }
    const text = briefText(empty, new Date('2026-11-30T03:30:00Z'))
    expect(text).toContain('```\nPeel waste  0.0 kg\nStem        0.0 kg\nUnmatured   0.0 kg\n\nMale        0.0 kg\nFemale           —\n```')
    expect(text).not.toContain('%')
  })

  // JP's 12:07 PM brief on 2026-12-03
  const now: BriefFigures = { date: '2026-12-03', infeedKg: 2604.2, wasteKg: 578.2, stemKg: 77.8, unmaturedKg: 0, maleKg: 836.7, femaleKg: 1767.5 }
  const at = new Date('2026-12-03T12:07:00+05:30')

  it('says what changed since the last brief: the infeed peeled and by whom, and each waste that moved', () => {
    expect(briefText(now, at, { ...now, infeedKg: 2583.7, wasteKg: 543.3, femaleKg: 1747 })).toBe(
      [
        '*Peeling Brief* · 3/12/26 12:07 PM',
        '',
        'Infeed: *2,604.2 kg*',
        '',
        '🍌 +20.5 kg peeled · Female',
        '🗑️ +34.9 kg peel waste',
        '',
        '```',
        'Peel waste    578.2 kg  17.7%',
        'Stem           77.8 kg   2.4%',
        'Unmatured       0.0 kg   0.0%',
        '',
        'Male          836.7 kg  32.1%',
        'Female      1,767.5 kg  67.9%',
        '```',
      ].join('\n'),
    )
  })

  it('splits the infeed between male and female when both peeled, and shows a correction as a minus', () => {
    const text = briefText(now, at, { ...now, infeedKg: 2574.2, maleKg: 826.7, femaleKg: 1747.5, stemKg: 75.6, unmaturedKg: 1 })
    expect(text).toContain('🍌 +30.0 kg peeled · Male +10.0 kg, Female +20.0 kg\n🌿 +2.2 kg stem\n🌱 -1.0 kg unmatured\n')
  })

  it('has no change lines on the first brief, against another day, or when nothing it shows moved', () => {
    for (const previous of [null, { ...now, date: '2026-12-02', infeedKg: 10 }, { ...now, infeedKg: 2604.24 }]) {
      expect(briefText(now, at, previous)).toContain('Infeed: *2,604.2 kg*\n\n```')
    }
  })

  it('gives the agent the same wastage by net weight the brief prints', () => {
    expect(netWeightShares(now)).toEqual({ totalInKg: 3260.2, peelWastePct: 17.7, stemPct: 2.4, unmaturedPct: 0 })
    expect(briefText(now, at)).toContain('Peel waste    578.2 kg  17.7%\nStem           77.8 kg   2.4%')
    expect(netWeightShares({ infeedKg: 0, wasteKg: 0, stemKg: 0, unmaturedKg: 0 })).toBeNull()
  })

  it('reads the figures back from the key each brief is sent with', () => {
    expect(figuresFromKey(briefKey(now))).toEqual(now)
    expect(figuresFromKey(briefKey({ ...now, maleKg: null, femaleKg: null }))).toMatchObject({ maleKg: null, femaleKg: null })
    // briefs sent before the key was kept carry a hash
    expect(figuresFromKey('2026-12-03:1f3a9c0d2b4e5f60')).toBeNull()
    expect(figuresFromKey(null)).toBeNull()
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
        'Weighed 8:01 AM – 6:14 PM · 1,240 weighments',
        '',
        'Infeed: *2,345.6 kg*',
        '',
        '```',
        'Peel waste  1,234.5 kg  32.5%',
        'Stem          210.0 kg   5.5%',
        'Unmatured      12.3 kg   0.3%',
        // not part of the wastage by net weight
        'Ripened         4.0 kg',
        '',
        'Male          820.5 kg  35.0%',
        'Female      1,525.1 kg  65.0%',
        '```',
        '👥 3 peelers · Male 1 · Female 2',
      ].join('\n'),
    )
  })

  it('says when it is an update, and leaves out what the day did not have', () => {
    const text = dayReportText(whole({ otherKg: 0, products: [], categories: [] }), true)
    expect(text.split('\n')[0]).toBe('*Daily Peeling Report* (updated) · 30/11/26')
    expect(text).not.toMatch(/Ripened|Other/)
    expect(text).toContain('Male                 —\nFemale               —\n```\n👥 3 peelers')
    expect(text.endsWith('👥 3 peelers')).toBe(true)
    // something outside the known kinds that is not ripened fruit is "Other"
    expect(dayReportText(whole({ products: [{ product: 'Rejected', kind: 'other', count: 1, kg: 4 }] }))).toContain('\nOther           4.0 kg\n')
  })
})
