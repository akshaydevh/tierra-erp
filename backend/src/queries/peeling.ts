import { day, isIsoDay, num, text, timestamp, type SapSql } from '../sap/db'

// Weighments from the peeling-area scale (table peeling_weighments, filled by the factory reader).
// The weighing software leaves net and tare at 0 and records the weight as gross, so a row's weight is
// net when it has one, else gross less tare. The peeler is the software's "Employee" field, which it
// stores as Entry_Supplier_Name. Stem and unmatured are weighed into bins that the shed enters there as if they were
// employees ("Stem", "Unmetured"), so they are told apart by that bin name (or, should the product ever say so, by it).

const KG = `case when coalesce(net_kg, 0) > 0 then net_kg else coalesce(gross_kg, 0) - coalesce(tare_kg, 0) end`
// raw is a JSON object; a row stored as JSON text (an early batch could be) is read through as an object too.
const RAW = `(case when jsonb_typeof(raw) = 'string' then (raw #>> '{}')::jsonb else raw end)`
export const PEELING_PERSON = `coalesce(nullif(${RAW}->>'Entry_Supplier_Name', ''), nullif(card_no, ''), 'Unknown')`
const INFEED = `lower(coalesce(product, '')) like 'infeed%'`
/** "Stem", "STEM BIN". */
const STEM = `'\\mstems?\\M'`
/** "Unmatured", "Unmetured", "Un matured", "Immature": the spellings the shed uses. */
const UNMATURED = `'(\\mun\\s*-?\\s*m[ae]t[ue]?u?r|\\mimmatur)'`
/**
 * infeed (fruit given out), waste (peel weighed back), stem, unmatured, or other (ripened and anything else). A
 * product names the kind; a bin entered as a person (a "Stem" employee) counts by its name unless it is infeed.
 */
const KIND = `case
  when coalesce(product, '') ~* ${STEM} or (not ${INFEED} and ${PEELING_PERSON} ~* ${STEM}) then 'stem'
  when coalesce(product, '') ~* ${UNMATURED} or (not ${INFEED} and ${PEELING_PERSON} ~* ${UNMATURED}) then 'unmatured'
  when ${INFEED} then 'infeed'
  when replace(lower(coalesce(product, '')), ' ', '') like 'peelwast%' then 'waste'
  else 'other' end`

export type PeelingKind = 'infeed' | 'waste' | 'stem' | 'unmatured' | 'other'
const KINDS: readonly PeelingKind[] = ['infeed', 'waste', 'stem', 'unmatured', 'other']
export type PeelingProduct = { product: string; kind: PeelingKind; count: number; kg: number }
/** Weight by kind; other is ripened and anything else that is not infeed, peel waste, stem or unmatured. */
export type PeelingKg = { infeedKg: number; wasteKg: number; stemKg: number; unmaturedKg: number; otherKg: number }
export type PeelingPerson = {
  name: string
  cardNo: string | null
  count: number
  firstAt: string | null
  lastAt: string | null
  /** The category this person is in, if any. */
  categoryId: string | null
} & PeelingKg
/** One category's day. id null: everyone not in a category. */
export type PeelingCategoryDay = {
  id: string | null
  name: string
  /** People in it who were weighed on the day. */
  people: number
  /** Of those, the ones given fruit to peel. Waste bins and helpers who only weigh waste are not peelers. */
  peelers: number
  count: number
} & PeelingKg
export type PeelingHour = { hour: number; count: number } & PeelingKg
export type PeelingReader = {
  pcState: 'on' | 'off'
  pcSince: string | null
  lastSeenAt: string | null
  historyDone: boolean
  lastError: string | null
}
export type PeelingDay = {
  /** The day shown; null when no weighment has arrived yet. */
  date: string | null
  firstDay: string | null
  lastDay: string | null
  count: number
  lastWeighedAt: string | null
  products: PeelingProduct[]
  people: PeelingPerson[]
  /** Empty until someone makes a category. */
  categories: PeelingCategoryDay[]
  hours: PeelingHour[]
  reader: PeelingReader | null
} & PeelingKg

const NO_KG: PeelingKg = { infeedKg: 0, wasteKg: 0, stemKg: 0, unmaturedKg: 0, otherKg: 0 }

const round = (value: unknown): number => Math.round(num(value) * 1000) / 1000

/** The kg columns a query's sums give (infeed_kg, waste_kg ...). */
function kgOf(row: Record<string, unknown>): PeelingKg {
  return {
    infeedKg: round(row.infeed_kg),
    wasteKg: round(row.waste_kg),
    stemKg: round(row.stem_kg),
    unmaturedKg: round(row.unmatured_kg),
    otherKg: round(row.other_kg),
  }
}

/** The latest weighment at the peeling scale, or null before the first. */
export async function lastWeighedAt(sql: SapSql): Promise<string | null> {
  const [row] = await sql`select max(weighed_at) as at from peeling_weighments`
  return timestamp(row?.at)
}

/** What the factory reader last said about itself: the weighing PC on or off and since when. Null before it first reports. */
export async function peelingReader(sql: SapSql): Promise<PeelingReader | null> {
  const [status] = await sql`
    select pc_state, pc_since, last_seen_at, history_done, last_error from peeling_readers
    order by last_seen_at desc limit 1`
  return status
    ? {
        pcState: status.pc_state === 'off' ? 'off' : 'on',
        pcSince: timestamp(status.pc_since),
        lastSeenAt: timestamp(status.last_seen_at),
        historyDone: Boolean(status.history_done),
        lastError: text(status.last_error),
      }
    : null
}

/** One day at the peeling scale, in India time. Without a date: the latest day that has weighments. */
export async function peelingDay(sql: SapSql, asked: string | null | undefined): Promise<PeelingDay> {
  const [range] = await sql`
    select min(weighed_at)::date as first_day, max(weighed_at)::date as last_day from peeling_weighments`
  const firstDay = day(range?.first_day)
  const lastDay = day(range?.last_day)
  const reader = await peelingReader(sql)
  const date = isIsoDay(asked) ? asked : lastDay
  const empty: PeelingDay = {
    date, firstDay, lastDay, count: 0, ...NO_KG, lastWeighedAt: null,
    products: [], people: [], categories: [], hours: [], reader,
  }
  if (!date) return empty

  const inDay = sql`weighed_at >= ${date}::date and weighed_at < ${date}::date + 1`
  const kg = sql.unsafe(KG)
  const kind = sql.unsafe(KIND)
  const person = sql.unsafe(PEELING_PERSON)
  const sums = sql`
    count(*) as count,
    coalesce(sum(${kg}) filter (where ${kind} = 'infeed'), 0) as infeed_kg,
    coalesce(sum(${kg}) filter (where ${kind} = 'waste'), 0) as waste_kg,
    coalesce(sum(${kg}) filter (where ${kind} = 'stem'), 0) as stem_kg,
    coalesce(sum(${kg}) filter (where ${kind} = 'unmatured'), 0) as unmatured_kg,
    coalesce(sum(${kg}) filter (where ${kind} = 'other'), 0) as other_kg`

  const [products, people, hours] = await Promise.all([
    sql`
      select coalesce(nullif(product, ''), 'Not set') as product, ${kind} as kind, count(*) as count,
        coalesce(sum(${kg}), 0) as kg
      from peeling_weighments where ${inDay}
      group by 1, 2 order by 4 desc`,
    sql`
      select d.*, pc.category_id from (
        select ${person} as name, max(card_no) as card_no, ${sums},
          min(weighed_at) as first_at, max(weighed_at) as last_at
        from peeling_weighments where ${inDay}
        group by 1
      ) d
      left join peeling_person_categories pc on pc.person = d.name
      order by d.infeed_kg desc, d.name`,
    sql`
      select extract(hour from weighed_at)::int as hour, ${sums}
      from peeling_weighments where ${inDay}
      group by 1 order by 1`,
  ])
  const [last] = await sql`select max(weighed_at) as at from peeling_weighments where ${inDay}`
  const named = await sql`select id, name from peeling_categories order by created_at, name`

  const productRows: PeelingProduct[] = products.map((row) => ({
    product: String(row.product),
    kind: KINDS.includes(row.kind as PeelingKind) ? (row.kind as PeelingKind) : 'other',
    count: num(row.count),
    kg: round(row.kg),
  }))
  const of = (wanted: PeelingProduct['kind']) =>
    round(productRows.filter((row) => row.kind === wanted).reduce((sum, row) => sum + row.kg, 0))
  const peopleRows: PeelingPerson[] = people.map((row) => ({
    name: String(row.name),
    cardNo: text(row.card_no),
    count: num(row.count),
    ...kgOf(row),
    firstAt: timestamp(row.first_at),
    lastAt: timestamp(row.last_at),
    categoryId: text(row.category_id),
  }))
  const categoryDay = (id: string | null, name: string): PeelingCategoryDay => {
    const members = peopleRows.filter((row) => row.categoryId === id)
    const sum = (pick: (row: PeelingPerson) => number) => round(members.reduce((total, row) => total + pick(row), 0))
    return {
      id, name, people: members.length, peelers: members.filter((row) => row.infeedKg > 0).length,
      count: members.reduce((total, row) => total + row.count, 0),
      infeedKg: sum((row) => row.infeedKg), wasteKg: sum((row) => row.wasteKg), stemKg: sum((row) => row.stemKg),
      unmaturedKg: sum((row) => row.unmaturedKg), otherKg: sum((row) => row.otherKg),
    }
  }
  const categories = named.length
    ? [...named.map((row) => categoryDay(String(row.id), String(row.name))), categoryDay(null, 'Not in a category')]
    : []
  return {
    ...empty,
    categories,
    count: productRows.reduce((sum, row) => sum + row.count, 0),
    infeedKg: of('infeed'),
    wasteKg: of('waste'),
    stemKg: of('stem'),
    unmaturedKg: of('unmatured'),
    otherKg: of('other'),
    lastWeighedAt: timestamp(last?.at),
    products: productRows,
    people: peopleRows,
    hours: hours.map((row) => ({
      hour: num(row.hour),
      count: num(row.count),
      ...kgOf(row),
    })),
  }
}
