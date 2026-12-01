'use client'

import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useState } from 'react'
import { ROLES, roleLabel, type AccountLink, type Me, type Role, type WhatsappConnection } from '@/lib/types'
import { GroupsPanel } from './groups-panel'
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

function rolePillClass(role: Role): string {
  if (role === 'admin') return 'pill ok'
  if (role === 'manager') return 'pill ink'
  return 'pill grey'
}

function Relations({ me, canManage }: { me: Me; canManage: boolean }) {
  const router = useRouter()
  const [accounts, setAccounts] = useState<AccountLink[]>([])
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [error, setError] = useState('')
  const [roleErrors, setRoleErrors] = useState<Record<string, string>>({})
  const [pendingId, setPendingId] = useState<string | null>(null)

  const load = useCallback(async () => {
    const response = await fetch('/api/relations')
    if (!response.ok) return
    const body = (await response.json()) as { accounts: AccountLink[] }
    setAccounts(body.accounts)
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function save(account: AccountLink, phoneNumber: string) {
    setPendingId(account.id)
    setError('')
    const response = await fetch('/api/relations', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: account.id, phoneNumber }),
    })
    setPendingId(null)
    const body = (await response.json().catch(() => null)) as { error?: string; accounts?: AccountLink[] } | null
    if (!response.ok) {
      setError(body?.error ?? 'Could not save that number')
      return
    }
    if (body?.accounts) setAccounts(body.accounts)
    setDrafts((current) => {
      const next = { ...current }
      delete next[account.id]
      return next
    })
  }

  async function changeRole(account: AccountLink, role: Role) {
    if (role === account.role) return
    const admin = accounts.find((entry) => entry.role === 'admin' && entry.id !== account.id)
    const transfer = role === 'admin' && Boolean(admin)
    if (transfer && admin && !window.confirm(`Make ${account.name} the admin? ${admin.name} becomes Manager.`)) return
    setPendingId(account.id)
    setRoleErrors((current) => ({ ...current, [account.id]: '' }))
    const response = await fetch(`/api/users/${account.id}/role`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(transfer ? { role, transfer: true } : { role }),
    })
    setPendingId(null)
    const body = (await response.json().catch(() => null)) as { error?: string; accounts?: AccountLink[] } | null
    if (!response.ok) {
      setRoleErrors((current) => ({ ...current, [account.id]: body?.error ?? 'Could not change that role' }))
      return
    }
    if (body?.accounts) setAccounts(body.accounts)
    else await load()
    router.refresh()
  }

  function reset(account: AccountLink) {
    setDrafts((current) => {
      const next = { ...current }
      delete next[account.id]
      return next
    })
  }

  return (
    <section className="sec">
      <div className="sechead">
        <div>
          <h3>People</h3>
          <p>
            Link each account to the WhatsApp number they use, so Tierra Bot knows who is writing or being mentioned.
            Type the number with its country code, e.g. 91 98470 12345.
          </p>
        </div>
      </div>
      {error ? <p className="formerror" role="alert">{error}</p> : null}
      <div className="tblwrap">
        <table className="settbl">
          <colgroup>
            <col />
            {canManage ? <col style={{ width: 170 }} /> : null}
            <col style={{ width: 260 }} />
            {canManage ? <col style={{ width: 190 }} /> : null}
          </colgroup>
          <thead>
            <tr>
              <th>Person</th>
              {canManage ? <th>Role</th> : null}
              <th>WhatsApp number</th>
              {canManage ? (
                <th>
                  <span className="sr">Actions</span>
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {accounts.length === 0 ? (
              <tr>
                <td colSpan={4} className="stamp">
                  Loading accounts
                </td>
              </tr>
            ) : null}
            {accounts.map((account) => {
              const value = drafts[account.id] ?? account.phoneNumber ?? ''
              const changed = drafts[account.id] !== undefined && drafts[account.id] !== (account.phoneNumber ?? '')
              const pending = pendingId === account.id
              return (
                <tr key={account.id} className={changed ? 'dirty' : undefined}>
                  <td>
                    <div className="relname">
                      <b>{account.name}</b>
                      {canManage ? null : <span className={rolePillClass(account.role)}>{roleLabel(account.role)}</span>}
                      {account.id === me.id ? <span className="pill grey">You</span> : null}
                    </div>
                    <div className="sub">{account.email}</div>
                    {roleErrors[account.id] ? (
                      <p className="formerror" role="alert" style={{ marginTop: 6 }}>
                        {roleErrors[account.id]}
                      </p>
                    ) : null}
                  </td>
                  {canManage ? (
                    <td>
                      <label className="sr" htmlFor={`role-${account.id}`}>
                        Role for {account.name}
                      </label>
                      <select
                        id={`role-${account.id}`}
                        value={account.role}
                        disabled={pending}
                        onChange={(event) => void changeRole(account, event.target.value as Role)}
                      >
                        {ROLES.map((role) => (
                          <option key={role} value={role}>
                            {roleLabel(role)}
                          </option>
                        ))}
                      </select>
                    </td>
                  ) : null}
                  <td>
                    {canManage ? (
                      <>
                        <label className="sr" htmlFor={`phone-${account.id}`}>
                          WhatsApp number for {account.name}
                        </label>
                        <input
                          id={`phone-${account.id}`}
                          type="tel"
                          inputMode="tel"
                          autoComplete="off"
                          placeholder="91 98470 12345"
                          title="Country code and number, e.g. 91 98470 12345"
                          value={value}
                          disabled={pending}
                          onChange={(event) => setDrafts((current) => ({ ...current, [account.id]: event.target.value }))}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' && changed) void save(account, value)
                            if (event.key === 'Escape') reset(account)
                          }}
                        />
                      </>
                    ) : (
                      <span className="num">{account.phoneNumber ?? <span className="stamp">Not linked</span>}</span>
                    )}
                  </td>
                  {canManage ? (
                    <td>
                      <div className="rowacts">
                        {changed ? (
                          <>
                            <button className="btn-pri sm" type="button" disabled={pending} onClick={() => void save(account, value)}>
                              Save
                            </button>
                            <button className="btn-sec sm" type="button" disabled={pending} onClick={() => reset(account)}>
                              Cancel
                            </button>
                          </>
                        ) : account.phoneNumber ? (
                          <button className="btn-sec sm" type="button" disabled={pending} onClick={() => void save(account, '')}>
                            Remove number
                          </button>
                        ) : null}
                      </div>
                    </td>
                  ) : null}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {canManage ? null : <p className="stamp">An admin can link numbers and change roles.</p>}
    </section>
  )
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
  const canManage = me.role === 'admin'
  if (view === 'people') return <Relations me={me} canManage={canManage} />
  if (view === 'groups' || view === 'customers') return <GroupsPanel me={me} view={view} />
  return <WhatsappSection me={me} />
}
