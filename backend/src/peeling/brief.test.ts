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
  // 3 Dec 2026, as JP laid it out on 4 Dec: 32 peelers, 5 men and 27 women
  const dec3 = (overrides: Partial<PeelingDay> = {}): PeelingDay & { date: string } => ({
    date: '2026-12-03', firstDay: '2026-11-01', lastDay: '2026-12-03', count: 733, lastWeighedAt: '2026-12-03T17:54:00+05:30',
    infeedKg: 7612.9, wasteKg: 4233.5, stemKg: 797.6, unmaturedKg: 0, otherKg: 295.6,
    products: [{ product: 'Ripened', kind: 'other', count: 20, kg: 295.6 }], hours: [], reader: null,
    people: [
      // the stem bin, weighed first: it opens the day but peels nothing
      person('Stem', 0, '2026-12-03T09:33:00+05:30', null),
      ...Array.from({ length: 32 }, (_, index) => person(`Peeler ${index + 1}`, 100, '2026-12-03T09:40:00+05:30', index < 5 ? 'm' : 'f')),
    ],
    categories: [category('m', 'Male', 2200.6, 5), category('f', 'Female', 5412.4, 27), category(null, 'Not in a category', 0, 0)],
    ...overrides,
  })

  it('gives what was received, stem off the top, and the rest as shares of what is left, with the yield and the peelers', () => {
    expect(dayReportText(dec3())).toBe(
      [
        '*Daily peeling report*',
        '📅 3 Dec · 9:33 AM – 5:54 PM',
        '🍌 *Infeed: 7,612.9 kg*',
        // 7,612.9 ÷ (12,939.6 − 797.6)
        '📈 *Yield: 62.7%* (excl. stem)',
        '```',
        '                   kg      %',
        'Received     12,939.6',
        'Stem            797.6   6.2%',
        'Excl. stem   12,142.0   100%',
        ' Infeed       7,612.9  62.7%',
        ' Peel         4,233.5  34.9%',
        ' Ripened        295.6   2.4%',
        ' Unmatured        0.0   0.0%',
        'Peelers (32)',
        // shares of the infeed
        ' Male (5)     2,200.6  28.9%',
        ' Female (27)  5,412.4  71.1%',
        '```',
        // the infeed over the 8 h 21 min from the first weighment to the last
        '⚡ 911.7 kg/hr · ⚖️ 733 weighments',
      ].join('\n'),
    )
  })

  it('says when it is an update, and copes with no male / female categories and other weighings', () => {
    const text = dayReportText(dec3({ categories: [], otherKg: 0, products: [] }), true)
    expect(text.split('\n')[0]).toBe('*Daily peeling report* (updated)')
    expect(text).toContain('\n Ripened          0.0   0.0%\n')
    expect(text).toContain('\nPeelers (32)\n Male               —\n Female             —\n```')
    // something weighed that is not ripened fruit
    expect(dayReportText(dec3({ products: [{ product: 'Rejected', kind: 'other', count: 1, kg: 295.6 }] }))).toContain('\n Other          295.6   2.4%\n')
  })

  it('leaves out the yield and the rate when there is nothing to work them from', () => {
    const one = dayReportText(dec3({ infeedKg: 0, wasteKg: 0, stemKg: 0, otherKg: 0, count: 1, people: [person('Stem', 0, '2026-12-03T17:54:00+05:30', null)] }))
    expect(one).not.toMatch(/Yield|kg\/hr/)
    expect(one.endsWith('```\n⚖️ 1 weighment')).toBe(true)
  })
})

