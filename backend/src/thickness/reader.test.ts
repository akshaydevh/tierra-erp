import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { toVerdict } from './classify'
import { createCaliperReader, crossCheck, quarterTurns, SNAP_SURE, SNAP_TRUST, toPhotoRead, toSnapRead, type CaliperRead } from './reader'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the caliper reader\'s answer for a photo', () => {
  it('keeps a clear mm reading and says why another photo has no value', () => {
    const cases: Array<[Record<string, unknown>, number | null, string | null]> = [
      [{ caliper: true, value: '1.71', unit: 'mm', clear: true }, 1.71, null],
      [{ caliper: true, value: 1.76, unit: 'mm', clear: true }, 1.76, null],
      [{ caliper: true, value: null, unit: 'mm', clear: false }, null, 'not clear'],
      [{ caliper: true, value: '0.067', unit: 'in', clear: true }, null, 'shown in in'],
      [{ caliper: false, value: null, unit: null, clear: true }, null, 'not a caliper reading'],
      [{ caliper: true, value: '171', unit: 'mm', clear: true }, null, 'read as "171"'],
      [{ caliper: true, value: '4.90', unit: 'mm', clear: true }, 4.9, null],
      [{ caliper: true, value: '1.714', unit: 'mm', clear: true }, null, 'read as "1.714"'],
      [{ caliper: true, value: '0.10', unit: 'mm', clear: true }, null, 'read as 0.10 mm, outside slice thickness'],
    ]
    for (const [answer, value, note] of cases) expect(toPhotoRead(3, answer)).toEqual({ photo: 3, caliper: answer.caliper, valueMm: value, note })
  })

  it('refuses an answer that is not a reading', () => {
    expect(() => toPhotoRead(1, 'I see a caliper')).toThrow()
  })
})

describe('the four turns of a photo', () => {
  it('sends the photo as taken, a quarter turn clockwise, upside down and a quarter turn anticlockwise', async () => {
    const photo = await sharp({ create: { width: 1200, height: 1600, channels: 3, background: '#808080' } }).jpeg().toBuffer()
    const turns = await quarterTurns(photo, 768)
    const sizes = await Promise.all(turns.map(async (turn) => sharp(turn).metadata()))
    expect(sizes.map((size) => [size.width, size.height])).toEqual([
      [576, 768],
      [768, 576],
      [576, 768],
      [768, 576],
    ])
  })
})

describe('SubQ Snap\'s check on a reading', () => {
  const read: CaliperRead = { photo: 4, caliper: true, valueMm: 1.53, note: null }

  it('reads Snap\'s pick and its probability', () => {
    expect(toSnapRead({ answers: { value: { type: 'choice', choice: '1.53', probabilities: { '1.53': 0.82, '0.53': 0.1 }, confidence: 0.8 } } })).toEqual({ value: 1.53, probability: 0.82 })
    expect(toSnapRead({ answers: { value: { choice: 'unclear', probabilities: { unclear: 0.6 } } } })).toEqual({ value: null, probability: 0.6 })
    expect(() => toSnapRead({ answers: {} })).toThrow()
  })

  it('keeps the reading when Snap agrees, is unsure, or did not answer', () => {
    expect(crossCheck(read, { value: 1.53, probability: 0.9 })).toBe(read)
    // 9 Dec 2026: Snap read the tilted 1.53 as 0.53, but gave it only 0.23
    expect(crossCheck(read, { value: 0.53, probability: 0.23 })).toBe(read)
    expect(crossCheck(read, null)).toBe(read)
  })

  it('leaves the photo out when Snap is sure of another value', () => {
    expect(crossCheck(read, { value: 1.54, probability: SNAP_SURE })).toEqual({ photo: 4, caliper: true, valueMm: null, note: 'two reads disagree: 1.53 or 1.54' })
    expect(crossCheck(read, { value: null, probability: 0.7 })).toMatchObject({ valueMm: null, note: 'two reads disagree: 1.53 or unclear' })
  })
})

describe('the caliper reader', () => {
  /** Photo k is 200 + 10k px wide, so a fake model can tell which photo a request is about. */
  const photos = (count: number) =>
    Promise.all(Array.from({ length: count }, (_, index) => sharp({ create: { width: 210 + 10 * index, height: 300, channels: 3, background: '#808080' } }).jpeg().toBuffer()))
  const photoOf = async (base64: string) => ((await sharp(Buffer.from(base64, 'base64')).metadata()).width! - 200) / 10
  const ENV = { anthropicApiKey: '', openaiBaseUrl: 'https://openai.invalid/v1', openaiApiKey: 'sk-test', openaiVisionModel: 'gpt-x', openaiReasoningEffort: 'low' as const }
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

  it('lets a sure Snap reading stand, sends the rest to the model on four turns, and looks twice at an unclear one', async () => {
    // photo: the model's [first answer, second look], and what Snap says
    const model: Record<number, Array<Record<string, unknown>>> = {
      2: [{ caliper: true, value: '1.64', unit: 'mm', clear: true }],
      3: [{ caliper: true, value: '1.53', unit: 'mm', clear: true }],
      4: [{ caliper: true, value: null, unit: 'mm', clear: false }, { caliper: true, value: '1.52', unit: 'mm', clear: true }],
      5: [{ caliper: false, value: null, unit: null, clear: true }],
    }
    const snap: Record<number, [string, number]> = {
      1: ['1.63', 0.9],
      2: ['1.54', 0.6],
      3: ['0.53', 0.23],
      4: ['1.52', 0.55],
      5: ['unclear', 0.9],
      6: ['1.70', SNAP_TRUST],
    }
    const asked: number[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, any>
      if (String(url).includes('api.subq.ai')) {
        expect(body.images).toHaveLength(4)
        expect(Object.keys(body.questions.value.criteria)).toHaveLength(251)
        const [choice, probability] = snap[await photoOf(body.images[0].base64)]
        return json({ answers: { value: { type: 'choice', choice, probabilities: { [choice]: probability } } } })
      }
      const content = body.messages[1].content as Array<{ type: string; text?: string; image_url?: { url: string } }>
      expect(content.map((part) => part.text ?? part.type)).toEqual(['A:', 'image_url', 'B:', 'image_url', 'C:', 'image_url', 'D:', 'image_url', 'Return only the JSON.'])
      const photo = await photoOf(content[1].image_url!.url.split(',')[1])
      asked.push(photo)
      return json({ choices: [{ message: { content: JSON.stringify(model[photo].shift()) } }] })
    }))
    const reads = await createCaliperReader({ ...ENV, subqApiKey: 'subq-test' })!(await photos(6))
    expect(reads).toEqual([
      { photo: 1, caliper: true, valueMm: 1.63, note: null, source: 'Snap 0.90' },
      // Snap fairly sure of another value: neither stands
      { photo: 2, caliper: true, valueMm: null, note: 'two reads disagree: 1.64 or 1.54', source: 'gpt-x, Snap 1.54 at 0.60' },
      // 9 Dec 2026: Snap read the tilted 1.53 as 0.53, but gave it only 0.23
      { photo: 3, caliper: true, valueMm: 1.53, note: null, source: 'gpt-x, Snap 0.53 at 0.23' },
      { photo: 4, caliper: true, valueMm: 1.52, note: null, source: 'gpt-x, Snap 1.52 at 0.55' },
      { photo: 5, caliper: false, valueMm: null, note: 'not a caliper reading', source: 'gpt-x, Snap unclear at 0.90' },
      { photo: 6, caliper: true, valueMm: 1.7, note: null, source: 'Snap 0.70' },
    ])
    expect(asked.sort()).toEqual([2, 3, 4, 4, 5])
  })

  it('lets the model read when Snap fails or is not set up, marks a photo it could not read, and retries the job when it reads none', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes('api.subq.ai')) return new Response('overloaded', { status: 529 })
      const body = JSON.parse(String(init?.body)) as Record<string, any>
      const photo = await photoOf(body.messages[1].content[1].image_url.url.split(',')[1])
      if (photo === 2) return new Response('down', { status: 500 })
      return json({ choices: [{ message: { content: '{"caliper":true,"value":"1.70","unit":"mm","clear":true}' } }] })
    }))
    const reader = createCaliperReader({ ...ENV, subqApiKey: 'subq-test' })!
    expect(await reader(await photos(2))).toEqual([
      { photo: 1, caliper: true, valueMm: 1.7, note: null, source: 'gpt-x, Snap failed' },
      { photo: 2, caliper: true, valueMm: null, note: 'the reader failed', source: 'gpt-x, Snap failed' },
    ])
    expect(await createCaliperReader(ENV)!(await photos(1))).toEqual([{ photo: 1, caliper: true, valueMm: 1.7, note: null, source: 'gpt-x' }])
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 500 })))
    await expect(reader(await photos(2))).rejects.toThrow('every photo')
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

