import type { AgentDeps } from '../agent/deps'
import { knownGroup } from '../agent/groups'
import { istToday } from '../agent/refs'
import { ensureTierraPrefix, sendDm } from '../agent/send'
import { hasProcess } from '../domain/group-processes'
import { holderForRole } from '../domain/routing'
import { isBotEcho } from '../whatsapp/brand'
import { deliveryAddress, isGroupJid, withoutMedia, type IncomingMessage } from '../whatsapp/parse'
import { JEV_FLOOR, type BurstClassifier, type BurstVerdict } from './classify'
import { fitsTypesafe, preparePhoto, type PreparedPhoto } from './images'
import type { CaliperReader } from './reader'
import { alertText, noCaptionText, reportText, type ReportInput } from './report'
import { checkStats, needsAlert, MIN_READINGS } from './stats'
import type { ThicknessCheck, ThicknessPost, ThicknessReading, ThicknessStore } from './store'
import { captionStage, isThicknessCaption, parseTarget, stageWord, type Stage } from './target'

// Slice-thickness SD (agreed with JP 2026-12-01; Settings → WhatsApp groups):
// - In a group with the thickness_watch process (Qc Dept by default), QC's "Thickness for …" post is saved as the
//   day's target, and every photo (or thickness caption sent as text) is noted.
// - Each post queues a burst job QUIET_MS later. The job of the sender's last post takes their recent posts as one
//   burst and splits it into its WhatsApp albums: each album is its own check (2026-12-09: the RM and FG albums came
//   40 s apart and were read as one RM album of 20). QC's caption decides RM or FG; the photos never overrule it
//   (JP 2026-12-05: Jev called an RM album FG).
//   Without RM or FG in the caption the burst is not read: when the caption is about thickness, or TypeSafe Jev sees
//   caliper readings in two of the photos, the report groups and the group the photos came in (Qc Dept) are told the
//   caption is missing; other photos are left alone. A thickness burst is read photo by photo by the vision model.
// - The readings, average, SD and expected off-band share go to every group with the thickness_report process. When
//   more than 5% of slices are expected off-band, the admin gets a DM.

export type ThicknessDeps = {
  store: ThicknessStore
  /** Null without TYPESAFE_API_KEY: the caption alone decides what a burst is. */
  classify: BurstClassifier | null
  /** Null without ANTHROPIC_API_KEY or OPENAI_API_KEY: bursts are noted but not read. */
  readCaliper: CaliperReader | null
}

export const JOB_THICKNESS_BURST = 'thickness.burst'
export const JOB_THICKNESS_SEND = 'thickness.send'
export const JOB_THICKNESS_ALERT = 'thickness.alert'
export const THICKNESS_REPORT_PURPOSE = 'thickness_report'
export const THICKNESS_ALERT_PURPOSE = 'thickness_alert'

/** A burst ends when the sender has posted nothing for this long. */
export const QUIET_MS = 90_000
/** How far back from the sender's last post a burst reaches. */
export const WINDOW_MS = 20 * 60_000
/**
 * A target posted this soon after the album still counts for it: QC often sends the target right after the photos
 * (2026-12-09: "Targeted RM thickness 1.6 mm" seconds after the RM album).
 */
export const TARGET_AFTER_MS = 10 * 60_000

type BurstPayload = { groupJid: string; senderJid: string; messageId: string; receivedAt: string }

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/** WhatsApp's own timestamp for the message (seconds), when the webhook carries one. */
export function messageTime(raw: unknown): Date | null {
  const stamp = record(raw)?.messageTimestamp
  const seconds = typeof stamp === 'number' ? stamp : typeof stamp === 'string' ? Number(stamp) : Number(record(stamp)?.low)
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : null
}

function pushName(raw: unknown): string | null {
  const name = record(raw)?.pushName
  return typeof name === 'string' && name.trim() ? name.trim().replace(/^~\s*/, '').slice(0, 80) : null
}

/**
 * Called for every webhook message before the audience check: notes a target post, a photo or a thickness caption in
 * a thickness_watch group. Never throws into the webhook.
 */
export async function noteThicknessPost(deps: AgentDeps, message: IncomingMessage): Promise<void> {
  const thickness = deps.thickness
  if (!thickness || !isGroupJid(message.remoteJid) || message.fromMe || message.control || message.reaction) return
  const isPhoto = message.kind === 'image'
  const text = message.text
  if (!isPhoto && !(text && /thick/i.test(text))) return
  if (isBotEcho(text)) return
  const senderJid = message.participantAltJid ?? message.participantJid
  if (!senderJid) return
  try {
    const group = await knownGroup(deps, message.remoteJid)
    if (!hasProcess(group, 'thickness_watch')) return
    const receivedAt = deps.now()
    const postedAt = messageTime(message.raw) ?? receivedAt
    if (!isPhoto) {
      const target = parseTarget(text)
      if (target) {
        await thickness.store.saveTarget({
          ...target,
          id: message.id,
          groupJid: message.remoteJid,
          senderJid,
          postedAt,
          istDate: istToday(postedAt),
          rawText: text ?? '',
        })
        return
      }
      if (!isThicknessCaption(text)) return
    }
    const saved = await thickness.store.savePost({
      messageId: message.id,
      groupJid: message.remoteJid,
      senderJid,
      senderName: pushName(message.raw),
      postedAt,
      receivedAt,
      kind: isPhoto ? 'photo' : 'caption',
      caption: text,
      raw: isPhoto ? withoutMedia(message).raw : null,
      checkId: null,
    })
    if (!saved) return
    await deps.enqueue({
      kind: JOB_THICKNESS_BURST,
      payload: { groupJid: message.remoteJid, senderJid, messageId: message.id, receivedAt: receivedAt.toISOString() },
      runAfter: new Date(receivedAt.getTime() + QUIET_MS),
      idempotencyKey: `thickness-burst:${message.id}`,
      maxAttempts: 3,
    })
  } catch (error) {
    console.error('Could not note a thickness post', error)
  }
}

/**
 * Saves as targets the target posts that were noted as album captions before the parser knew their format: on
 * 2026-12-09 "Targeted RM thickness 1.6 mm" came in that morning, and later albums fell back to the 8 Dec target. Run at
 * start-up over the last few days; a target already saved is skipped. Returns how many were saved.
 */
export async function recoverTargets(store: ThicknessStore, since: Date): Promise<number> {
  let saved = 0
  for (const post of await store.captionsSince(since)) {
    const target = parseTarget(post.caption)
    if (!target) continue
    const isNew = await store.saveTarget({
      ...target,
      id: post.messageId,
      groupJid: post.groupJid,
      senderJid: post.senderJid,
      postedAt: post.postedAt,
      istDate: istToday(post.postedAt),
      rawText: post.caption ?? '',
    })
    if (isNew) saved += 1
  }
  return saved
}

/** The groups that get thickness reports: saved with the thickness_report process (there is no default). */
async function reportGroups(deps: AgentDeps): Promise<string[]> {
  return (await deps.store.listWaGroups()).filter((group) => hasProcess(group, 'thickness_report')).map((group) => group.jid)
}

/** Queues the check's report text (the report, or the missing-caption note) for every report group, and `also`. */
async function queueReports(deps: AgentDeps, checkId: string, also: string[] = []): Promise<void> {
  const groups = await reportGroups(deps)
  if (!groups.length) console.log(`thickness check ${checkId}: no WhatsApp group has the thickness report process`)
  const now = deps.now()
  for (const jid of new Set([...groups, ...also])) {
    await deps.enqueue({
      kind: JOB_THICKNESS_SEND,
      payload: { checkId, jid },
      runAfter: now,
      idempotencyKey: `thickness-send:${checkId}:${jid}`,
      maxAttempts: 3,
    })
  }
}

/** Two photos for Jev: the first and the middle one that TypeSafe accepts. */
function forJev(photos: Array<PreparedPhoto | null>): Buffer[] {
  const usable = photos.filter((photo): photo is PreparedPhoto => Boolean(photo && fitsTypesafe(photo)))
  if (usable.length <= 2) return usable.map((photo) => photo.jpeg)
  return [usable[0], usable[Math.floor(usable.length / 2)]].map((photo) => photo.jpeg)
}

/** Jev sure enough that the photos are caliper readings (of either stage: the caption decides which). */
function jevSeesReadings(verdict: BurstVerdict | null): boolean {
  return Boolean(verdict && verdict.probability >= JEV_FLOOR && verdict.choice !== 'other')
}


/** The calendar day before a YYYY-MM-DD date. */
function dayBefore(isoDate: string): string {
  const date = new Date(`${isoDate}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() - 1)
  return date.toISOString().slice(0, 10)
}

function pickCaption(posts: ThicknessPost[]): string | null {
  const captions = posts.map((post) => post.caption?.trim()).filter((caption): caption is string => Boolean(caption))
  return captions.find((caption) => captionStage(caption)) ?? captions.find((caption) => isThicknessCaption(caption)) ?? captions[0] ?? null
}

/** The WhatsApp album a photo came in (its messageAssociation parent, type 1 = media album); null for a single photo. */
export function albumOf(raw: unknown): string | null {
  const message = record(record(raw)?.message)
  const association = record(record(message?.messageContextInfo)?.messageAssociation)
  if (!association) return null
  const type = association.associationType
  if (type !== undefined && type !== null && type !== 1 && type !== 'MEDIA_ALBUM') return null
  const id = record(association.parentMessageKey)?.id
  return typeof id === 'string' && id ? id : null
}

/**
 * A burst as its albums, in the order sent. The photos of one WhatsApp album stay together; photos sent one by one stay
 * together until an album comes between them or a caption names the other stage. A caption sent as its own text goes
 * with the album before it, or with the next album when the one before already has a stage caption (or there is none).
 */
export function splitBurst(posts: ThicknessPost[]): ThicknessPost[][] {
  type Album = { key: string; stage: Stage | null; posts: Array<{ post: ThicknessPost; at: number }> }
  const albums: Album[] = []
  const texts: Array<{ post: ThicknessPost; at: number; after: number }> = []
  posts.forEach((post, at) => {
    if (post.kind !== 'photo') {
      texts.push({ post, at, after: albums.length - 1 })
      return
    }
    const key = albumOf(post.raw) ?? 'single'
    const stage = captionStage(post.caption)
    const last = albums.at(-1)
    if (last && last.key === key && !(stage && last.stage && stage !== last.stage)) {
      last.posts.push({ post, at })
      last.stage ??= stage
    } else {
      albums.push({ key, stage, posts: [{ post, at }] })
    }
  })
  if (!albums.length) return posts.length ? [posts] : []
  for (const { post, at, after } of texts) {
    const stage = captionStage(post.caption)
    const before = albums[after]
    const album = before && !(stage && before.stage) ? before : (albums[after + 1] ?? before)
    album.posts.push({ post, at })
    album.stage ??= stage
  }
  return albums.map((album) => album.posts.sort((a, b) => a.at - b.at).map((item) => item.post))
}

/** The burst job: only the job of the sender's latest post runs, one check per album. */
export async function processBurst(deps: AgentDeps, payload: BurstPayload): Promise<void> {
  const thickness = deps.thickness
  if (!thickness) return
  const { groupJid, senderJid } = payload
  const latest = await thickness.store.latestReceivedAt(groupJid, senderJid)
  // a later post from the same person has its own job, which takes this post along
  if (!latest || latest.getTime() > new Date(payload.receivedAt).getTime()) return
  const checkId = `tc-${payload.messageId}`
  if (await thickness.store.getCheck(checkId)) return
  const posts = await thickness.store.claimPosts(groupJid, senderJid, new Date(latest.getTime() - WINDOW_MS), checkId)
  if (!posts.length) return
  const albums = splitBurst(posts)
  for (const [index, album] of albums.entries()) {
    // the last album keeps the burst's id, so a finished burst never runs again; an earlier one is named for its last
    // post and skipped when an earlier try of this job already checked it
    const last = index === albums.length - 1
    const albumCheckId = last ? checkId : `tc-${album[album.length - 1].messageId}`
    if (!last && (await thickness.store.getCheck(albumCheckId))) continue
    await processAlbum(deps, { groupJid, senderJid, checkId: albumCheckId, posts: album })
  }
}

/** One album of a burst: its check, its readings and its report. */
async function processAlbum(
  deps: AgentDeps,
  album: { groupJid: string; senderJid: string; checkId: string; posts: ThicknessPost[] },
): Promise<void> {
  const thickness = deps.thickness
  if (!thickness) return
  const { groupJid, senderJid, checkId, posts } = album
  const photos = posts.filter((post) => post.kind === 'photo')
  const caption = pickCaption(posts)
  const times = posts.map((post) => post.postedAt.getTime())
  const startedAt = new Date(Math.min(...times))
  const istDate = istToday(startedAt)
  const check: ThicknessCheck = {
    id: checkId,
    groupJid,
    senderJid,
    senderName: posts.find((post) => post.senderName)?.senderName ?? null,
    istDate,
    startedAt,
    endedAt: new Date(Math.max(...times)),
    status: 'not_thickness',
    stage: null,
    stageSource: null,
    caption,
    jevChoice: null,
    jevProbability: null,
    targetId: null,
    target: null,
    photos: photos.length,
    skipped: 0,
    stats: null,
    reportText: null,
    alertText: null,
    readings: [],
  }
  if (!photos.length) {
    await thickness.store.saveCheck(check)
    return
  }

  const prepared: Array<PreparedPhoto | null> = []
  for (const post of photos) {
    try {
      const media = await deps.evolution.downloadMedia(post.raw)
      prepared.push(await preparePhoto(Buffer.from(media.base64, 'base64')))
    } catch (error) {
      console.error(`Could not download thickness photo ${post.messageId}`, error)
      prepared.push(null)
    }
  }
  // nothing came down (the gateway is away): let the job retry
  if (prepared.every((photo) => photo === null)) throw new Error(`Could not download any photo of thickness burst ${checkId}`)

  let stage = captionStage(caption)
  let readingsSeen = false
  if (!stage) {
    // no "RM thickness" or "FG thickness": never guess the stage from the photos, but say so when they are readings
    let verdict: BurstVerdict | null = null
    const jevPhotos = forJev(prepared)
    if (!isThicknessCaption(caption) && thickness.classify && jevPhotos.length) {
      try {
        verdict = await thickness.classify({ photos: jevPhotos, caption })
      } catch (error) {
        console.error('TypeSafe could not check a photo burst without an RM or FG caption', error)
      }
    }
    check.jevChoice = verdict?.choice ?? null
    check.jevProbability = verdict ? Math.round(verdict.probability * 1000) / 1000 : null
    readingsSeen = jevSeesReadings(verdict)
    // readings captioned just "RM" or "FG": still the caption's stage
    stage = readingsSeen ? stageWord(caption) : null
  }
  if (!stage) {
    if (isThicknessCaption(caption) || readingsSeen) {
      check.status = 'no_caption'
      check.reportText = noCaptionText({ at: startedAt, senderName: check.senderName, photos: photos.length, caption })
      await thickness.store.saveCheck(check)
      // QC posted the photos there, so they see what to fix (JP 2026-12-05)
      await queueReports(deps, checkId, [groupJid])
      return
    }
    await thickness.store.saveCheck(check)
    return
  }
  check.stage = stage
  check.stageSource = 'caption'
  if (!thickness.readCaliper) {
    check.status = 'unread'
    await thickness.store.saveCheck(check)
    console.log(`thickness burst ${checkId}: no photo reader configured (ANTHROPIC_API_KEY or OPENAI_API_KEY), not read`)
    return
  }

  const usable = prepared.flatMap((photo, index) => (photo ? [{ photo, index }] : []))
  const reads = await thickness.readCaliper(usable.map((item) => item.photo.jpeg))
  const readings: ThicknessReading[] = photos.map((post, index) => ({
    seq: index + 1,
    messageId: post.messageId,
    valueMm: null,
    status: 'skipped',
    note: 'could not be downloaded',
    fileKey: null,
  }))
  usable.forEach((item, position) => {
    const read = reads[position]
    const reading = readings[item.index]
    reading.valueMm = read?.valueMm ?? null
    reading.status = read?.valueMm != null ? 'read' : read?.caliper ? 'skipped' : 'not_caliper'
    reading.note = read?.valueMm != null ? (read.source ?? null) : (read?.note ?? 'not read')
  })
  if (!readings.some((reading) => reading.status !== 'not_caliper' && reading.note !== 'could not be downloaded')) {
    // the reader found no caliper in any photo: not a thickness album after all
    check.readings = readings
    await thickness.store.saveCheck(check)
    return
  }
  if (deps.files) {
    for (const item of usable) {
      const key = `thickness/${istDate}/${photos[item.index].messageId}.jpg`
      try {
        await deps.files.put(key, item.photo.jpeg, 'image/jpeg')
        readings[item.index].fileKey = key
      } catch (error) {
        console.error(`Could not keep thickness photo ${key}`, error)
      }
    }
  }

  const targetUpTo = new Date(Math.min(deps.now().getTime(), check.endedAt.getTime() + TARGET_AFTER_MS))
  const latestTarget = await thickness.store.targetFor(stage, targetUpTo)
  // yesterday's target still shows (labelled), an older one is likely another brand's run
  const target = latestTarget && latestTarget.istDate >= dayBefore(istDate) ? latestTarget : null
  const stageTarget = target?.[stage] ?? null
  const values = readings.filter((reading) => reading.status === 'read').map((reading) => reading.valueMm as number)
  const stats = checkStats(values, stageTarget)
  const group = await knownGroup(deps, groupJid)
  const input: ReportInput = {
    stage,
    at: startedAt,
    senderName: check.senderName,
    istDate,
    target: target ? { brands: target.brands, istDate: target.istDate } : null,
    stageTarget,
    readings: readings.filter((reading) => reading.status === 'read').map((reading) => ({ photo: reading.seq, valueMm: reading.valueMm as number })),
    leftOut: readings.filter((reading) => reading.status !== 'read').map((reading) => ({ photo: reading.seq, note: reading.note ?? 'not read' })),
    stats,
  }
  check.status = stats ? 'reported' : 'too_few'
  check.targetId = target?.id ?? null
  check.target = stageTarget
  check.skipped = readings.filter((reading) => reading.status !== 'read').length
  check.stats = stats
  check.readings = readings
  check.reportText = reportText(input)
  // the alert needs today's band: against yesterday's target the brand may have changed
  check.alertText = needsAlert(stats) && target?.istDate === istDate ? alertText({ ...input, groupName: group.subject }) : null
  await thickness.store.saveCheck(check)

  await queueReports(deps, checkId)
  const now = deps.now()
  if (check.alertText) {
    await deps.enqueue({
      kind: JOB_THICKNESS_ALERT,
      payload: { checkId },
      runAfter: now,
      idempotencyKey: `thickness-alert:${checkId}`,
      maxAttempts: 3,
    })
  }
  if (values.length < MIN_READINGS) console.log(`thickness check ${checkId}: only ${values.length} readable photo(s)`)
}

async function sendReport(deps: AgentDeps, checkId: string, jid: string): Promise<void> {
  const check = await deps.thickness?.store.getCheck(checkId)
  if (!check?.reportText) return
  const body = ensureTierraPrefix(check.reportText)
  const sent = await deps.evolution.sendText(deliveryAddress(jid), body)
  if (!sent.messageId) return
  await deps.store.claimMessage({
    evolutionMessageId: sent.messageId,
    remoteJid: jid,
    fromMe: true,
    hasPdf: false,
    body,
    kind: 'text',
    purpose: THICKNESS_REPORT_PURPOSE,
    subjectType: 'thickness_check',
    subjectId: checkId,
    status: 'sent',
  })
}

async function sendAlert(deps: AgentDeps, checkId: string): Promise<void> {
  const check = await deps.thickness?.store.getCheck(checkId)
  if (!check?.alertText) return
  const admin = holderForRole(await deps.store.listAccountLinks(), 'admin')
  if (!admin?.phoneNumber) {
    console.log(`thickness check ${checkId}: no admin with a WhatsApp number to alert`)
    return
  }
  await sendDm(deps, admin.phoneNumber, check.alertText, { purpose: THICKNESS_ALERT_PURPOSE, subjectType: 'thickness_check', subjectId: checkId })
}

/** Runs a thickness job; false when the kind is not one of them. */
export async function runThicknessJob(deps: AgentDeps, kind: string, payload: Record<string, unknown>): Promise<boolean> {
  if (kind === JOB_THICKNESS_BURST) {
    await processBurst(deps, {
      groupJid: String(payload.groupJid ?? ''),
      senderJid: String(payload.senderJid ?? ''),
      messageId: String(payload.messageId ?? ''),
      receivedAt: String(payload.receivedAt ?? ''),
    })
    return true
  }
  if (kind === JOB_THICKNESS_SEND) {
    await sendReport(deps, String(payload.checkId ?? ''), String(payload.jid ?? ''))
    return true
  }
  if (kind === JOB_THICKNESS_ALERT) {
    await sendAlert(deps, String(payload.checkId ?? ''))
    return true
  }
  return false
}
