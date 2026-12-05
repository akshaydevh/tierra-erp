import { randomUUID } from 'node:crypto'

// TypeSafe Jev looks at a burst of photos from the Qc Dept group (two of them, with the caption) and says whether they
// are caliper readings of raw slices (RM), of fried chips (FG), or something else. Since 2026-12-05 it is asked only
// when the caption names no stage, to tell thickness photos missing their caption from other photos: the caption
// alone decides RM or FG (JP: Jev had called an RM album FG).
//
// TypeSafe calls image input a preview: every request must opt in with a header, and the format may change. The
// installed @typesafe-ai/sdk (0.6) has no image support, so this one call goes over HTTP. On any failure the caller
// treats the burst as other photos.

export type BurstKind = 'rm_reading' | 'fg_reading' | 'other'

export type BurstVerdict = { choice: BurstKind; probability: number }

export type BurstClassifier = (input: { photos: Buffer[]; caption: string | null }) => Promise<BurstVerdict>

const TYPESAFE_URL = 'https://api.typesafe.ai/v1/systemone'
const TIMEOUT_MS = 20_000

/** Below this probability for its pick, Jev's answer is not trusted (the burst is taken as other photos). */
export const JEV_FLOOR = 0.7

const CRITERIA: Record<BurstKind, string> = {
  rm_reading:
    'A digital caliper (a steel slide gauge with a small LCD showing a number in mm) holding one raw slice of banana or tapioca between its jaws: the slice is pale cream or white, soft and wet, cut before frying.',
  fg_reading:
    'A digital caliper (a steel slide gauge with a small LCD showing a number in mm) holding one fried chip between its jaws: the chip is yellow or golden and crisp, often held over a bowl or tray of chips.',
  other:
    'Anything else: packets on a weighing scale, an oxygen analyser, chips in a tray without a caliper, a printed form or sheet, a machine screen, people or the plant.',
}

const INSTRUCTIONS =
  'A quality-control person at a banana and tapioca chips factory posted these photos together in a WhatsApp group, with the caption shown (it may be empty or wrong). Look at the photos in `photos`. What do they show?'

export function createBurstClassifier(env: { typesafeApiKey: string }): BurstClassifier | null {
  if (!env.typesafeApiKey) return null
  return async ({ photos, caption }) => {
    if (!photos.length) throw new Error('No photos to classify')
    const refs = photos.map(() => randomUUID())
    const response = await fetch(TYPESAFE_URL, {
      method: 'POST',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        authorization: `Bearer ${env.typesafeApiKey}`,
        'content-type': 'application/json',
        'TypeSafe-Danger-Zone-Images': 'true',
      },
      body: JSON.stringify({
        model: 'jev-latest',
        state: { caption: caption?.trim() || '(no caption)', photos: refs },
        questions: { content: { type: 'choice', instructions: INSTRUCTIONS, criteria: CRITERIA } },
        assets: Object.fromEntries(
          refs.map((ref, index) => [ref, { type: 'image', format: 'jpg', data_base64: photos[index].toString('base64') }]),
        ),
      }),
    })
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      throw new Error(`TypeSafe image check failed (${response.status}) ${detail}`)
    }
    return toVerdict(await response.json())
  }
}

export function toVerdict(body: unknown): BurstVerdict {
  const answer = (body as { answers?: { content?: { choice?: unknown; probabilities?: Record<string, unknown> } } })?.answers?.content
  const choice = answer?.choice
  if (choice !== 'rm_reading' && choice !== 'fg_reading' && choice !== 'other') throw new Error('TypeSafe gave no usable answer')
  const probability = Number(answer?.probabilities?.[choice])
  return { choice, probability: Number.isFinite(probability) ? probability : 0 }
}
