// QC's daily "Thickness for <brand>" post in the Qc Dept group: the slice thickness the day's run aims for, raw (RM)
// and fried (FG), as a range ("RM : 1.5mm - 1.8mm") or a single value ("RM : 1.65 mm"). The middle of a range is
// the target; a single value is the target with no band.
//
//   *Thickness for MOM*
//   _Targeted thickness_
//   RM :  *1.5mm - 1.8mm*
//   FG :   *1.2mm - 1.5mm*
//
// Since Dec 2026 QC also posts one stage per message, right after its album and without a brand:
//
//   Targeted RM thickness 1.6 mm
//   Targeted FG thickness 1.3 mm

export type Stage = 'rm' | 'fg'

export type StageTarget = {
  /** Null when QC gave one value, not a range. */
  min: number | null
  max: number | null
  /** The middle of the range, or the single value given. */
  mean: number
}

export type ThicknessTarget = {
  /** The brands named after "Thickness for / of", as written; null when the post names none. */
  brands: string | null
  rm: StageTarget | null
  fg: StageTarget | null
}

/** Slices are cut 1–3 mm thick. Anything outside is a different number on the line (a weight, a moisture %). */
const MIN_MM = 0.5
const MAX_MM = 4

const NUMBER = String.raw`(\d+(?:\.\d+)?)`
/** "RM : …", or "Targeted RM thickness …" (2026-12-09). */
const STAGE = String.raw`^\s*(?:target(?:ed)?\s+(?:thickness\s+)?)?(RM|FG)\b`
const RANGE = new RegExp(String.raw`${STAGE}[^\d\n]{0,30}?${NUMBER}\s*(?:mm)?\s*(?:-|–|—|to|~)\s*${NUMBER}\s*(?:mm)?`, 'i')
const SINGLE = new RegExp(String.raw`${STAGE}[^\d\n]{0,30}?${NUMBER}\s*(?:mm)?\s*$`, 'i')
const BRANDS = /thickness(?:es)?\s+(?:range\s+)?(?:for|of)\s+([^\n]+)/i
const BRAND_FIRST = /^\s*([^\n]+?)\s+thickness\s+range\b/i

const inRange = (value: number) => value >= MIN_MM && value <= MAX_MM
const round = (value: number) => Math.round(value * 1000) / 1000

function stageLine(line: string): { stage: Stage; target: StageTarget } | null {
  const range = RANGE.exec(line)
  if (range) {
    const a = Number(range[2])
    const b = Number(range[3])
    if (!inRange(a) || !inRange(b)) return null
    const [min, max] = a <= b ? [a, b] : [b, a]
    return { stage: range[1].toLowerCase() as Stage, target: { min, max, mean: round((min + max) / 2) } }
  }
  const single = SINGLE.exec(line)
  if (single) {
    const value = Number(single[2])
    if (!inRange(value)) return null
    return { stage: single[1].toLowerCase() as Stage, target: { min: null, max: null, mean: value } }
  }
  return null
}

function brandsOf(text: string): string | null {
  const named = BRANDS.exec(text)?.[1] ?? BRAND_FIRST.exec(text)?.[1] ?? null
  const cleaned = named?.replace(/^required\s+/i, '').trim()
  return cleaned ? cleaned.slice(0, 200) : null
}

/**
 * The targets in a QC post, or null when it is not a target post. The RM analysis post also says "thickness" (peel
 * thickness) and has "Rm wt = 211 g" lines; those numbers fall outside slice thickness and the post is skipped.
 */
export function parseTarget(text: string | null | undefined): ThicknessTarget | null {
  if (!text || !/thickness/i.test(text) || /\brm\s+analysis\b/i.test(text)) return null
  const plain = text.replace(/[*_]/g, '')
  let rm: StageTarget | null = null
  let fg: StageTarget | null = null
  for (const line of plain.split(/\r?\n/)) {
    const found = stageLine(line)
    if (!found) continue
    if (found.stage === 'rm' && !rm) rm = found.target
    if (found.stage === 'fg' && !fg) fg = found.target
  }
  if (!rm && !fg) return null
  return { brands: brandsOf(plain), rm, fg }
}

/** A short caption that names a thickness album: "RM Thickness", "FG thickness", "Rm thicknesses". */
export function captionStage(text: string | null | undefined): Stage | null {
  if (!text || text.length > 80 || !/thick/i.test(text)) return null
  return stageWord(text)
}

/** The stage a short caption names, thickness or not ("RM", "fg 1.3"): only for photos already known to be readings. */
export function stageWord(text: string | null | undefined): Stage | null {
  if (!text || text.length > 80) return null
  const plain = text.replace(/[*_]/g, '').trim()
  if (/\b(rm|raw)\b/i.test(plain)) return 'rm'
  if (/\b(fg|fried|final)\b/i.test(plain)) return 'fg'
  return null
}

/** Worth looking at as a thickness caption: short and about thickness (the stage may still be unknown). */
export function isThicknessCaption(text: string | null | undefined): boolean {
  return Boolean(text && text.length <= 80 && /thick/i.test(text) && !parseTarget(text))
}
