import type postgres from 'postgres'
import type { CheckStats } from './stats'
import type { Stage, StageTarget, ThicknessTarget } from './target'

// Where thickness checks are kept (migration 0022). Postgres in the app; an in-memory copy for tests.

export type SavedTarget = ThicknessTarget & {
  /** The WhatsApp message id of QC's post. */
  id: string
  groupJid: string
  senderJid: string | null
  postedAt: Date
  /** YYYY-MM-DD in IST. */
  istDate: string
  rawText: string
}

export type PostKind = 'photo' | 'caption'

export type ThicknessPost = {
  messageId: string
  groupJid: string
  senderJid: string
  senderName: string | null
  /** When the sender posted it (WhatsApp's timestamp). */
  postedAt: Date
  /** When the webhook brought it: bursts are cut on this, since an album sent late still arrives together. */
  receivedAt: Date
  kind: PostKind
  caption: string | null
  /** The WhatsApp message without its bytes, to download the photo again; null for a caption. */
  raw: unknown
  checkId: string | null
}

export type ReadingStatus = 'read' | 'skipped' | 'not_caliper'

export type ThicknessReading = {
  seq: number
  messageId: string
  valueMm: number | null
  status: ReadingStatus
  /**
   * Why a photo was skipped (not clear, shown in inches, could not be downloaded ...); for a read photo, who read it
   * ("Snap 0.86", or "claude-sonnet-5-5, Snap 1.62 at 0.41"), to check Snap's threshold against real albums later.
   */
  note: string | null
  fileKey: string | null
}

/** no_caption: thickness photos without RM or FG in the caption, not read; the report groups were told. */
export type CheckStatus = 'reported' | 'too_few' | 'not_thickness' | 'unread' | 'no_caption'

export type ThicknessCheck = {
  id: string
  groupJid: string
  senderJid: string
  senderName: string | null
  istDate: string
  startedAt: Date
  endedAt: Date
  status: CheckStatus
  stage: Stage | null
  /** caption: QC's caption decided (always since 2026-12-05); jev: older checks where TypeSafe Jev's view of the photos won. */
  stageSource: 'jev' | 'caption' | null
  caption: string | null
  jevChoice: string | null
  jevProbability: number | null
  targetId: string | null
  target: StageTarget | null
  photos: number
  skipped: number
  stats: CheckStats | null
  reportText: string | null
  alertText: string | null
  readings: ThicknessReading[]
}

export interface ThicknessStore {
  /** False when the post was saved before. */
  saveTarget(target: SavedTarget): Promise<boolean>
  /**
   * The latest target for a stage posted at or before `at`, in any group with Thickness readings (QC): someone can
   * forward the day's target into a test group when QC's post was missed.
   */
  targetFor(stage: Stage, at: Date): Promise<SavedTarget | null>
  /** False when the message was saved before (a webhook sent twice). */
  savePost(post: ThicknessPost): Promise<boolean>
  /** Text posts noted as album captions since `since`, oldest first. */
  captionsSince(since: Date): Promise<ThicknessPost[]>
  /** When the sender's newest post in the group arrived. */
  latestReceivedAt(groupJid: string, senderJid: string): Promise<Date | null>
  /**
   * Takes the sender's posts that arrived since `since` and no other check holds, for this check (a retry of the same
   * check takes back its own). Ordered as they arrived.
   */
  claimPosts(groupJid: string, senderJid: string, since: Date, checkId: string): Promise<ThicknessPost[]>
  saveCheck(check: ThicknessCheck): Promise<void>
  getCheck(id: string): Promise<ThicknessCheck | null>
}

// index.ts builds drizzle on the same postgres client, and drizzle swaps the client's timestamp, date and json
// serializers for pass-through ones. A Date or an object sent as a parameter then reaches the wire unconverted and the
// query throws ('The "string" argument must be of type string ... Received an instance of Date'). So times go as ISO
// text cast to timestamptz, and the raw message as JSON text cast through text to jsonb.
const iso = (value: Date): string => value.toISOString()
const jsonText = (value: unknown): string | null => (value === null || value === undefined ? null : JSON.stringify(value))

const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value))

function stageTarget(min: unknown, max: unknown, mean: unknown): StageTarget | null {
  const m = num(mean)
  return m === null ? null : { min: num(min), max: num(max), mean: m }
}

function byArrival(a: ThicknessPost, b: ThicknessPost): number {
  return a.receivedAt.getTime() - b.receivedAt.getTime() || a.postedAt.getTime() - b.postedAt.getTime() || a.messageId.localeCompare(b.messageId)
}

type TargetRow = {
  id: string
  group_jid: string
  sender_jid: string | null
  posted_at: Date
  ist_date: string | Date
  brands: string | null
  rm_min: string | null
  rm_max: string | null
  rm_mean: string | null
  fg_min: string | null
  fg_max: string | null
  fg_mean: string | null
  raw_text: string
}

function dateText(value: string | Date): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10)
}

function targetFromRow(row: TargetRow): SavedTarget {
  return {
    id: row.id,
    groupJid: row.group_jid,
    senderJid: row.sender_jid,
    postedAt: new Date(row.posted_at),
    istDate: dateText(row.ist_date),
    brands: row.brands,
    rm: stageTarget(row.rm_min, row.rm_max, row.rm_mean),
    fg: stageTarget(row.fg_min, row.fg_max, row.fg_mean),
    rawText: row.raw_text,
  }
}

type PostRow = {
  message_id: string
  group_jid: string
  sender_jid: string
  sender_name: string | null
  posted_at: Date
  received_at: Date
  kind: PostKind
  caption: string | null
  raw: unknown
  check_id: string | null
}

function postFromRow(row: PostRow): ThicknessPost {
  return {
    messageId: row.message_id,
    groupJid: row.group_jid,
    senderJid: row.sender_jid,
    senderName: row.sender_name,
    postedAt: new Date(row.posted_at),
    receivedAt: new Date(row.received_at),
    kind: row.kind,
    caption: row.caption,
    raw: row.raw,
    checkId: row.check_id,
  }
}

export class PgThicknessStore implements ThicknessStore {
  constructor(private readonly sql: postgres.Sql) {}

  async saveTarget(target: SavedTarget): Promise<boolean> {
    const rows = await this.sql`
      insert into thickness_targets
        (id, group_jid, sender_jid, posted_at, ist_date, brands, rm_min, rm_max, rm_mean, fg_min, fg_max, fg_mean, raw_text)
      values (${target.id}, ${target.groupJid}, ${target.senderJid}, ${iso(target.postedAt)}::timestamptz, ${target.istDate}, ${target.brands},
        ${target.rm?.min ?? null}, ${target.rm?.max ?? null}, ${target.rm?.mean ?? null},
        ${target.fg?.min ?? null}, ${target.fg?.max ?? null}, ${target.fg?.mean ?? null}, ${target.rawText})
      on conflict (id) do nothing
      returning id`
    return rows.length > 0
  }

  async targetFor(stage: Stage, at: Date): Promise<SavedTarget | null> {
    const rows = await this.sql<TargetRow[]>`
      select * from thickness_targets
      where posted_at <= ${iso(at)}::timestamptz
        and ${stage === 'rm' ? this.sql`rm_mean` : this.sql`fg_mean`} is not null
      order by posted_at desc
      limit 1`
    return rows[0] ? targetFromRow(rows[0]) : null
  }

  async savePost(post: ThicknessPost): Promise<boolean> {
    const rows = await this.sql`
      insert into thickness_posts (message_id, group_jid, sender_jid, sender_name, posted_at, received_at, kind, caption, raw)
      values (${post.messageId}, ${post.groupJid}, ${post.senderJid}, ${post.senderName}, ${iso(post.postedAt)}::timestamptz,
        ${iso(post.receivedAt)}::timestamptz, ${post.kind}, ${post.caption}, ${jsonText(post.raw)}::text::jsonb)
      on conflict (message_id) do nothing
      returning message_id`
    return rows.length > 0
  }

  async latestReceivedAt(groupJid: string, senderJid: string): Promise<Date | null> {
    const [row] = await this.sql<Array<{ at: Date | null }>>`
      select max(received_at) as at from thickness_posts where group_jid = ${groupJid} and sender_jid = ${senderJid}`
    return row?.at ? new Date(row.at) : null
  }

  async captionsSince(since: Date): Promise<ThicknessPost[]> {
    const rows = await this.sql<PostRow[]>`
      select * from thickness_posts where kind = 'caption' and posted_at >= ${iso(since)}::timestamptz order by posted_at`
    return rows.map(postFromRow)
  }

  async claimPosts(groupJid: string, senderJid: string, since: Date, checkId: string): Promise<ThicknessPost[]> {
    const rows = await this.sql<PostRow[]>`
      update thickness_posts set check_id = ${checkId}
      where group_jid = ${groupJid} and sender_jid = ${senderJid} and received_at >= ${iso(since)}::timestamptz
        and (check_id is null or check_id = ${checkId})
      returning *`
    return rows.map(postFromRow).sort(byArrival)
  }

  async saveCheck(check: ThicknessCheck): Promise<void> {
    const s = check.stats
    await this.sql.begin(async (tx) => {
      await tx`
        insert into thickness_checks
          (id, group_jid, sender_jid, sender_name, ist_date, started_at, ended_at, status, stage, stage_source, caption,
           jev_choice, jev_probability, target_id, band_min, band_max, target_mean, photos, skipped, n, mean, sd, min_mm,
           max_mm, out_of_band, expected_off_pct, off_target, report_text, alert_text)
        values (${check.id}, ${check.groupJid}, ${check.senderJid}, ${check.senderName}, ${check.istDate},
          ${iso(check.startedAt)}::timestamptz, ${iso(check.endedAt)}::timestamptz, ${check.status}, ${check.stage}, ${check.stageSource}, ${check.caption}, ${check.jevChoice},
          ${check.jevProbability}, ${check.targetId}, ${check.target?.min ?? null}, ${check.target?.max ?? null},
          ${check.target?.mean ?? null}, ${check.photos}, ${check.skipped}, ${s?.n ?? null}, ${s?.mean ?? null}, ${s?.sd ?? null},
          ${s?.min ?? null}, ${s?.max ?? null}, ${s?.outOfBand ?? null}, ${s?.expectedOffPct ?? null}, ${s?.offTarget ?? null},
          ${check.reportText}, ${check.alertText})
        on conflict (id) do update set
          ended_at = excluded.ended_at, status = excluded.status, stage = excluded.stage, stage_source = excluded.stage_source,
          caption = excluded.caption, jev_choice = excluded.jev_choice, jev_probability = excluded.jev_probability,
          target_id = excluded.target_id, band_min = excluded.band_min, band_max = excluded.band_max,
          target_mean = excluded.target_mean, photos = excluded.photos, skipped = excluded.skipped, n = excluded.n,
          mean = excluded.mean, sd = excluded.sd, min_mm = excluded.min_mm, max_mm = excluded.max_mm,
          out_of_band = excluded.out_of_band, expected_off_pct = excluded.expected_off_pct, off_target = excluded.off_target,
          report_text = excluded.report_text, alert_text = excluded.alert_text`
      await tx`delete from thickness_readings where check_id = ${check.id}`
      for (const reading of check.readings) {
        await tx`
          insert into thickness_readings (check_id, seq, message_id, value_mm, status, note, file_key)
          values (${check.id}, ${reading.seq}, ${reading.messageId}, ${reading.valueMm}, ${reading.status}, ${reading.note},
            ${reading.fileKey})`
      }
    })
  }

  async getCheck(id: string): Promise<ThicknessCheck | null> {
    const [row] = await this.sql<Array<Record<string, unknown>>>`select * from thickness_checks where id = ${id}`
    if (!row) return null
    const readings = await this.sql<Array<Record<string, unknown>>>`
      select * from thickness_readings where check_id = ${id} order by seq`
    const n = num(row.n)
    return {
      id: String(row.id),
      groupJid: String(row.group_jid),
      senderJid: String(row.sender_jid),
      senderName: (row.sender_name as string | null) ?? null,
      istDate: dateText(row.ist_date as string | Date),
      startedAt: new Date(row.started_at as Date),
      endedAt: new Date(row.ended_at as Date),
      status: row.status as CheckStatus,
      stage: (row.stage as Stage | null) ?? null,
      stageSource: (row.stage_source as ThicknessCheck['stageSource']) ?? null,
      caption: (row.caption as string | null) ?? null,
      jevChoice: (row.jev_choice as string | null) ?? null,
      jevProbability: num(row.jev_probability),
      targetId: (row.target_id as string | null) ?? null,
      target: stageTarget(row.band_min, row.band_max, row.target_mean),
      photos: Number(row.photos),
      skipped: Number(row.skipped),
      stats:
        n === null
          ? null
          : {
              n,
              mean: Number(row.mean),
              sd: Number(row.sd),
              min: Number(row.min_mm),
              max: Number(row.max_mm),
              outOfBand: num(row.out_of_band),
              expectedOffPct: num(row.expected_off_pct),
              offTarget: num(row.off_target),
            },
      reportText: (row.report_text as string | null) ?? null,
      alertText: (row.alert_text as string | null) ?? null,
      readings: readings.map((reading) => ({
        seq: Number(reading.seq),
        messageId: String(reading.message_id),
        valueMm: num(reading.value_mm),
        status: reading.status as ReadingStatus,
        note: (reading.note as string | null) ?? null,
        fileKey: (reading.file_key as string | null) ?? null,
      })),
    }
  }
}

/** The same store in memory (tests). */
export class MemoryThicknessStore implements ThicknessStore {
  readonly targets = new Map<string, SavedTarget>()
  readonly posts = new Map<string, ThicknessPost>()
  readonly checks = new Map<string, ThicknessCheck>()

  async saveTarget(target: SavedTarget): Promise<boolean> {
    if (this.targets.has(target.id)) return false
    this.targets.set(target.id, structuredClone(target))
    return true
  }

  async targetFor(stage: Stage, at: Date): Promise<SavedTarget | null> {
    const found = [...this.targets.values()]
      .filter((row) => row.postedAt.getTime() <= at.getTime() && row[stage])
      .sort((a, b) => b.postedAt.getTime() - a.postedAt.getTime())[0]
    return found ? structuredClone(found) : null
  }

  async savePost(post: ThicknessPost): Promise<boolean> {
    if (this.posts.has(post.messageId)) return false
    this.posts.set(post.messageId, structuredClone(post))
    return true
  }

  async latestReceivedAt(groupJid: string, senderJid: string): Promise<Date | null> {
    const times = [...this.posts.values()]
      .filter((post) => post.groupJid === groupJid && post.senderJid === senderJid)
      .map((post) => post.receivedAt.getTime())
    return times.length ? new Date(Math.max(...times)) : null
  }

  async captionsSince(since: Date): Promise<ThicknessPost[]> {
    return [...this.posts.values()]
      .filter((post) => post.kind === 'caption' && post.postedAt.getTime() >= since.getTime())
      .sort((a, b) => a.postedAt.getTime() - b.postedAt.getTime())
      .map((post) => structuredClone(post))
  }

  async claimPosts(groupJid: string, senderJid: string, since: Date, checkId: string): Promise<ThicknessPost[]> {
    const claimed: ThicknessPost[] = []
    for (const post of this.posts.values()) {
      if (post.groupJid !== groupJid || post.senderJid !== senderJid || post.receivedAt.getTime() < since.getTime()) continue
      if (post.checkId !== null && post.checkId !== checkId) continue
      post.checkId = checkId
      claimed.push(structuredClone(post))
    }
    return claimed.sort(byArrival)
  }

  async saveCheck(check: ThicknessCheck): Promise<void> {
    this.checks.set(check.id, structuredClone(check))
  }

  async getCheck(id: string): Promise<ThicknessCheck | null> {
    const check = this.checks.get(id)
    return check ? structuredClone(check) : null
  }
}
