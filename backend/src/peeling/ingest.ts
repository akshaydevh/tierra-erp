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

const batchSchema = z.object({
  source: z.string().regex(/^[a-z0-9-]{1,40}$/),
  rows: z.array(rowSchema).max(PEELING_BATCH_LIMIT),
})

export type PeelingRow = z.infer<typeof rowSchema>

export type PeelingIngest = {
  /** The reader's shared key (PEELING_INGEST_KEY). */
  key: string
  save: (source: string, rows: PeelingRow[]) => Promise<void>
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
      const { source, rows } = parsed.data
      if (rows.length) await ingest!.save(source, rows)
      return c.json({ accepted: rows.length, lastSNo: rows.reduce((max, row) => Math.max(max, row.sNo), 0) })
    },
  )
  return app
}

/** A row sent again replaces the earlier copy, so a retry after a lost reply is harmless. */
export async function savePeelingRows(sql: postgres.Sql, source: string, rows: PeelingRow[]): Promise<void> {
  const values = rows.map((row) => ({
    source,
    s_no: row.sNo,
    ticket_no: row.ticketNo ?? null,
    weighed_at: row.weighedAt,
    card_no: row.cardNo ?? null,
    product: row.product ?? null,
    net_kg: row.netKg ?? null,
    gross_kg: row.grossKg ?? null,
    tare_kg: row.tareKg ?? null,
    raw: sql.json(row.raw),
  }))
  await sql`
    insert into peeling_weighments ${sql(values)}
    on conflict (source, s_no) do update set
      ticket_no = excluded.ticket_no, weighed_at = excluded.weighed_at, card_no = excluded.card_no,
      product = excluded.product, net_kg = excluded.net_kg, gross_kg = excluded.gross_kg,
      tare_kg = excluded.tare_kg, raw = excluded.raw`
}
