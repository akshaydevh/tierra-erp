// How QC's hourly production report reads, measured on the Tierra - Production group (2026: ~2,440 reports, about
// 9 a day, a median 63 min apart). Each report is cumulative since production started that run:
//   *Production report from 9:45am to till now*
//   *Tata Fabsta*
//   170g - 2060Pouches = 350.2 kg
//   *Granamma*
//   250g - 260 pouches = 65 kg
//   #Bulk bag -10 bags =100kg
//   (Approx. 10kg)
//   *Total production = 796.75 kg*
// Variants seen: "65g (Domestic)- 16,060 pouches", "75g Export - 3225 pouches", "60g = 45,926 pouches", the pack size
// in the brand line ("Flipkart 170g" then "3,481 pouches = 591.77 kg"), brand sub-totals ("Reliance Total Production
// = 435.8 kg") and the last report of a run closing the header ("from 01:14 pm to 11:45 pm" for "till now").
// kg is pouches × pack size (nominal, not weighed) plus ~10-12 kg per bulk bag.

export type ReportLine = {
  /** The brand line above it ("Tata Fabsta"), without the pack size. */
  brand: string | null
  grams: number
  /** "Domestic", "Export": two packs of one brand and size. */
  variant: string | null
  pouches: number
  kg: number
}

export type BulkReason = { reason: string; bags: number }

export type HourlyReport = {
  /** "9:45 am": when production started this run, as the header gives it. */
  fromText: string | null
  /** The same as minutes after midnight (IST). */
  fromMinutes: number | null
  /** The header closes the run ("to 11:45 pm") instead of "till now": the run's last report. */
  closing: boolean
  lines: ReportLine[]
  bulkBags: number | null
  bulkKg: number | null
  /** Bulk bags whose line says why they were filled ("rippened chips for sorting"), with how many; one per reason. */
  bulkReasons: BulkReason[]
  /** QC's remarks beside the figures: a line in brackets, an "NB:" line, a sentence after the total. */
  notes: string[]
  /** The "Total production" line; the lines and bulk bags added up when it is missing. */
  totalKg: number
  totalFromLines: boolean
}

/** Strips WhatsApp bold/italic/strike marks and the # QC puts before "Bulk bag". */
function clean(text: string): string {
  return (
    text
      .replace(/[*_~#]/g, '')
      .replace(/[‎‏  ]/g, ' ')
      // "Bulk Bags = 4" and "bags = 48 kg" on two lines
      .replace(/(bulk\s*bags?\s*[-–:=]?\s*[\d,]+)[ \t]*\n\s*(bags?\b)/gi, '$1 $2')
  )
}

const num = (value: string): number => Number(value.replace(/,/g, ''))

const HEADER = /\bproduction\s+report\b/i
const FROM = /\bfrom\s*(\d{1,2})\s*[:.]\s*(\d{2})\s*(am|pm|a\.m\.|p\.m\.)?/i
/** "to 11:45 pm" / "to 1:22am" after the from time; "to till now" / "till now" keeps the run open. */
const CLOSING = /\bfrom\s*\d{1,2}\s*[:.]\s*\d{2}\s*(?:am|pm|a\.m\.|p\.m\.)?\s*(?:-|to|till)\s*\d{1,2}\s*[:.]\s*\d{2}/i
const TOTAL = /^\s*total\s*production\s*[=:-]?\s*([\d,]+(?:\.\d+)?)\s*kg/i
const POUCHES = '(?:pouches|pouch|pcs|packets|packet|nos|pkts?)'
const LINE = new RegExp(
  `(\\d+(?:\\.\\d+)?)\\s*(?:g|gm|gms|gram|grams)\\b\\s*([^=\\d\\n]{0,25}?)\\s*[-–:=]?\\s*([\\d,]+)\\s*${POUCHES}\\s*[=:-]\\s*([\\d,]+(?:\\.\\d+)?)\\s*kg`,
  'i',
)
const LINE_NO_SIZE = new RegExp(`^\\s*([\\d,]+)\\s*${POUCHES}\\s*[=:-]\\s*([\\d,]+(?:\\.\\d+)?)\\s*kg`, 'i')
const SIZE = /(\d+(?:\.\d+)?)\s*(?:g|gm|gms|gram|grams)\b/i
/**
 * "Bulk bag -10 bags =100kg", "Bulk bags - 3 bags ( approx 12 kg )", "Base Bulk bags = 38 = 456 kg", and with the reason
 * before the count: "Bulk Bag (rippened chips for sorting) - 3 nos. = 45 Kg", "Bulk Bags for sorting - 2 nos. = 24 Kg".
 * Group 1 is that reason (often empty), group 2 the count. A number stuck to a letter is a packing machine, not a count:
 * "This amount of bulk bags is due to only P2 machine…" (2026-12-05) is a sentence about bulk bags, not 2 of them, and
 * "Bulk bag (P2 rejects) - 3 nos." is 3 bags.
 */
const BULK = /bulk\s*bags?\b((?:[^\d=\n]|\bP\d\b){0,40}?)[-–:=]?\s*(?<![a-z])([\d,]+)/i
/** A packing machine: "P2", "p 3". */
const MACHINE = /\bP\s?\d\b/gi
const BULK_WORDS = /\bbulk\s*bags?\b/i
const BULK_KG = /=\s*([\d,]+(?:\.\d+)?)\s*kg\b/i
/** "Approx. 10kg", "apprx 12 kg", "aprox": the weight QC guesses per bulk bag. */
const ROUGH = /\b(?:approx\w*|apprx|aprx|aprox|apporx|appx)\b\.?/i
/** "(machine count shows variation after power failure)", "[ including repack ]". */
const BRACKETED = /^[([]\s*(.+?)\s*[)\]]$/
const NB = /^(?:nb|n\.b|note)\s*[:.-]\s*(.+)$/i

/** The words on a bulk-bag line besides the counts and weights: why the bags were filled. */
function bulkNoteOf(line: string, match: RegExpMatchArray): string | null {
  const start = match.index ?? 0
  const words = `${line.slice(0, start)} ${match[1] ?? ''} ${line.slice(start + match[0].length)}`
    .replace(/[([][^)\]]*\b(?:approx\w*|apprx|aprx|aprox|apporx|appx)\b[^)\]]*[)\]]/gi, ' ')
    // counts and weights go, a machine ("P2") stays
    .replace(/(?<!\bp\s?)[\d.,]+\s*(?:kgs?|g)?\b/gi, ' ')
    .replace(/\b(?:approx\w*|apprx|aprx|aprox|apporx|appx|each|bags?|bugs?|bulk|nos?|nil|kgs?|x)\b/gi, ' ')
    .replace(/[^a-z0-9&'’ ]+/gi, ' ')
    .replace(/(?<!\bp\s?)\d+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return /[a-z]{3,}/i.test(words) ? words.slice(0, 80) : null
}

/** A remark QC wrote beside the figures, or null: a line in brackets (not "approx 12 kg"), "NB: …". */
function remarkOf(line: string): string | null {
  const bracketed = line.match(BRACKETED)
  if (bracketed) {
    const inner = bracketed[1]!
    if (ROUGH.test(inner) || !/[a-z]{3,}.*\s.*[a-z]{2,}/i.test(inner)) return null
    return inner.slice(0, 160)
  }
  const nb = line.match(NB)
  return nb ? nb[1]!.trim().slice(0, 160) : null
}

function minutesOf(match: RegExpMatchArray): number | null {
  let hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) return null
  const half = (match[3] ?? '').toLowerCase().replace(/\./g, '')
  if (half === 'pm' && hours < 12) hours += 12
  if (half === 'am' && hours === 12) hours = 0
  // no am/pm: production runs in the day, so 1-7 is afternoon or evening
  if (!half && hours >= 1 && hours <= 7) hours += 12
  return hours * 60 + minutes
}

function clockText(minutes: number): string {
  const hours = Math.floor(minutes / 60)
  const half = hours >= 12 ? 'pm' : 'am'
  const shown = hours % 12 === 0 ? 12 : hours % 12
  return `${shown}:${String(minutes % 60).padStart(2, '0')} ${half}`
}

function variantOf(raw: string): string | null {
  const text = raw.replace(/[()[\]]/g, ' ').replace(/[-–:=]+$/, '').replace(/\s+/g, ' ').trim()
  return /[a-z]{2,}/i.test(text) ? text : null
}

/** A line that names the brand of the lines below it ("Tata Fabsta", "Flipkart 170g", "MOM - MM"). */
function brandOf(line: string): { brand: string; grams: number | null } | null {
  if (/=/.test(line) || /\bapprox/i.test(line) || HEADER.test(line) || !/[a-z]{3,}/i.test(line)) return null
  const size = line.match(SIZE)
  const brand = line.replace(SIZE, ' ').replace(/\s+/g, ' ').replace(/^[\s:-]+|[\s:-]+$/g, '').trim()
  return brand ? { brand: brand.slice(0, 60), grams: size ? Number(size[1]) : null } : null
}

/** Reads an hourly production report; null when the text is not one. */
export function readHourlyReport(raw: string | null | undefined): HourlyReport | null {
  if (!raw) return null
  const text = clean(raw)
  if (!HEADER.test(text)) return null
  let total: number | null = null
  let brand: string | null = null
  let brandGrams: number | null = null
  let bulkBags: number | null = null
  let bulkKg: number | null = null
  const bulkReasons: BulkReason[] = []
  const notes: string[] = []
  let afterTotal = false
  const lines: ReportLine[] = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const totalMatch = line.match(TOTAL)
    if (totalMatch) {
      total = num(totalMatch[1])
      afterTotal = true
      continue
    }
    const bulk = line.match(BULK)
    if (bulk) {
      // a bulk-bag line per brand: they add up
      const bags = num(bulk[2]!)
      bulkBags = (bulkBags ?? 0) + bags
      const kg = line.slice((bulk.index ?? 0) + bulk[0].length).match(BULK_KG)
      if (kg) bulkKg = (bulkKg ?? 0) + num(kg[1])
      const reason = bulkNoteOf(line, bulk)
      const same = reason ? bulkReasons.find((entry) => reasonKey(entry.reason) === reasonKey(reason)) : undefined
      if (same) same.bags += bags
      else if (reason) bulkReasons.push({ reason, bags })
      continue
    }
    // a remark, even one with figures in it ("(including repacked 500g 1207 pouches = 603.5 kg)"), is not a pack line
    const remark = remarkOf(line)
    if (remark) {
      if (!notes.includes(remark)) notes.push(remark)
      continue
    }
    // a sentence after the total ("Machine count may vary due to power failure"; a brand name there is short), or one
    // about bulk bags anywhere ("This amount of bulk bags is due to only P2 machine…"); it may name a machine
    const noFigures = !/\d/.test(line.replace(MACHINE, '')) && !HEADER.test(line)
    const words = (line.match(/[a-z]{2,}/gi) ?? []).length
    if (noFigures && ((afterTotal && line.split(/\s+/).length >= 5) || (BULK_WORDS.test(line) && words >= 5))) {
      if (!notes.includes(line)) notes.push(line.slice(0, 160))
      continue
    }
    const full = line.match(LINE)
    if (full) {
      lines.push({ brand, grams: Number(full[1]), variant: variantOf(full[2]), pouches: num(full[3]), kg: num(full[4]) })
      continue
    }
    const short = line.match(LINE_NO_SIZE)
    if (short) {
      if (brandGrams) lines.push({ brand, grams: brandGrams, variant: null, pouches: num(short[1]), kg: num(short[2]) })
      continue
    }
    // a brand sub-total ("Too Yumm Korean Production = 1,098.275 kg") is neither a brand nor a line
    if (/\bproduction\b|\btotal\b/i.test(line)) continue
    const named = brandOf(line)
    if (named) {
      brand = named.brand
      brandGrams = named.grams
    }
  }
  if (total === null && lines.length === 0) return null
  const from = text.match(FROM)
  const fromMinutes = from ? minutesOf(from) : null
  const added = lines.reduce((sum, line) => sum + line.kg, 0) + (bulkKg ?? 0)
  return {
    fromText: fromMinutes === null ? null : clockText(fromMinutes),
    fromMinutes,
    closing: CLOSING.test(text) && !/till\s*now|to\s*now/i.test(text.split('\n').find((line) => HEADER.test(line)) ?? ''),
    lines,
    bulkBags,
    bulkKg,
    bulkReasons,
    notes,
    totalKg: total ?? Math.round(added * 1000) / 1000,
    totalFromLines: total === null,
  }
}

/** One key per pack: brand, size and variant, case and spacing ignored. */
export function lineKey(line: Pick<ReportLine, 'brand' | 'grams' | 'variant'>): string {
  const norm = (value: string | null) => (value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  return `${norm(line.brand)}|${line.grams}|${norm(line.variant)}`
}

/** One key per bulk-bag reason: "Rippened chips for sorting" and "rippened  chips for sorting" are one. */
export function reasonKey(reason: string): string {
  return reason.toLowerCase().replace(/[^a-z]+/g, ' ').trim()
}

/** "Tata Fabsta 170g", "Too Yumm Korean 75g Export". */
export function lineLabel(line: Pick<ReportLine, 'brand' | 'grams' | 'variant'>): string {
  return [line.brand, `${line.grams}g`, line.variant].filter(Boolean).join(' ')
}

/** A product finished on the line: "P3 Let's Try 54g completed"; an empty name is the whole line ("Production completed"). */
export type Completion = { name: string; grams: number | null }

const letters = (value: string) => value.toLowerCase().replace(/[^a-z]/g, '')
const PACK = /(\d+(?:\.\d+)?)\s*(?:g|gm|gms|grams?)\b/i
/** Other stages that also "complete"; the peeling shed's "peeling completed" belongs to the peeling brief. */
const OTHER_STAGE = /\b(?:packing|packaging|cartoning|peeling|frying|slicing|cleaning|loading|dispatch|unloading)\b/i

/**
 * QC's post that a product is done, or null. In 2026 it reads "P3 Let's Try 54g completed" / "P2 - MOM PP 80g
 * completed" (895 posts, one per packing machine and product); on 2026-12-04 "Let's Try production completed".
 */
export function readCompletion(raw: string | null | undefined): Completion | null {
  const text = clean(raw ?? '').replace(/\s+/g, ' ').trim()
  if (!text || text.length > 80 || !/\bcompleted?\b/i.test(text) || HEADER.test(text) || OTHER_STAGE.test(text)) return null
  const machine = /^p\s?[1-4]\b/i.test(text)
  const pack = text.match(PACK)
  if (!machine && !pack && !/\bproduction\b/i.test(text)) return null
  const name = letters(
    text
      .replace(/^p\s?[1-4]\b/i, ' ')
      .replace(new RegExp(PACK.source, 'gi'), ' ')
      .replace(/\b(?:production|completed?|is|has|been|the|now|today)\b/gi, ' '),
  )
  // "P3 completed" is one machine, not the whole line: without a product it says nothing about the run
  if (machine && !name) return null
  return { name, grams: pack ? Number(pack[1]) : null }
}

/** Whether a completion covers a pack line of the report: its brand (letters only, either way round) and size. */
export function completes(done: Completion, line: Pick<ReportLine, 'brand' | 'grams'>): boolean {
  if (!done.name) return true
  const brand = letters(line.brand ?? '')
  if (brand.length < 3) return false
  if (done.grams !== null && done.grams !== line.grams) return false
  return brand.includes(done.name) || done.name.includes(brand)
}

/** The brand's first word, letters only: "Too Yumm Salt" → "too", "Let's try" → "lets", "MoM Masala" → "mom". */
const family = (brand: string | null) => letters((brand ?? '').trim().split(/\s+/)[0] ?? '')

/**
 * Whether a completion is about this pack line of the report: by brand and size, or, when QC shortens the flavour
 * ("Too Yumm CS 75g" for "Too Yumm Salt 75g", "Brahmins (wipro) 50g" for "Brahmins Salted 50g"), the only line of
 * that brand and size. Two candidates ("MoM PP 55g" with MoM Masala and MoM OS 55g on the line) match neither.
 */
export function completesLine(done: Completion, line: Pick<ReportLine, 'brand' | 'grams'>, lines: Array<Pick<ReportLine, 'brand' | 'grams'>>): boolean {
  if (completes(done, line)) return true
  if (done.grams === null || line.grams !== done.grams) return false
  const head = family(line.brand)
  if (head.length < 3 || !done.name.startsWith(head)) return false
  return lines.filter((other) => other.grams === done.grams && family(other.brand) === head).length === 1
}

/** Every pack line of the report is a product QC has posted as completed (a report with no lines is not). */
export function allCompleted(lines: Array<Pick<ReportLine, 'brand' | 'grams'>>, completed: Completion[]): boolean {
  return lines.length > 0 && lines.every((line) => completed.some((done) => completesLine(done, line, lines)))
}

const STARTED = /\bproduction\s+(?:is\s+|has\s+)?started\b/i
const NOT_START = /\b(?:re-?started|resumed)\b|\b(?:p\s?[1-4]|packing|packaging)\b/i

/** QC's "Production started" (not "Restarted", not a packing machine): the run's hourly reports are due from here. */
export function isProductionStart(raw: string | null | undefined): boolean {
  const text = clean(raw ?? '').replace(/\s+/g, ' ').trim()
  return STARTED.test(text) && !NOT_START.test(text) && !HEADER.test(text)
}
