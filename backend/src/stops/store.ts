import type postgres from 'postgres'
import type { CauseCategory } from './reply-check'
import type { IncidentKind } from './rules'

// Where production incidents are kept (migrations 0023, 0025 and 0027): the line's stops, packing machine stops and
// QC's other incident posts. Postgres in the app; an in-memory copy for tests.

/** reported: an incident with no restart (an air leak, a fault, oily chips); the others are for stops. */
export type StopStatus = 'open' | 'restarted' | 'completed' | 'superseded' | 'stale' | 'reported'
/** stop_post: the stop post named it; follow_up: a later post by the same people; reply: a reply to Tierra AI. */
export type CauseSource = 'stop_post' | 'follow_up' | 'reply'

/** A production incident. The stop fields name the post that opened it: for an incident with no restart, stoppedAt is
 * when it was posted and stoppedBy who posted it. */
export type ProductionStop = {
  id: string
  groupJid: string
  kind: IncidentKind
  /** The packing machine(s) it is about: "P2", "P1+P2"; null for the line or when the post names none. */
  machine: string | null
  /** YYYY-MM-DD in IST, of the stop. */
  istDate: string
  status: StopStatus
  /** WhatsApp's time of the stop post. */
  stoppedAt: Date
  stopMessageId: string
  stopText: string
  stoppedByJid: string
  stoppedByName: string | null
  cause: string | null
  causeSource: CauseSource | null
  causeMessageId: string | null
  causeByJid: string | null
  /** Whether the reason is specific; null until it is checked. */
  causeClear: boolean | null
  causeCategory: CauseCategory | null
  /** How many times Tierra AI asked for the reason. */
  causeAsks: number
  restartedAt: Date | null
  restartMessageId: string | null
  restartText: string | null
  restartedByJid: string | null
  restartedByName: string | null
  /** Minutes from the stop post to the restart post. */
  minutes: number | null
  fix: string | null
  fixMessageId: string | null
  fixByJid: string | null
  /** Whether what was rectified is specific; null until it is checked. */
  fixClear: boolean | null
  /** How many times Tierra AI asked what was rectified. */
  fixAsks: number
  /** When the time stopped, a specific reason and a specific fix were all in. */
  loggedAt: Date | null
  /** What Tierra AI last asked about this stop in the group. */
  lastQuestion: 'cause' | 'fix' | null
  /** When it last asked, or someone answered that it is not known yet: unanswered, it asks again 30 min later. */
  askedAt: Date | null
  /** When Tierra AI asked about a stop with no restart after 60 min. */
  remindedAt: Date | null
  /** When the stop stopped being open (restarted, completed, superseded or stale). */
  closedAt: Date | null
}

export type RestartFields = Pick<
  ProductionStop,
  'restartedAt' | 'restartMessageId' | 'restartText' | 'restartedByJid' | 'restartedByName' | 'minutes' | 'fix' | 'fixMessageId' | 'fixByJid' | 'closedAt'
>

export interface ProductionStopStore {
  /** False when that stop post was saved before (a webhook sent twice). */
  createStop(stop: ProductionStop): Promise<boolean>
  /** Writes every field of a stop that exists. */
  saveStop(stop: ProductionStop): Promise<void>
  getStop(id: string): Promise<ProductionStop | null>
  /** The group's latest incident of a kind (the line's stops by default) and machine, open or not; null when none. */
  latestStop(groupJid: string, kind?: IncidentKind, machine?: string | null): Promise<ProductionStop | null>
  /** The group's incidents posted, restarted or asked about since then, newest post first. */
  recentStops(groupJid: string, since: Date): Promise<ProductionStop[]>
  /** The stop whose stop post is this message. */
  stopByMessage(stopMessageId: string): Promise<ProductionStop | null>
  /** Marks an open stop restarted; false when it was not open any more (two restart posts at once). */
  claimRestart(id: string, fields: RestartFields): Promise<boolean>
}

// index.ts builds drizzle on the same postgres client, and drizzle swaps the client's timestamp serializers for
// pass-through ones (see thickness/store.ts): times go as ISO text cast to timestamptz.
const iso = (value: Date | null): string | null => (value ? value.toISOString() : null)
const time = (value: unknown): Date | null => (value === null || value === undefined ? null : new Date(value as Date))
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value))
const dateText = (value: unknown): string => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10))

function fromRow(row: Record<string, unknown>): ProductionStop {
  return {
    id: String(row.id),
    groupJid: String(row.group_jid),
    kind: (text(row.kind) ?? 'production_stop') as IncidentKind,
    machine: text(row.machine),
    istDate: dateText(row.ist_date),
    status: row.status as StopStatus,
    stoppedAt: new Date(row.stopped_at as Date),
    stopMessageId: String(row.stop_message_id),
    stopText: String(row.stop_text),
    stoppedByJid: String(row.stopped_by_jid),
    stoppedByName: text(row.stopped_by_name),
    cause: text(row.cause),
    causeSource: (row.cause_source as CauseSource | null) ?? null,
    causeMessageId: text(row.cause_message_id),
    causeByJid: text(row.cause_by_jid),
    causeClear: row.cause_clear === null || row.cause_clear === undefined ? null : Boolean(row.cause_clear),
    causeCategory: (row.cause_category as CauseCategory | null) ?? null,
    causeAsks: Number(row.cause_asks ?? 0),
    restartedAt: time(row.restarted_at),
    restartMessageId: text(row.restart_message_id),
    restartText: text(row.restart_text),
    restartedByJid: text(row.restarted_by_jid),
    restartedByName: text(row.restarted_by_name),
    minutes: row.minutes === null || row.minutes === undefined ? null : Number(row.minutes),
    fix: text(row.fix),
    fixMessageId: text(row.fix_message_id),
    fixByJid: text(row.fix_by_jid),
    fixClear: row.fix_clear === null || row.fix_clear === undefined ? null : Boolean(row.fix_clear),
    fixAsks: Number(row.fix_asks ?? 0),
    loggedAt: time(row.logged_at),
    lastQuestion: (row.last_question as ProductionStop['lastQuestion']) ?? null,
    askedAt: time(row.asked_at),
    remindedAt: time(row.reminded_at),
    closedAt: time(row.closed_at),
  }
}

export class PgProductionStopStore implements ProductionStopStore {
  constructor(private readonly sql: postgres.Sql) {}

  async createStop(stop: ProductionStop): Promise<boolean> {
    const rows = await this.sql`
      insert into production_stops
        (id, group_jid, kind, machine, ist_date, status, stopped_at, stop_message_id, stop_text, stopped_by_jid,
         stopped_by_name, cause, cause_source, cause_message_id, cause_by_jid, cause_clear, cause_category, cause_asks,
         fix, fix_message_id, fix_by_jid, logged_at)
      values (${stop.id}, ${stop.groupJid}, ${stop.kind}, ${stop.machine}, ${stop.istDate}, ${stop.status},
        ${iso(stop.stoppedAt)}::timestamptz, ${stop.stopMessageId}, ${stop.stopText}, ${stop.stoppedByJid},
        ${stop.stoppedByName}, ${stop.cause}, ${stop.causeSource}, ${stop.causeMessageId}, ${stop.causeByJid},
        ${stop.causeClear}, ${stop.causeCategory}, ${stop.causeAsks}, ${stop.fix}, ${stop.fixMessageId}, ${stop.fixByJid},
        ${iso(stop.loggedAt)}::timestamptz)
      on conflict do nothing
      returning id`
    return rows.length > 0
  }

  async saveStop(stop: ProductionStop): Promise<void> {
    await this.sql`
      update production_stops set
        status = ${stop.status}, cause = ${stop.cause}, cause_source = ${stop.causeSource},
        cause_message_id = ${stop.causeMessageId}, cause_by_jid = ${stop.causeByJid},
        cause_clear = ${stop.causeClear}, cause_category = ${stop.causeCategory}, cause_asks = ${stop.causeAsks},
        restarted_at = ${iso(stop.restartedAt)}::timestamptz, restart_message_id = ${stop.restartMessageId},
        restart_text = ${stop.restartText}, restarted_by_jid = ${stop.restartedByJid},
        restarted_by_name = ${stop.restartedByName}, minutes = ${stop.minutes}, fix = ${stop.fix},
        fix_message_id = ${stop.fixMessageId}, fix_by_jid = ${stop.fixByJid},
        fix_clear = ${stop.fixClear}, fix_asks = ${stop.fixAsks}, logged_at = ${iso(stop.loggedAt)}::timestamptz,
        last_question = ${stop.lastQuestion}, asked_at = ${iso(stop.askedAt)}::timestamptz, reminded_at = ${iso(stop.remindedAt)}::timestamptz, closed_at = ${iso(stop.closedAt)}::timestamptz,
        updated_at = now()
      where id = ${stop.id}`
  }

  async getStop(id: string): Promise<ProductionStop | null> {
    const [row] = await this.sql<Array<Record<string, unknown>>>`select * from production_stops where id = ${id}`
    return row ? fromRow(row) : null
  }

  async latestStop(groupJid: string, kind: IncidentKind = 'production_stop', machine: string | null = null): Promise<ProductionStop | null> {
    const [row] = await this.sql<Array<Record<string, unknown>>>`
      select * from production_stops
      where group_jid = ${groupJid} and kind = ${kind} and machine is not distinct from ${machine}
      order by stopped_at desc, created_at desc limit 1`
    return row ? fromRow(row) : null
  }

  async recentStops(groupJid: string, since: Date): Promise<ProductionStop[]> {
    const rows = await this.sql<Array<Record<string, unknown>>>`
      select * from production_stops
      where group_jid = ${groupJid}
        and (stopped_at >= ${iso(since)}::timestamptz or restarted_at >= ${iso(since)}::timestamptz or asked_at >= ${iso(since)}::timestamptz)
      order by stopped_at desc, created_at desc`
    return rows.map(fromRow)
  }

  async stopByMessage(stopMessageId: string): Promise<ProductionStop | null> {
    const [row] = await this.sql<Array<Record<string, unknown>>>`
      select * from production_stops where stop_message_id = ${stopMessageId}`
    return row ? fromRow(row) : null
  }

  async claimRestart(id: string, fields: RestartFields): Promise<boolean> {
    const rows = await this.sql`
      update production_stops set
        status = 'restarted', restarted_at = ${iso(fields.restartedAt)}::timestamptz,
        restart_message_id = ${fields.restartMessageId}, restart_text = ${fields.restartText},
        restarted_by_jid = ${fields.restartedByJid}, restarted_by_name = ${fields.restartedByName},
        minutes = ${fields.minutes}, fix = ${fields.fix}, fix_message_id = ${fields.fixMessageId},
        fix_by_jid = ${fields.fixByJid}, closed_at = ${iso(fields.closedAt)}::timestamptz, updated_at = now()
      where id = ${id} and status = 'open'
      returning id`
    return rows.length > 0
  }
}

/** The same store in memory (tests). */
export class MemoryProductionStopStore implements ProductionStopStore {
  readonly stops = new Map<string, ProductionStop>()

  async createStop(stop: ProductionStop): Promise<boolean> {
    if (this.stops.has(stop.id) || [...this.stops.values()].some((row) => row.stopMessageId === stop.stopMessageId)) return false
    this.stops.set(stop.id, structuredClone(stop))
    return true
  }

  async saveStop(stop: ProductionStop): Promise<void> {
    if (this.stops.has(stop.id)) this.stops.set(stop.id, structuredClone(stop))
  }

  async getStop(id: string): Promise<ProductionStop | null> {
    const stop = this.stops.get(id)
    return stop ? structuredClone(stop) : null
  }

  async latestStop(groupJid: string, kind: IncidentKind = 'production_stop', machine: string | null = null): Promise<ProductionStop | null> {
    const found = [...this.stops.values()]
      .filter((row) => row.groupJid === groupJid && row.kind === kind && row.machine === machine)
      .sort((a, b) => b.stoppedAt.getTime() - a.stoppedAt.getTime())[0]
    return found ? structuredClone(found) : null
  }

  async recentStops(groupJid: string, since: Date): Promise<ProductionStop[]> {
    const after = (at: Date | null) => Boolean(at && at.getTime() >= since.getTime())
    return [...this.stops.values()]
      .filter((row) => row.groupJid === groupJid && (after(row.stoppedAt) || after(row.restartedAt) || after(row.askedAt)))
      .sort((a, b) => b.stoppedAt.getTime() - a.stoppedAt.getTime())
      .map((row) => structuredClone(row))
  }

  async stopByMessage(stopMessageId: string): Promise<ProductionStop | null> {
    const found = [...this.stops.values()].find((row) => row.stopMessageId === stopMessageId)
    return found ? structuredClone(found) : null
  }

  async claimRestart(id: string, fields: RestartFields): Promise<boolean> {
    const stop = this.stops.get(id)
    if (!stop || stop.status !== 'open') return false
    this.stops.set(id, { ...stop, ...structuredClone(fields), status: 'restarted' })
    return true
  }
}
