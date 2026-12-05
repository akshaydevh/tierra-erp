import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto'

/**
 * An edit sealed as a WhatsApp phone seals one (secretEncryptedMessage, MESSAGE_EDIT), for tests: the edited message
 * as the gateway saves it (with its secret) and the upsert that carries the edit.
 */

const varint = (value: number | bigint): Buffer => {
  let rest = BigInt(value)
  const bytes: number[] = []
  do {
    let byte = Number(rest & 0x7fn)
    rest >>= 7n
    if (rest) byte |= 0x80
    bytes.push(byte)
  } while (rest)
  return Buffer.from(bytes)
}

/** A protobuf field: a number is a varint, anything else length-delimited. */
export function field(no: number, value: number | bigint | string | Buffer): Buffer {
  if (typeof value === 'number' || typeof value === 'bigint') return Buffer.concat([varint(no << 3), varint(value)])
  const bytes = Buffer.from(value)
  return Buffer.concat([varint((no << 3) | 2), varint(bytes.length), bytes])
}

/** WhatsApp's Message for an edit: a protocolMessage (12) of type 14 naming the message, its new text and time. */
export function editMessage(options: { targetId: string; remoteJid: string; text: string; ms: number; type?: number }): Buffer {
  const key = Buffer.concat([field(1, options.remoteJid), field(2, 1), field(3, options.targetId)])
  const protocol = Buffer.concat([field(1, key), field(2, options.type ?? 14), field(14, field(1, options.text)), field(15, options.ms)])
  return Buffer.concat([field(12, protocol), field(35, field(3, randomBytes(32)))])
}

export function seal(plain: Buffer, options: { secret: Buffer; targetId: string; author: string; editor: string }) {
  const info = Buffer.from(`${options.targetId}${options.author}${options.editor}Message Edit`, 'utf8')
  const key = Buffer.from(hkdfSync('sha256', options.secret, Buffer.alloc(0), info, 32))
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const payload = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])
  return { encPayload: payload.toString('base64'), encIv: iv.toString('base64') }
}

export type SealedFixture = {
  /** The edited message as Evolution saves it: key (LID participant, phone alt) and its message with the secret. */
  original: Record<string, unknown>
  /** The "messages.upsert" webhook body carrying the sealed edit. */
  upsert: Record<string, unknown>
}

/** A sealed edit of `targetId` in a group, by its sender (`lid`, `phone`); sealed with the LIDs unless `sealWith` says. */
export function sealedEdit(options: {
  targetId: string
  remoteJid: string
  lid: string
  phone: string
  text: string
  /** When the edit was made. */
  at: Date
  sealWith?: { author: string; editor: string }
}): SealedFixture {
  const secret = randomBytes(32)
  const plain = editMessage({ targetId: options.targetId, remoteJid: options.remoteJid, text: options.text, ms: options.at.getTime() })
  const sealed = seal(plain, { secret, targetId: options.targetId, ...(options.sealWith ?? { author: options.lid, editor: options.lid }) })
  return {
    original: {
      key: { id: options.targetId, fromMe: false, remoteJid: options.remoteJid, participant: options.lid, addressingMode: 'lid', participantAlt: options.phone },
      message: { conversation: 'the report before the edit', messageContextInfo: { messageSecret: secret.toString('base64') } },
      messageType: 'conversation',
    },
    upsert: {
      event: 'messages.upsert',
      instance: 'tierra',
      data: {
        key: { id: `edit-of-${options.targetId}`, fromMe: false, remoteJid: options.remoteJid, participant: options.lid, addressingMode: 'lid', participantAlt: options.phone },
        message: {
          secretEncryptedMessage: {
            targetMessageKey: { id: options.targetId, fromMe: false, remoteJid: options.remoteJid },
            ...sealed,
            secretEncType: 'MESSAGE_EDIT',
          },
        },
        messageType: 'secretEncryptedMessage',
        messageTimestamp: Math.floor(options.at.getTime() / 1000),
      },
    },
  }
}
