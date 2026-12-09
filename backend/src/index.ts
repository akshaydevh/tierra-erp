import { serve } from '@hono/node-server'
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { readPurchaseOrder } from './agent/extract'
import { readPhoto } from './agent/packet-reader'
import { checkHairnet } from './vision/hairnet'
import { createApprovalIntent } from './agent/approval-intent'
import { createCallClassifier, createPdfClassifier, createProceedClassifier } from './agent/classifiers'
import { createAgentChatModel, usesClaude, visionModelName } from './agent/providers'
import { createApp, type AppDeps } from './app'
import { DrizzleStore } from './db/drizzle-store'
import { migrate } from './db/migrate'
import * as schema from './db/schema'
import { seedIfEmpty } from './db/seed'
import { loadEnv, type Env } from './env'
import { dataBrief } from './queries/brief'
import { startWorker } from './jobs/worker'
import { createBurstClassifier } from './thickness/classify'
import { createCaliperReader } from './thickness/reader'
import { PgProductionHourlyStore } from './hourly/store'
import { PgAgentTurnStore } from './agent/turns'
import { createReplyChecker } from './stops/reply-check'
import { PgProductionStopStore } from './stops/store'
import { PgThicknessStore } from './thickness/store'
import { recoverTargets } from './thickness/workflow'
import { requeueTaskNotices } from './tasks/notify'
import { HttpEvolution } from './whatsapp/evolution'
import { createFileStore, fileStoreWarning } from './files/store'
import { startErpnext } from './erp/erpnext'
import { savePeelingRows, savePeelingStatus } from './peeling/ingest'

type Database = PostgresJsDatabase<typeof schema>

async function seedDemo(db: Database, env: Env): Promise<void> {
  if (!env.seedDemo) return
  if (!env.seedPassword) {
    throw new Error('SEED_DEMO=1 in production needs SEED_PASSWORD. Set it, or remove SEED_DEMO.')
  }
  await seedIfEmpty(db, env.seedPassword)
}

async function pointWebhookHere(deps: AppDeps): Promise<void> {
  try {
    const connection = await deps.store.getWhatsapp()
    if (connection.status === 'connected') await deps.evolution.ensureWebhook()
  } catch (error) {
    console.error('Could not point the WhatsApp webhook at this server', error)
  }
}

async function main() {
  const env = loadEnv()
  const sql = postgres(env.databaseUrl, { connection: { TimeZone: 'Asia/Kolkata' } })
  await migrate(sql)
  // ERP_BACKEND=erpnext: the read model mirrors ERPNext instead of a SAP import
  const erpnext = env.erpnext ? await startErpnext(sql, env.erpnext) : null
  const db = drizzle(sql, { schema })
  await seedDemo(db, env)
  const store = new DrizzleStore(db)
  const files = createFileStore(env.fileStore, env.s3)
  const fileWarning = fileStoreWarning(files, env.production)
  if (fileWarning) console.warn(`\n${'!'.repeat(100)}\n${fileWarning}\n${'!'.repeat(100)}\n`)
  const pdfClassifier = createPdfClassifier(env)
  const thicknessStore = new PgThicknessStore(sql)
  const deps: AppDeps = {
    store,
    evolution: new HttpEvolution(env),
    sapSql: sql,
    files,
    readPurchaseOrder: (pdf) => readPurchaseOrder(pdf, env, pdfClassifier),
    readPhoto: (image, mimeType) => readPhoto(image, mimeType, env),
    dataBrief: () => dataBrief(sql, store),
    chatModel: createAgentChatModel(env),
    approvalIntent: createApprovalIntent(env),
    callClassifier: createCallClassifier(env),
    proceedIntent: createProceedClassifier(env),
    enqueue: async (job) => Boolean(await store.enqueueJob(job)),
    botMode: env.botMode,
    now: () => new Date(),
    webhookSecret: env.webhookSecret,
    sessionTtlMs: 1000 * 60 * 60 * 24 * 14,
    secureCookie: env.production,
    defaultCountryCode: env.defaultCountryCode,
    erpnext,
    peeling: env.peelingIngestKey
      ? {
          key: env.peelingIngestKey,
          save: (source, rows) => savePeelingRows(sql, source, rows),
          saveStatus: (source, status) => savePeelingStatus(sql, source, status),
        }
      : null,
    vision: visionModelName(env)
      ? { model: visionModelName(env) as string, checkHairnet: (image, signal) => checkHairnet(image, env, signal) }
      : null,
    thickness: {
      store: thicknessStore,
      classify: createBurstClassifier(env),
      readCaliper: createCaliperReader(env),
    },
    productionStops: { store: new PgProductionStopStore(sql), checkReply: createReplyChecker(env) },
    productionHourly: new PgProductionHourlyStore(sql),
    agentTurns: new PgAgentTurnStore(sql),
  }
  const app = createApp(deps)
  void pointWebhookHere(deps)
  void recoverTargets(thicknessStore, new Date(Date.now() - 3 * 24 * 60 * 60 * 1000))
    .then((saved) => saved && console.log(`thickness: saved ${saved} target post(s) noted earlier as captions`))
    .catch((error: unknown) => console.error('Could not recover thickness target posts', error))
  const worker = env.workerEnabled ? startWorker(deps) : null
  if (worker) {
    void requeueTaskNotices(deps).catch((error: unknown) => console.error('Could not queue missed task notices', error))
  }
  if (!worker) console.log('job worker is off (WORKER_ENABLED=0)')
  const server = serve({ fetch: app.fetch, port: env.port }, () => {
    console.log(`tierra api listening on ${env.port} (${env.botMode} bot, ${usesClaude(env) ? `Claude: ${env.claudeAgentModel} / ${env.claudeVisionModel}, calipers ${env.claudeCaliperModel}` : 'OpenAI'}${env.subqApiKey ? ', SubQ Snap reads calipers first' : ''})`)
  })

  let stopping = false
  const shutdown = async (signal: string) => {
    if (stopping) return
    stopping = true
    console.log(`${signal} received, stopping`)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await worker?.stop()
    await erpnext?.stop()
    await sql.end({ timeout: 5 })
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
