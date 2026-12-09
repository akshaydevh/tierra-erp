import type postgres from 'postgres'
import { describe, expect, it } from 'vitest'
import { PgThicknessStore, type ThicknessCheck, type ThicknessPost } from './store'

// The app builds drizzle on the same postgres client as this store, and drizzle swaps the client's timestamp and json
// serializers for pass-through ones: a Date or an object sent as a parameter reaches the wire as is and the query throws
// (live on 2026-12-02: every Qc Dept post failed to save). store.pg.test.ts catches that with Docker; this runs without
// Postgres and checks every parameter the store sends is text, a number or null.

const FRAGMENT = Symbol('fragment')

function recordingSql() {
  const params: unknown[] = []
  const tag = (_strings: TemplateStringsArray, ...values: unknown[]) => {
    for (const value of values) {
      if (!(value && typeof value === 'object' && FRAGMENT in value)) params.push(value)
    }
    return Object.assign(Promise.resolve([]), { [FRAGMENT]: true })
  }
  const sql = Object.assign(tag, { begin: async (fn: (tx: typeof tag) => Promise<unknown>) => fn(tag) })
  return { sql: sql as unknown as postgres.Sql, params }
}

const at = new Date('2026-12-02T04:34:10Z')

const post: ThicknessPost = {
  messageId: 'p1',
  groupJid: 'qc@g.us',
  senderJid: 'anjali@s.whatsapp.net',
  senderName: 'Anjali Suresh',
  postedAt: at,
  receivedAt: at,
  kind: 'photo',
  caption: null,
  raw: { key: { id: 'p1' }, message: { imageMessage: { url: 'https://mmg.whatsapp.net/x' } } },
  checkId: null,
}

const check: ThicknessCheck = {
  id: 'tc-p1',
  groupJid: 'qc@g.us',
  senderJid: 'anjali@s.whatsapp.net',
  senderName: 'Anjali Suresh',
  istDate: '2026-12-02',
  startedAt: at,
  endedAt: at,
  status: 'reported',
  stage: 'rm',
  stageSource: 'caption',
  caption: 'RM thickness',
  jevChoice: null,
  jevProbability: null,
  targetId: 't1',
  target: { min: 1.8, max: 2.2, mean: 2 },
  photos: 1,
  skipped: 0,
  stats: { n: 3, mean: 2, sd: 0.1, min: 1.9, max: 2.1, outOfBand: 0, expectedOffPct: 4.6, offTarget: 0 },
  reportText: 'report',
  alertText: null,
  readings: [{ seq: 1, messageId: 'p1', valueMm: 2, status: 'read', note: null, fileKey: null }],
}

function expectPlain(params: unknown[]) {
  expect(params.length).toBeGreaterThan(0)
  for (const value of params) expect(value === null || typeof value === 'string' || typeof value === 'number').toBe(true)
}

describe('the Postgres thickness store parameters', () => {
  it('sends times and the raw message as text', async () => {
    const { sql, params } = recordingSql()
    const store = new PgThicknessStore(sql)
    await store.saveTarget({
      id: 't1',
      groupJid: 'qc@g.us',
      senderJid: 'anjali@s.whatsapp.net',
      postedAt: at,
      istDate: '2026-12-02',
      brands: 'Tata Fabsta',
      rm: { min: 1.8, max: 2.2, mean: 2 },
      fg: { min: 1.5, max: 1.8, mean: 1.65 },
      rawText: 'Thickness for Tata Fabsta',
    })
    await store.targetFor('rm', at)
    await store.savePost(post)
    await store.savePost({ ...post, messageId: 'c1', kind: 'caption', caption: 'RM thickness', raw: null })
    await store.captionsSince(at)
    await store.claimPosts('qc@g.us', 'anjali@s.whatsapp.net', at, 'tc-p1')
    await store.saveCheck(check)
    expectPlain(params)
    expect(params).toContain('2026-12-02T04:34:10.000Z')
    expect(params).toContain(JSON.stringify(post.raw))
  })
})
