import { describe, expect, it } from 'vitest'
import { toVerdict } from './classify'
import { toCaliperReads } from './reader'

describe('the caliper reader\'s answer', () => {
  it('keeps clear mm readings and says why each other photo has no value', () => {
    const reads = toCaliperReads(
      {
        readings: [
          { photo: 1, caliper: true, value: '1.71', unit: 'mm', clear: true },
          { photo: 2, caliper: true, value: 1.76, unit: 'mm', clear: true },
          { photo: 3, caliper: true, value: null, unit: 'mm', clear: false },
          { photo: 4, caliper: true, value: '0.067', unit: 'in', clear: true },
          { photo: 5, caliper: false, value: null, unit: null, clear: true },
          { photo: 6, caliper: true, value: '171', unit: 'mm', clear: true },
          { photo: 7, caliper: true, value: '4.90', unit: 'mm', clear: true },
          { photo: 8, caliper: true, value: '1.714', unit: 'mm', clear: true },
        ],
      },
      9,
    )
    expect(reads.map((read) => [read.valueMm, read.note])).toEqual([
      [1.71, null],
      [1.76, null],
      [null, 'not clear'],
      [null, 'shown in in'],
      [null, 'not a caliper reading'],
      [null, 'read as "171"'],
      [4.9, null],
      [null, 'read as "1.714"'],
      [null, 'not read'],
    ])
  })

  it('refuses an answer without readings', () => {
    expect(() => toCaliperReads({ answer: 'I see a caliper' }, 2)).toThrow()
  })
})

describe('Jev\'s answer on a photo burst', () => {
  it('gives the pick and its probability', () => {
    expect(
      toVerdict({
        model: 'jev-1.14',
        answers: { content: { type: 'choice', choice: 'fg_reading', confidence: 0.8, probabilities: { rm_reading: 0.05, fg_reading: 0.9, other: 0.05 } } },
      }),
    ).toEqual({ choice: 'fg_reading', probability: 0.9 })
    expect(() => toVerdict({ answers: {} })).toThrow()
  })
})
