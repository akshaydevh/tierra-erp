import sharp from 'sharp'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { AgentDeps } from '../agent/deps'
import { ensureTierraPrefix } from '../agent/send'
import { MemoryStore } from '../db/memory'
import { runDueJobs } from '../jobs/worker'
import type { EvolutionClient } from '../whatsapp/evolution'
import type { IncomingMessage } from '../whatsapp/parse'
import type { BurstClassifier } from './classify'
import type { CaliperRead, CaliperReader } from './reader'
import { MemoryThicknessStore } from './store'
import { albumOf, noteThicknessPost, recoverTargets, splitBurst } from './workflow'
import type { ThicknessPost } from './store'

const QC = '120363000000002@g.us'
const REPORT = '120363000000009@g.us'
const OTHER = '120363000000005@g.us'
const ANJALI = '919800000011@s.whatsapp.net'
const ADMIN_PHONE = '919800000099'
const T0 = new Date('2026-12-01T11:00:00+05:30')

/** JP's sample RM album (1 Dec 2026). */
const RM_VALUES = [1.65, 1.74, 1.76, 1.76, 1.71, 1.74, 1.71, 1.71, 1.63, 1.79]
const TARGET_POST = "*Thickness for Let's try*\n\n_Targeted thickness_\n\nRM :  *1.5mm - 1.8mm*\nFG :   *1.2mm - 1.5mm*"

let PHOTO_BASE64 = ''
beforeAll(async () => {
  PHOTO_BASE64 = (await sharp({ create: { width: 900, height: 1600, channels: 3, background: '#9a9a9a' } }).jpeg().toBuffer()).toString('base64')
})

const reads = (values: Array<number | null>): CaliperRead[] =>
  values.map((value, index) => ({ photo: index + 1, caliper: true, valueMm: value, note: value === null ? 'not clear' : null }))

async function setup(options: { classify?: BurstClassifier | null; read?: CaliperReader; reportGroup?: boolean } = {}) {
  const store = new MemoryStore('hash')
  const thickness = new MemoryThicknessStore()
  const sent: Array<{ number: string; text: string }> = []
  const clock = { now: new Date(T0) }
  const evolution = {
    fetchAllGroups: async () => [
      { id: QC, subject: 'Qc Dept Tierra', size: 30 },
      { id: REPORT, subject: 'Tierra Thickness SD', size: 4 },
      { id: OTHER, subject: 'Tierra - Production', size: 40 },
    ],
    downloadMedia: vi.fn(async () => ({ base64: PHOTO_BASE64, mimeType: 'image/jpeg', fileName: 'photo.jpg' })),
    sendText: async (number: string, text: string) => {
      sent.push({ number, text })
      return { messageId: `out-${sent.length}` }
    },
  } as unknown as EvolutionClient
  const read = vi.fn(options.read ?? (async (photos: Buffer[]) => reads(RM_VALUES.slice(0, photos.length))))
  const classify = options.classify === undefined ? vi.fn<BurstClassifier>(async () => ({ choice: 'rm_reading', probability: 0.95 })) : options.classify
  const deps = {
    store,
    evolution,
    sapSql: (() => []) as unknown as AgentDeps['sapSql'],
    enqueue: async (job) => Boolean(await store.enqueueJob(job)),
    botMode: 'dedicated',
    now: () => clock.now,
    thickness: { store: thickness, classify, readCaliper: read },
  } as AgentDeps
  if (options.reportGroup !== false) await store.saveWaGroup(REPORT, { subject: 'Tierra Thickness SD', processes: ['thickness_report'] })
  const admin = (await store.listAccountLinks()).find((account) => account.role === 'admin')!
  await store.saveRelation({ userId: admin.id, phoneNumber: ADMIN_PHONE })
  return { deps, store, thickness, sent, clock, read, classify, evolution }
}

let counter = 0
function post(text: string | null, options: { kind?: 'image' | 'text'; at?: Date; remoteJid?: string; sender?: string; albumId?: string } = {}): IncomingMessage {
  counter += 1
  const at = options.at ?? T0
  return {
    id: `msg-${counter}`,
    remoteJid: options.remoteJid ?? QC,
    fromMe: false,
    text,
    quotedText: null,
    quotedId: null,
    quotedParticipant: null,
    mentionedJids: [],
    participantJid: '211234567890@lid',
    participantAltJid: options.sender ?? ANJALI,
    aliasJid: null,
    control: false,
    kind: options.kind ?? 'image',
    reaction: null,
    pdf: null,
    raw: {
      key: { id: `msg-${counter}` },
      pushName: '~ Anjali Suresh',
      messageTimestamp: Math.floor(at.getTime() / 1000),
      // WhatsApp marks each photo of an album with the album's message (as the webhook sent it on 9 Dec 2026)
      message: options.albumId
        ? { imageMessage: {}, messageContextInfo: { messageAssociation: { associationType: 1, parentMessageKey: { id: options.albumId, fromMe: true } } } }
        : { imageMessage: {} },
    },
    embeddedBase64: null,
  }
}

/** QC sends an album: one message per photo, the caption on the last. */
async function album(ctx: Awaited<ReturnType<typeof setup>>, count: number, caption: string | null, options: { remoteJid?: string; albumId?: string } = {}) {
  for (let index = 0; index < count; index += 1) {
    ctx.clock.now = new Date(ctx.clock.now.getTime() + 1000)
    await noteThicknessPost(ctx.deps, post(index === count - 1 ? caption : null, { at: new Date(T0.getTime() + 60_000), ...options }))
  }
}

async function settle(ctx: Awaited<ReturnType<typeof setup>>) {
  ctx.clock.now = new Date(ctx.clock.now.getTime() + 3 * 60_000)
  await runDueJobs(ctx.deps, ctx.clock.now)
}

describe('slice-thickness SD from the QC group', () => {
  it('saves the target, reads the RM album once, posts the report in the report group and alerts the admin', async () => {
    const ctx = await setup()
    await noteThicknessPost(ctx.deps, post(TARGET_POST, { kind: 'text' }))
    await album(ctx, 10, 'RM Thickness')
    await settle(ctx)

    expect(ctx.read).toHaveBeenCalledTimes(1)
    expect(ctx.read.mock.calls[0][0]).toHaveLength(10)
    const [check] = [...ctx.thickness.checks.values()]
    expect(check).toMatchObject({ status: 'reported', stage: 'rm', stageSource: 'caption', photos: 10, skipped: 0 })
    expect(check.stats).toMatchObject({ n: 10, mean: 1.72, sd: 0.05, expectedOffPct: 5.4 })

    const report = [
      "*RM Thickness* · Let's try",
      '11:01 AM · Anjali Suresh',
      '🎯 Target: 1.50–1.80 mm (mean 1.65)',
      '📊 Mean: 1.72 mm',
      '📏 Band: all 10 inside · about 5.4% expected off-band ⚠️',
      'Readings (10)',
      '```',
      '1.65  1.74  1.76  1.76  1.71',
      '1.74  1.71  1.71  1.63  1.79',
      '',
      'Low   1.63  (photo 9)',
      'High  1.79  (photo 10)',
      'SD    0.05',
      '```',
    ].join('\n')
    expect(ctx.sent.find((row) => row.number === REPORT)?.text).toBe(ensureTierraPrefix(report))
    const alert = ctx.sent.find((row) => row.number === ADMIN_PHONE)?.text ?? ''
    expect(alert).toContain('⚠️ *Thickness alert* · RM · 11:01 AM')
    expect(alert).toContain('About 5.4% of slices are expected outside the band (alert above 5%).')
    expect(alert).toContain('Posted by Anjali Suresh in Qc Dept Tierra.')
    // nothing is posted in the QC group itself
    expect(ctx.sent.some((row) => row.number === QC)).toBe(false)
    expect(ctx.sent).toHaveLength(2)
  })

  it('does not alert when the expected off-band share is within 5%', async () => {
    const ctx = await setup({ read: async () => reads([1.66, 1.7, 1.62, 1.79, 1.64, 1.63, 1.66, 1.59, 1.64, 1.57]) })
    await noteThicknessPost(ctx.deps, post(TARGET_POST, { kind: 'text' }))
    await album(ctx, 10, 'RM Thickness')
    await settle(ctx)
    expect(ctx.sent.map((row) => row.number)).toEqual([REPORT])
    expect(ctx.sent[0].text).toContain('📏 Band: all 10 inside · about 1.4% expected off-band\n')
    // the SD (0.061) is still over 0.05 mm: flagged in the report, but no DM to the admin
    expect(ctx.sent[0].text).toContain('SD    0.06  ⚠️ above 0.05\n')
  })

  it('takes a target QC posts just after the album over yesterday\'s (Albin, 9 Dec 2026)', async () => {
    const ctx = await setup()
    await noteThicknessPost(ctx.deps, post(TARGET_POST, { kind: 'text', at: new Date('2026-11-30T09:00:00+05:30') }))
    await album(ctx, 10, 'RM thickness')
    // the album's photos are at 11:01:00; the target follows half a minute later, before the burst is read
    await noteThicknessPost(ctx.deps, post('Targeted RM thickness 1.6 mm', { kind: 'text', at: new Date(T0.getTime() + 90_000) }))
    await settle(ctx)
    const report = ctx.sent.find((row) => row.number === REPORT)?.text ?? ''
    expect(report).toContain('*RM Thickness*\n11:01 AM · Anjali Suresh\n🎯 Target: 1.60 mm\nReadings (10)')
    expect([...ctx.thickness.checks.values()][0]).toMatchObject({ status: 'reported', target: { min: null, max: null, mean: 1.6 }, caption: 'RM thickness' })
  })

  it('reads the RM and FG albums QC sends back to back as two checks (prabhath, 9 Dec 2026)', async () => {
    const ctx = await setup()
    const fg = [1.28, 1.26, 1.41, 1.41, 1.46, 1.26, 1.48, 1.31, 1.37, 1.39]
    ctx.read.mockImplementationOnce(async () => reads(RM_VALUES)).mockImplementationOnce(async () => reads(fg))
    await noteThicknessPost(ctx.deps, post('Targeted Rm thickness 1.6 mm', { kind: 'text' }))
    await album(ctx, 10, 'RM Thickness', { albumId: 'ALBUM-RM' })
    await noteThicknessPost(ctx.deps, post('Targeted FG thickness 1.3 mm', { kind: 'text' }))
    // 40 s later, well inside one burst
    await album(ctx, 10, 'FG Thickness', { albumId: 'ALBUM-FG' })
    await settle(ctx)

    expect(ctx.read).toHaveBeenCalledTimes(2)
    expect(ctx.read.mock.calls.map((call) => call[0].length)).toEqual([10, 10])
    const checks = [...ctx.thickness.checks.values()].sort((a, b) => a.id.localeCompare(b.id))
    expect(checks.map((check) => [check.stage, check.photos, check.caption, check.status])).toEqual(
      expect.arrayContaining([
        ['rm', 10, 'RM Thickness', 'reported'],
        ['fg', 10, 'FG Thickness', 'reported'],
      ]),
    )
    expect(checks.find((check) => check.stage === 'fg')?.readings.map((reading) => reading.valueMm)).toEqual(fg)
    const reports = ctx.sent.filter((row) => row.number === REPORT).map((row) => row.text)
    expect(reports).toHaveLength(2)
    expect(reports[0]).toContain('*RM Thickness*')
    expect(reports[0]).toContain('🎯 Target: 1.60 mm\nReadings (10)')
    expect(reports[1]).toContain('*FG Thickness*')
    expect(reports[1]).toContain('🎯 Target: 1.30 mm\nReadings (10)')

    // the job runs again (a retry): nothing is read or sent twice
    await runDueJobs(ctx.deps, new Date(ctx.clock.now.getTime() + 60 * 60_000))
    expect(ctx.read).toHaveBeenCalledTimes(2)
    expect(ctx.sent.filter((row) => row.number === REPORT)).toHaveLength(2)
  })

  it('saves at start-up the target posts noted earlier as captions, so later albums use them (9 Dec 2026)', async () => {
    const ctx = await setup()
    await noteThicknessPost(ctx.deps, post(TARGET_POST, { kind: 'text', at: new Date('2026-11-30T09:00:00+05:30') }))
    // the morning's target, noted as a caption before the parser knew the one-line format, and an album caption
    const noted = { groupJid: QC, senderJid: ANJALI, senderName: 'Albin', receivedAt: T0, kind: 'caption' as const, raw: null, checkId: 'tc-old' }
    await ctx.thickness.savePost({ ...noted, messageId: 'old-target', postedAt: new Date(T0.getTime() - 30 * 60_000), caption: 'Targeted RM thickness 1.6 mm' })
    await ctx.thickness.savePost({ ...noted, messageId: 'old-caption', postedAt: new Date(T0.getTime() - 31 * 60_000), caption: 'RM thickness' })
    expect(await recoverTargets(ctx.thickness, new Date(T0.getTime() - 24 * 60 * 60_000))).toBe(1)
    expect(await recoverTargets(ctx.thickness, new Date(T0.getTime() - 24 * 60 * 60_000))).toBe(0)
    await album(ctx, 10, 'RM thickness')
    await settle(ctx)
    expect(ctx.sent.find((row) => row.number === REPORT)?.text).toContain('*RM Thickness*\n11:01 AM · Anjali Suresh\n🎯 Target: 1.60 mm\nReadings (10)')
  })

  it('shows yesterday\'s target labelled without alerting, and ignores an older one', async () => {
    const yesterday = await setup()
    await noteThicknessPost(yesterday.deps, post(TARGET_POST, { kind: 'text', at: new Date('2026-11-30T09:00:00+05:30') }))
    await album(yesterday, 10, 'RM Thickness')
    await settle(yesterday)
    expect(yesterday.sent.map((row) => row.number)).toEqual([REPORT])
    expect(yesterday.sent[0].text).toContain("*RM Thickness* · Let's try")
    expect(yesterday.sent[0].text).toContain('🎯 Target: 1.50–1.80 mm (mean 1.65) · posted 30 Nov, none today')
    expect(yesterday.sent[0].text).toContain('about 5.4% expected off-band ⚠️')

    const older = await setup()
    await noteThicknessPost(older.deps, post(TARGET_POST, { kind: 'text', at: new Date('2026-11-28T09:00:00+05:30') }))
    await album(older, 10, 'RM Thickness')
    await settle(older)
    expect(older.sent[0].text).toContain('🎯 Target: none posted yet')
    expect(older.sent[0].text).not.toContain('📏 Band')
  })

  it('takes the stage from the caption, whatever the photos look like (prabhath\'s RM album, 5 Dec 2026)', async () => {
    // Jev would have called these fried chips; it is not even asked when the caption names the stage
    const classify = vi.fn<BurstClassifier>(async () => ({ choice: 'fg_reading', probability: 0.95 }))
    const ctx = await setup({ classify })
    await noteThicknessPost(ctx.deps, post(TARGET_POST, { kind: 'text' }))
    await album(ctx, 10, 'RM thickness')
    await settle(ctx)
    expect(classify).not.toHaveBeenCalled()
    expect([...ctx.thickness.checks.values()][0]).toMatchObject({ status: 'reported', stage: 'rm', stageSource: 'caption', jevChoice: null })
    const report = ctx.sent.find((row) => row.number === REPORT)?.text ?? ''
    expect(report).toContain("*RM Thickness* · Let's try")
    expect(report).toContain('🎯 Target: 1.50–1.80 mm')
    expect(report).not.toContain('ℹ️')

    const fg = await setup({ classify: async () => ({ choice: 'rm_reading', probability: 0.95 }) })
    await album(fg, 10, 'FG thickness')
    await settle(fg)
    expect([...fg.thickness.checks.values()][0]).toMatchObject({ stage: 'fg', stageSource: 'caption' })
  })

  it('tells the report group and Qc Dept when thickness photos come without RM or FG in the caption, and reads nothing', async () => {
    const ctx = await setup({ classify: async () => ({ choice: 'fg_reading', probability: 0.92 }) })
    await album(ctx, 10, null)
    await settle(ctx)
    expect(ctx.read).not.toHaveBeenCalled()
    expect([...ctx.thickness.checks.values()][0]).toMatchObject({ status: 'no_caption', stage: null, stats: null, jevChoice: 'fg_reading', caption: null })
    expect(ctx.sent.map((row) => row.number).sort()).toEqual([QC, REPORT].sort())
    expect(ctx.sent[0].text).toBe(ctx.sent[1].text)
    expect(ctx.sent[0].text).toBe(
      ensureTierraPrefix(
        [
          '*Thickness* · caption missing',
          '11:01 AM · Anjali Suresh',
          '⚠️ 10 photos of thickness readings, but there was no caption, so they were not read.',
          'Please send them again with the caption *RM thickness* or *FG thickness*.',
        ].join('\n'),
      ),
    )

    // a thickness caption without the stage says so on its own, Jev or not
    const vague = await setup({ classify: null })
    await album(vague, 4, 'Thickness')
    await settle(vague)
    expect([...vague.thickness.checks.values()][0]).toMatchObject({ status: 'no_caption' })
    expect(vague.sent[0].text).toContain('⚠️ 4 photos of thickness readings, but the caption "Thickness" does not say RM or FG, so they were not read.')

    // Qc Dept also set to get the reports: the note still goes there once
    const both = await setup({ classify: async () => ({ choice: 'rm_reading', probability: 0.9 }) })
    await both.store.saveWaGroup(QC, { subject: 'Qc Dept Tierra', processes: ['thickness_watch', 'thickness_report'] })
    await album(both, 10, null)
    await settle(both)
    expect(both.sent.map((row) => row.number).sort()).toEqual([QC, REPORT].sort())
  })

  it('reads readings captioned just "RM" or "FG" as that stage, once Jev sees caliper readings', async () => {
    const ctx = await setup({ classify: async () => ({ choice: 'fg_reading', probability: 0.9 }) })
    await album(ctx, 10, 'RM')
    await settle(ctx)
    expect([...ctx.thickness.checks.values()][0]).toMatchObject({ status: 'reported', stage: 'rm', stageSource: 'caption', jevChoice: 'fg_reading' })
    expect(ctx.sent[0].text).toContain('*RM Thickness*')
  })

  it('stays quiet about uncaptioned photos Jev is unsure of, or cannot check', async () => {
    const unsure = await setup({ classify: async () => ({ choice: 'rm_reading', probability: 0.5 }) })
    await album(unsure, 10, null)
    await settle(unsure)
    expect([...unsure.thickness.checks.values()][0]).toMatchObject({ status: 'not_thickness', jevProbability: 0.5 })
    expect(unsure.sent).toEqual([])

    const failing = await setup({
      classify: async () => {
        throw new Error('TypeSafe down')
      },
    })
    await album(failing, 10, null)
    await settle(failing)
    expect([...failing.thickness.checks.values()][0]).toMatchObject({ status: 'not_thickness', jevChoice: null })
    expect(failing.sent).toEqual([])
  })

  it('leaves other photos alone: no reading, no post', async () => {
    const ctx = await setup({ classify: async () => ({ choice: 'other', probability: 0.9 }) })
    await album(ctx, 2, 'P2 Airfill 58')
    await settle(ctx)
    expect(ctx.read).not.toHaveBeenCalled()
    expect([...ctx.thickness.checks.values()][0]).toMatchObject({ status: 'not_thickness', photos: 2 })
    expect(ctx.sent).toEqual([])
  })

  it('works out the numbers from the readable photos and says which were left out', async () => {
    const ctx = await setup({ read: async () => reads([1.65, null, 1.76, 1.76, 1.71, 1.74, 1.71, 1.71, null, 1.79]) })
    await album(ctx, 10, 'RM Thickness')
    await settle(ctx)
    const report = ctx.sent[0].text
    expect(report).toContain('Readings (8)\n```\n1.65  1.76  1.76  1.71  1.74\n1.71  1.71  1.79\n')
    expect(report).toContain('Low   1.65  (photo 1)\nHigh  1.79  (photo 10)')
    expect(report.endsWith('⚠️ Photo Id skipped: 2 (not clear), 9 (not clear)')).toBe(true)
  })

  it('posts a short note when fewer than three photos can be read, and keeps who read each one', async () => {
    const sources: Record<number, string> = { 1: 'Snap 0.86', 3: 'claude-sonnet-5-5, Snap 1.62 at 0.41' }
    const ctx = await setup({ read: async () => reads([1.65, null, 1.7, null, null]).map((read) => ({ ...read, source: sources[read.photo] ?? 'claude-sonnet-5-5' })) })
    await album(ctx, 5, 'RM Thickness')
    await settle(ctx)
    const check = [...ctx.thickness.checks.values()][0]
    expect(check).toMatchObject({ status: 'too_few', stats: null })
    expect(check.readings.map((reading) => reading.note)).toEqual(['Snap 0.86', 'not clear', 'claude-sonnet-5-5, Snap 1.62 at 0.41', 'not clear', 'not clear'])
    expect(ctx.sent[0].text).toContain('Only 2 photos could be read (1.65  1.70), so no mean or SD.')
    expect(ctx.sent[0].text).toContain('⚠️ Photo Id skipped: 2 (not clear), 4 (not clear), 5 (not clear)')
    expect(ctx.sent[0].text).not.toContain('Snap')
  })

  it('ignores groups without the thickness readings process, and needs a report group to post', async () => {
    const ctx = await setup()
    await album(ctx, 10, 'RM Thickness', { remoteJid: OTHER })
    await settle(ctx)
    expect(ctx.thickness.posts.size).toBe(0)

    const silent = await setup({ reportGroup: false })
    await album(silent, 10, 'RM Thickness')
    await settle(silent)
    expect([...silent.thickness.checks.values()][0]).toMatchObject({ status: 'reported' })
    expect(silent.sent.filter((row) => row.number !== ADMIN_PHONE)).toEqual([])
  })

  it('notes a webhook message once even when it is delivered twice', async () => {
    const ctx = await setup()
    const message = post('RM Thickness')
    await noteThicknessPost(ctx.deps, message)
    await noteThicknessPost(ctx.deps, message)
    expect(ctx.thickness.posts.size).toBe(1)
  })
})

describe('a burst as its albums', () => {
  const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000)
  let n = 0
  const photo = (albumId: string | null, caption: string | null = null): ThicknessPost => {
    n += 1
    return {
      messageId: `p${n}`,
      groupJid: QC,
      senderJid: ANJALI,
      senderName: null,
      postedAt: at(n),
      receivedAt: at(n),
      kind: 'photo',
      caption,
      raw: albumId ? { message: { messageContextInfo: { messageAssociation: { associationType: 1, parentMessageKey: { id: albumId } } } } } : { message: {} },
      checkId: null,
    }
  }
  const text = (caption: string): ThicknessPost => ({ ...photo(null, caption), kind: 'caption', raw: null })
  const ids = (albums: ThicknessPost[][]) => albums.map((posts) => posts.map((item) => item.caption ?? item.messageId.replace(/\d+/, '')).join(' '))

  it('finds the album a photo came in', () => {
    expect(albumOf({ message: { messageContextInfo: { messageAssociation: { associationType: 1, parentMessageKey: { id: 'A1' } } } } })).toBe('A1')
    expect(albumOf({ message: { messageContextInfo: { messageAssociation: { parentMessageKey: { id: 'A1' } } } } })).toBe('A1')
    // another kind of association is not an album
    expect(albumOf({ message: { messageContextInfo: { messageAssociation: { associationType: 3, parentMessageKey: { id: 'A1' } } } } })).toBeNull()
    expect(albumOf({ message: { imageMessage: {} } })).toBeNull()
    expect(albumOf(null)).toBeNull()
  })

  it('keeps each WhatsApp album apart, and photos sent one by one together', () => {
    expect(ids(splitBurst([photo('A', 'RM Thickness'), photo('A'), photo('B', 'FG Thickness'), photo('B')]))).toEqual(['RM Thickness p', 'FG Thickness p'])
    expect(ids(splitBurst([photo(null), photo(null), photo(null)]))).toEqual(['p p p'])
    // single photos: a caption naming the other stage starts the next check
    expect(ids(splitBurst([photo(null, 'RM thickness'), photo(null), photo(null, 'FG thickness'), photo(null)]))).toEqual(['RM thickness p', 'FG thickness p'])
    // single photos around an album stay apart from it
    expect(splitBurst([photo(null), photo('A'), photo('A'), photo(null)]).map((posts) => posts.length)).toEqual([1, 2, 1])
  })

  it('puts a caption sent as text with the album it belongs to', () => {
    // after an uncaptioned album: that album
    expect(ids(splitBurst([photo('A'), photo('A'), text('RM thickness'), photo('B', 'FG thickness')]))).toEqual(['p p RM thickness', 'FG thickness'])
    // before the first album: that album
    expect(ids(splitBurst([text('RM thickness'), photo('A'), photo('A')]))).toEqual(['RM thickness p p'])
    // the album before already has its stage: the next one
    expect(ids(splitBurst([photo('A', 'RM thickness'), text('FG thickness'), photo('B'), photo('B')]))).toEqual(['RM thickness', 'FG thickness p p'])
    // text only, no photo: one group, as before
    expect(ids(splitBurst([text('RM thickness')]))).toEqual(['RM thickness'])
    expect(splitBurst([])).toEqual([])
  })
})
