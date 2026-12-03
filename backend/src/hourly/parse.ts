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
/** "Bulk bag -10 bags =100kg", "Bulk bags - 3 bags ( approx 12 kg )", "Base Bulk bags = 38 = 456 kg". */
const BULK = /bulk\s*bags?\s*[-–:=]?\s*([\d,]+)/i
const BULK_KG = /=\s*([\d,]+(?:\.\d+)?)\s*kg\b/i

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
  const lines: ReportLine[] = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const totalMatch = line.match(TOTAL)
    if (totalMatch) {
      total = num(totalMatch[1])
      continue
    }
    const bulk = line.match(BULK)
    if (bulk) {
      // a bulk-bag line per brand: they add up
      bulkBags = (bulkBags ?? 0) + num(bulk[1])
      const kg = line.slice((bulk.index ?? 0) + bulk[0].length).match(BULK_KG)
      if (kg) bulkKg = (bulkKg ?? 0) + num(kg[1])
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
    totalKg: total ?? Math.round(added * 1000) / 1000,
    totalFromLines: total === null,
  }
}

/** One key per pack: brand, size and variant, case and spacing ignored. */
export function lineKey(line: Pick<ReportLine, 'brand' | 'grams' | 'variant'>): string {
  const norm = (value: string | null) => (value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  return `${norm(line.brand)}|${line.grams}|${norm(line.variant)}`
}

/** "Tata Fabsta 170g", "Too Yumm Korean 75g Export". */
export function lineLabel(line: Pick<ReportLine, 'brand' | 'grams' | 'variant'>): string {
  return [line.brand, `${line.grams}g`, line.variant].filter(Boolean).join(' ')
}

const STARTED = /\bproduction\s+(?:is\s+|has\s+)?started\b/i
const NOT_START = /\b(?:re-?started|resumed)\b|\b(?:p\s?[1-4]|packing|packaging)\b/i

/** QC's "Production started" (not "Restarted", not a packing machine): the run's hourly reports are due from here. */
export function isProductionStart(raw: string | null | undefined): boolean {
  const text = clean(raw ?? '').replace(/\s+/g, ' ').trim()
  return STARTED.test(text) && !NOT_START.test(text) && !HEADER.test(text)
}
