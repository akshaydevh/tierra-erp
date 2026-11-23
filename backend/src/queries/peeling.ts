import { day, isIsoDay, num, text, timestamp, type SapSql } from '../sap/db'

// Weighments from the peeling-area scale (table peeling_weighments, filled by the factory reader).
// The weighing software leaves net and tare at 0 and records the weight as gross, so a row's weight is
// net when it has one, else gross less tare. The peeler is the software's "Employee" field, which it
// stores as Entry_Supplier_Name; waste bins (stem, immature) are entered there too, as pseudo-employees.

const KG = `case when coalesce(net_kg, 0) > 0 then net_kg else coalesce(gross_kg, 0) - coalesce(tare_kg, 0) end`
// raw is a JSON object; a row stored as JSON text (an early batch could be) is read through as an object too.
const RAW = `(case when jsonb_typeof(raw) = 'string' then (raw #>> '{}')::jsonb else raw end)`
const PERSON = `coalesce(nullif(${RAW}->>'Entry_Supplier_Name', ''), nullif(card_no, ''), 'Unknown')`
/** infeed (fruit given out), waste (peel weighed back), or other (stem, ripened, immature...). */
const KIND = `case
  when lower(product) like 'infeed%' then 'infeed'
  when replace(lower(product), ' ', '') like 'peelwaste%' then 'waste'
  else 'other' end`

export type PeelingProduct = { product: string; kind: 'infeed' | 'waste' | 'other'; count: number; kg: number }
export type PeelingPerson = {
  name: string
  cardNo: string | null
  count: number
  infeedKg: number
  wasteKg: number
  otherKg: number
  firstAt: string | null
  lastAt: string | null
}
export type PeelingHour = { hour: number; count: number; infeedKg: number; wasteKg: number; otherKg: number }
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
  infeedKg: number
  wasteKg: number
  otherKg: number
  lastWeighedAt: string | null
  products: PeelingProduct[]
  people: PeelingPerson[]
  hours: PeelingHour[]
  reader: PeelingReader | null
}

const round = (value: unknown): number => Math.round(num(value) * 1000) / 1000

/** One day at the peeling scale, in India time. Without a date: the latest day that has weighments. */
export async function peelingDay(sql: SapSql, asked: string | null | undefined): Promise<PeelingDay> {
  const [range] = await sql`
    select min(weighed_at)::date as first_day, max(weighed_at)::date as last_day from peeling_weighments`
  const firstDay = day(range?.first_day)
  const lastDay = day(range?.last_day)
  const [status] = await sql`
    select pc_state, pc_since, last_seen_at, history_done, last_error from peeling_readers
    order by last_seen_at desc limit 1`
  const reader: PeelingReader | null = status
    ? {
        pcState: status.pc_state === 'off' ? 'off' : 'on',
        pcSince: timestamp(status.pc_since),
        lastSeenAt: timestamp(status.last_seen_at),
        historyDone: Boolean(status.history_done),
        lastError: text(status.last_error),
      }
    : null
  const date = isIsoDay(asked) ? asked : lastDay
  const empty: PeelingDay = {
    date, firstDay, lastDay, count: 0, infeedKg: 0, wasteKg: 0, otherKg: 0, lastWeighedAt: null,
    products: [], people: [], hours: [], reader,
  }
  if (!date) return empty

  const inDay = sql`weighed_at >= ${date}::date and weighed_at < ${date}::date + 1`
  const kg = sql.unsafe(KG)
  const kind = sql.unsafe(KIND)
  const person = sql.unsafe(PERSON)
  const sums = sql`
    count(*) as count,
    coalesce(sum(${kg}) filter (where ${kind} = 'infeed'), 0) as infeed_kg,
    coalesce(sum(${kg}) filter (where ${kind} = 'waste'), 0) as waste_kg,
    coalesce(sum(${kg}) filter (where ${kind} = 'other'), 0) as other_kg`

  const [products, people, hours] = await Promise.all([
    sql`
      select coalesce(nullif(product, ''), 'Not set') as product, ${kind} as kind, count(*) as count,
        coalesce(sum(${kg}), 0) as kg
      from peeling_weighments where ${inDay}
      group by 1, 2 order by 4 desc`,
    sql`
      select ${person} as name, max(card_no) as card_no, ${sums},
        min(weighed_at) as first_at, max(weighed_at) as last_at
      from peeling_weighments where ${inDay}
      group by 1 order by infeed_kg desc, 1`,
    sql`
      select extract(hour from weighed_at)::int as hour, ${sums}
      from peeling_weighments where ${inDay}
      group by 1 order by 1`,
  ])
  const [last] = await sql`select max(weighed_at) as at from peeling_weighments where ${inDay}`

  const productRows: PeelingProduct[] = products.map((row) => ({
    product: String(row.product),
    kind: row.kind === 'infeed' || row.kind === 'waste' ? row.kind : 'other',
    count: num(row.count),
    kg: round(row.kg),
  }))
  const of = (wanted: PeelingProduct['kind']) =>
    round(productRows.filter((row) => row.kind === wanted).reduce((sum, row) => sum + row.kg, 0))
  return {
    ...empty,
    count: productRows.reduce((sum, row) => sum + row.count, 0),
    infeedKg: of('infeed'),
    wasteKg: of('waste'),
    otherKg: of('other'),
    lastWeighedAt: timestamp(last?.at),
    products: productRows,
    people: people.map((row) => ({
      name: String(row.name),
      cardNo: text(row.card_no),
      count: num(row.count),
      infeedKg: round(row.infeed_kg),
      wasteKg: round(row.waste_kg),
      otherKg: round(row.other_kg),
      firstAt: timestamp(row.first_at),
      lastAt: timestamp(row.last_at),
    })),
    hours: hours.map((row) => ({
      hour: num(row.hour),
      count: num(row.count),
      infeedKg: round(row.infeed_kg),
      wasteKg: round(row.waste_kg),
      otherKg: round(row.other_kg),
    })),
  }
}
