import { describe, expect, it } from 'vitest'
import { followUpCause, followUpFix, isPowerFailure, machinesIn, readProductionPost, sameMachine } from './rules'

// Posts as QC writes them in the Qc Dept group (Apr – Nov 2026), with names and numbers changed.
describe('reading production incident posts', () => {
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
    ['Production stopped as packing not started', 'packing not started'],
    ['Production stopped due to error in P1', 'error in P1'],
    ['Again Production stopped', null],
    ['Stopped', null],
    ['Again stopped due to burner tripping...', 'burner tripping'],
    ['Stopped to set the salt application', 'set the salt application'],
  ])('%s → a production stop (cause: %s)', (text, cause) => {
    expect(readProductionPost(text)).toEqual({ kind: 'stop', cause, machine: null, stopKind: 'production_stop' })
  })

  it.each([
    ['P2 stopped', 'P2', null],
    ['P1 Stopped More than 10min', 'P1', null],
    ['P2 stopped >10 min, reel motor error', 'P2', 'reel motor error'],
    ['P2 stopped due to improper jaw cutting', 'P2', 'improper jaw cutting'],
    ['P3 again stopped due to packing machine spring complaint', 'P3', 'packing machine spring complaint'],
    ['P1 & P2 stopped for past 15 mins : P1 for roll changing and setting', 'P1+P2', 'roll changing and setting'],
    ['Packing machine stopped for metal detector fixation in P3', 'P3', 'metal detector fixation in P3'],
    ['Packing stopped due to pull down motor error', null, 'pull down motor error'],
  ])('%s → a packing machine stop (%s, cause: %s)', (text, machine, cause) => {
    expect(readProductionPost(text)).toEqual({ kind: 'stop', cause, machine, stopKind: 'machine_stop' })
  })

  it.each([
    ['Restarted', null, 'any', null],
    ['Resumed', null, 'any', null],
    ['Started', null, 'any', null],
    ['Restarted after resetting slicer', 'resetting slicer', 'any', null],
    ['Production restarted', null, 'production', null],
    ['Production Restarted due to Insufficient FG', null, 'production', null],
    ['Production started', null, 'production', null],
    ['P1 restarted', null, 'machine', 'P1'],
    ['P3 started', null, 'machine', 'P3'],
    ['P1 and P2 started', null, 'machine', 'P1+P2'],
  ])('%s → a restart (fix: %s, %s)', (text, fix, scope, machine) => {
    expect(readProductionPost(text)).toEqual({ kind: 'restart', fix, scope, machine })
  })

  it.each([
    ['Airleak observed in P2', 'air_leak', 'P2', null, null],
    ['Air leak observed in P3 , due to body cut', 'air_leak', 'P3', 'body cut', null],
    ['P3 shows under weight', 'weight', 'P3', null, null],
    ['Overweight getting continuously in P2', 'weight', 'P2', null, null],
    ['Underweight observing in P1, corrective action taken', 'weight', 'P1', null, 'corrective action taken'],
    ['P3 was stopped due to frequent wrinkle formation', 'machine_stop', 'P3', 'frequent wrinkle formation', null],
    ['Alternatively seam seal wrinkles are getting, no air leak found', null, null, null, null],
    ['Wrinkles and inadequate sealing in P3', 'sealing', 'P3', null, null],
    ['Printer turned off due to overheat', 'print', null, 'overheat', null],
    ['Metal detected in P2', 'metal', 'P2', null, null],
    ['Drain conveyor is not working', 'machine_fault', null, null, null],
    ['Packing machine 1 vacuum motor belt damaged', 'machine_fault', 'P1', null, null],
    ['Drain conveyor is not working after power failure', 'machine_fault', null, 'power failure', null],
    ['P1 not yet started', 'late_start', 'P1', null, null],
    ['P1 has not started yet due to printer issues', 'late_start', 'P1', 'printer issues', null],
    ['Delay to production started was burner tripping', 'late_start', null, 'burner tripping', null],
    ['Production not yet started due to main control panel VFD complaint', 'late_start', null, 'main control panel VFD complaint', null],
    ['Clusters are getting', 'clusters', null, null, null],
    ['Clusters are getting due to complaint of fresh water pump in slicer conveyor', 'clusters', null, 'complaint of fresh water pump in slicer conveyor', null],
    ['Ripened and oily chips are getting', 'ripened_chips', null, null, null],
    ['Ripened chips are getting continuously, assigned 2 ladies in the feeding area to sort the ripened banana', 'ripened_chips', null, null, 'assigned 2 ladies in the feeding area to sort the ripened banana'],
    ['Oily chips observed due to burner tripping', 'oily_chips', null, 'burner tripping', null],
    ['The chips are over cooked because of the failure of drain conveyor', 'overcooked_chips', null, 'the failure of drain conveyor', null],
    ['Pouches are dumped in plant due to insufficient manpower', 'pouches_dumped', null, 'insufficient manpower', null],
    ['1 bulk bag (approx 8 kg) of overcooked chips was kept near the inspection conveyor due to paddle not working properly', 'chips_held', null, 'paddle not working properly', null],
  ])('%s → %s (machine %s, cause %s, fix %s)', (text, type, machine, cause, fix) => {
    const post = readProductionPost(text)
    if (type === null) expect(post).toBeNull()
    else if (type === 'machine_stop') expect(post).toEqual({ kind: 'stop', cause, machine, stopKind: 'machine_stop' })
    else expect(post).toEqual({ kind: 'incident', type, machine, cause, fix })
  })

  it('leaves routine checks, follow-ups, questions and long messages alone', () => {
    for (const text of [
      'No airleaks observed in P2',
      'No air leak observed in P1',
      'Sealing strength of P1&P2 is okay at 60mmHg for 30sec',
      'Oily chips % = 7.3%',
      'Qc Rejection = 19.8 kg',
      'Cluster 2.700 kg',
      'P2 jaw cleaning',
      'P2 Req. Wt. = 75g',
      'Due packaging machine spring damage',
      '2nd one complaint',
      'Due to motor complaint',
      'Rectified. No air leak observed in P3',
      'Corrective action initiated',
      'Is P2 running now?',
      `Air leak and weight checks must be posted every hour. ${'Please follow the checklist. '.repeat(10)}`,
      'RM thickness',
      '',
      null,
    ]) {
      expect(readProductionPost(text)).toBeNull()
    }
  })

  it('knows the day is done', () => {
    expect(readProductionPost('Production completed')).toEqual({ kind: 'completed' })
    expect(readProductionPost('*Production completed* Packing continuing with line chips and bulk bags')).toEqual({ kind: 'completed' })
  })

  it('reads a separate cause or fix post, and nothing else', () => {
    expect(followUpCause('Due to power failure')).toBe('power failure')
    expect(followUpCause('For gas valve replacing')).toBe('gas valve replacing')
    expect(followUpCause('To complete bulk bags')).toBe('complete bulk bags')
    expect(followUpCause('Because of UPS fault.')).toBe('UPS fault')
    expect(followUpCause('Sensory OK')).toBeNull()
    expect(followUpCause('P1 required weight 54g')).toBeNull()
    expect(followUpCause('Due to')).toBeNull()
    expect(followUpCause('Due packaging machine spring damage')).toBe('packaging machine spring damage')
    expect(followUpFix('Rectified. No air leak observed in P3')).toBe('Rectified. No air leak observed in P3')
    expect(followUpFix('Corrective action initiated')).toBe('Corrective action initiated')
    expect(followUpFix('Replaced the vacuum motor belt.')).toBe('Replaced the vacuum motor belt')
    expect(followUpFix('Airleak observed in P2')).toBeNull()
  })

  it('knows a power cut, and which machines a post names', () => {
    for (const text of ['power failure', 'Power cut', 'KSEB power off', 'current gone', 'Power tripped']) expect(isPowerFailure(text)).toBe(true)
    for (const text of ['UPS fault', 'burner tripping', 'generator not on auto', null]) expect(isPowerFailure(text)).toBe(false)
    expect(machinesIn('P2 and p1 stopped')).toBe('P1+P2')
    expect(machinesIn('Drain conveyor')).toBeNull()
    expect(sameMachine('P1+P2', 'P2')).toBe(true)
    expect(sameMachine('P1', 'P2')).toBe(false)
    expect(sameMachine(null, null)).toBe(true)
  })
})
