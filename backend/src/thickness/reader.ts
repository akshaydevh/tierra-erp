import { z } from 'zod'
import { claudeRead, claudeReader, type ClaudeReaderEnv, type ReadPart } from '../agent/claude'
import { samplingParams, type ReasoningEffort } from '../agent/model-params'

// Reads the number on the digital caliper in each photo of a thickness album: one vision call for the whole album
// (CLAUDE_VISION_MODEL with ANTHROPIC_API_KEY, else OPENAI_VISION_MODEL). It only copies what the display shows; a
// photo it cannot read clearly is reported as unclear and left out of the numbers, never guessed.

export type CaliperRead = {
  /** 1-based, in the order the photos were sent. */
  photo: number
  caliper: boolean
  /** The display's number in mm; null when unclear, not a caliper or not in mm. */
  valueMm: number | null
  /** Why there is no value. */
  note: string | null
}

export type CaliperReader = (photos: Buffer[]) => Promise<CaliperRead[]>

export type CaliperEnv = ClaudeReaderEnv & {
  openaiBaseUrl: string
  openaiApiKey: string
  openaiVisionModel: string
  openaiReasoningEffort: ReasoningEffort
}

const TIMEOUT_MS = 90_000

/** A raw slice is cut about 1.5–2.6 mm and a fried chip measures about 1.1–2.2 mm; anything far outside is a misread. */
export const MIN_MM = 0.3
export const MAX_MM = 5

const PROMPT = [
  'You read photos from the quality team of a banana and tapioca chips factory.',
  'Each photo should show a digital caliper measuring the thickness of one slice or chip.',
  'For every photo, copy the number on the caliper display exactly as shown, with its decimal point (for example "1.71").',
  'The display always shows three digits in millimetres: one digit, a decimal point, two digits (for example 1.74).',
  'The decimal point after the first digit is small and can be faint, but it is always there: write the three digits you see with the point after the first.',
  'Never add a fourth digit.',
  'Never guess: if any digit is blurred, cut off, hidden by glare, or the display is off, set clear to false and value to null.',
  'Return only JSON: {"readings":[{"photo":1,"caliper":true,"value":"1.71","unit":"mm","clear":true}]}, one entry per photo in order.',
  'caliper is false when the photo does not show a caliper reading. unit is "mm" or "in" as printed beside the number, or null.',
].join(' ')

const entrySchema = z.object({
  photo: z.coerce.number().int().positive(),
  caliper: z.boolean().catch(false),
  value: z.union([z.string(), z.number()]).nullable().catch(null),
  unit: z.string().nullable().catch(null),
  clear: z.boolean().catch(false),
})

const answerSchema = z.object({ readings: z.array(entrySchema.passthrough()).max(60) })

/** The caliper shows d.dd mm. A third decimal is a misread (Claude Haiku once read 1.74 as "1.714"), not precision. */
const VALUE = /^\d\.\d{2}$/

/** One photo's entry as a reading: the value only when it is a clear caliper display in mm with a decimal point. */
export function toCaliperRead(entry: z.infer<typeof entrySchema>): CaliperRead {
  const base = { photo: entry.photo, caliper: entry.caliper }
  if (!entry.caliper) return { ...base, valueMm: null, note: 'not a caliper reading' }
  if (!entry.clear || entry.value === null) return { ...base, valueMm: null, note: 'not clear' }
  if (entry.unit && !/^mm$/i.test(entry.unit.trim())) return { ...base, valueMm: null, note: `shown in ${entry.unit.trim()}` }
  const text = String(entry.value).trim()
  if (!VALUE.test(text)) return { ...base, valueMm: null, note: `read as "${text.slice(0, 12)}"` }
  const value = Number(text)
  if (value < MIN_MM || value > MAX_MM) return { ...base, valueMm: null, note: `read as ${text} mm, outside slice thickness` }
  return { ...base, valueMm: value, note: null }
}

/** The reader's answer as one reading per photo; a photo the answer left out counts as not clear. */
export function toCaliperReads(body: unknown, count: number): CaliperRead[] {
  const parsed = answerSchema.safeParse(body)
  if (!parsed.success) throw new Error('The caliper reader gave an answer Tierra could not read')
  const byPhoto = new Map<number, CaliperRead>()
  for (const entry of parsed.data.readings) {
    if (entry.photo <= count && !byPhoto.has(entry.photo)) byPhoto.set(entry.photo, toCaliperRead(entry))
  }
  return Array.from({ length: count }, (_, index) => byPhoto.get(index + 1) ?? { photo: index + 1, caliper: false, valueMm: null, note: 'not read' })
}

function jsonOf(content: string): unknown {
  const trimmed = content.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start < 0 || end < start) throw new Error('The caliper reader did not return JSON')
  return JSON.parse(trimmed.slice(start, end + 1)) as unknown
}

/** One request: "N photos, in order", then "Photo k:" before each photo. */
function photoParts(photos: Buffer[]): ReadPart[] {
  const parts: ReadPart[] = [{ type: 'text', text: `${photos.length} photos, in order.` }]
  photos.forEach((photo, index) => {
    parts.push({ type: 'text', text: `Photo ${index + 1}:` })
    parts.push({ type: 'image', data: photo, mimeType: 'image/jpeg' })
  })
  parts.push({ type: 'text', text: 'Return only the JSON.' })
  return parts
}

export function createCaliperReader(env: CaliperEnv): CaliperReader | null {
  const claude = claudeReader(env, 'vision')
  if (claude) {
    return async (photos) => {
      if (!photos.length) return []
      const text = await claudeRead(claude, {
        model: claude.model,
        effort: claude.effort,
        system: PROMPT,
        parts: photoParts(photos),
        timeoutMs: TIMEOUT_MS,
      })
      return toCaliperReads(jsonOf(text), photos.length)
    }
  }
  if (!env.openaiApiKey) return null
  return async (photos) => {
    if (!photos.length) return []
    const content: Array<Record<string, unknown>> = [{ type: 'text', text: `${photos.length} photos, in order.` }]
    photos.forEach((photo, index) => {
      content.push({ type: 'text', text: `Photo ${index + 1}:` })
      content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${photo.toString('base64')}`, detail: 'high' } })
    })
    const response = await fetch(`${env.openaiBaseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { authorization: `Bearer ${env.openaiApiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: env.openaiVisionModel,
        ...samplingParams(env.openaiVisionModel, { temperature: 0, effort: env.openaiReasoningEffort, withTools: false }),
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: PROMPT },
          { role: 'user', content },
        ],
      }),
    })
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      throw new Error(`The caliper reader failed (${response.status}) ${detail}`)
    }
    const payload = (await response.json().catch(() => ({}))) as { choices?: Array<{ message?: { content?: string } }> }
    const text = payload.choices?.[0]?.message?.content
    if (!text) throw new Error('The caliper reader gave no answer')
    return toCaliperReads(jsonOf(text), photos.length)
  }
}
