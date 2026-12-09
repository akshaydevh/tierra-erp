// Live check of the thickness readers on real QC photos (npm run thickness-eval -- --dir <folder>).
// The folder holds the photos and an expected.json (Reference/whatsapp-knowledge-graph/thickness-eval, never
// committed: plant photos are confidential):
//   { "albums": [ { "name": "...", "stage": "rm" | "fg" | "other", "caption": "RM Thickness" | null,
//                   "photos": [ { "file": "x.jpg", "value": 1.71 } ] } ] }
// For every album Jev says what the photos show (two photos + caption, as the bot sends them); for caliper albums the
// caliper reader reads every photo (SubQ Snap first when SUBQ_API_KEY is set). Prints each miss and the totals.
// Calls TypeSafe, Claude or OpenAI, and SubQ: costs a few cents.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { loadEnv } from '../env'
import { createBurstClassifier, JEV_FLOOR } from '../thickness/classify'
import { fitsTypesafe, preparePhoto } from '../thickness/images'
import { createCaliperReader } from '../thickness/reader'

const albumSchema = z.object({
  name: z.string(),
  stage: z.enum(['rm', 'fg', 'other']),
  caption: z.string().nullable().default(null),
  photos: z.array(z.object({ file: z.string(), value: z.number().optional() })).min(1),
})

function argValue(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? (process.argv[index + 1] ?? null) : null
}

async function main(): Promise<number> {
  const env = loadEnv()
  const classify = createBurstClassifier(env)
  const read = createCaliperReader(env)
  if (!classify && !read) {
    console.error('None of TYPESAFE_API_KEY, ANTHROPIC_API_KEY or OPENAI_API_KEY is set (backend/.env or the environment); nothing was run.')
    return 2
  }
  const dir = argValue('--dir') ?? join(process.cwd(), '..', 'Reference', 'whatsapp-knowledge-graph', 'thickness-eval')
  const albums = z.object({ albums: z.array(albumSchema) }).parse(JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8'))).albums
  const blind = process.argv.includes('--no-caption')
  console.log(`Thickness eval: ${albums.length} albums from ${dir}; caliper model ${env.anthropicApiKey ? env.claudeCaliperModel : env.openaiVisionModel}${env.subqApiKey ? ', SubQ Snap first' : ''}${blind ? '; captions withheld' : ''}\n`)

  let jevRight = 0
  let jevAsked = 0
  let valuesRight = 0
  let valuesTotal = 0
  let unreadable = 0
  let bySnap = 0
  for (const album of albums) {
    const photos = await Promise.all(album.photos.map(async (photo) => preparePhoto(readFileSync(join(dir, photo.file)))))
    const caption = blind ? null : album.caption
    const lines: string[] = []
    if (classify) {
      const usable = photos.filter(fitsTypesafe)
      const pick = usable.length <= 2 ? usable : [usable[0], usable[Math.floor(usable.length / 2)]]
      try {
        const started = performance.now()
        const verdict = await classify({ photos: pick.map((photo) => photo.jpeg), caption })
        const said = verdict.probability < JEV_FLOOR ? 'unsure' : verdict.choice === 'rm_reading' ? 'rm' : verdict.choice === 'fg_reading' ? 'fg' : 'other'
        jevAsked += 1
        if (said === album.stage) jevRight += 1
        lines.push(`Jev: ${verdict.choice} ${verdict.probability.toFixed(2)} → ${said} ${said === album.stage ? 'ok' : `MISS (expected ${album.stage})`} (${Math.round(performance.now() - started)} ms)`)
      } catch (error) {
        lines.push(`Jev failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (read && album.stage !== 'other') {
      const started = performance.now()
      const reads = await read(photos.map((photo) => photo.jpeg))
      const misses: string[] = []
      album.photos.forEach((photo, index) => {
        if (photo.value === undefined) return
        valuesTotal += 1
        const got = reads[index]?.valueMm ?? null
        const by = reads[index]?.source ?? ''
        if (by.startsWith('Snap ')) bySnap += 1
        if (got === null) {
          unreadable += 1
          misses.push(`photo ${index + 1}: no value (${reads[index]?.note ?? 'missing'}), expected ${photo.value.toFixed(2)} [${by}]`)
        } else if (Math.abs(got - photo.value) < 0.0001) {
          valuesRight += 1
        } else {
          misses.push(`photo ${index + 1}: read ${got.toFixed(2)}, expected ${photo.value.toFixed(2)} [${by}]`)
        }
      })
      lines.push(`Reader: ${album.photos.length - misses.length}/${album.photos.length} right (${Math.round(performance.now() - started)} ms)`)
      lines.push(...misses.map((miss) => `  ${miss}`))
    }
    console.log(`${album.name}\n  ${lines.join('\n  ')}\n`)
  }
  if (jevAsked) console.log(`Jev: ${jevRight}/${jevAsked} albums told right (unsure counts as a miss)`)
  if (valuesTotal) console.log(`Reader: ${valuesRight}/${valuesTotal} values exact; ${unreadable} left out as unclear; ${valuesTotal - valuesRight - unreadable} wrong; Snap read ${bySnap} alone`)
  return valuesTotal - valuesRight - unreadable > 0 ? 1 : 0
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(error)
    process.exit(1)
  })
