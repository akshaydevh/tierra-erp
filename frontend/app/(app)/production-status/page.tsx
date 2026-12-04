import Link from 'next/link'
import { AutoRefresh } from '@/components/auto-refresh'
import { DataTable, type Column } from '@/components/data-table'
import { DayPicker } from '@/components/day-picker'
import { Kpi, KpiStrip } from '@/components/kpi'
import { SectionHead } from '@/components/section-head'
import { StatusPill } from '@/components/status-pill'
import { api } from '@/lib/api'
import { addDays, day, dayShort, isIsoDay, istDay, num, time } from '@/lib/format'
import { first, hrefFor, type SearchParams } from '@/lib/query'
import type { HourlyReport, IncidentKind, LineNow, ProductionStatusResponse, ProductionStop, StopReasonCategory } from '@/lib/types'

// The production line as QC posts it in WhatsApp: the production incidents in the QC group ("Production stopped",
// "P2 stopped", "Airleak observed in P2", "Clusters are getting" … — Production incidents) and the hourly "Production
// report" in the production group (Hourly production reports). Both are turned on per group in Settings → WhatsApp
// groups. A production day runs from 07:00 to 07:00 the next morning, India time, so a run past
// midnight stays on the day it started.

const PATH = '/production-status'

const kg = (value: number | null) => (value === null ? '—' : `${num(value, 1)} kg`)

/** "25 min", "1 h 35 min". */
function duration(minutes: number | null): string {
  if (minutes === null) return '—'
  const whole = Math.round(minutes)
  if (whole < 1) return 'under 1 min'
  if (whole < 60) return `${whole} min`
  const rest = whole % 60
  return rest ? `${Math.floor(whole / 60)} h ${rest} min` : `${Math.floor(whole / 60)} h`
}

const minutesSince = (iso: string) => (Date.now() - new Date(iso).getTime()) / 60_000

/** "17:18"; a time on another calendar day than `on` gets its date: "00:45, 5 Dec". */
function clock(iso: string | null, on: string | null): string {
  if (!iso) return '—'
  const posted = istDay(iso)
  return posted && posted !== on ? `${time(iso)}, ${dayShort(posted)}` : time(iso)
}

/** For the line now: the date only when it was not today. */
const clockNow = (iso: string | null) => clock(iso, istDay(new Date().toISOString()))

const REASON_LABEL: Record<StopReasonCategory | 'not_given', string> = {
  power: 'Power',
  slicer: 'Slicer',
  gas_burner: 'Gas or burner',
  machine_fault: 'Machine fault',
  manpower: 'Manpower',
  material: 'Material',
  planned: 'Planned (changeover, bulk bags, cleaning)',
  other: 'Other',
  not_given: 'No specific reason yet',
}

const KIND_LABEL: Record<IncidentKind, string> = {
  production_stop: 'Production stopped',
  machine_stop: 'Packing stopped',
  late_start: 'Late start',
  metal: 'Metal detected',
  air_leak: 'Air leak',
  weight: 'Weight off',
  sealing: 'Sealing or wrinkles',
  print: 'Print problem',
  machine_fault: 'Machine fault',
  clusters: 'Clusters',
  ripened_chips: 'Ripened chips',
  oily_chips: 'Oily chips',
  overcooked_chips: 'Overcooked chips',
  undercooked_chips: 'Undercooked chips',
  pouches_dumped: 'Pouches dumped',
  chips_held: 'Chips held in bulk bags',
}

const isStop = (row: ProductionStop) => row.kind === 'production_stop' || row.kind === 'machine_stop'

/** "Production stopped", "P1 and P2 stopped", "Air leak · P2". */
function what(row: ProductionStop): string {
  const machine = row.machine?.replace(/\+/g, ' and ')
  if (row.kind === 'machine_stop') return machine ? `${machine} stopped` : KIND_LABEL.machine_stop
  return machine ? `${KIND_LABEL[row.kind]} · ${machine}` : KIND_LABEL[row.kind]
}

/** Whether the incident is logged, or what it still needs. */
function LogPill({ stop }: { stop: ProductionStop }) {
  if (stop.powerFailure && stop.loggedAt) return <StatusPill status="power" label="Power failure" tone="grey" />
  if (stop.status === 'open') return <StatusPill status="stopped" label="Still stopped" tone="coral" />
  if (stop.status === 'superseded' || stop.status === 'stale') return <StatusPill status="no_restart" label="No restart posted" tone="grey" />
  if (stop.status === 'completed') return <StatusPill status="completed" label="Production completed" tone="grey" />
  if (stop.loggedAt) return <StatusPill status="logged" label="Logged" tone="ok" />
  const needs = stop.missing.map((field) => (field === 'reason' ? 'reason' : 'fix')).join(' and ')
  return <StatusPill status="needs" label={needs ? `Needs ${needs}` : 'Being checked'} tone="amber" />
}

const stopColumns = (shown: string): Column<ProductionStop>[] => [
  { key: 'stoppedAt', label: 'Posted', nowrap: true, render: (row) => clock(row.stoppedAt, shown), sub: (row) => row.stoppedBy ?? undefined },
  { key: 'kind', label: 'What', render: (row) => what(row), sub: (row) => (isStop(row) ? undefined : row.text) },
  {
    key: 'restartedAt',
    label: 'Restarted',
    nowrap: true,
    render: (row) => (isStop(row) ? clock(row.restartedAt, shown) : '—'),
    sub: (row) => (row.restartedAt ? (row.restartedBy ?? undefined) : undefined),
  },
  {
    key: 'minutes',
    label: 'Time stopped',
    num: true,
    render: (row) => (!isStop(row) ? '—' : row.status === 'open' ? `${duration(row.minutes)} so far` : duration(row.minutes)),
    // a night stop restarted the next morning counts only up to the day's end
    sub: (row) => (row.minutesInAll !== null ? `up to 07:00 · ${duration(row.minutesInAll)} in all` : undefined),
    tone: (row) => (row.status === 'open' ? 'warn' : undefined),
  },
  {
    key: 'cause',
    label: 'Reason',
    render: (row) => row.cause ?? 'Not given',
    sub: (row) =>
      row.cause && row.causeClear === false
        ? 'Too vague: asked again'
        : row.causeCategory && row.causeClear !== false
          ? REASON_LABEL[row.causeCategory]
          : undefined,
    tone: (row) => (row.missing.includes('reason') ? 'warn' : !row.cause ? 'muted' : undefined),
  },
  {
    key: 'fix',
    label: 'Rectified or done',
    render: (row) => row.fix ?? (row.powerFailure ? '—' : row.status === 'restarted' || row.status === 'reported' ? 'Not given' : '—'),
    sub: (row) => (row.fix && row.fixClear === false ? 'Too vague: asked again' : undefined),
    tone: (row) => (row.missing.includes('fix') ? 'warn' : !row.fix ? 'muted' : undefined),
  },
  { key: 'loggedAt', label: 'Log', render: (row) => <LogPill stop={row} /> },
]

type Reason = ProductionStatusResponse['reasons'][number]

const reasonColumns: Column<Reason>[] = [
  { key: 'category', label: 'Reason', render: (row) => REASON_LABEL[row.category], tone: (row) => (row.category === 'not_given' ? 'muted' : undefined) },
  { key: 'stops', label: 'Stops', num: true, render: (row) => num(row.stops) },
  { key: 'minutes', label: 'Time stopped', num: true, render: (row) => duration(row.minutes) },
]

/** "170g × 2,060 · 70g Export × 1,200". */
function packs(report: HourlyReport): string | undefined {
  if (!report.lines.length) return undefined
  return report.lines
    .map((line) => `${line.brand ? `${line.brand} ` : ''}${num(line.grams)}g${line.variant ? ` ${line.variant}` : ''} × ${num(line.pouches)}`)
    .join(' · ')
}

const reportColumns = (shown: string): Column<HourlyReport>[] => [
  {
    key: 'postedAt',
    label: 'Report',
    nowrap: true,
    render: (row) => clock(row.postedAt, shown),
    sub: (row) => [row.by, row.closing ? 'closing report' : null].filter(Boolean).join(' · ') || undefined,
  },
  { key: 'deltaKg', label: 'Since the last report', num: true, render: (row) => kg(row.deltaKg), sub: (row) => (row.minutes ? `over ${duration(row.minutes)}` : undefined) },
  { key: 'kgPerHour', label: 'Rate', num: true, render: (row) => (row.kgPerHour === null ? '—' : `${num(row.kgPerHour)} kg/h`) },
  {
    key: 'totalKg',
    label: 'Run total',
    num: true,
    render: (row) => kg(row.totalKg),
    sub: (row) => (row.fromText ? `run from ${row.fromText}` : undefined),
  },
  { key: 'lines', label: 'Packs', render: (row) => packs(row) ?? '—', sub: (row) => (row.bulkBags ? `${num(row.bulkBags)} bulk bags` : undefined) },
]

/** One line on the line itself, today only: stopped (amber), running (green) or idle (grey). */
function LineStatus({ now }: { now: LineNow }) {
  if (now.state === 'stopped' && now.since) {
    return (
      <div className="asof missing" role="status">
        <span className="dot" aria-hidden="true" />
        <span className="asoftext">
          <b>Production stopped</b> since {clockNow(now.since)}
          <span className="asofsub"> · {duration(minutesSince(now.since))} so far</span>
          <span className="asofsub"> · {now.cause ? `reason: ${now.cause}` : 'no reason posted yet'}</span>
        </span>
      </div>
    )
  }
  if (now.state === 'running' && now.since) {
    return (
      <div className="asof" role="status">
        <span className="dot" aria-hidden="true" />
        <span className="asoftext">
          <b>Production running</b> since {clockNow(now.since)}
          <span className="asofsub">
            {now.lastReportAt ? ` · last hourly report ${clockNow(now.lastReportAt)} (${duration(minutesSince(now.lastReportAt))} ago)` : ' · no hourly report yet'}
          </span>
        </span>
      </div>
    )
  }
  return (
    <div className="asof idle" role="status">
      <span className="dot" aria-hidden="true" />
      <span className="asoftext">
        <b>No production running</b>
        <span className="asofsub">{now.endedAt ? ` · last ended ${clockNow(now.endedAt)}` : ' · nothing posted in the last 12 hours'}</span>
      </span>
    </div>
  )
}

export default async function ProductionStatusPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams
  const asked = first(params.date)
  const data = await api<ProductionStatusResponse>(hrefFor('/api/production-status', { date: isIsoDay(asked) ? asked : undefined }))
  const shown = data.date
  const isToday = shown === data.today
  const before = addDays(shown, -1)
  const after = addDays(shown, 1)
  const { output, stopped } = data
  const { machines, incidents } = data
  const needLogging = incidents.loggable - incidents.logged
  const span = `07:00 ${dayShort(shown)} to 07:00 ${dayShort(after)}`

  return (
    <>
      {isToday ? <AutoRefresh seconds={60} /> : null}
      {data.now ? <LineStatus now={data.now} /> : null}
      <div className="toolbar">
        <div className="daypick">
          <DayPicker path={PATH} query={{}} value={shown} min={data.firstDay ?? undefined} max={data.today} label="Production day" />
          <span className="daynote">{span}</span>
        </div>
        <nav className="actions" aria-label="Nearby days">
          <Link className="btn-sec" href={hrefFor(PATH, { date: before })}>
            Previous day
          </Link>
          {after <= data.today ? (
            <Link className="btn-sec" href={hrefFor(PATH, { date: after })}>
              Next day
            </Link>
          ) : null}
          {!isToday ? (
            <Link className="btn-sec" href={PATH}>
              Today
            </Link>
          ) : null}
        </nav>
      </div>
      <KpiStrip label={`Production day ${day(shown)}, ${span}`}>
        <Kpi
          chip="KG"
          tone="leaf"
          label="Output reported"
          value={output.reports ? kg(output.kg) : '—'}
          stamp={output.reports ? `${num(output.reports)} hourly ${output.reports === 1 ? 'report' : 'reports'} · last ${clock(output.lastReportAt, shown)}` : 'No hourly report'}
        />
        <Kpi
          chip="/h"
          label="Rate"
          value={output.kgPerHour === null ? '—' : `${num(output.kgPerHour)} kg/h`}
          stamp={output.minutes ? `Over ${duration(output.minutes)} of reports` : 'Output ÷ the hours the reports cover'}
        />
        <Kpi
          chip="ST"
          tone={stopped.open ? 'coral' : 'amber'}
          label="Line stopped"
          value={stopped.restarted + stopped.open > 0 ? duration(stopped.minutes) : '—'}
          stamp={[
            stopped.count ? `${num(stopped.count)} ${stopped.count === 1 ? 'stop' : 'stops'}${stopped.open ? ', one still open' : ''}` : 'No line stops',
            machines.count ? `packing machines ${duration(machines.minutes)} more` : null,
          ]
            .filter(Boolean)
            .join(' · ')}
          attn={stopped.open > 0}
        />
        <Kpi
          chip="✓"
          label="Incidents logged"
          value={incidents.loggable ? `${num(incidents.logged)} of ${num(incidents.loggable)}` : '—'}
          stamp={
            needLogging > 0
              ? `${num(needLogging)} still need a reason or what was done`
              : incidents.loggable
                ? 'Reason and fix all in'
                : incidents.count
                  ? 'Waiting for restarts'
                  : 'No incidents posted'
          }
          attn={needLogging > 0}
        />
      </KpiStrip>
      <section className="sec" aria-labelledby="status-stops">
        <SectionHead
          id="status-stops"
          title={`Production incidents on ${day(shown)}`}
          sub="From QC's posts in the group: stops of the line and of the packing machines, packing defects, machine faults, late starts, poor chips and pouches dumped. A stop is logged once it has the time stopped, a specific reason and what was rectified; another incident once it has the reason and what was done. Tierra AI asks in the group for whatever is missing or too vague, except for a power failure."
        />
        <DataTable
          caption={`Production incidents, ${span}`}
          columns={stopColumns(shown)}
          rows={data.stops}
          rowKey={(row) => row.id}
          empty={<p>No production incidents posted from {span}.</p>}
        />
      </section>
      {data.reasons.length > 0 ? (
        <section className="sec" aria-labelledby="status-reasons">
          <SectionHead id="status-reasons" title="Line time stopped by reason" sub="The line's stops that restarted or are still open, by the kind of reason given." />
          <DataTable caption={`Line time stopped by reason, ${span}`} columns={reasonColumns} rows={data.reasons} rowKey={(row) => row.category} />
        </section>
      ) : null}
      <section className="sec" aria-labelledby="status-output">
        <SectionHead
          id="status-output"
          title={`Hourly output on ${day(shown)}`}
          sub="From QC's hourly “Production report”. Each report gives the run's total so far; the output is the difference from the report before. Weights are nominal: pouches × pack size, plus the bulk bags."
        />
        <DataTable
          caption={`Hourly production reports, ${span}`}
          columns={reportColumns(shown)}
          rows={data.reports}
          rowKey={(row) => row.id}
          empty={<p>No hourly production report from {span}.</p>}
          total={output.reports ? { deltaKg: kg(output.kg), kgPerHour: output.kgPerHour === null ? '—' : `${num(output.kgPerHour)} kg/h` } : undefined}
        />
      </section>
    </>
  )
}
