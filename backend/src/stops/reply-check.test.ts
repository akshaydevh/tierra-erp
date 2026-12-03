import { describe, expect, it, vi } from 'vitest'
import { categoryByRules, createReplyChecker, judgeReply, ruleJudgement, type ReplyVerdict } from './reply-check'

describe('the rules for replies to a stop question', () => {
  it('takes vague words as no answer', () => {
    for (const reply of ['done', 'Rectified.', 'ok', 'Issue solved', 'Corrective action initiated', 'maintenance informed', 'the above mentioned issue', 'Machine problem', 'same issue']) {
      expect(ruleJudgement('fix', reply), reply).toMatchObject({ kind: 'fix', specific: false })
    }
  })

  it('takes a reply that names what failed or what was done as specific', () => {
    expect(ruleJudgement('cause', 'Slicer belt damage')).toEqual({ kind: 'cause', specific: true, category: 'slicer', source: 'rules' })
    expect(ruleJudgement('fix', 'Belt replaced')).toMatchObject({ kind: 'fix', specific: true })
  })

  it('knows "still checking", a question and an empty reply', () => {
    expect(ruleJudgement('cause', 'Maintenance is checking')).toMatchObject({ kind: 'not_known_yet', specific: false })
    expect(ruleJudgement('cause', 'will update')).toMatchObject({ kind: 'not_known_yet' })
    expect(ruleJudgement('fix', 'Why do you need this?')).toMatchObject({ kind: 'question', specific: false })
    expect(ruleJudgement('fix', ' ')).toMatchObject({ kind: 'other', specific: false })
  })

  it('sorts reasons into categories', () => {
    expect(categoryByRules('power failure')).toBe('power')
    expect(categoryByRules('low gas pressure')).toBe('gas_burner')
    expect(categoryByRules('staff shortage')).toBe('manpower')
    expect(categoryByRules('flavour change')).toBe('planned')
    expect(categoryByRules('no infeed')).toBe('material')
    expect(categoryByRules('conveyor motor fault')).toBe('machine_fault')
    expect(categoryByRules('something else')).toBeNull()
  })
})

describe('judging a reply', () => {
  const input = { asked: 'fix' as const, stopText: 'Production stopped due to power failure', cause: 'power failure', reply: 'Corrective action initiated as per SOP' }
  const verdict = (overrides: Partial<ReplyVerdict> = {}): ReplyVerdict => ({
    kind: 'fix',
    kindConfidence: 0.9,
    specific: false,
    specificConfidence: 0.9,
    category: 'power',
    categoryConfidence: 0.9,
    ...overrides,
  })

  it('has no TypeSafe check without a key, and then the rules decide', async () => {
    expect(createReplyChecker({ typesafeApiKey: '' })).toBeNull()
    expect(await judgeReply(null, input)).toMatchObject({ kind: 'fix', specific: true, source: 'rules' })
  })

  it("uses TypeSafe's answers when it is sure", async () => {
    expect(await judgeReply(async () => verdict(), input)).toEqual({ kind: 'fix', specific: false, category: 'power', source: 'typesafe' })
  })

  it('falls back to the rules for an answer TypeSafe is unsure of, or when it fails', async () => {
    expect(await judgeReply(async () => verdict({ specificConfidence: 0.4 }), input)).toMatchObject({ kind: 'fix', specific: true, source: 'rules' })
    expect(await judgeReply(async () => verdict({ kind: 'other', kindConfidence: 0.2 }), input)).toMatchObject({ kind: 'fix', specific: false })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(await judgeReply(async () => Promise.reject(new Error('timeout')), input)).toMatchObject({ specific: true, source: 'rules' })
    errors.mockRestore()
  })
})
