import { createHash } from 'node:crypto'
import type { AgentDeps } from '../agent/deps'
import { istToday } from '../agent/refs'
import { ensureTierraPrefix } from '../agent/send'
import { groupProcesses } from '../domain/group-processes'
import { briefFigures, briefKey, briefText, figuresFromKey, peelingLiveToday, type BriefFigures } from '../peeling/brief'
import { isNotImported } from '../queries/meta'
import { lastWeighedAt, peelingDay } from '../queries/peeling'
import { deliveryAddress } from '../whatsapp/parse'

// The live peeling brief (Settings → WhatsApp groups → Peeling brief; the Administration group by default).
// While peeling is on (something weighed today) the worker reads the day's figures every minute; the reader sends
// every 2 minutes. Each new state of the figures, as the brief prints them, is posted once to every group with the
// process: the state's job is queued once (its idempotency key is the state), and it queues one send per group, so a
// failed send is retried for that group alone. A send that is overtaken by a newer state is dropped: the group gets
// the newest figures, not a backlog.

export const JOB_PEELING_BRIEF = 'peeling.brief'
export const JOB_PEELING_BRIEF_SEND = 'peeling.brief.send'
export const PEELING_BRIEF_PURPOSE = 'peeling_brief'

type BriefState = { figures: BriefFigures; key: string; at: string }

const stateId = (key: string) => createHash('sha1').update(key).digest('hex').slice(0, 16)

/** Today's figures as the brief shows them, or null when peeling is not live today. */
async function currentState(deps: AgentDeps): Promise<BriefState | null> {
  const now = deps.now()
  let last: string | null
  try {
    last = await lastWeighedAt(deps.sapSql)
  } catch (error) {
    // no peeling table yet (a fresh database): nothing to brief
    if (isNotImported(error)) return null
    throw error
  }
  if (!peelingLiveToday(now, last)) return null
  const day = await peelingDay(deps.sapSql, istToday(now))
  if (!day.date || day.count === 0) return null
  const figures = briefFigures({ ...day, date: day.date })
  return { figures, key: briefKey(figures), at: now.toISOString() }
}

/** One worker tick: queues a brief when today's figures read differently from every state already queued. */
export async function peelingBriefTick(deps: AgentDeps): Promise<boolean> {
  const state = await currentState(deps)
  if (!state) return false
  return deps.enqueue({
    kind: JOB_PEELING_BRIEF,
    payload: state,
    idempotencyKey: `peeling-brief:${state.figures.date}:${stateId(state.key)}`,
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

/** A new state's job: one send per group that takes the brief. */
export async function queuePeelingBriefSends(deps: AgentDeps, state: BriefState): Promise<void> {
  const groups = await peelingBriefGroups(deps)
  if (!groups.length) {
    console.log(`peeling brief ${state.figures.date}: no WhatsApp group takes the peeling brief`)
    return
  }
  for (const group of groups) {
    await deps.enqueue({
      kind: JOB_PEELING_BRIEF_SEND,
      payload: { ...state, jid: group.jid },
      idempotencyKey: `peeling-brief:${state.figures.date}:${stateId(state.key)}:${group.jid}`,
      maxAttempts: 3,
    })
  }
}

/**
 * Posts one state in one group, timed when it was read. Dropped when the figures have moved on since: the newer
 * state has its own sends.
 */
export async function sendPeelingBrief(deps: AgentDeps, state: BriefState & { jid: string }): Promise<void> {
  const now = await currentState(deps)
  if (!now || now.key !== state.key) return
  // the figure that moved since the brief this group last got leads (that brief's figures are its message's subject)
  const last = await deps.store.latestSentMessage(state.jid, PEELING_BRIEF_PURPOSE)
  const body = ensureTierraPrefix(briefText(state.figures, new Date(state.at), figuresFromKey(last?.subjectId)))
  const sent = await deps.evolution.sendText(deliveryAddress(state.jid), body)
  if (!sent.messageId) return
  await deps.store.claimMessage({
    evolutionMessageId: sent.messageId,
    remoteJid: state.jid,
    fromMe: true,
    hasPdf: false,
    body,
    kind: 'text',
    purpose: PEELING_BRIEF_PURPOSE,
    subjectType: PEELING_BRIEF_PURPOSE,
    // the figures as the brief printed them, so the next brief knows what moved since
    subjectId: state.key,
    status: 'sent',
  })
}

function briefState(payload: Record<string, unknown>): BriefState {
  return { figures: payload.figures as BriefFigures, key: String(payload.key ?? ''), at: String(payload.at ?? '') }
}

/** Runs a peeling-brief job; false when the kind is not one of them. */
export async function runPeelingJob(deps: AgentDeps, kind: string, payload: Record<string, unknown>): Promise<boolean> {
  if (kind !== JOB_PEELING_BRIEF && kind !== JOB_PEELING_BRIEF_SEND) return false
  // a job queued by the earlier hourly brief carries no figures: nothing to post
  if (!payload.figures || !payload.key) return true
  if (kind === JOB_PEELING_BRIEF) await queuePeelingBriefSends(deps, briefState(payload))
  else await sendPeelingBrief(deps, { ...briefState(payload), jid: String(payload.jid ?? '') })
  return true
}
