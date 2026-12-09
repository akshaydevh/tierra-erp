import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { asClaudeEffort, type ClaudeEffort } from './agent/claude'
import { asReasoningEffort, type ReasoningEffort } from './agent/model-params'
import { DEV_PASSWORD } from './db/seed-data'
import type { BotMode } from './whatsapp/parse'
import { DEFAULT_COUNTRY_CODE } from './whatsapp/people'
import { DEFAULT_FILE_STORE } from './files/store'
import type { ErpnextEnv } from './erp/erpnext'

function loadDotEnv(): void {
  const path = join(process.cwd(), '.env')
  if (!existsSync(path)) return
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq < 0) continue
    const key = trimmed.slice(0, eq).trim()
    if (process.env[key] !== undefined) continue
    process.env[key] = trimmed.slice(eq + 1).trim()
  }
}

export type Env = {
  databaseUrl: string
  port: number
  evolutionUrl: string
  evolutionApiKey: string
  webhookUrl: string
  webhookSecret: string
  openaiBaseUrl: string
  openaiApiKey: string
  /** Extraction (the PO reader). */
  openaiModel: string
  /** The agent's tool loop; OPENAI_AGENT_MODEL, else OPENAI_MODEL. */
  openaiAgentModel: string
  /** Reads photos sent on WhatsApp (packets); OPENAI_VISION_MODEL, else OPENAI_MODEL. Must accept images. */
  openaiVisionModel: string
  /** Reasoning effort for the PO reader when OPENAI_MODEL is a reasoning model. Default low. */
  openaiReasoningEffort: ReasoningEffort
  /** Reasoning effort for agent turns without tools (tool turns on GPT-5.4+ always send none). Default low. */
  openaiAgentReasoningEffort: ReasoningEffort
  /** Set: Claude answers instead of OpenAI everywhere (agent/claude.ts). Empty: the OPENAI_* settings apply. */
  anthropicApiKey: string
  /** The PO reader on Claude (CLAUDE_MODEL, default claude-haiku-5-5). */
  claudeModel: string
  /** The agent's tool loop on Claude (CLAUDE_AGENT_MODEL, default claude-sonnet-5-5). */
  claudeAgentModel: string
  /** Photos on Claude: packets, the hairnet check (CLAUDE_VISION_MODEL, else CLAUDE_MODEL). */
  claudeVisionModel: string
  /** Thickness caliper photos on Claude (CLAUDE_CALIPER_MODEL, default claude-sonnet-5-5: Haiku misreads tilted displays). */
  claudeCaliperModel: string
  /** Claude effort for the readers (CLAUDE_EFFORT, default low). */
  claudeEffort: ClaudeEffort
  /** Claude effort for the tool loop (CLAUDE_AGENT_EFFORT, default medium). */
  claudeAgentEffort: ClaudeEffort
  /** TypeSafe classifies unclear admin replies to a pending sales order. Empty: the OpenAI model does it. */
  typesafeApiKey: string
  /** SubQ Snap reads every caliper photo first; the model reads the ones Snap is unsure of. Empty: the model reads them all. */
  subqApiKey: string
  /** Shared key the factory reader sends with peeling weighments. Empty: /ingest/peeling answers 503. */
  peelingIngestKey: string
  production: boolean
  /** SEED_DEMO=1 loads the demo users, customers and stock into an empty database. */
  seedDemo: boolean
  /** Null in production without SEED_PASSWORD: demo users must not get the shared dev password. */
  seedPassword: string | null
  workerEnabled: boolean
  botMode: BotMode
  /** Added to a 10-digit mobile number typed without a country code. */
  defaultCountryCode: string
  /** FILE_STORE: fs:<dir> (default fs:./data/files) or s3. */
  fileStore: string
  /** The bucket for FILE_STORE=s3 (any S3-compatible service; path-style). */
  s3: { endpoint: string; bucket: string; region: string; accessKeyId: string; secretAccessKey: string; urlStyle: string }
  /** ERP_BACKEND=erpnext (hackathon build): the read model mirrors ERPNext, writes go to its REST API. Else null. */
  erpnext: ErpnextEnv | null
}

const DEV_EVOLUTION_API_KEY = 'tierra-evolution-key'
const DEV_WEBHOOK_SECRET = 'tierra-webhook-secret'

/** The shared dev value is fine locally; production must set its own. */
function secretFrom(name: string, devValue: string, production: boolean): string {
  const value = process.env[name]
  if (production && (!value || value === devValue)) {
    throw new Error(`${name} must be set to a private value in production (not empty, not the dev default).`)
  }
  return value || devValue
}

function countryCodeFrom(value: string | undefined): string {
  if (!value) return DEFAULT_COUNTRY_CODE
  const digits = value.replace(/^\+/, '')
  if (!/^\d{1,3}$/.test(digits)) throw new Error('DEFAULT_COUNTRY_CODE must be 1 to 3 digits, e.g. 91')
  return digits
}

function erpnextFrom(): ErpnextEnv | null {
  const backend = process.env.ERP_BACKEND ?? 'sap'
  if (backend === 'sap') return null
  if (backend !== 'erpnext') throw new Error('ERP_BACKEND must be sap or erpnext')
  const required = ['ERP_DB_URL', 'ERPNEXT_API_KEY', 'ERPNEXT_API_SECRET'] as const
  const missing = required.filter((name) => !process.env[name])
  if (missing.length) throw new Error(`ERP_BACKEND=erpnext needs ${missing.join(', ')}`)
  return {
    url: process.env.ERPNEXT_URL || 'http://127.0.0.1:8080',
    site: process.env.ERPNEXT_SITE || 'erp.localhost',
    apiKey: process.env.ERPNEXT_API_KEY ?? '',
    apiSecret: process.env.ERPNEXT_API_SECRET ?? '',
    company: process.env.ERP_COMPANY || 'Tierra Food India',
    dbUrl: process.env.ERP_DB_URL ?? '',
    syncMs: Number(process.env.ERP_SYNC_MS ?? 60_000),
  }
}

function peelingKeyFrom(value: string | undefined): string {
  if (value && value.length < 32) throw new Error('PEELING_INGEST_KEY must be at least 32 characters')
  return value ?? ''
}

function botModeFrom(value: string | undefined): BotMode {
  if (!value || value === 'personal') return 'personal'
  if (value === 'dedicated') return 'dedicated'
  throw new Error('WHATSAPP_BOT_MODE must be personal or dedicated')
}

export function loadEnv(): Env {
  loadDotEnv()
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error('DATABASE_URL is required')
  const production = process.env.NODE_ENV === 'production'
  return {
    databaseUrl,
    port: Number(process.env.PORT ?? 3002),
    evolutionUrl: process.env.EVOLUTION_URL ?? 'http://localhost:8081',
    evolutionApiKey: secretFrom('EVOLUTION_API_KEY', DEV_EVOLUTION_API_KEY, production),
    webhookUrl: process.env.EVOLUTION_WEBHOOK_URL ?? 'http://localhost:3002',
    webhookSecret: secretFrom('EVOLUTION_WEBHOOK_SECRET', DEV_WEBHOOK_SECRET, production),
    openaiBaseUrl: process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    openaiApiKey: process.env.OPENAI_API_KEY ?? '',
    openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    openaiAgentModel: process.env.OPENAI_AGENT_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini',
    openaiVisionModel: process.env.OPENAI_VISION_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini',
    openaiReasoningEffort: asReasoningEffort(process.env.OPENAI_REASONING_EFFORT, 'low'),
    openaiAgentReasoningEffort: asReasoningEffort(process.env.OPENAI_AGENT_REASONING_EFFORT, 'low'),
    anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? '',
    claudeModel: process.env.CLAUDE_MODEL || 'claude-haiku-5-5',
    claudeAgentModel: process.env.CLAUDE_AGENT_MODEL || 'claude-sonnet-5-5',
    claudeVisionModel: process.env.CLAUDE_VISION_MODEL || process.env.CLAUDE_MODEL || 'claude-haiku-5-5',
    claudeCaliperModel: process.env.CLAUDE_CALIPER_MODEL || 'claude-sonnet-5-5',
    claudeEffort: asClaudeEffort(process.env.CLAUDE_EFFORT, 'low'),
    claudeAgentEffort: asClaudeEffort(process.env.CLAUDE_AGENT_EFFORT, 'medium'),
    typesafeApiKey: process.env.TYPESAFE_API_KEY ?? '',
    subqApiKey: process.env.SUBQ_API_KEY ?? '',
    peelingIngestKey: peelingKeyFrom(process.env.PEELING_INGEST_KEY),
    production,
    seedDemo: process.env.SEED_DEMO === '1',
    seedPassword: process.env.SEED_PASSWORD || (production ? null : DEV_PASSWORD),
    workerEnabled: process.env.WORKER_ENABLED !== '0',
    botMode: botModeFrom(process.env.WHATSAPP_BOT_MODE),
    defaultCountryCode: countryCodeFrom(process.env.DEFAULT_COUNTRY_CODE),
    fileStore: process.env.FILE_STORE || DEFAULT_FILE_STORE,
    s3: {
      endpoint: process.env.S3_ENDPOINT ?? '',
      bucket: process.env.S3_BUCKET ?? '',
      region: process.env.S3_REGION ?? '',
      urlStyle: process.env.S3_URL_STYLE ?? '',
      accessKeyId: process.env.S3_ACCESS_KEY_ID ?? '',
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '',
    },
    erpnext: erpnextFrom(),
  }
}
