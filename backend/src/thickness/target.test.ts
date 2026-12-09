import { describe, expect, it } from 'vitest'
import { captionStage, isThicknessCaption, parseTarget, stageWord } from './target'

// Target posts as QC writes them in the Qc Dept group (Sep 2025 – Nov 2026).

describe('the "Thickness for …" target post', () => {
  it('reads both ranges and their middles, and the brands', () => {
    expect(parseTarget('*Thickness for MOM*\n\n_Targeted thickness_\n\nRM :  *1.5mm - 1.8mm*\nFG :   *1.2mm - 1.5mm*')).toEqual({
      brands: 'MOM',
      rm: { min: 1.5, max: 1.8, mean: 1.65 },
      fg: { min: 1.2, max: 1.5, mean: 1.35 },
    })
  })

  it('reads "to" ranges, several brands and a brand written before "thickness range"', () => {
    expect(parseTarget('Thickness of Tata fabsta\n\nRM : 1.8 to 2.2 mm\nFG :  1.5 to 1.8 mm')).toEqual({
      brands: 'Tata fabsta',
      rm: { min: 1.8, max: 2.2, mean: 2 },
      fg: { min: 1.5, max: 1.8, mean: 1.65 },
    })
    expect(parseTarget('*Too yumm thickness range*\n\n*RM : 1.5 to 1.8 mm*\n*FG : 1.1 to 1.4 mm*')?.brands).toBe('Too yumm')
    expect(parseTarget('*Thickness for Tata Fabsta , Flipkart*\nRM : 1.8mm - 2.2mm\nFG : 1.5mm - 1.8mm')?.brands).toBe('Tata Fabsta , Flipkart')
    expect(parseTarget('*Required thickness range of mom ICM*\n\nRM : 1.5 - 1.8 mm\nFG : 1.1 - 1.4 mm')?.brands).toBe('mom ICM')
  })

  it('takes a single value as the target with no band', () => {
    expect(parseTarget('Thickness for ITC\nRM : 1.9 mm\nFG : 1.65mm')).toEqual({
      brands: 'ITC',
      rm: { min: null, max: null, mean: 1.9 },
      fg: { min: null, max: null, mean: 1.65 },
    })
  })

  it('keeps a post that gives only one stage', () => {
    expect(parseTarget('Thickness for US Mandate\nRM : 2.2 - 2.6 mm')).toEqual({ brands: 'US Mandate', rm: { min: 2.2, max: 2.6, mean: 2.4 }, fg: null })
  })

  it('reads the one-line "Targeted RM thickness 1.6 mm" posts (Albin, 9 Dec 2026)', () => {
    expect(parseTarget('Targeted RM thickness 1.6 mm')).toEqual({ brands: null, rm: { min: null, max: null, mean: 1.6 }, fg: null })
    expect(parseTarget('Targeted FG thickness 1.3 mm')).toEqual({ brands: null, rm: null, fg: { min: null, max: null, mean: 1.3 } })
    expect(parseTarget('*Targeted FG thickness 1.2 - 1.4 mm*')).toEqual({ brands: null, rm: null, fg: { min: 1.2, max: 1.4, mean: 1.3 } })
    expect(parseTarget('Target RM thickness : 1.65mm')?.rm).toEqual({ min: null, max: null, mean: 1.65 })
    expect(isThicknessCaption('Targeted RM thickness 1.6 mm')).toBe(false)
  })

  it('skips the RM analysis post, captions and chatter', () => {
    const analysis = '*RM Analysis* (19/11/2026)\n\nRm wt = 221.8 g\nPeel wt = 86.26 g\nPeel thickness = 2.95 mm\nRM moisture = 60.36 %'
    expect(parseTarget(analysis)).toBeNull()
    expect(parseTarget('RM Thickness')).toBeNull()
    expect(parseTarget('Current FG thickness is getting more than the required spec, corrective action initiated')).toBeNull()
    expect(parseTarget('RM : 1.5 - 1.8 mm')).toBeNull()
  })
})

describe('the album caption', () => {
  it('names the stage', () => {
    expect(captionStage('RM Thickness')).toBe('rm')
    expect(captionStage('FG thickness')).toBe('fg')
    expect(captionStage('Rm thicknesses')).toBe('rm')
    expect(captionStage('*FG Thickness*')).toBe('fg')
    expect(captionStage('RM thickness (Reliance)')).toBe('rm')
    expect(captionStage('thickness shows variation intermediatly')).toBeNull()
    expect(captionStage('P2 Airfill 58')).toBeNull()
    // without "thickness" only the stage word, for photos Jev has seen are readings
    expect(captionStage('RM')).toBeNull()
    expect(stageWord('RM')).toBe('rm')
    expect(stageWord('*fg* 1.3')).toBe('fg')
    expect(stageWord('P2 Airfill 58')).toBeNull()
  })

  it('is told apart from a target post', () => {
    expect(isThicknessCaption('FG thickness')).toBe(true)
    expect(isThicknessCaption('Thickness for MOM\nRM : 1.5 - 1.8 mm')).toBe(false)
  })
})
