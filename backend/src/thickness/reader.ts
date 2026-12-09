import sharp from 'sharp'
import { z } from 'zod'
import { claudeRead, claudeReader, type ClaudeReaderEnv, type ReadPart } from '../agent/claude'
import { samplingParams, type ReasoningEffort } from '../agent/model-params'

// Reads the number on the digital caliper in each photo of a thickness album, one photo at a time.
//
// QC often holds the caliper tilted or sideways, and every model misreads a turned display: on 2026-12-09 the RM album
// was held about 60° off level and Claude Haiku read 1.63 as 0.63, dropping the thin leading 1. So each photo is sent
// four times, a quarter turn apart, and the display is read from the turn closest to upright.
//
// With SUBQ_API_KEY, SubQ Snap (free) reads every photo first and says how likely its reading is. A reading it is sure
// of (SNAP_TRUST) stands alone; every other photo goes to the model (CLAUDE_CALIPER_MODEL, default Sonnet 5.5). On 228 QC
// photos from 9 Dec 2026 Snap alone got 8 wrong, but every reading it gave 0.6 or more was right (its surest wrong one
// was 0.47); at 0.7 it reads about 6 photos in 10 alone. Sonnet on the four turns read 134 of 137 test photos right,
// none wrong, and left 3 out as unclear (Haiku the same way still got 3 wrong). Where the model's value and a fairly
// sure Snap (SNAP_SURE) disagree, the photo is left out of the numbers rather than reported.
// The reader only copies what the display shows: a photo it cannot read clearly is left out, never guessed.

export type CaliperRead = {
  /** 1-based, in the order the photos were sent. */
  photo: number
  caliper: boolean
  /** The display's number in mm; null when unclear, not a caliper or not in mm. */
  valueMm: number | null
  /** Why there is no value. */
  note: string | null
  /** Who read it, kept with the reading: "Snap 0.86" (Snap alone, that sure), or "claude-sonnet-5-5, Snap 1.62 at 0.41". */
  source?: string
}

export type CaliperReader = (photos: Buffer[]) => Promise<CaliperRead[]>

export type CaliperEnv = ClaudeReaderEnv & {
  /** The model that reads calipers on Claude (CLAUDE_CALIPER_MODEL); default DEFAULT_CALIPER_MODEL. */
  claudeCaliperModel?: string
  /** SubQ Snap reads every photo first when set (SUBQ_API_KEY); the model reads the ones it is unsure of. */
  subqApiKey?: string
  openaiBaseUrl: string
  openaiApiKey: string
  openaiVisionModel: string
  openaiReasoningEffort: ReasoningEffort
}

export const DEFAULT_CALIPER_MODEL = 'claude-sonnet-5-5'

const TIMEOUT_MS = 90_000
/** Photos read at once. */
const PARALLEL = 4
/** Four turns at 768 px read as well as at 1024 px in the test, for half the image tokens. */
const READ_SIDE = 768
/** Snap (free) reads the larger turns, and so does the model's second look at a photo it found unclear. */
const CHECK_SIDE = 1024

/** A raw slice is cut about 1.5–2.6 mm and a fried chip measures about 1.1–2.2 mm; anything far outside is a misread. */
export const MIN_MM = 0.3
export const MAX_MM = 5

const TURNS = [
  ['A', 0],
  ['B', 90],
  ['C', 180],
  ['D', 270],
] as const

const PROMPT = [
  'You read photos from the quality team of a banana and tapioca chips factory: a digital caliper measuring the thickness of one slice or chip.',
  'You get the same photo four times, labelled A, B, C and D, each turned a different way (A as taken, B a quarter turn clockwise, C upside down, D a quarter turn anticlockwise).',
  'Pick the one where the caliper display is closest to the right way up: digits standing upright, decimal point at the bottom, the unit "mm" to the right of the number.',
  'Copy the number on the display from it exactly as shown, with its decimal point (for example "1.71").',
  'The display shows one digit, a decimal point, two digits in millimetres (for example 1.74). A leading 1 is a single thin stroke and is easy to miss: look for it.',
  'Never add a fourth digit.',
  'Never guess: if any digit is blurred, cut off, hidden by glare, or the display is off, set clear to false and value to null.',
  'Return only JSON: {"caliper":true,"upright":"A","value":"1.71","unit":"mm","clear":true}.',
  'caliper is false when the photo shows no caliper display. unit is "mm" or "in" as printed beside the number, or null.',
].join(' ')

const entrySchema = z.object({
  caliper: z.boolean().catch(false),
  value: z.union([z.string(), z.number()]).nullable().catch(null),
  unit: z.string().nullable().catch(null),
  clear: z.boolean().catch(false),
})

type Entry = z.infer<typeof entrySchema>

/** The caliper shows d.dd mm. A third decimal is a misread (Claude Haiku once read 1.74 as "1.714"), not precision. */
const VALUE = /^\d\.\d{2}$/

/** One photo's answer as a reading: the value only when it is a clear caliper display in mm with a decimal point. */
export function toCaliperRead(photo: number, entry: Entry): CaliperRead {
  const base = { photo, caliper: entry.caliper }
  if (!entry.caliper) return { ...base, valueMm: null, note: 'not a caliper reading' }
  if (!entry.clear || entry.value === null) return { ...base, valueMm: null, note: 'not clear' }
  if (entry.unit && !/^mm$/i.test(entry.unit.trim())) return { ...base, valueMm: null, note: `shown in ${entry.unit.trim()}` }
  const text = String(entry.value).trim()
  if (!VALUE.test(text)) return { ...base, valueMm: null, note: `read as "${text.slice(0, 12)}"` }
  const value = Number(text)
  if (value < MIN_MM || value > MAX_MM) return { ...base, valueMm: null, note: `read as ${text} mm, outside slice thickness` }
  return { ...base, valueMm: value, note: null }
}

/** The reader's JSON answer for one photo as a reading. Throws when the answer is not one. */
export function toPhotoRead(photo: number, body: unknown): CaliperRead {
  const parsed = entrySchema.safeParse(body)
  if (!parsed.success) throw new Error('The caliper reader gave an answer Tierra could not read')
  return toCaliperRead(photo, parsed.data)
}

function jsonOf(content: string): unknown {
  const trimmed = content.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start < 0 || end < start) throw new Error('The caliper reader did not return JSON')
  return JSON.parse(trimmed.slice(start, end + 1)) as unknown
}

/** The photo at most `side` px a side, then turned 0°, 90°, 180° and 270° clockwise (A–D). */
export async function quarterTurns(photo: Buffer, side: number): Promise<Buffer[]> {
  const fitted = await sharp(photo).resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer()
  return Promise.all(TURNS.map(([, degrees]) => sharp(fitted).rotate(degrees).jpeg({ quality: 85 }).toBuffer()))
}

/** "A:", image, "B:", image, … then "Return only the JSON." */
function turnParts(turns: Buffer[]): ReadPart[] {
  const parts: ReadPart[] = []
  TURNS.forEach(([label], index) => parts.push({ type: 'text', text: `${label}:` }, { type: 'image', data: turns[index], mimeType: 'image/jpeg' }))
  parts.push({ type: 'text', text: 'Return only the JSON.' })
  return parts
}

// --- SubQ Snap, the first read -------------------------------------------------------------------------------------------

const SNAP_URL = 'https://api.subq.ai/v1/systemone'
const SNAP_MODEL = 'subq-snap-1.3'
const SNAP_TIMEOUT_MS = 30_000
/** Snap's reading stands alone, without the model, when it is at least this likely. */
export const SNAP_TRUST = 0.7
/** Below SNAP_TRUST, a pick at least this likely still overrules a different value from the model (the photo is left out). */
export const SNAP_SURE = 0.5

const SNAP_OPTIONS: Record<string, string | null> = (() => {
  const options: Record<string, string | null> = {}
  for (let hundredths = 50; hundredths <= 299; hundredths += 1) options[(hundredths / 100).toFixed(2)] = null
  options.unclear = 'A digit is blurred, cut off, hidden by glare, or the display is off'
  return options
})()

const SNAP_INSTRUCTIONS =
  'The photo shows a digital caliper measuring the thickness of a banana or tapioca slice or chip. What number does its LCD display show, in millimetres? The photo may be tilted or turned sideways: read the digits along the display. The display shows one digit, a decimal point and two digits (for example 1.63); a leading 1 is a single thin stroke.'

export type SnapRead = { value: number | null; probability: number }

export function toSnapRead(body: unknown): SnapRead {
  const answer = (body as { answers?: { value?: { choice?: unknown; probabilities?: Record<string, unknown> } } })?.answers?.value
  const choice = typeof answer?.choice === 'string' ? answer.choice : null
  if (!choice) throw new Error('SubQ gave no usable answer')
  const probability = Number(answer?.probabilities?.[choice])
  return { value: VALUE.test(choice) ? Number(choice) : null, probability: Number.isFinite(probability) ? probability : 0 }
}

async function snapRead(apiKey: string, turns: Buffer[]): Promise<SnapRead> {
  const response = await fetch(SNAP_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(SNAP_TIMEOUT_MS),
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: SNAP_MODEL,
      state: 'One caliper photo, sent four times, each turned a different way. Read it from whichever shows the display the right way up.',
      images: turns.map((jpeg) => ({ mediaType: 'image/jpeg', base64: jpeg.toString('base64') })),
      questions: { value: { type: 'choice', instructions: SNAP_INSTRUCTIONS, criteria: SNAP_OPTIONS } },
    }),
  })
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 200)
    throw new Error(`SubQ caliper read failed (${response.status}) ${detail}`)
  }
  return toSnapRead(await response.json())
}

/** The model's reading after Snap's: a value Snap is fairly sure is something else is left out. */
export function crossCheck(read: CaliperRead, snap: SnapRead | null): CaliperRead {
  if (read.valueMm === null || !snap) return read
  if (snap.value === read.valueMm || snap.probability < SNAP_SURE) return read
  const other = snap.value === null ? 'unclear' : snap.value.toFixed(2)
  return { ...read, valueMm: null, note: `two reads disagree: ${read.valueMm.toFixed(2)} or ${other}` }
}

// --- the reader -----------------------------------------------------------------------------------------------------

async function mapLimit<T, R>(items: T[], limit: number, run: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await run(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/** The model that reads a photo Snap is unsure of: its name for the record, and a call that returns its JSON answer. */
type ModelReader = { name: string; read: (turns: Buffer[]) => Promise<string> }

function claudeTurns(env: CaliperEnv): ModelReader | null {
  const claude = claudeReader(env, 'vision')
  if (!claude) return null
  const model = env.claudeCaliperModel || DEFAULT_CALIPER_MODEL
  return {
    name: model,
    read: (turns) => claudeRead(claude, { model, effort: claude.effort, system: PROMPT, parts: turnParts(turns), timeoutMs: TIMEOUT_MS }),
  }
}

function openaiTurns(env: CaliperEnv): ModelReader | null {
  if (!env.openaiApiKey) return null
  const read = async (turns: Buffer[]): Promise<string> => {
    const content: Array<Record<string, unknown>> = []
    TURNS.forEach(([label], index) => {
      content.push({ type: 'text', text: `${label}:` })
      content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${turns[index].toString('base64')}`, detail: 'high' } })
    })
    content.push({ type: 'text', text: 'Return only the JSON.' })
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
    return text
  }
  return { name: env.openaiVisionModel, read }
}

/** One try, then one more: a single failed call should not lose the photo. */
async function twice<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch {
    return run()
  }
}

/** ", Snap 1.62 at 0.41" beside the model's name: what Snap said about a photo it was unsure of. */
function snapSaid(asked: boolean, snap: SnapRead | null): string {
  if (!asked) return ''
  if (!snap) return ', Snap failed'
  return `, Snap ${snap.value === null ? 'unclear' : snap.value.toFixed(2)} at ${snap.probability.toFixed(2)}`
}

export function createCaliperReader(env: CaliperEnv): CaliperReader | null {
  const model = claudeTurns(env) ?? openaiTurns(env)
  if (!model) return null
  const subqApiKey = env.subqApiKey ?? ''
  return async (photos) => {
    if (!photos.length) return []
    let failed = 0
    const reads = await mapLimit(photos, PARALLEL, async (jpeg, index): Promise<CaliperRead> => {
      const photo = index + 1
      let turns: Buffer[]
      let big: Buffer[]
      try {
        ;[turns, big] = await Promise.all([quarterTurns(jpeg, READ_SIDE), quarterTurns(jpeg, CHECK_SIDE)])
      } catch {
        return { photo, caliper: false, valueMm: null, note: 'not an image' }
      }
      const snap = subqApiKey
        ? await snapRead(subqApiKey, big).catch((error: unknown) => {
            console.error(`SubQ could not read caliper photo ${photo}; the model reads it`, error)
            return null
          })
        : null
      if (snap && snap.value !== null && snap.probability >= SNAP_TRUST) {
        return { photo, caliper: true, valueMm: snap.value, note: null, source: `Snap ${snap.probability.toFixed(2)}` }
      }
      const source = model.name + snapSaid(Boolean(subqApiKey), snap)
      try {
        let read = await twice(async () => toPhotoRead(photo, jsonOf(await model.read(turns))))
        // a small or glary display: one more look at the larger turns before leaving the photo out
        if (read.caliper && read.valueMm === null && read.note === 'not clear') {
          const first = read
          read = await model
            .read(big)
            .then((text) => toPhotoRead(photo, jsonOf(text)))
            .catch(() => first)
        }
        return { ...crossCheck(read, snap), source }
      } catch (error) {
        failed += 1
        console.error(`Could not read caliper photo ${photo}`, error)
        return { photo, caliper: true, valueMm: null, note: 'the reader failed', source }
      }
    })
    // nothing read at all (the model and Snap are down): let the job retry rather than report an empty album
    if (failed === photos.length) throw new Error('The caliper reader failed on every photo')
    return reads
  }
}
