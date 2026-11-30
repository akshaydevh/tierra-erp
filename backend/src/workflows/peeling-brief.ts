import type { AgentDeps } from '../agent/deps'
import { ensureTierraPrefix } from '../agent/send'
import { groupProcesses } from '../domain/group-processes'
import { briefFigures, briefText, dueBriefSlot, slotTime } from '../peeling/brief'
import { isNotImported } from '../queries/meta'
import { lastWeighedAt, peelingDay } from '../queries/peeling'
import { deliveryAddress } from '../whatsapp/parse'

// The hourly peeling brief (Settings → WhatsApp groups → Peeling brief; the Administration group by default).
// The worker ticks every minute. While peeling is live (something weighed today within the past hour) each hour
// gets one brief per group: the hour's job is queued once (its idempotency key), and it queues one send per group,
// so a failed send is retried for that group alone.

export const JOB_PEELING_BRIEF = 'peeling.brief'
export const JOB_PEELING_BRIEF_SEND = 'peeling.brief.send'
export const PEELING_BRIEF_PURPOSE = 'peeling_brief'

type Slot = { date: string; hour: number }

const slotKey = (slot: Slot) => `${slot.date}T${String(slot.hour).padStart(2, '0')}`

/** One worker tick: queues this hour's brief when peeling is live. Returns whether it queued anything new. */
export async function peelingBriefTick(deps: AgentDeps): Promise<boolean> {
  let last: string | null
  try {
    last = await lastWeighedAt(deps.sapSql)
  } catch (error) {
    // no peeling table yet (a fresh database): nothing to brief
    if (isNotImported(error)) return false
    throw error
  }
  const slot = dueBriefSlot(deps.now(), last)
  if (!slot) return false
  return deps.enqueue({
    kind: JOB_PEELING_BRIEF,
    payload: slot,
    idempotencyKey: `peeling-brief:${slotKey(slot)}`,
    maxAttempts: 1,
  })
}

/** The groups that take the peeling brief: saved groups and the ones the gateway lists, by their processes. */
export async function peelingBriefGroups(deps: AgentDeps): Promise<Array<{ jid: string; subject: string | null }>> {
  const stored = await deps.store.listWaGroups()
  let live: Array<{ id: string; subject: string }> | null = null
  try {
    live = await deps.evolution.fetchAllGroups()
  } catch (error) {
    console.error('Could not list WhatsApp groups for the peeling brief; using the saved ones', error)
  }
  const groups = new Map<string, { jid: string; subject: string | null; processes: string[] | null }>()
  for (const row of stored) {
    // a saved group the bot has left (the gateway answered without it) gets nothing
    if (live && !live.some((group) => group.id === row.jid)) continue
    groups.set(row.jid, { jid: row.jid, subject: row.subject, processes: row.processes })
  }
  for (const group of live ?? []) {
    if (!groups.has(group.id)) groups.set(group.id, { jid: group.id, subject: group.subject, processes: null })
  }
  return [...groups.values()]
    .filter((group) => groupProcesses(group).includes('peeling_brief'))
    .map(({ jid, subject }) => ({ jid, subject }))
}

/** The hour's job: one send per group that takes the brief. */
export async function queuePeelingBriefSends(deps: AgentDeps, slot: Slot): Promise<void> {
  const groups = await peelingBriefGroups(deps)
  if (!groups.length) {
    console.log(`peeling brief ${slotKey(slot)}: no WhatsApp group takes the peeling brief`)
    return
  }
  for (const group of groups) {
    await deps.enqueue({
      kind: JOB_PEELING_BRIEF_SEND,
      payload: { ...slot, jid: group.jid },
      idempotencyKey: `peeling-brief:${slotKey(slot)}:${group.jid}`,
      maxAttempts: 3,
    })
  }
}

/**
 * Posts the brief in one group: the day so far, read when it is sent (everything weighed up to that moment), timed at
 * its hour.
 */
export async function sendPeelingBrief(deps: AgentDeps, slot: Slot & { jid: string }): Promise<void> {
  const day = await peelingDay(deps.sapSql, slot.date)
  if (!day.date || day.count === 0) return
  const body = ensureTierraPrefix(briefText(briefFigures({ ...day, date: day.date }), slotTime(slot)))
  const sent = await deps.evolution.sendText(deliveryAddress(slot.jid), body)
  if (!sent.messageId) return
  await deps.store.claimMessage({
    evolutionMessageId: sent.messageId,
    remoteJid: slot.jid,
    fromMe: true,
    hasPdf: false,
    body,
    kind: 'text',
    purpose: PEELING_BRIEF_PURPOSE,
    subjectType: PEELING_BRIEF_PURPOSE,
    subjectId: slotKey(slot),
    status: 'sent',
  })
}

/** Runs a peeling-brief job; false when the kind is not one of them. */
export async function runPeelingJob(deps: AgentDeps, kind: string, payload: Record<string, unknown>): Promise<boolean> {
  const slot = { date: String(payload.date ?? ''), hour: Number(payload.hour ?? -1) }
  if (kind === JOB_PEELING_BRIEF) await queuePeelingBriefSends(deps, slot)
  else if (kind === JOB_PEELING_BRIEF_SEND) await sendPeelingBrief(deps, { ...slot, jid: String(payload.jid ?? '') })
  else return false
  return true
}
