import { createDecipheriv, hkdfSync } from 'node:crypto'
import type { EvolutionClient } from './evolution'
import type { MessageChange, SealedEdit } from './parse'

/**
 * Opens an edit WhatsApp sent sealed (a secretEncryptedMessage of type MESSAGE_EDIT). Phones now send most edits this
 * way: encrypted with a key made from the edited message's own secret (its messageContextInfo.messageSecret), which
 * the gateway (Evolution 2.3.7) does not do, so it raises no "messages.edited" for them. The gateway keeps each
 * message it saw with its secret, so the edited one is looked up there and the edit opened here.
 *
 * The key is HKDF-SHA256 of the secret (no salt) over: the edited message's id, its sender's JID, the editor's JID and
 * "Message Edit"; the payload is AES-256-GCM (the last 16 bytes its tag) with no additional data. Inside is a WhatsApp
 * Message: a protocolMessage of type 14 (MESSAGE_EDIT) naming the edited message, with the new content and the edit's
 * time. Which form of each JID (LID or phone) WhatsApp used is not said, so each pair is tried: a wrong key fails
 * GCM's check, so the one that opens is the right one.
 */

const USE_CASE = 'Message Edit'
const TAG_BYTES = 16
const MESSAGE_EDIT = 14

// field numbers in WhatsApp's protobuf schema (WAProto)
const MESSAGE = { conversation: 1, image: 3, extendedText: 6, document: 7, protocol: 12, edited: 58 }
const PROTOCOL = { key: 1, type: 2, editedMessage: 14, timestampMs: 15 }
const KEY_ID = 3
const FUTURE_PROOF_MESSAGE = 1
const TEXT = { extendedText: 1, imageCaption: 3, documentCaption: 20 }

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** Bytes as the gateway gives them: base64, a serialised Buffer ({ type: 'Buffer', data }), an array or {"0": …}. */
export function bytesOf(value: unknown): Buffer | null {
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value === 'string') return value ? Buffer.from(value, 'base64') : null
  if (Array.isArray(value)) return value.every((byte) => typeof byte === 'number') ? Buffer.from(value) : null
  const row = record(value)
  if (!row) return null
  if (row.type === 'Buffer' && Array.isArray(row.data)) return bytesOf(row.data)
  const keys = Object.keys(row)
  if (keys.length === 0 || !keys.every((key) => /^\d+$/.test(key))) return null
  return bytesOf(keys.sort((a, b) => Number(a) - Number(b)).map((key) => row[key]))
}

/** A JID without its device (":12" in 2111…:12@lid), as the key is made. */
function bareJid(jid: string): string {
  return jid.replace(/:\d+(?=@)/, '')
}

type Field = { no: number; varint: bigint | null; bytes: Buffer | null }

/** A protobuf message's fields, in order; null when the bytes are not one. */
function fieldsOf(buffer: Buffer): Field[] | null {
  const fields: Field[] = []
  let at = 0
  const varint = (): bigint => {
    let value = 0n
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (at >= buffer.length) throw new Error('truncated')
      const byte = buffer[at++]
      value |= BigInt(byte & 0x7f) << shift
      if (!(byte & 0x80)) return value
    }
    throw new Error('varint too long')
  }
  try {
    while (at < buffer.length) {
      const tag = Number(varint())
      const no = tag >>> 3
      const wire = tag & 7
      if (wire === 0) fields.push({ no, varint: varint(), bytes: null })
      else if (wire === 1) at += 8
      else if (wire === 5) at += 4
      else if (wire === 2) {
        const length = Number(varint())
        if (at + length > buffer.length) return null
        fields.push({ no, varint: null, bytes: buffer.subarray(at, at + length) })
        at += length
      } else return null
    }
    return at === buffer.length ? fields : null
  } catch {
    return null
  }
}

function bytesAt(fields: Field[] | null, no: number): Buffer | null {
  return fields?.find((field) => field.no === no && field.bytes)?.bytes ?? null
}

function textAt(fields: Field[] | null, no: number): string | null {
  const bytes = bytesAt(fields, no)
  return bytes ? stringOf(bytes.toString('utf8')) : null
}

function numberAt(fields: Field[] | null, no: number): number | null {
  const value = fields?.find((field) => field.no === no && field.varint !== null)?.varint
  return value === undefined || value === null ? null : Number(value)
}

function messageAt(fields: Field[] | null, no: number): Field[] | null {
  const bytes = bytesAt(fields, no)
  return bytes ? fieldsOf(bytes) : null
}

/** The text of a Message: its conversation, extendedTextMessage text, or an image's or document's caption. */
function contentText(message: Field[] | null): string | null {
  return (
    textAt(message, MESSAGE.conversation) ??
    textAt(messageAt(message, MESSAGE.extendedText), TEXT.extendedText) ??
    textAt(messageAt(message, MESSAGE.image), TEXT.imageCaption) ??
    textAt(messageAt(message, MESSAGE.document), TEXT.documentCaption)
  )
}

/** The edit inside an opened sealed edit, if it is one of `edit.targetId`. */
function readEdit(plain: Buffer, edit: SealedEdit): MessageChange | null {
  const message = fieldsOf(plain)
  // the protocol message, or one wrapped as an editedMessage (a FutureProofMessage)
  const protocol =
    messageAt(message, MESSAGE.protocol) ??
    messageAt(messageAt(messageAt(message, MESSAGE.edited), FUTURE_PROOF_MESSAGE), MESSAGE.protocol)
  if (!protocol || numberAt(protocol, PROTOCOL.type) !== MESSAGE_EDIT) return null
  if (textAt(messageAt(protocol, PROTOCOL.key), KEY_ID) !== edit.targetId) return null
  const ms = numberAt(protocol, PROTOCOL.timestampMs)
  return {
    kind: 'edit',
    targetId: edit.targetId,
    remoteJid: edit.remoteJid,
    text: contentText(messageAt(protocol, PROTOCOL.editedMessage)),
    at: ms && ms > 0 ? new Date(ms) : edit.at,
  }
}

function decrypt(secret: Buffer, info: Buffer, payload: Buffer, iv: Buffer): Buffer | null {
  const key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), info, 32))
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(payload.subarray(payload.length - TAG_BYTES))
    return Buffer.concat([decipher.update(payload.subarray(0, payload.length - TAG_BYTES)), decipher.final()])
  } catch {
    return null
  }
}

/** The JIDs a message's sender may go by: in a group its participant (LID and phone), else the chat. */
function senderJids(key: Record<string, unknown> | null, row: Record<string, unknown> | null): string[] {
  const named = [key?.participant, key?.participantAlt, row?.participant, row?.participantAlt]
  const jids = named.map(stringOf).filter((jid): jid is string => jid !== null)
  if (jids.length === 0) jids.push(...[key?.remoteJid, key?.remoteJidAlt].map(stringOf).filter((jid): jid is string => jid !== null))
  return [...new Set(jids.map(bareJid))]
}

/**
 * The change a sealed edit makes, opened with the edited message as the gateway saved it (`original`: its key and
 * its message, whose messageContextInfo holds the secret); null when it cannot be opened.
 */
export function openSealedEdit(edit: SealedEdit, original: unknown): MessageChange | null {
  const row = record(original)
  const key = record(row?.key)
  if (stringOf(key?.id) !== edit.targetId) return null
  const secret = bytesOf(record(record(row?.message)?.messageContextInfo)?.messageSecret)
  const payload = bytesOf(edit.encPayload)
  const iv = bytesOf(edit.encIv)
  if (!secret || !payload || !iv || payload.length <= TAG_BYTES) return null
  const editors = [...new Set(edit.editorJids.map(bareJid))]
  for (const author of senderJids(key, row)) {
    for (const editor of editors) {
      const info = Buffer.from(`${edit.targetId}${author}${editor}${USE_CASE}`, 'utf8')
      const plain = decrypt(secret, info, payload, iv)
      if (plain) return readEdit(plain, edit)
    }
  }
  return null
}

/** Looks the edited message up in the gateway and opens the edit; null when either cannot be done. */
export async function readSealedEdit(evolution: EvolutionClient, edit: SealedEdit): Promise<MessageChange | null> {
  const original = await evolution.findMessage(edit.targetId)
  if (!original) return null
  const change = openSealedEdit(edit, original)
  if (!change) console.warn(`Could not open a sealed edit of WhatsApp message ${edit.targetId}`)
  return change
}
