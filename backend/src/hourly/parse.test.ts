import { describe, expect, it } from 'vitest'
import { allCompleted, completes, isProductionStart, lineKey, lineLabel, readCompletion, readHourlyReport } from './parse'

// Reports as QC posts them in the Tierra - Production group (Jan – Nov 2026).

describe('reading the hourly production report', () => {
  it('reads brands, packs, bulk bags and the total', () => {
    const report = readHourlyReport(`*Production report from 9:45am to till now*

*Tata Fabsta*

170g - 2060Pouches = 350.2 kg

*Brahmins*

150g - 1877 pouches = 281.55 kg

*Granamma*

250g - 260 pouches = 65 kg

#Bulk bag -10 bags =100kg
(Approx. 10kg)

*Total production = 796.75 kg*`)
    expect(report).toEqual({
      fromText: '9:45 am',
      fromMinutes: 9 * 60 + 45,
      closing: false,
      lines: [
        { brand: 'Tata Fabsta', grams: 170, variant: null, pouches: 2060, kg: 350.2 },
        { brand: 'Brahmins', grams: 150, variant: null, pouches: 1877, kg: 281.55 },
        { brand: 'Granamma', grams: 250, variant: null, pouches: 260, kg: 65 },
      ],
      bulkBags: 10,
      bulkKg: 100,
      bulkReasons: [],
      notes: [],
      totalKg: 796.75,
      totalFromLines: false,
    })
  })

  it('keeps Domestic and Export packs apart and reads thousands separators', () => {
    const report = readHourlyReport(`*Production report from 11:30 am to till now*

*Too Yumm Citrus Pepper*

65g (Domestic)- 16,060 pouches = 1,043.9 kg

65g (Export)- 1818 pouches = 118.17 kg

Bulk bags = 16 bags = 160kg (10kg approx.)

*Total production = 1322.07 kg*`)
    expect(report?.lines).toEqual([
      { brand: 'Too Yumm Citrus Pepper', grams: 65, variant: 'Domestic', pouches: 16060, kg: 1043.9 },
      { brand: 'Too Yumm Citrus Pepper', grams: 65, variant: 'Export', pouches: 1818, kg: 118.17 },
    ])
    expect(report?.bulkBags).toBe(16)
    expect(report?.totalKg).toBe(1322.07)
    const [domestic, exportPack] = report!.lines
    expect(lineKey(domestic!)).not.toBe(lineKey(exportPack!))
    expect(lineLabel(exportPack!)).toBe('Too Yumm Citrus Pepper 65g Export')
  })

  it('reads "75g Export - …", "60g = …" and Kg in capitals; brand sub-totals are not the total', () => {
    const report = readHourlyReport(`Production report from 10:24 am to till now

TOO YUMM Masala

 75g - 12838 pouches = 962.85 kg

TOO YUMM Korean

75g Domestic - 11,152 pouches = 836.4 kg

75g Export - 3225 pouches = 241.875 kg

#Bulk bag = 2 bag = 20kg (Approx.10kg)

 Too Yumm Korean Production = 1,098.275 kg

 Total Production = 2,061.125 Kg`)
    expect(report?.lines.map(lineLabel)).toEqual(['TOO YUMM Masala 75g', 'TOO YUMM Korean 75g Domestic', 'TOO YUMM Korean 75g Export'])
    expect(report?.bulkBags).toBe(2)
    expect(report?.totalKg).toBe(2061.125)
  })

  it('takes the pack size from the brand line when the line has none', () => {
    const report = readHourlyReport(`Production report from 10:40 am to 6:47pm

Reliance

100g - 563 Pouches = 56.3 kg

500g - 759 pouches = 379.5 kg

Reliance Total Production = 435.8 kg

Flipkart 170g

3,481 pouches =  591.77 kg

Too Yumm Korean 75g

7,723 pouches = 579.225 kg

Total production = 1,606.795kg`)
    expect(report?.lines.map((line) => [lineLabel(line), line.pouches])).toEqual([
      ['Reliance 100g', 563],
      ['Reliance 500g', 759],
      ['Flipkart 170g', 3481],
      ['Too Yumm Korean 75g', 7723],
    ])
    expect(report?.totalKg).toBe(1606.795)
    expect(report?.closing).toBe(true)
  })

  it('a closing header ends the run; "till now" does not', () => {
    const closing = readHourlyReport(`*Production report from 01:14 pm to 11:45 pm*

 *Tata Fabsta*

170g - 13,395 Pouches = 2,277.15 kg

500g - 1,892 pouches = 946 kg

*Total production = 3,223.15 kg*`)
    expect(closing?.closing).toBe(true)
    expect(closing?.fromText).toBe('1:14 pm')
    expect(readHourlyReport('*Production report from 01:14 pm to till now*\n\n170g - 1045 Pouches = 177.65 kg\n\n*Total production =  212.65kg*')?.closing).toBe(false)
  })

  it('reads a run that started late at night', () => {
    const report = readHourlyReport('*Production report from 10:40 am to 1:22am*\n\n*Let\'s Try*\n\n60g = 45,926 pouches = 2,755.56kg\n\n*Total production = 2,755.56kg*')
    expect(report?.fromMinutes).toBe(10 * 60 + 40)
    expect(report?.closing).toBe(true)
    expect(report?.lines).toEqual([{ brand: "Let's Try", grams: 60, variant: null, pouches: 45926, kg: 2755.56 }])
  })

  it('reads bulk bags split over two lines, without a kg figure, and one line per brand', () => {
    expect(readHourlyReport('*Production report from 11:30 am to till now*\n\n*Snackable*\n\n 300g - 1265 pouches = 379.5 kg\n\nBulk Bags = 4\n bags = 48 kg(12 kg approx.)\n\n *Total Production = 427.5 Kg*')).toMatchObject({
      bulkBags: 4,
      bulkKg: 48,
      totalKg: 427.5,
    })
    expect(readHourlyReport('Production report from 10:31 am to till now\n\nTata Fabsta\n170g - 9311 Pouches = 1582.87 Kg\n# Bulk bags - 3 bags ( approx 12 kg ) \nTotal production = 1618.87 kg')).toMatchObject({
      bulkBags: 3,
      bulkKg: null,
      totalKg: 1618.87,
    })
    const twoBrands = readHourlyReport(
      'Production report from 11:30 am to till now\n\nKappo tangy tomato\nBase Bulk bags = 38 = 456 kg (approx 12 kg)\nKappo dynamite\n40g = 510 pouches = 20.4 kg\nBulk bags = 15 = 180 kg (approx 12 kg)\nTotal production = 656.4 kg',
    )
    expect(twoBrands).toMatchObject({ bulkBags: 53, bulkKg: 636, totalKg: 656.4 })
    expect(twoBrands?.lines).toEqual([{ brand: 'Kappo dynamite', grams: 40, variant: null, pouches: 510, kg: 20.4 }])
  })

  it('adds up the lines when the total line is missing', () => {
    const report = readHourlyReport('*Production report from 12:21 pm to till now*\n\n*ITC - Salted*\n\n35g - 6197 Pouches = 216.895 kg ( 1.9mm thickness )\n\n35g - 4073 pouches = 142.555 kg  (1.7 mm thickness )')
    expect(report?.totalKg).toBe(359.45)
    expect(report?.totalFromLines).toBe(true)
    expect(report?.lines[0]?.brand).toBe('ITC - Salted')
  })

  it('reads bulk bags with the reason before the count, and keeps the reason per kind of bag', () => {
    const report = readHourlyReport(
      [
        '*Production report from 10:05 am to till now*',
        '*Too Yumm Salt*',
        '75g - 3,000 pouches = 225 kg',
        '# Bulk Bag (rippened chips for sorting) - 3 nos. = 45 Kg',
        '# Bulk Bag [ oily chips ] - 2 nos. = 30 Kg',
        '#Bulk Bag (Rippened chips for sorting) - 1 no. = 15 Kg (Aprx.)',
        '#Bulkbag - 2 bag = 24 kg (Approx.12 kg)',
        '*Total production = 339 kg*',
      ].join('\n'),
    )
    expect(report).toMatchObject({
      bulkBags: 8,
      bulkKg: 114,
      bulkReasons: [
        { reason: 'rippened chips for sorting', bags: 4 },
        { reason: 'oily chips', bags: 2 },
      ],
      totalKg: 339,
    })
    expect(readHourlyReport('Production report from 9:00 am to till now\n#Bulk Bags for sorting - 2 nos. = 24 Kg\nTotal production = 24 kg')?.bulkReasons).toEqual([
      { reason: 'for sorting', bags: 2 },
    ])
  })

  it('reads a packing machine on a bulk-bag line as a machine, not a count (2026-12-05)', () => {
    const sentence = 'This amount of bulk bags is due to only P2 machine being now in working condition, P1 is stop'
    for (const lines of [
      ['Bulk bags - 28 nos = 336 kg', sentence, '*Total production = 1,220.46 kg*'],
      ['Bulk bags - 28 nos = 336 kg', '*Total production = 1,220.46 kg*', sentence],
    ]) {
      const report = readHourlyReport(['*Production report from 10:15 am to till now*', '*Too yumm Korean*', '60g - 14,741 pouches = 884.46 kg', ...lines].join('\n'))
      // was 30 bags, "2 bags, This amount of is due to only P machine being now in working condition P is stop"
      expect(report).toMatchObject({ bulkBags: 28, bulkKg: 336, bulkReasons: [], notes: [sentence], totalKg: 1220.46 })
      expect(report?.lines).toEqual([{ brand: 'Too yumm Korean', grams: 60, variant: null, pouches: 14741, kg: 884.46 }])
    }
    const rejects = readHourlyReport('Production report from 9:00 am to till now\n#Bulk Bag (P2 rejects) - 3 nos. = 36 Kg\nTotal production = 36 kg')
    expect(rejects).toMatchObject({ bulkBags: 3, bulkKg: 36, bulkReasons: [{ reason: 'P2 rejects', bags: 3 }] })
  })

  it("keeps QC's notes: a line in brackets, an NB line, a sentence after the total; not approx weights or brand names", () => {
    const report = readHourlyReport(
      [
        '*Production report from 09:41 am to till now*',
        "Let's try",
        '54g - 2,470 pouches = 133.38 kg',
        '(including repacked 500g 1207 pouches = 603.5 kg)',
        '#Bulkbag - 2 bag = 24 kg',
        '(Approx.12 kg)',
        '*Total production = 157.38 kg*',
        'Machine count may vary due to power failure',
        'MOM MM',
        'NB : final report may vary since the machine count is lost after 7:57 pm.',
      ].join('\n'),
    )
    expect(report?.notes).toEqual([
      'including repacked 500g 1207 pouches = 603.5 kg',
      'Machine count may vary due to power failure',
      'final report may vary since the machine count is lost after 7:57 pm.',
    ])
    // the bracketed repack line is a remark, not a pack line counted twice
    expect(report?.lines).toEqual([{ brand: "Let's try", grams: 54, variant: null, pouches: 2470, kg: 133.38 }])
  })

  it('is not a report without the header, or without any figure', () => {
    expect(readHourlyReport('Production started')).toBeNull()
    expect(readHourlyReport('Packing completed\n170g - 300 pouches = 51 kg')).toBeNull()
    expect(readHourlyReport('Production report will be shared shortly')).toBeNull()
    expect(readHourlyReport(null)).toBeNull()
  })
})

describe('the run start', () => {
  it('is QC\'s "Production started", not a restart or a packing machine', () => {
    expect(isProductionStart('Production started')).toBe(true)
    expect(isProductionStart('*Production started*')).toBe(true)
    expect(isProductionStart('Production has started (MOM MM 80g)')).toBe(true)
    expect(isProductionStart('Production restarted')).toBe(false)
    expect(isProductionStart('Restarted')).toBe(false)
    expect(isProductionStart('P2 production started')).toBe(false)
    expect(isProductionStart('Production stopped')).toBe(false)
  })
})

describe('a product posted as completed', () => {
  it('reads the product and pack size as QC posts it', () => {
    expect(readCompletion("P3 Let's Try 54g completed")).toEqual({ name: 'letstry', grams: 54 })
    expect(readCompletion('*P2 - MOM PP 80g completed*')).toEqual({ name: 'mompp', grams: 80 })
    expect(readCompletion('P1 - Brahmins (Wipro) 150g completed')).toEqual({ name: 'brahminswipro', grams: 150 })
    // 4 Dec 2026: a photo caption and a reply to the report
    expect(readCompletion("P3 Let's Try production completed")).toEqual({ name: 'letstry', grams: null })
    expect(readCompletion("Let's Try production completed")).toEqual({ name: 'letstry', grams: null })
    expect(readCompletion('Production completed')).toEqual({ name: '', grams: null })
  })

  it('is not a machine without a product, another stage, a report or a long message', () => {
    expect(readCompletion('P3 completed')).toBeNull()
    expect(readCompletion('Peeling completed')).toBeNull()
    expect(readCompletion('Packing completed')).toBeNull()
    expect(readCompletion('Cartoning completed for Too Yumm 60g')).toBeNull()
    expect(readCompletion('Cleaning completed')).toBeNull()
    expect(readCompletion('Production report from 9:41 am to till now\n54g - 100 pouches = 5.4 kg\nTotal production = 5.4 kg completed')).toBeNull()
    expect(readCompletion('Production started')).toBeNull()
    expect(readCompletion("The batch was completed but we still need to recheck the seasoning drum before Let's Try 54g restarts")).toBeNull()
  })

  it('covers a pack line of the same brand and size', () => {
    const letsTry = { brand: "Let's try", grams: 54 }
    expect(completes({ name: 'letstry', grams: 54 }, letsTry)).toBe(true)
    expect(completes({ name: 'letstry', grams: null }, letsTry)).toBe(true)
    expect(completes({ name: 'letstry', grams: 60 }, letsTry)).toBe(false)
    expect(completes({ name: 'tooyummkorean', grams: 60 }, { brand: 'Too Yumm- Korean', grams: 60 })).toBe(true)
    expect(completes({ name: 'tooyummkorean', grams: 60 }, { brand: 'Too Yumm Salt', grams: 60 })).toBe(false)
    expect(completes({ name: 'letstry', grams: 54 }, { brand: null, grams: 54 })).toBe(false)
    expect(completes({ name: '', grams: null }, { brand: null, grams: 54 })).toBe(true)
  })

  it('takes a short flavour for the only line of that brand and size, and every line must be covered', () => {
    const salt = [{ brand: 'Too Yumm Salt', grams: 75 }, { brand: "Let's try", grams: 54 }]
    const cs = readCompletion('P2 Too Yumm CS 75g Completed')!
    expect(allCompleted(salt, [cs])).toBe(false)
    expect(allCompleted(salt, [cs, readCompletion("P3 Let's Try 54g completed")!])).toBe(true)
    // two MoM 55g packs on the line: "MoM PP 55g" is neither
    expect(allCompleted([{ brand: 'MoM Masala', grams: 55 }, { brand: 'MoM OS', grams: 55 }], [readCompletion('P1 MoM PP 55g Completed')!])).toBe(false)
    expect(allCompleted([], [readCompletion('Production completed')!])).toBe(false)
  })
})
