'use client'

import { useCallback, useEffect, useState } from 'react'
import type { Me, WhatsappConnection } from '@/lib/types'
import { GroupsPanel } from './groups-panel'
import { PeoplePanel } from './people-panel'
import type { SettingsView } from './views'

function statusLabel(status: WhatsappConnection['status']): string {
  if (status === 'connected') return 'Connected'
  if (status === 'qr_pending') return 'Waiting for scan'
  return 'Not connected'
}

function pillClass(status: WhatsappConnection['status']): string {
  if (status === 'connected') return 'pill ok'
  if (status === 'qr_pending') return 'pill amber'
  return 'pill grey'
}

function WhatsappSection({ me }: { me: Me }) {
  const canManage = me.role === 'admin'
  const [connection, setConnection] = useState<WhatsappConnection | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)

  const load = useCallback(async () => {
    const response = await fetch('/api/whatsapp')
    if (!response.ok) return
    const body = (await response.json()) as { connection: WhatsappConnection }
    setConnection(body.connection)
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (connection?.status !== 'qr_pending') return
    const timer = window.setInterval(() => void load(), 2000)
    return () => window.clearInterval(timer)
  }, [connection?.status, load])

  async function pair() {
    setPending(true)
    setError('')
    const response = await fetch('/api/whatsapp/pair', { method: 'POST' })
    setPending(false)
    const body = (await response.json().catch(() => null)) as { error?: string; connection?: WhatsappConnection } | null
    if (!response.ok) {
      setError(body?.error ?? 'Could not start pairing')
      return
    }
    if (body?.connection) setConnection(body.connection)
  }

  async function disconnect() {
    setPending(true)
    setError('')
    const response = await fetch('/api/whatsapp/disconnect', { method: 'POST' })
    setPending(false)
    const body = (await response.json().catch(() => null)) as { error?: string; connection?: WhatsappConnection } | null
    if (!response.ok) {
      setError(body?.error ?? 'Could not disconnect')
      return
    }
    if (body?.connection) setConnection(body.connection)
  }

  const qr = connection?.qrBase64
  const image = qr?.startsWith('data:image') ? qr : null

  return (
    <section className="sec">
      <div className="sechead">
        <div>
          <h3>WhatsApp</h3>
          <p>One company number speaks for Tierra Bot. It reads direct chats, Message Yourself, and group messages that call it.</p>
        </div>
      </div>
      <article className="card p6 wacard">
        <div className="wastate">
          <span className={connection ? pillClass(connection.status) : 'pill grey'}>
            {connection ? statusLabel(connection.status) : 'Loading'}
          </span>
          {connection?.phoneNumber ? <b className="num">{connection.phoneNumber}</b> : null}
        </div>
        <p className="wanote">
          {connection?.status === 'connected'
            ? 'This number is Tierra Bot. The numbers under People tell it who is writing or being mentioned.'
            : 'Scan the QR from the phone that should speak for Tierra.'}
        </p>
        {image ? (
          <div className="qr">
            <img src={image} alt="WhatsApp pairing QR code" />
          </div>
        ) : qr ? (
          <p className="stamp">{qr}</p>
        ) : null}
        {error ? <p className="formerror">{error}</p> : null}
        {canManage ? (
          <div className="actions">
            {connection?.status === 'connected' ? (
              <button className="btn-danger" type="button" disabled={pending} onClick={() => void disconnect()}>
                Disconnect
              </button>
            ) : (
              <button className="btn-pri" type="button" disabled={pending} onClick={() => void pair()}>
                {connection?.status === 'qr_pending' ? 'Refresh QR' : 'Connect WhatsApp'}
              </button>
            )}
          </div>
        ) : (
          <p className="stamp">An admin can connect WhatsApp from this page.</p>
        )}
      </article>
    </section>
  )
}

/** Settings, one tab at a time (?view=whatsapp | people | groups | customers). */
export function SettingsPanel({ me, view }: { me: Me; view: SettingsView }) {
  if (view === 'people') return <PeoplePanel me={me} />
  if (view === 'groups' || view === 'customers') return <GroupsPanel me={me} view={view} />
  return <WhatsappSection me={me} />
}
