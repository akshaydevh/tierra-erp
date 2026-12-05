import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { editMessage, field, seal, sealedEdit } from '../test/sealed-edit'
import type { EvolutionClient } from './evolution'
import { bytesOf, openSealedEdit, readSealedEdit } from './message-secret'
import { parseWebhook, type SealedEdit } from './parse'

const GROUP = '120363000000003@g.us'
const LID = '211234567890123@lid'
const PHONE = '919800000012@s.whatsapp.net'
const REPORT = 'AC1D7DBC64B4D7B6EC872D30A937CDE3'
const AT = new Date('2026-12-05T13:21:33.477Z')
const TEXT = '60 g - 31,347 pouches = 1,880.82 kg\n\n*Total production = 2,396.82 kg*'

function editOf(upsert: Record<string, unknown>): SealedEdit {
  const event = parseWebhook(upsert)
  if (event.type !== 'sealed-edit') throw new Error(`not a sealed edit: ${event.type}`)
  return event.edit
}

describe('openSealedEdit', () => {
  it("opens an edit sealed with the sender's LID (QC's 6:44 PM report, 5 Dec 2026)", () => {
    const { original, upsert } = sealedEdit({ targetId: REPORT, remoteJid: GROUP, lid: LID, phone: PHONE, text: TEXT, at: AT })
    expect(openSealedEdit(editOf(upsert), original)).toEqual({ kind: 'edit', targetId: REPORT, remoteJid: GROUP, text: TEXT, at: AT })
  })

  it("tries the phone JIDs too, and leaves out a device in the editor's JID", () => {
    const { original, upsert } = sealedEdit({ targetId: REPORT, remoteJid: GROUP, lid: LID, phone: PHONE, text: TEXT, at: AT, sealWith: { author: PHONE, editor: PHONE } })
    const edit = editOf(upsert)
    expect(openSealedEdit({ ...edit, editorJids: ['211234567890123:23@lid', '919800000012:23@s.whatsapp.net'] }, original)).toMatchObject({ text: TEXT })
  })

  it('reads an edit wrapped as an editedMessage, an extendedTextMessage, and bytes as a serialised Buffer', () => {
    const secret = randomBytes(32)
    const key = Buffer.concat([field(1, GROUP), field(3, REPORT)])
    const protocol = Buffer.concat([field(1, key), field(2, 14), field(14, field(6, field(1, 'fixed'))), field(15, AT.getTime())])
    const sealed = seal(field(58, field(1, field(12, protocol))), { secret, targetId: REPORT, author: LID, editor: LID })
    const payload = Buffer.from(sealed.encPayload, 'base64')
    const iv = Buffer.from(sealed.encIv, 'base64')
    const edit: SealedEdit = {
      targetId: REPORT,
      remoteJid: GROUP,
      editorJids: [LID],
      encPayload: { type: 'Buffer', data: [...payload] },
      encIv: Object.fromEntries([...iv].map((byte, at) => [String(at), byte])),
      at: null,
    }
    const original = { key: { id: REPORT, remoteJid: GROUP, participant: LID }, message: { messageContextInfo: { messageSecret: [...secret] } } }
    expect(openSealedEdit(edit, original)).toEqual({ kind: 'edit', targetId: REPORT, remoteJid: GROUP, text: 'fixed', at: AT })
  })

  it('opens nothing with another secret, of another message, or that is not an edit', () => {
    const { original, upsert } = sealedEdit({ targetId: REPORT, remoteJid: GROUP, lid: LID, phone: PHONE, text: TEXT, at: AT })
    const edit = editOf(upsert)
    const message = original.message as Record<string, unknown>
    expect(openSealedEdit(edit, { ...original, message: { messageContextInfo: { messageSecret: randomBytes(32).toString('base64') } } })).toBeNull()
    expect(openSealedEdit(edit, { ...original, key: { id: 'OTHER', participant: LID } })).toBeNull()
    expect(openSealedEdit(edit, { ...original, message: { ...message, messageContextInfo: {} } })).toBeNull()

    // sealed right, but naming another message inside, or a delete (type 0) rather than an edit
    const secret = randomBytes(32)
    const saved = { key: { id: REPORT, participant: LID }, message: { messageContextInfo: { messageSecret: secret.toString('base64') } } }
    for (const plain of [
      editMessage({ targetId: 'OTHER', remoteJid: GROUP, text: TEXT, ms: AT.getTime() }),
      editMessage({ targetId: REPORT, remoteJid: GROUP, text: TEXT, ms: AT.getTime(), type: 0 }),
    ]) {
      const sealed = seal(plain, { secret, targetId: REPORT, author: LID, editor: LID })
      expect(openSealedEdit({ ...edit, ...sealed }, saved)).toBeNull()
    }
  })

  it('reads bytes as the gateway gives them', () => {
    expect(bytesOf('AQID')).toEqual(Buffer.from([1, 2, 3]))
    expect(bytesOf({ type: 'Buffer', data: [1, 2, 3] })).toEqual(Buffer.from([1, 2, 3]))
    expect(bytesOf({ 1: 2, 0: 1, 2: 3 })).toEqual(Buffer.from([1, 2, 3]))
    expect(bytesOf(new Uint8Array([1, 2, 3]))).toEqual(Buffer.from([1, 2, 3]))
    expect(bytesOf({ secret: 'x' })).toBeNull()
    expect(bytesOf(null)).toBeNull()
  })
})

describe('readSealedEdit', () => {
  it('looks the edited message up in the gateway', async () => {
    const { original, upsert } = sealedEdit({ targetId: REPORT, remoteJid: GROUP, lid: LID, phone: PHONE, text: TEXT, at: AT })
    const asked: string[] = []
    const evolution = {
      findMessage: async (id: string) => {
        asked.push(id)
        return id === REPORT ? original : null
      },
    } as unknown as EvolutionClient
    expect(await readSealedEdit(evolution, editOf(upsert))).toMatchObject({ kind: 'edit', targetId: REPORT, text: TEXT })
    expect(asked).toEqual([REPORT])
    expect(await readSealedEdit(evolution, { ...editOf(upsert), targetId: 'GONE' })).toBeNull()
  })
})
