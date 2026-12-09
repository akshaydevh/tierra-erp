import { handleIncoming, type AgentDeps, type DeskContext } from '../agent/handle-message'
import { COULD_NOT_FINISH } from '../agent/loop'
import { postToDesk } from '../agent/outbox'
import { ensureTierraPrefix } from '../agent/send'
import type { JobRecord, NewJob } from '../db/types'
import { sendTaskNotice } from '../tasks/notify'
import { runOrderJob } from '../workflows/jobs'
import { peelingBriefTick, runPeelingJob } from '../workflows/peeling-brief'
import { peelingReportTick, runPeelingReportJob } from '../workflows/peeling-report'
import { runHourlyJob } from '../hourly/workflow'
import { runProductionStopJob } from '../stops/workflow'
import { runThicknessJob } from '../thickness/workflow'
import { sapSyncWatch } from '../workflows/sap-sync'
import { KEEP_TURNS_MS } from '../agent/turns'
import type { ChatKind, IncomingMessage } from '../whatsapp/parse'

export type WorkerOptions = {
  pollMs?: number
  /** How many jobs run at once. Each slot claims its next job as soon as it is free. */
  concurrency?: number
  leaseMs?: number
  reapMs?: number
  /** How often the worker looks for a new SAP import to catch up with (TSO links, absorbed receipts). 0: never. */
  sapSyncMs?: number
  /** How often the worker reads today's peeling figures for a change to post, and the PC's state for the day's report. 0: never. */
  peelingBriefMs?: number
}

export type Worker = {
  stop(): Promise<void>
}

const BASE_RETRY_MS = 5_000
const MAX_RETRY_MS = 5 * 60_000
/** Longer than the slowest job: a PDF download, the PO reader and a few sends, each with its own timeout. */
export const LEASE_MS = 10 * 60_000
const REAP_MS = 30_000
const PRUNE_EVERY_MS = 60 * 60_000
const SAP_SYNC_CHECK_MS = 5 * 60_000
const PEELING_BRIEF_CHECK_MS = 60_000
export const KEEP_JOBS_MS = 7 * 24 * 60 * 60_000

export function retryDelayMs(attempts: number): number {
  return Math.min(BASE_RETRY_MS * 2 ** attempts, MAX_RETRY_MS)
}

/** A WhatsApp turn runs once: a rerun could create a second order, task or reply. */
export function incomingJob(message: IncomingMessage, audience: ChatKind): NewJob {
  return { kind: 'wa.incoming', payload: { message, audience }, idempotencyKey: `wa:${message.id}`, maxAttempts: 1 }
}

type IncomingPayload = {
  message: IncomingMessage
  audience: ChatKind
  /** A desk turn: who typed it, and the PDF stored with it. */
  desk?: { userId: string; documentId?: string | null }
}

async function deskContext(deps: AgentDeps, desk: IncomingPayload['desk']): Promise<DeskContext | undefined> {
  if (!desk) return undefined
  const account = (await deps.store.listAccountLinks()).find((row) => row.id === desk.userId)
  if (!account) throw new Error(`Desk user ${desk.userId} no longer exists`)
  return {
    speaker: { userId: account.id, name: account.name, role: account.role, phoneNumber: account.phoneNumber ?? '' },
    documentId: desk.documentId ?? null,
  }
}

export async function runJob(deps: AgentDeps, job: JobRecord): Promise<void> {
  if (job.kind === 'wa.incoming') {
    const payload = job.payload as IncomingPayload
    try {
      await handleIncoming(deps, payload.message, payload.audience, await deskContext(deps, payload.desk))
    } catch (error) {
      // The desk waits for a reply in its thread: say the turn failed instead of leaving it waiting.
      if (payload.desk) {
        await postToDesk(deps.store, payload.message.remoteJid, ensureTierraPrefix(COULD_NOT_FINISH)).catch(() => undefined)
      }
      throw error
    } finally {
      // the desk stops showing "working" for this turn only now that its reply (or the failure) is in the thread
      if (payload.desk) await deps.store.markMessageAnswered(payload.message.id, deps.now()).catch(() => undefined)
    }
    return
  }
  if (job.kind === 'task.notify') {
    const assigneeId = typeof job.payload.assigneeId === 'string' ? job.payload.assigneeId : undefined
    await sendTaskNotice(deps, String(job.payload.taskId), assigneeId)
    return
  }
  if (await runOrderJob(deps, job.kind, job.payload)) return
  if (await runPeelingJob(deps, job.kind, job.payload)) return
  if (await runPeelingReportJob(deps, job.kind, job.payload)) return
  if (await runThicknessJob(deps, job.kind, job.payload)) return
  if (await runProductionStopJob(deps, job.kind, job.payload)) return
  if (await runHourlyJob(deps, job.kind, job.payload)) return
  throw new Error(`Unknown job kind ${job.kind}`)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Runs a claimed job and records the outcome: done, retry with backoff, or failed for good. */
export async function settleJob(deps: AgentDeps, job: JobRecord): Promise<void> {
  try {
    await runJob(deps, job)
    await deps.store.completeJob(job.id)
  } catch (error) {
    const retryAt =
      job.attempts < job.maxAttempts ? new Date(deps.now().getTime() + retryDelayMs(job.attempts)) : null
    console.error(`Job ${job.id} (${job.kind}) failed on attempt ${job.attempts}`, error)
    await deps.store.failJob(job.id, errorText(error), retryAt)
  }
}

/** Claims and runs one job. Returns false when nothing was ready. */
export async function workOnce(deps: AgentDeps, leaseMs = LEASE_MS): Promise<boolean> {
  const [job] = await deps.store.claimJobs(1, leaseMs, deps.now())
  if (!job) return false
  await settleJob(deps, job)
  return true
}

export function startWorker(deps: AgentDeps, options: WorkerOptions = {}): Worker {
  const pollMs = options.pollMs ?? 500
  const leaseMs = options.leaseMs ?? LEASE_MS
  let stopped = false
  const { pause, wakeAll } = sleeper()

  const repeat = async (label: string, everyMs: number, work: () => Promise<boolean>) => {
    while (!stopped) {
      const busy = await work().catch((error: unknown) => {
        console.error(`Job worker ${label} failed`, error)
        return false
      })
      if (!busy) await pause(everyMs)
    }
  }

  const loops = [
    ...Array.from({ length: options.concurrency ?? 2 }, () => repeat('slot', pollMs, () => workOnce(deps, leaseMs))),
    repeat('reaper', options.reapMs ?? REAP_MS, async () => {
      await deps.store.requeueExpiredJobs(deps.now())
      return false
    }),
    repeat('pruner', PRUNE_EVERY_MS, async () => {
      await deps.store.pruneJobs(new Date(deps.now().getTime() - KEEP_JOBS_MS))
      await deps.agentTurns?.prune(new Date(deps.now().getTime() - KEEP_TURNS_MS))
      return false
    }),
    ...(options.sapSyncMs === 0
      ? []
      : [
          (() => {
            // at boot, after each SAP import, and hourly: link TSOs keyed into SAP, absorb receipts SAP now has
            const watch = sapSyncWatch(deps)
            return repeat('sap-sync', options.sapSyncMs ?? SAP_SYNC_CHECK_MS, async () => {
              await watch()
              return false
            })
          })(),
        ]),
    ...(options.peelingBriefMs === 0
      ? []
      : [
          // the live peeling brief: a post for every change while peeling is on (workflows/peeling-brief.ts)
          repeat('peeling-brief', options.peelingBriefMs ?? PEELING_BRIEF_CHECK_MS, async () => {
            await peelingBriefTick(deps)
            return false
          }),
          // the daily peeling report, 15 minutes after the weighing PC goes off (workflows/peeling-report.ts)
          repeat('peeling-report', options.peelingBriefMs ?? PEELING_BRIEF_CHECK_MS, async () => {
            await peelingReportTick(deps)
            return false
          }),
        ]),
  ]

  return {
    async stop() {
      stopped = true
      wakeAll()
      await Promise.all(loops)
    },
  }
}

/**
 * Sleeps that stop() can cut short. Each sleep forgets itself when it ends. Racing every sleep against one
 * long-lived "stopping" promise instead would leave a reaction on that promise per sleep, never freed: about
 * 100 MB a day at the worker's 500 ms poll.
 */
export function sleeper(): { pause: (ms: number) => Promise<void>; wakeAll: () => void; pending: () => number } {
  const sleeping = new Set<() => void>()
  let awake = false
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      if (awake) return resolve()
      const done = () => {
        clearTimeout(timer)
        sleeping.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      timer.unref()
      sleeping.add(done)
    })
  const wakeAll = () => {
    awake = true
    for (const done of [...sleeping]) done()
  }
  return { pause, wakeAll, pending: () => sleeping.size }
}

/**
 * For tests and single-process runs: queue the job, then run it straight away. A job scheduled for later (the
 * customer copy's 60 s window) only waits in the queue; runDueJobs runs it.
 */
export function inlineEnqueue(deps: AgentDeps): (job: NewJob) => Promise<boolean> {
  return async (job) => {
    const queued = await deps.store.enqueueJob(job)
    if (!queued) return false
    if (job.runAfter && job.runAfter.getTime() > deps.now().getTime()) return true
    try {
      await runJob(deps, queued)
      await deps.store.completeJob(queued.id)
    } catch (error) {
      await deps.store.failJob(queued.id, errorText(error), null)
      throw error
    }
    return true
  }
}

/** Runs every queued job due by `at` (tests, scripts), including jobs those jobs queue. Returns how many ran. */
export async function runDueJobs(deps: AgentDeps, at: Date = deps.now(), limit = 100): Promise<number> {
  let ran = 0
  while (ran < limit) {
    const [job] = await deps.store.claimJobs(1, LEASE_MS, at)
    if (!job) break
    await settleJob(deps, job)
    ran += 1
  }
  return ran
}
