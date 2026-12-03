import { describe, expect, it } from 'vitest'
import { followUpCause, readProductionPost } from './rules'

// Posts as QC writes them in the Qc Dept group (Jan – Nov 2026).
describe('reading production stop posts', () => {
  it.each([
    ['Production stopped', null],
    ['*Production Stopped*', null],
    ['Production stopped due to power failure', 'power failure'],
    ['Production stopped for slicer blade cleaning', 'slicer blade cleaning'],
    ['Production stopped to complete the bulk bags', 'complete the bulk bags'],
    ['Production stopped due to insufficient gas.', 'insufficient gas'],
    ['Production stopped and packing continuing with line chips and bulk bags.', null],
    ['Production stopped for flavor change, packing continuing with line chips and bulk bags', 'flavor change'],
    ['Production stopped due to excess bulk bag. Packing continues', 'excess bulk bag'],
    ['Production stopped the past 15 mins due to the above mentioned issue', 'the above mentioned issue'],
    ['Again Production stopped', null],
    ['Stopped', null],
    ['Again stopped due to burner tripping...', 'burner tripping'],
    ['Stopped to set the salt application', 'set the salt application'],
  ])('%s → a stop (cause: %s)', (text, cause) => {
    expect(readProductionPost(text)).toEqual({ kind: 'stop', cause })
  })

  it.each([
    ['Restarted', null],
    ['Production restarted', null],
    ['Production Restarted due to Insufficient FG', null],
    ['Restarted after resetting slicer', 'resetting slicer'],
    ['Production started', null],
    ['Started', null],
    ['Resumed', null],
  ])('%s → a restart (fix: %s)', (text, fix) => {
    expect(readProductionPost(text)).toEqual({ kind: 'restart', fix })
  })

  it('leaves packing machine stops and restarts alone (production only, JP 2026-12-03)', () => {
    expect(readProductionPost('P2 stopped due to improper jaw cutting')).toBeNull()
    expect(readProductionPost('P3 stopped')).toBeNull()
    expect(readProductionPost('P1 restarted')).toBeNull()
    expect(readProductionPost('Packing stopped')).toBeNull()
    // a production stop that names a machine as its cause is still production's
    expect(readProductionPost('Production stopped due to error in P1')).toEqual({ kind: 'stop', cause: 'error in P1' })
  })

  it('knows the day is done, and ignores everything else', () => {
    expect(readProductionPost('Production completed')).toEqual({ kind: 'completed' })
    expect(readProductionPost('*Production completed* Packing continuing with line chips and bulk bags')).toEqual({ kind: 'completed' })
    expect(readProductionPost('No air leak observed in P1')).toBeNull()
    expect(readProductionPost('RM thickness')).toBeNull()
    expect(readProductionPost('')).toBeNull()
    expect(readProductionPost(null)).toBeNull()
  })

  it('reads a separate cause post, and nothing else', () => {
    expect(followUpCause('Due to power failure')).toBe('power failure')
    expect(followUpCause('For gas valve replacing')).toBe('gas valve replacing')
    expect(followUpCause('To complete bulk bags')).toBe('complete bulk bags')
    expect(followUpCause('Because of UPS fault.')).toBe('UPS fault')
    expect(followUpCause('Sensory OK')).toBeNull()
    expect(followUpCause('P1 required weight 54g')).toBeNull()
    expect(followUpCause('Due to')).toBeNull()
  })
})
