import type { ExpectStatic } from 'vitest'
import type { ThicknessCheck, ThicknessPost, ThicknessStore } from '../thickness/store'

const QC = 'qc@g.us'
const OTHER = 'other@g.us'
const ANJALI = '919800000011@s.whatsapp.net'
const VISHNU = '919800000012@s.whatsapp.net'

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 5, minute))

function post(messageId: string, minute: number, overrides: Partial<ThicknessPost> = {}): ThicknessPost {
  return {
    messageId,
    groupJid: QC,
    senderJid: ANJALI,
    senderName: 'Anjali Suresh',
    postedAt: at(minute),
    receivedAt: at(minute),
    kind: 'photo',
    caption: null,
    raw: { key: { id: messageId }, message: { imageMessage: { url: 'https://mmg.whatsapp.net/x' } } },
    checkId: null,
    ...overrides,
  }
}

/** The behaviour both thickness stores share (memory in unit tests, Postgres in pg tests). */
export async function thicknessStoreContract(store: ThicknessStore, expect: ExpectStatic): Promise<void> {
  // targets: the latest one for the stage, at or before the time asked
  const base = { groupJid: QC, senderJid: ANJALI, istDate: '2026-12-01', rawText: 'Thickness for MOM' }
  expect(await store.saveTarget({ ...base, id: 't1', postedAt: at(0), brands: 'MOM', rm: { min: 1.5, max: 1.8, mean: 1.65 }, fg: { min: 1.2, max: 1.5, mean: 1.35 } })).toBe(true)
  expect(await store.saveTarget({ ...base, id: 't1', postedAt: at(0), brands: 'MOM', rm: null, fg: null })).toBe(false)
  await store.saveTarget({ ...base, id: 't2', postedAt: at(30), brands: 'US Mandate', rm: { min: null, max: null, mean: 2.4 }, fg: null })
  await store.saveTarget({ ...base, id: 't3', postedAt: at(50), brands: 'Tata', rm: { min: 1.8, max: 2.2, mean: 2 }, fg: null, groupJid: OTHER })
  expect((await store.targetFor('rm', at(10)))?.id).toBe('t1')
  expect(await store.targetFor('rm', at(40))).toMatchObject({ id: 't2', brands: 'US Mandate', rm: { min: null, max: null, mean: 2.4 }, fg: null, istDate: '2026-12-01' })
  expect((await store.targetFor('fg', at(40)))?.fg).toEqual({ min: 1.2, max: 1.5, mean: 1.35 })
  expect(await store.targetFor('rm', new Date(Date.UTC(2026, 10, 30)))).toBeNull()
  // a target forwarded into another thickness group counts too
  expect((await store.targetFor('rm', at(60)))?.id).toBe('t3')
  expect((await store.targetFor('fg', at(60)))?.id).toBe('t1')

  // posts: saved once, claimed by one check, in the order they arrived
  expect(await store.savePost(post('p2', 2))).toBe(true)
  expect(await store.savePost(post('p1', 1))).toBe(true)
  expect(await store.savePost(post('p1', 1))).toBe(false)
  await store.savePost(post('c1', 3, { kind: 'caption', caption: 'RM Thickness', raw: null }))
  await store.savePost(post('v1', 3, { senderJid: VISHNU }))
  expect((await store.captionsSince(at(0))).map((row) => row.messageId)).toEqual(['c1'])
  expect(await store.captionsSince(at(4))).toEqual([])
  expect(await store.latestReceivedAt(QC, ANJALI)).toEqual(at(3))
  expect(await store.latestReceivedAt(QC, 'nobody@s.whatsapp.net')).toBeNull()

  const claimed = await store.claimPosts(QC, ANJALI, at(0), 'tc-a')
  expect(claimed.map((row) => row.messageId)).toEqual(['p1', 'p2', 'c1'])
  expect(claimed[0]).toMatchObject({ checkId: 'tc-a', kind: 'photo', senderName: 'Anjali Suresh', raw: { key: { id: 'p1' } } })
  expect(claimed[2]).toMatchObject({ kind: 'caption', caption: 'RM Thickness', raw: null })
  expect(await store.claimPosts(QC, ANJALI, at(0), 'tc-b')).toEqual([])
  expect((await store.claimPosts(QC, ANJALI, at(0), 'tc-a')).length).toBe(3)
  expect((await store.claimPosts(QC, VISHNU, at(5), 'tc-v')).length).toBe(0)

  // checks: saved with their readings, saved again replaces them
  const check: ThicknessCheck = {
    id: 'tc-a',
    groupJid: QC,
    senderJid: ANJALI,
    senderName: 'Anjali Suresh',
    istDate: '2026-12-01',
    startedAt: at(1),
    endedAt: at(3),
    status: 'reported',
    stage: 'rm',
    stageSource: 'jev',
    caption: 'RM Thickness',
    jevChoice: 'rm_reading',
    jevProbability: 0.95,
    targetId: 't1',
    target: { min: 1.5, max: 1.8, mean: 1.65 },
    photos: 2,
    skipped: 1,
    stats: { n: 3, mean: 1.7, sd: 0.05, min: 1.65, max: 1.75, outOfBand: 0, expectedOffPct: 3.2, offTarget: 0.05 },
    reportText: '*RM thickness*',
    alertText: null,
    readings: [
      { seq: 1, messageId: 'p1', valueMm: 1.65, status: 'read', note: null, fileKey: 'thickness/2026-12-01/p1.jpg' },
      { seq: 2, messageId: 'p2', valueMm: null, status: 'skipped', note: 'not clear', fileKey: null },
    ],
  }
  await store.saveCheck(check)
  expect(await store.getCheck('tc-a')).toEqual(check)
  const updated: ThicknessCheck = { ...check, status: 'too_few', stats: null, readings: [check.readings[0]], alertText: 'alert' }
  await store.saveCheck(updated)
  expect(await store.getCheck('tc-a')).toEqual(updated)
  expect(await store.getCheck('missing')).toBeNull()
}
