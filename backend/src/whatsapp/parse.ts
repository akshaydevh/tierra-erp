import type { MessageKind } from '../db/types'
import { isBotEcho } from './brand'
import { chatNumber, phoneDigits, phoneFromPayload, qrFromPayload } from './qr'

export type PdfAttachment = {
  fileName: string
  mimeType: string
}

export type Reaction = {
  targetId: string
  /** An empty emoji means the reaction was removed. */
  emoji: string
  targetFromMe: boolean | null
  targetRemoteJid: string | null
}

export type IncomingMessage = {
  id: string
  remoteJid: string
  fromMe: boolean
  text: string | null
  quotedText: string | null
  quotedId: string | null
  quotedParticipant: string | null
  mentionedJids: string[]
  participantJid: string | null
  participantAltJid: string | null
  aliasJid: string | null
  control: boolean
  kind: MessageKind
  reaction: Reaction | null
  pdf: PdfAttachment | null
  raw: unknown
  embeddedBase64: string | null
}

export type ChatKind = 'self' | 'personal' | 'group'

export type BotMode = 'personal' | 'dedicated'

export type AudienceOptions = {
  /** The message reacts to or quotes a message the bot sent. */
  targetsBot?: boolean
  botMode?: BotMode
}

/** A message someone deleted for everyone, or edited (WhatsApp allows edits for about 15 minutes). */
export type MessageChange = {
  kind: 'delete' | 'edit'
  /** The message deleted or edited. */
  targetId: string
  remoteJid: string | null
  /** The edited message's new text. */
  text: string | null
  /** When it was deleted or edited, when WhatsApp says. */
  at: Date | null
}

/**
 * An edit WhatsApp sent sealed (a secretEncryptedMessage of type MESSAGE_EDIT, as phones now send most edits): the
 * gateway cannot read it, so it comes as a "messages.upsert" and is opened with the edited message's secret
 * (whatsapp/message-secret.ts).
 */
export type SealedEdit = {
  /** The message edited. */
  targetId: string
  remoteJid: string
  /** The editor's JIDs as the upsert names them (LID and phone). */
  editorJids: string[]
  /** The sealed payload and its IV, as the gateway gives bytes (base64 or a serialised Buffer). */
  encPayload: unknown
  encIv: unknown
  /** When the edit arrived. */
  at: Date | null
}

export type WebhookEvent =
  | { type: 'qr'; qr: string | null }
  | { type: 'connection'; state: string; phone: string | null }
  | { type: 'message'; message: IncomingMessage }
  | { type: 'change'; change: MessageChange }
  | { type: 'sealed-edit'; edit: SealedEdit }
  | { type: 'ignore' }

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function isPersonalJid(jid: string): boolean {
  if (!jid || jid === 'status@broadcast' || jid.endsWith('@g.us') || jid.endsWith('@broadcast')) {
    return false
  }
  return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid') || jid.endsWith('@c.us')
}

function isControlMessage(container: Record<string, unknown>): boolean {
  const message = record(container.message)
  if (!message) return false
  return Boolean(message.protocolMessage || message.pollUpdateMessage)
}

function readReaction(container: Record<string, unknown>): Reaction | null {
  const reaction = record(record(container.message)?.reactionMessage)
  if (!reaction) return null
  const key = record(reaction.key)
  const targetId = stringOf(key?.id)
  if (!targetId) return null
  return {
    targetId,
    emoji: typeof reaction.text === 'string' ? reaction.text : '',
    targetFromMe: typeof key?.fromMe === 'boolean' ? key.fromMe : null,
    targetRemoteJid: stringOf(key?.remoteJid),
  }
}

function findDocument(message: Record<string, unknown>): Record<string, unknown> | null {
  const direct = record(message.documentMessage)
  if (direct) return direct
  const caption = record(message.documentWithCaptionMessage)
  const nested = caption ? record(caption.message) : null
  const inner = nested ? record(nested.documentMessage) : null
  return inner
}

function readPdf(container: Record<string, unknown> | null): PdfAttachment | null {
  if (!container) return null
  const message = record(container.message)
  if (!message) return null
  const doc = findDocument(message)
  if (!doc) return null
  const mime = stringOf(doc.mimetype) ?? stringOf(doc.mimeType) ?? ''
  const fileName = stringOf(doc.fileName) ?? stringOf(doc.filename) ?? stringOf(doc.title) ?? 'document.pdf'
  if (mime !== 'application/pdf' && !fileName.toLowerCase().endsWith('.pdf')) return null
  return { fileName, mimeType: mime || 'application/pdf' }
}

function contextInfos(container: Record<string, unknown>): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = []
  const push = (value: unknown) => {
    const info = record(value)
    if (info) found.push(info)
  }
  push(container.contextInfo)
  const message = record(container.message)
  if (!message) return found
  push(message.contextInfo)
  push(record(message.extendedTextMessage)?.contextInfo)
  push(findDocument(message)?.contextInfo)
  push(record(message.imageMessage)?.contextInfo)
  push(record(message.videoMessage)?.contextInfo)
  push(record(message.documentWithCaptionMessage)?.contextInfo)
  return found
}

function stringList(value: unknown): string[] {
  if (typeof value === 'string' && value.length > 0) return [value]
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

function quotedBody(quoted: Record<string, unknown>): string | null {
  return (
    stringOf(quoted.conversation) ??
    stringOf(record(quoted.extendedTextMessage)?.text) ??
    stringOf(record(quoted.imageMessage)?.caption) ??
    stringOf(findDocument(quoted)?.caption) ??
    null
  )
}

function readQuotedText(container: Record<string, unknown>): string | null {
  for (const info of contextInfos(container)) {
    const quoted = record(info.quotedMessage)
    const text = quoted ? quotedBody(quoted) : null
    if (text) return text
  }
  return null
}

function readQuote(container: Record<string, unknown>): { id: string | null; participant: string | null } {
  for (const info of contextInfos(container)) {
    const id = stringOf(info.stanzaId)
    if (id) return { id, participant: stringOf(info.participant) }
  }
  return { id: null, participant: null }
}

function readMentions(container: Record<string, unknown>): string[] {
  const mentions = new Set<string>()
  for (const info of contextInfos(container)) {
    for (const jid of stringList(info.mentionedJid)) mentions.add(jid)
  }
  return [...mentions]
}

/** The text of a message's content ({ conversation } or { extendedTextMessage: { text } }, or a caption). */
function contentText(message: Record<string, unknown>): string | null {
  const inner = record(message.message)
  if (inner) return contentText(inner)
  return (
    stringOf(message.conversation) ??
    stringOf(record(message.extendedTextMessage)?.text) ??
    stringOf(record(message.imageMessage)?.caption) ??
    stringOf(record(message.documentMessage)?.caption) ??
    null
  )
}

function millis(value: unknown): Date | null {
  const ms = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : null
  return ms && ms > 0 ? new Date(ms) : null
}

/**
 * WhatsApp's protocol message for a delete ("revoke", type 0) or an edit (type 14, the new content in editedMessage),
 * as Evolution sends it: the "messages.edited" event's data (Evolution 2.3.7 sends deletes there too, and neither as
 * "messages.upsert"; one there stays a control message). key.id is the message deleted or edited.
 */
function readProtocolChange(protocol: Record<string, unknown> | null): MessageChange | null {
  if (!protocol) return null
  const key = record(protocol.key)
  const targetId = stringOf(key?.id)
  if (!targetId) return null
  const type = protocol.type
  const edited = record(protocol.editedMessage)
  const base = { targetId, remoteJid: stringOf(key?.remoteJid), at: millis(protocol.timestampMs) }
  if (edited || type === 14 || type === 'MESSAGE_EDIT') {
    return edited ? { ...base, kind: 'edit', text: contentText(edited) } : null
  }
  // a revoke is type 0, which a sender may leave out
  if (type === 0 || type === 'REVOKE' || type === undefined || type === null) return { ...base, kind: 'delete', text: null }
  return null
}

/** A message time in seconds (a number, digits, or a protobuf Long { low, high }). */
function seconds(value: unknown): Date | null {
  const long = record(value)
  const s =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value)
        ? Number(value)
        : typeof long?.low === 'number' && typeof long.high === 'number'
          ? long.high * 2 ** 32 + (long.low >>> 0)
          : null
  return s && s > 0 ? new Date(s * 1000) : null
}

/** An upserted secretEncryptedMessage that seals an edit (secretEncType 2, MESSAGE_EDIT); other kinds are not edits. */
function readSealedEdit(container: Record<string, unknown>, remoteJid: string): SealedEdit | null {
  const sealed = record(record(container.message)?.secretEncryptedMessage)
  if (!sealed || (sealed.secretEncType !== 2 && sealed.secretEncType !== 'MESSAGE_EDIT')) return null
  const targetId = stringOf(record(sealed.targetMessageKey)?.id)
  if (!targetId) return null
  const key = record(container.key)
  const named = [key?.participant, key?.participantAlt, container.participant, container.participantAlt]
  const editorJids = named.map(stringOf).filter((jid): jid is string => jid !== null)
  // in a personal chat the editor is the chat (an edit of the bot's own needs no reading)
  if (editorJids.length === 0 && key?.fromMe !== true) {
    editorJids.push(...[remoteJid, stringOf(key?.remoteJidAlt)].filter((jid): jid is string => jid !== null))
  }
  return {
    targetId,
    remoteJid,
    editorJids: [...new Set(editorJids)],
    encPayload: sealed.encPayload,
    encIv: sealed.encIv,
    at: seconds(container.messageTimestamp),
  }
}

/** Evolution's "messages.delete": the deleted message's key, spread or as `key`, with status DELETED. */
function readDelete(data: unknown): MessageChange | null {
  const row = record(data)
  const key = record(row?.key) ?? row
  const targetId = stringOf(key?.id) ?? stringOf(key?.keyId)
  return targetId ? { kind: 'delete', targetId, remoteJid: stringOf(key?.remoteJid), text: null, at: null } : null
}

function readText(container: Record<string, unknown>): string | null {
  const message = record(container.message)
  if (!message) return null
  const doc = findDocument(message)
  return (
    stringOf(message.conversation) ??
    stringOf(record(message.extendedTextMessage)?.text) ??
    stringOf(doc?.caption) ??
    stringOf(record(message.imageMessage)?.caption) ??
    null
  )
}

function readKind(container: Record<string, unknown>, text: string | null): MessageKind {
  const message = record(container.message)
  if (!message) return 'other'
  if (message.reactionMessage) return 'reaction'
  if (findDocument(message)) return 'document'
  if (message.imageMessage) return 'image'
  return text ? 'text' : 'other'
}

function embeddedBase64(container: Record<string, unknown>): string | null {
  const direct = stringOf(container.base64)
  if (direct) return direct
  const message = record(container.message)
  return message ? stringOf(message.base64) : null
}

const MEDIA_KEYS = new Set(['base64', 'jpegThumbnail'])

function stripMedia(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripMedia)
  const row = record(value)
  if (!row) return value
  return Object.fromEntries(
    Object.entries(row)
      .filter(([key]) => !MEDIA_KEYS.has(key))
      .map(([key, item]) => [key, stripMedia(item)]),
  )
}

/** The message without embedded file bytes or thumbnails, for queueing. The PDF is downloaded again when needed. */
export function withoutMedia(message: IncomingMessage): IncomingMessage {
  return { ...message, embeddedBase64: null, raw: stripMedia(message.raw) }
}

function firstMessage(data: unknown): Record<string, unknown> | null {
  const row = record(data)
  if (row?.key) return row
  if (row && Array.isArray(row.messages)) return record(row.messages[0])
  if (Array.isArray(data)) return record(data[0])
  return row
}

export function parseWebhook(body: unknown): WebhookEvent {
  const root = record(body)
  if (!root) return { type: 'ignore' }
  const instance = stringOf(root.instance)
  if (instance && instance !== 'tierra') return { type: 'ignore' }
  const event = String(root.event ?? '')
    .toLowerCase()
    .replace(/_/g, '.')
  const data = root.data

  if (event.includes('qrcode')) {
    return { type: 'qr', qr: qrFromPayload(data) }
  }

  if (event.includes('connection')) {
    const payload = record(data) ?? {}
    return {
      type: 'connection',
      state: stringOf(payload.state) ?? stringOf(payload.status) ?? 'close',
      phone: phoneFromPayload(data),
    }
  }

  if (event === 'messages.edited' || event === 'messages.delete') {
    const row = record(data)
    const change =
      event === 'messages.delete'
        ? readDelete(data)
        : readProtocolChange(record(row?.protocolMessage) ?? record(record(row?.message)?.protocolMessage) ?? row)
    return change ? { type: 'change', change } : { type: 'ignore' }
  }

  if (event !== 'messages.upsert') return { type: 'ignore' }
  const message = firstMessage(data)
  if (!message) return { type: 'ignore' }
  const key = record(message.key)
  const id = stringOf(key?.id)
  const remoteJid = stringOf(key?.remoteJid)
  if (!id || !remoteJid) return { type: 'ignore' }
  const sealed = readSealedEdit(message, remoteJid)
  if (sealed) return { type: 'sealed-edit', edit: sealed }
  const text = readText(message)
  const quote = readQuote(message)
  return {
    type: 'message',
    message: {
      id,
      remoteJid,
      fromMe: key?.fromMe === true,
      text,
      quotedText: readQuotedText(message),
      quotedId: quote.id,
      quotedParticipant: quote.participant,
      mentionedJids: readMentions(message),
      participantJid: stringOf(key?.participant) ?? stringOf(message.participant),
      participantAltJid: stringOf(key?.participantAlt) ?? stringOf(message.participantAlt),
      aliasJid: stringOf(key?.remoteJidAlt),
      control: isControlMessage(message),
      kind: readKind(message, text),
      reaction: readReaction(message),
      pdf: readPdf(message),
      raw: message,
      embeddedBase64: embeddedBase64(message),
    },
  }
}

export function replyNumber(jid: string): string {
  return chatNumber(jid)
}

export { phoneDigits }

export function isGroupJid(jid: string): boolean {
  return jid.endsWith('@g.us')
}

function sameOwner(phoneNumber: string | null, jid: string): boolean {
  const own = phoneDigits(phoneNumber)
  const chat = phoneDigits(jid)
  if (own.length < 8 || chat.length < 8) return false
  if (own === chat) return true
  const [longer, shorter] = own.length >= chat.length ? [own, chat] : [chat, own]
  const extra = longer.length - shorter.length
  return longer.startsWith(shorter) && extra > 0 && extra <= 2
}

function exactOwner(phoneNumber: string | null, jid: string): boolean {
  const own = phoneDigits(phoneNumber)
  return own.length >= 8 && phoneDigits(jid) === own
}

/**
 * "Tierra Bot" or "Tierra AI" anywhere, or Tierra called by name: "hey Tierra", "Tierra, …", "…, Tierra?", "@Tierra".
 * A sentence about the company ("Tierra Foods dispatched it") is not a call.
 */
const BOT_CALLS = [
  /tierra\s*bot/i,
  /\btierra\s*ai\b/i,
  /@tierra\b/i,
  /\b(?:hey|hi+|hello|helo|hai|ok|okay|dear|yo)[\s,]+tierra\b/i,
  /^\W*tierra\s*(?:[,:!?]|$)/i,
  /^\W*tierra\s+(?:please|pls|plz|can|could|would|what|whats|how|show|send|check|give|tell|list|share|when|where|which|who|why)\b/i,
  /,\s*tierra\W*$/i,
]

export function mentionsTierraBot(message: IncomingMessage, phoneNumber: string | null): boolean {
  const text = message.text ?? ''
  if (BOT_CALLS.some((call) => call.test(text))) return true
  const phone = phoneDigits(phoneNumber)
  if (phone.length < 8) return false
  if (message.mentionedJids.some((jid) => phoneDigits(jid) === phone)) return true
  return new RegExp(`@\\+?${phone}(?!\\d)`).test(text)
}

const READ_RECEIPT_EMOJI = '👀'

function isEcho(message: IncomingMessage, botMode: BotMode): boolean {
  if (!message.fromMe) return false
  if (botMode === 'dedicated') return true
  if (isBotEcho(message.text)) return true
  return message.reaction?.emoji === READ_RECEIPT_EMOJI
}

export function audienceFor(
  message: IncomingMessage,
  phoneNumber: string | null,
  options: AudienceOptions = {},
): ChatKind | 'ignore' {
  const targetsBot = options.targetsBot ?? false
  if (message.control || isEcho(message, options.botMode ?? 'personal')) return 'ignore'
  if (message.reaction && !targetsBot) return 'ignore'
  if (isGroupJid(message.remoteJid)) {
    return targetsBot || mentionsTierraBot(message, phoneNumber) ? 'group' : 'ignore'
  }
  const personal =
    isPersonalJid(message.remoteJid) || (message.aliasJid ? isPersonalJid(message.aliasJid) : false)
  if (!personal) return 'ignore'
  const jids = [message.remoteJid, message.aliasJid]
  const isExactSelf = jids.some((jid) => jid && isPersonalJid(jid) && exactOwner(phoneNumber, jid))
  const isSelf =
    isExactSelf ||
    (message.fromMe && jids.some((jid) => jid && isPersonalJid(jid) && sameOwner(phoneNumber, jid)))
  if (isSelf) return 'self'
  if (message.fromMe) return 'ignore'
  return 'personal'
}

export function deliveryAddress(remoteJid: string): string {
  if (isGroupJid(remoteJid) || remoteJid.endsWith('@lid')) return remoteJid
  return replyNumber(remoteJid)
}

export function replyChatJid(message: IncomingMessage): string {
  const jids = [message.aliasJid, message.remoteJid].filter((jid): jid is string => Boolean(jid))
  return jids.find((jid) => jid.endsWith('@s.whatsapp.net')) ?? message.remoteJid
}
