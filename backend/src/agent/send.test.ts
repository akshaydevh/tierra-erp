import { describe, expect, it } from 'vitest'
import { ensureTierraPrefix, tierraReplyText } from './send'

describe('the Tierra AI header', () => {
  it('heads every message once', () => {
    expect(ensureTierraPrefix('Done.')).toBe('> 🧞‍♂️ Tierra AI:\n\nDone.')
    expect(ensureTierraPrefix(ensureTierraPrefix('Done.'))).toBe('> 🧞‍♂️ Tierra AI:\n\nDone.')
  })

  it('swaps the old Tierra Bot header for the new one, and strips either', () => {
    expect(ensureTierraPrefix('> 🧞‍♂️ Tierra Bot:\n\nDone.')).toBe('> 🧞‍♂️ Tierra AI:\n\nDone.')
    expect(tierraReplyText('> 🧞‍♂️ Tierra Bot:\n\n300 free.')).toBe('300 free.')
    expect(tierraReplyText('> 🧞‍♂️ Tierra AI:\n\n300 free.')).toBe('300 free.')
    expect(tierraReplyText('Tierra AI: noted')).toBe('noted')
  })
})
