import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type postgres from 'postgres'
import { z } from 'zod'
import { safeEqual } from '../auth/cookie'

/** One weighment as the factory reader sends it. Times carry their offset (the PC runs on IST). */
const rowSchema = z.object({
  sNo: z.number().int().positive(),
  ticketNo: z.string().max(100).nullish(),
  weighedAt: z.string().datetime({ offset: true }),
  cardNo: z.string().max(100).nullish(),
  product: z.string().max(200).nullish(),
  netKg: z.number().finite().nullish(),
  grossKg: z.number().finite().nullish(),
  tareKg: z.number().finite().nullish(),
  /** Every filled-in column of the source row, by its own name. */
  raw: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])),
})

export const PEELING_BATCH_LIMIT = 500

/** The reader's own state, sent with every batch (and alone, with no rows, while the weighing PC is off). */
const statusSchema = z.object({
  pc: z.enum(['on', 'off']),
  since: z.string().datetime({ offset: true }),
  liveSNo: z.number().int().nonnegative(),
  historySNo: z.number().int().nonnegative(),
  historyDone: z.boolean(),
  error: z.string().max(500).nullish(),
})

const batchSchema = z.object({
  source: z.string().regex(/^[a-z0-9-]{1,40}$/),
  rows: z.array(rowSchema).max(PEELING_BATCH_LIMIT),
  status: statusSchema.optional(),
})

export type PeelingRow = z.infer<typeof rowSchema>
export type PeelingStatus = z.infer<typeof statusSchema>

export type PeelingIngest = {
  /** The reader's shared key (PEELING_INGEST_KEY). */
  key: string
  save: (source: string, rows: PeelingRow[]) => Promise<void>
  saveStatus: (source: string, status: PeelingStatus) => Promise<void>
}

/** Mounted outside /api: the reader is a machine with a key, not a signed-in person. */
export function peelingRoutes(ingest: PeelingIngest | null | undefined) {
  const app = new Hono()
  app.post(
    '/',
    async (c, next) => {
      if (!ingest) return c.json({ error: 'Peeling ingest is not set up' }, 503)
      if (!safeEqual(c.req.header('x-ingest-key'), ingest.key)) return c.json({ error: 'Unauthorized' }, 401)
      await next()
    },
    bodyLimit({ maxSize: 4 * 1024 * 1024, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
    async (c) => {
      const parsed = batchSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) {
        const issue = parsed.error.issues[0]
        return c.json({ error: `Bad batch: ${issue?.path.join('.')} ${issue?.message}` }, 400)
      }
      const { source, rows, status } = parsed.data
      if (rows.length) await ingest!.save(source, rows)
      if (status) await ingest!.saveStatus(source, status)
      return c.json({ accepted: rows.length, lastSNo: rows.reduce((max, row) => Math.max(max, row.sNo), 0) })
    },
  )
  return app
}

/** Postgres refuses a zero byte in text and in jsonb; old weighing data may carry one. */
const clean = (value: string | null | undefined): string | null => (value == null ? null : value.replaceAll('\u0000', ''))

/** A row sent again replaces the earlier copy, so a retry after a lost reply is harmless. */
export async function savePeelingRows(sql: postgres.Sql, source: string, rows: PeelingRow[]): Promise<void> {
  const values = rows.map((row) => ({
    source,
    s_no: row.sNo,
    ticket_no: clean(row.ticketNo),
    weighed_at: row.weighedAt,
    card_no: clean(row.cardNo),
    product: clean(row.product),
    net_kg: row.netKg ?? null,
    gross_kg: row.grossKg ?? null,
    tare_kg: row.tareKg ?? null,
    // As text: Postgres turns it into jsonb for the column. (sql.json() is refused inside a multi-row insert.)
    raw: JSON.stringify(row.raw).replaceAll('\\u0000', ''),
  }))
  await sql`
    insert into peeling_weighments ${sql(values)}
    on conflict (source, s_no) do update set
      ticket_no = excluded.ticket_no, weighed_at = excluded.weighed_at, card_no = excluded.card_no,
      product = excluded.product, net_kg = excluded.net_kg, gross_kg = excluded.gross_kg,
      tare_kg = excluded.tare_kg, raw = excluded.raw`
}

export async function savePeelingStatus(sql: postgres.Sql, source: string, status: PeelingStatus): Promise<void> {
  const row = {
    source,
    pc_state: status.pc,
    pc_since: status.since,
    live_s_no: status.liveSNo,
    history_s_no: status.historySNo,
    history_done: status.historyDone,
    last_error: status.error ?? null,
  }
  await sql`
    insert into peeling_readers ${sql(row)}
    on conflict (source) do update set
      pc_state = excluded.pc_state, pc_since = excluded.pc_since, live_s_no = excluded.live_s_no,
      history_s_no = excluded.history_s_no, history_done = excluded.history_done,
      last_error = excluded.last_error, last_seen_at = now()`
}
