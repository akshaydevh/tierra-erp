import Link from 'next/link'
import { AutoRefresh } from '@/components/auto-refresh'
import { DataTable, type Column } from '@/components/data-table'
import { DayPicker } from '@/components/day-picker'
import { Kpi, KpiStrip } from '@/components/kpi'
import { SectionHead } from '@/components/section-head'
import { api } from '@/lib/api'
import { addDays, day, dayTime, isIsoDay, num, time } from '@/lib/format'
import { first, hrefFor, type SearchParams } from '@/lib/query'
import type { Me, PeelingCategoriesResponse, PeelingCategoryDay, PeelingKg, PeelingPerson, PeelingResponse } from '@/lib/types'
import { CategoryPanel } from './category-panel'

const PATH = '/peeling'
/** The reader checks in every 2 minutes, or every 10 while the weighing PC is off; quiet for longer than this means it has stopped. */
const STALE_MINUTES = 20

type Product = PeelingResponse['products'][number]
type Hour = PeelingResponse['hours'][number]

const kg = (value: number) => `${num(value, 1)} kg`

/**
 * Wastage by net weight, as the WhatsApp peeling brief gives it: a part as a share of everything weighed in, infeed (the
 * peeled fruit) + peel waste + stem + unmatured.
 */
function netPct(row: PeelingKg, partKg: number): string {
  const total = row.infeedKg + row.wasteKg + row.stemKg + row.unmaturedKg
  return total > 0 ? `${num((partKg / total) * 100, 1)}%` : '—'
}

/** Peel waste by net weight; a dash for a row that peeled nothing (a stem or unmatured bin). */
function wastePct(row: PeelingKg): string {
  return row.infeedKg + row.wasteKg > 0 ? netPct(row, row.wasteKg) : '—'
}

const NET_WEIGHT_NOTE = 'Waste % is peel waste ÷ (infeed + peel waste + stem + unmatured), by net weight as in the peeling brief.'

const KIND_LABEL: Record<Product['kind'], string> = {
  infeed: 'Infeed',
  waste: 'Peel waste',
  stem: 'Stem',
  unmatured: 'Unmatured',
  other: 'Other (ripened and the rest)',
}

/**
 * Stem and unmatured get a column each; other (ripened and anything else) only on a day that has some. No weighment
 * counts: the page is about weight.
 */
function kgColumns<T extends PeelingKg>(showOther: boolean): Column<T>[] {
  return [
    { key: 'stemKg', label: 'Stem', num: true, render: (row) => kg(row.stemKg) },
    { key: 'unmaturedKg', label: 'Unmatured', num: true, render: (row) => kg(row.unmaturedKg) },
    ...(showOther ? [{ key: 'otherKg', label: 'Other', num: true, render: (row: T) => kg(row.otherKg) }] : []),
  ]
}

/** Who may make and change categories; everyone sees them. */
const CATEGORY_EDITORS = ['admin', 'manager']

function categoryColumns(showOther: boolean): Column<PeelingCategoryDay>[] {
  return [
    { key: 'name', label: 'Category', render: (row) => (row.id ? <b>{row.name}</b> : row.name), tone: (row) => (row.id ? undefined : 'muted') },
    { key: 'peelers', label: 'Peelers', num: true, render: (row) => num(row.peelers), sub: (row) => (row.people > row.peelers ? `${num(row.people)} at the scale in all` : undefined) },
    { key: 'infeedKg', label: 'Infeed', num: true, render: (row) => kg(row.infeedKg) },
    { key: 'each', label: 'Infeed per peeler', num: true, render: (row) => (row.peelers > 0 ? kg(row.infeedKg / row.peelers) : '—') },
    { key: 'wasteKg', label: 'Peel waste', num: true, render: (row) => kg(row.wasteKg) },
    { key: 'pct', label: 'Waste %', num: true, render: (row) => wastePct(row) },
    ...kgColumns<PeelingCategoryDay>(showOther),
  ]
}

function peopleColumns(categoryName: Map<string, string>, showOther: boolean): Column<PeelingPerson>[] {
  const category: Column<PeelingPerson>[] =
    categoryName.size > 0
      ? [{ key: 'categoryId', label: 'Category', render: (row) => (row.categoryId ? (categoryName.get(row.categoryId) ?? '—') : '—'), tone: (row) => (row.categoryId ? undefined : 'muted') }]
      : []
  return [
  { key: 'name', label: 'Person', render: (row) => <b>{row.name}</b>, sub: (row) => (row.cardNo ? `Card ${row.cardNo}` : undefined) },
  ...category,
  { key: 'infeedKg', label: 'Infeed', num: true, render: (row) => kg(row.infeedKg) },
  { key: 'wasteKg', label: 'Peel waste', num: true, render: (row) => kg(row.wasteKg) },
  { key: 'pct', label: 'Waste %', num: true, render: (row) => wastePct(row) },
  ...kgColumns<PeelingPerson>(showOther),
  { key: 'firstAt', label: 'First', num: true, render: (row) => time(row.firstAt) },
  { key: 'lastAt', label: 'Last', num: true, render: (row) => time(row.lastAt) },
  ]
}

const productColumns: Column<Product>[] = [
  { key: 'product', label: 'Product', render: (row) => <b>{row.product}</b>, sub: (row) => KIND_LABEL[row.kind] },
  { key: 'kg', label: 'Weight', num: true, render: (row) => kg(row.kg) },
]

const two = (hour: number) => String(hour).padStart(2, '0')

function hourColumns(showOther: boolean): Column<Hour>[] {
  return [
    { key: 'hour', label: 'Hour', nowrap: true, render: (row) => `${two(row.hour)}:00 to ${two((row.hour + 1) % 24)}:00` },
    { key: 'infeedKg', label: 'Infeed', num: true, render: (row) => kg(row.infeedKg) },
    { key: 'wasteKg', label: 'Peel waste', num: true, render: (row) => kg(row.wasteKg) },
    ...kgColumns<Hour>(showOther),
  ]
}

/** One line on whether the figures are current: weighing PC on or off, or the reader gone quiet. */
function ReaderLine({ data }: { data: PeelingResponse }) {
  const { reader } = data
  if (!reader) {
    return (
      <div className="asof missing">
        <span className="dot" aria-hidden="true" />
        <span className="asoftext">
          <b>The peeling reader has not reported yet</b>
        </span>
      </div>
    )
  }
  const seen = reader.lastSeenAt ? new Date(reader.lastSeenAt).getTime() : 0
  const stale = Date.now() - seen > STALE_MINUTES * 60_000
  const off = reader.pcState === 'off'
  return (
    <div className={stale || off || reader.lastError ? 'asof missing' : 'asof'}>
      <span className="dot" aria-hidden="true" />
      <span className="asoftext">
        {stale ? (
          <>
            <b>The peeling reader has gone quiet</b>
            <span className="asofsub"> · last heard from {dayTime(reader.lastSeenAt)}; figures may be behind</span>
          </>
        ) : off ? (
          <>
            <b>Weighing PC off</b> since {dayTime(reader.pcSince)}
          </>
        ) : (
          <>
            <b>Weighing PC on</b>
            <span className="asofsub"> · reader checked in {time(reader.lastSeenAt)}, sends every 2 minutes</span>
          </>
        )}
        {reader.lastError ? <span className="asofsub"> · {reader.lastError}</span> : null}
        {!reader.historyDone ? <span className="asofsub"> · past weighments are still loading, so older days may be incomplete</span> : null}
      </span>
    </div>
  )
}

export default async function PeelingPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams
  const asked = first(params.date)
  const date = isIsoDay(asked) ? asked : undefined
  const [data, { user }, categories] = await Promise.all([
    api<PeelingResponse>(hrefFor('/api/peeling', { date })),
    api<{ user: Me }>('/api/auth/me'),
    api<PeelingCategoriesResponse>('/api/peeling/categories'),
  ])
  const canEdit = CATEGORY_EDITORS.includes(user.role)
  const categoryName = new Map(categories.categories.map((category) => [category.id, category.name]))

  if (!data.date || !data.lastDay) {
    return (
      <>
        <ReaderLine data={data} />
        <div className="card empty">
          <h3>No weighments yet</h3>
          <p>This page fills in once the reader at the plant has sent its first weighments from the peeling scale.</p>
        </div>
      </>
    )
  }

  const shown = data.date
  const latest = shown === data.lastDay
  const before = addDays(shown, -1)
  const after = addDays(shown, 1)
  // ripened and the rest: a column in the tables on a day that has some, no card of its own
  const showOther = data.otherKg > 0
  const weighedIn = data.infeedKg + data.wasteKg + data.stemKg + data.unmaturedKg > 0

  return (
    <>
      {latest ? <AutoRefresh seconds={60} /> : null}
      <ReaderLine data={data} />
      <div className="toolbar">
        <DayPicker path={PATH} query={{}} value={shown} min={data.firstDay ?? undefined} max={data.lastDay} label="Peeling on" />
        <nav className="actions" aria-label="Nearby days">
          <Link className="btn-sec" href={hrefFor(PATH, { date: before })}>
            Previous day
          </Link>
          {after <= data.lastDay ? (
            <Link className="btn-sec" href={hrefFor(PATH, { date: after })}>
              Next day
            </Link>
          ) : null}
          {!latest ? (
            <Link className="btn-sec" href={PATH}>
              Latest day
            </Link>
          ) : null}
        </nav>
      </div>
      <KpiStrip label={`Peeling on ${day(shown)}`}>
        <Kpi
          chip="IN"
          tone="leaf"
          label="Infeed"
          value={kg(data.infeedKg)}
          stamp={data.lastWeighedAt ? `Peeled fruit · last weighed ${time(data.lastWeighedAt)}` : 'Peeled fruit'}
        />
        <Kpi
          chip="PW"
          tone="amber"
          label="Peel waste"
          value={kg(data.wasteKg)}
          stamp={weighedIn ? `${netPct(data, data.wasteKg)} by net weight` : 'Nothing weighed yet'}
        />
        <Kpi
          chip="ST"
          label="Stem"
          value={kg(data.stemKg)}
          stamp={weighedIn ? `${netPct(data, data.stemKg)} by net weight` : 'Stem bins'}
        />
        <Kpi
          chip="UM"
          label="Unmatured"
          value={kg(data.unmaturedKg)}
          stamp={weighedIn ? `${netPct(data, data.unmaturedKg)} by net weight` : 'Immature fruit set aside'}
        />
      </KpiStrip>
      {data.categories.length > 0 || canEdit ? (
        <section className="sec" aria-labelledby="peeling-categories">
          <SectionHead
            id="peeling-categories"
            title={`By category on ${day(shown)}`}
            sub={`Infeed per peeler is the category's infeed divided by its people who were given fruit that day. ${NET_WEIGHT_NOTE}`}
          />
          {data.categories.length > 0 ? (
            <DataTable
              caption={`Weight per category on ${day(shown)}`}
              columns={categoryColumns(showOther)}
              rows={data.categories}
              rowKey={(row) => row.id ?? 'none'}
            />
          ) : (
            <div className="card empty">
              <p>No categories yet. Make one, for example Male and Female, and choose who is in it.</p>
            </div>
          )}
          {canEdit ? <CategoryPanel initial={categories} /> : null}
        </section>
      ) : null}
      <section className="sec" aria-labelledby="peeling-people">
        <SectionHead
          id="peeling-people"
          title={`By person on ${day(shown)}`}
          sub={`Each person is the card tapped at the scale. Bins such as stem and unmatured are entered at the scale like a person, so they appear here too. ${NET_WEIGHT_NOTE}`}
        />
        <DataTable
          caption={`Weight per person on ${day(shown)}`}
          columns={peopleColumns(categoryName, showOther)}
          rows={data.people}
          rowKey={(row) => row.name}
          empty={<p>No weighments on {day(shown)}. Try another day.</p>}
          total={{
            infeedKg: kg(data.infeedKg),
            wasteKg: kg(data.wasteKg),
            pct: wastePct(data),
            stemKg: kg(data.stemKg),
            unmaturedKg: kg(data.unmaturedKg),
            ...(showOther ? { otherKg: kg(data.otherKg) } : {}),
          }}
        />
      </section>
      {data.products.length > 0 ? (
        <section className="sec" aria-labelledby="peeling-products">
          <SectionHead id="peeling-products" title="By product" sub="Weight per product as the weighing software names it, with the kind it counts as." />
          <DataTable caption={`Weight per product on ${day(shown)}`} columns={productColumns} rows={data.products} rowKey={(row) => `${row.product}:${row.kind}`} />
        </section>
      ) : null}
      {data.hours.length > 0 ? (
        <section className="sec" aria-labelledby="peeling-hours">
          <SectionHead id="peeling-hours" title="Hour by hour" sub="India time. Hours with no weighments are left out." />
          <DataTable caption={`Weight per hour on ${day(shown)}`} columns={hourColumns(showOther)} rows={data.hours} rowKey={(row) => row.hour} />
        </section>
      ) : null}
    </>
  )
}
