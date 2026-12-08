'use client'

import { useCallback, useEffect, useState } from 'react'
import type { GroupProcess, Me, PartyGroup, PartyMember, PartyRow, RemindersState, WaGroupRow } from '@/lib/types'

type GroupDraft = { partyGroupId: string; sendSo: boolean; processes: string[] }

function draftOf(group: WaGroupRow): GroupDraft {
  return { partyGroupId: group.partyGroupId ?? '', sendSo: group.sendSo, processes: group.processes ?? [] }
}

type Draft = { id: string | null; name: string; alias: string; members: PartyMember[] }

const EMPTY: Draft = { id: null, name: '', alias: '', members: [] }

function memberLabel(member: PartyMember): string {
  return member.kind === 'pan' ? `PAN ${member.value}` : `${member.value}${member.name ? ` ${member.name}` : ''}`
}

async function readJson<T>(response: Response): Promise<T | null> {
  return (await response.json().catch(() => null)) as T | null
}

/** "8 Dec, 3:50 pm" in IST. */
function changedAt(iso: string): string {
  return new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' })
}

/** The party-group editor: a name, a short name, and its PANs (every branch card) and / or single card codes. */
function PartyEditor({ draft, onCancel, onSaved }: { draft: Draft; onCancel: () => void; onSaved: () => void }) {
  const [value, setValue] = useState<Draft>(draft)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<PartyRow[]>([])
  const [pan, setPan] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)

  useEffect(() => setValue(draft), [draft])

  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) {
      setResults([])
      return
    }
    const timer = window.setTimeout(async () => {
      const response = await fetch(`/api/parties?q=${encodeURIComponent(q)}`)
      if (!response.ok) return
      const body = await readJson<{ rows: PartyRow[] }>(response)
      setResults((body?.rows ?? []).filter((row) => row.cardType === 'customer').slice(0, 8))
    }, 250)
    return () => window.clearTimeout(timer)
  }, [query])

  function add(member: PartyMember) {
    setValue((current) =>
      current.members.some((row) => row.kind === member.kind && row.value === member.value)
        ? current
        : { ...current, members: [...current.members, member] },
    )
  }

  function remove(member: PartyMember) {
    setValue((current) => ({
      ...current,
      members: current.members.filter((row) => !(row.kind === member.kind && row.value === member.value)),
    }))
  }

  async function save() {
    setPending(true)
    setError('')
    const response = await fetch(value.id ? `/api/party-groups/${value.id}` : '/api/party-groups', {
      method: value.id ? 'PUT' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: value.name,
        alias: value.alias || null,
        members: value.members.map(({ kind, value: code }) => ({ kind, value: code })),
      }),
    })
    setPending(false)
    if (!response.ok) {
      setError((await readJson<{ error?: string }>(response))?.error ?? 'Could not save the party group')
      return
    }
    onSaved()
  }

  return (
    <article className="card p6" style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 760 }}>
      <b>{value.id ? `Edit ${draft.name}` : 'New party group'}</b>
      <div className="rel" style={{ gridTemplateColumns: '1fr 1fr', borderTop: 'none', padding: 0 }}>
        <div className="field">
          <label htmlFor="pg-name">Name</label>
          <input id="pg-name" value={value.name} onChange={(event) => setValue({ ...value, name: event.target.value })} placeholder="Northwind Retail" />
        </div>
        <div className="field">
          <label htmlFor="pg-alias">Short name (optional)</label>
          <input id="pg-alias" value={value.alias} onChange={(event) => setValue({ ...value, alias: event.target.value })} placeholder="Northwind" />
        </div>
      </div>
      <div>
        <div className="stamp" style={{ marginBottom: 8 }}>
          Members: a PAN covers every SAP card of that company (its bill-to GSTIN); a card code adds one card.
        </div>
        <div className="pills">
          {value.members.length === 0 ? <span className="stamp">No members yet.</span> : null}
          {value.members.map((member) => (
            <button
              key={`${member.kind}:${member.value}`}
              type="button"
              className="pill ink"
              title="Remove"
              onClick={() => remove(member)}
              style={{ border: 'none', cursor: 'pointer' }}
            >
              {memberLabel(member)} ×
            </button>
          ))}
        </div>
      </div>
      <div className="rel" style={{ gridTemplateColumns: '1fr 220px auto', borderTop: 'none', padding: 0 }}>
        <div className="field">
          <label htmlFor="pg-search">Find a SAP customer</label>
          <input
            id="pg-search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Name, card code, GSTIN or PAN"
            autoComplete="off"
          />
        </div>
        <div className="field">
          <label htmlFor="pg-pan">Or type a PAN</label>
          <input id="pg-pan" value={pan} onChange={(event) => setPan(event.target.value.toUpperCase())} placeholder="AAACN9999Q" />
        </div>
        <button
          type="button"
          className="btn-sec"
          disabled={!/^[A-Z]{5}\d{4}[A-Z]$/.test(pan.trim())}
          onClick={() => {
            add({ kind: 'pan', value: pan.trim() })
            setPan('')
          }}
        >
          Add PAN
        </button>
      </div>
      {results.length ? (
        <ul className="rels" aria-label="Matching SAP customers">
          {results.map((row) => (
            <li key={row.cardCode} className="rel" style={{ gridTemplateColumns: '1fr auto' }}>
              <div>
                <b>
                  {row.cardCode} {row.cardName}
                </b>
                <div className="stamp">{[row.city, row.gstin].filter(Boolean).join(' · ') || 'No GSTIN'}</div>
              </div>
              <div className="actions">
                <button type="button" className="btn-sec" onClick={() => add({ kind: 'card_code', value: row.cardCode, name: row.cardName })}>
                  Add card
                </button>
                {row.pan ? (
                  <button type="button" className="btn-sec" onClick={() => add({ kind: 'pan', value: row.pan! })}>
                    Add PAN {row.pan}
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {error ? <p className="formerror">{error}</p> : null}
      <div className="actions">
        <button type="button" className="btn-pri" disabled={pending || !value.name.trim()} onClick={() => void save()}>
          Save
        </button>
        <button type="button" className="btn-sec" disabled={pending} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </article>
  )
}

type GroupFilter = 'all' | 'customer' | 'internal' | 'features'

const FILTERS: Array<{ key: GroupFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'customer', label: 'Customer groups' },
  { key: 'internal', label: 'Internal groups' },
  { key: 'features', label: 'With bot features' },
]

function matches(group: WaGroupRow, filter: GroupFilter): boolean {
  if (filter === 'customer') return Boolean(group.partyGroupId)
  if (filter === 'internal') return !group.partyGroupId
  if (filter === 'features') return (group.processes ?? []).length > 0
  return true
}

function sameDraft(a: GroupDraft, b: GroupDraft): boolean {
  return (
    a.partyGroupId === b.partyGroupId &&
    a.sendSo === b.sendSo &&
    a.processes.length === b.processes.length &&
    a.processes.every((id) => b.processes.includes(id))
  )
}

/** Customer groups first, then internal ones, each by name. */
function byKind(a: WaGroupRow, b: WaGroupRow): number {
  return Number(Boolean(b.partyGroupId)) - Number(Boolean(a.partyGroupId)) || a.subject.localeCompare(b.subject)
}

/** Settings → WhatsApp groups (which customer a group speaks for, and the bot features it has) or → Customers. */
export function GroupsPanel({ me, view }: { me: Me; view: 'groups' | 'customers' }) {
  const canManage = me.role === 'admin'
  const [parties, setParties] = useState<PartyGroup[]>([])
  const [groups, setGroups] = useState<WaGroupRow[]>([])
  const [loaded, setLoaded] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, GroupDraft>>({})
  const [catalogue, setCatalogue] = useState<GroupProcess[]>([])
  const [gatewayError, setGatewayError] = useState('')
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const [savedId, setSavedId] = useState<string | null>(null)
  const [editing, setEditing] = useState<Draft | null>(null)
  const [pendingId, setPendingId] = useState<string | null>(null)
  const [partyError, setPartyError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<GroupFilter>('all')
  const [reminders, setReminders] = useState<RemindersState | null>(null)
  const [remindersPending, setRemindersPending] = useState(false)
  const [remindersError, setRemindersError] = useState('')

  const loadParties = useCallback(async () => {
    const response = await fetch('/api/party-groups')
    if (!response.ok) return
    setParties((await readJson<{ partyGroups: PartyGroup[] }>(response))?.partyGroups ?? [])
  }, [])

  const loadGroups = useCallback(async () => {
    if (!canManage) return
    const response = await fetch('/api/whatsapp/groups')
    const body = await readJson<{ groups?: WaGroupRow[]; processCatalogue?: GroupProcess[]; reminders?: RemindersState; error?: string }>(response)
    setGroups(body?.groups ?? [])
    setCatalogue(body?.processCatalogue ?? [])
    setReminders(body?.reminders ?? null)
    setGatewayError(body?.error ?? (response.ok ? '' : 'Could not load WhatsApp groups'))
    setLoaded(true)
  }, [canManage])

  useEffect(() => {
    void loadParties()
    if (view === 'groups') void loadGroups()
  }, [loadParties, loadGroups, view])

  function edit(group: WaGroupRow, patch: Partial<GroupDraft>) {
    setSavedId(null)
    setDrafts((current) => {
      const next = { ...(current[group.id] ?? draftOf(group)), ...patch }
      const rest = { ...current }
      delete rest[group.id]
      return sameDraft(next, draftOf(group)) ? rest : { ...rest, [group.id]: next }
    })
  }

  function cancel(group: WaGroupRow) {
    setDrafts((current) => {
      const next = { ...current }
      delete next[group.id]
      return next
    })
    setRowErrors((current) => ({ ...current, [group.id]: '' }))
  }

  async function saveGroup(group: WaGroupRow) {
    const draft = drafts[group.id] ?? draftOf(group)
    setPendingId(group.id)
    setRowErrors((current) => ({ ...current, [group.id]: '' }))
    const response = await fetch(`/api/whatsapp/groups/${encodeURIComponent(group.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ partyGroupId: draft.partyGroupId || null, sendSo: draft.sendSo, processes: draft.processes }),
    })
    setPendingId(null)
    if (!response.ok) {
      const message = (await readJson<{ error?: string }>(response))?.error ?? 'Could not save'
      setRowErrors((current) => ({ ...current, [group.id]: message }))
      return
    }
    cancel(group)
    setSavedId(group.id)
    await loadGroups()
  }

  async function setPaused(paused: boolean) {
    setRemindersPending(true)
    setRemindersError('')
    try {
      const response = await fetch('/api/whatsapp/reminders', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paused }),
      })
      const body = await readJson<{ reminders?: RemindersState; error?: string }>(response)
      if (!response.ok || !body?.reminders) {
        setRemindersError(body?.error ?? `Could not ${paused ? 'pause' : 'resume'} reminders`)
        return
      }
      setReminders(body.reminders)
    } catch {
      setRemindersError(`Could not reach the server to ${paused ? 'pause' : 'resume'} reminders. Try again.`)
    } finally {
      setRemindersPending(false)
    }
  }

  async function removeParty(party: PartyGroup) {
    if (!window.confirm(`Delete the party group ${party.name}? WhatsApp groups linked to it become unlinked.`)) return
    setPartyError('')
    try {
      const response = await fetch(`/api/party-groups/${party.id}`, { method: 'DELETE' })
      if (!response.ok) {
        setPartyError((await readJson<{ error?: string }>(response))?.error ?? `Could not delete ${party.name} (${response.status})`)
        return
      }
    } catch {
      setPartyError(`Could not reach the server to delete ${party.name}. Try again.`)
      return
    }
    await Promise.all([loadParties(), loadGroups()])
  }

  if (view === 'groups') {
    const needle = query.trim().toLowerCase()
    const shown = groups
      .filter((group) => matches(group, filter) && (!needle || group.subject.toLowerCase().includes(needle)))
      .sort(byKind)
    const unsaved = Object.keys(drafts).length
    return (
      <section className="sec">
        <div className="sechead">
          <div>
            <h3>WhatsApp groups</h3>
            <p>
              Choose what Tierra AI does in each group it is in. Link a customer&apos;s group to that customer; internal groups
              stay unlinked and can switch on bot features.
            </p>
          </div>
        </div>
        {!canManage ? <p className="stamp">An admin can set up WhatsApp groups.</p> : null}
        {canManage ? (
          <>
            {catalogue.length ? (
              <details className="legend">
                <summary>What each setting does</summary>
                <dl>
                  <div>
                    <dt>Customer</dt>
                    <dd>
                      In a group linked to a customer, Tierra AI reads purchase-order PDFs without being called and answers questions
                      about that customer only. Send SO also posts that customer&apos;s approved sales orders there.
                    </dd>
                  </div>
                  {catalogue.map((process) => (
                    <div key={process.id}>
                      <dt>{process.label}</dt>
                      <dd>{process.description}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            ) : null}
            {reminders ? (
              <div className={reminders.paused ? 'notice amber' : 'notice'} role="status">
                <p>
                  {reminders.paused
                    ? `Reminders paused${reminders.at ? ` since ${changedAt(reminders.at)}` : ''}. Tierra AI asks for no missing hourly report and asks nothing about production incidents; hourly output posts and incident logging carry on.`
                    : 'Reminders are on: Tierra AI asks for missing hourly reports, tells the admin and manager, and asks about production incidents.'}
                </p>
                <button
                  type="button"
                  className={reminders.paused ? 'btn-pri' : 'btn-sec'}
                  disabled={remindersPending}
                  onClick={() => void setPaused(!reminders.paused)}
                >
                  {reminders.paused ? 'Resume reminders' : 'Pause reminders'}
                </button>
              </div>
            ) : null}
            {remindersError ? <p className="formerror">{remindersError}</p> : null}
            <div className="toolbar">
              <div className="search">
                <label className="sr" htmlFor="group-search">
                  Search groups
                </label>
                <input
                  id="group-search"
                  type="search"
                  placeholder="Search groups"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  autoComplete="off"
                />
              </div>
              <div className="fchips" role="group" aria-label="Show groups">
                {FILTERS.map((option) => (
                  <button
                    key={option.key}
                    type="button"
                    className={option.key === filter ? 'fchip on' : 'fchip'}
                    aria-pressed={option.key === filter}
                    onClick={() => setFilter(option.key)}
                  >
                    {option.label}
                    <span className="ct num">{groups.filter((group) => matches(group, option.key)).length}</span>
                  </button>
                ))}
              </div>
            </div>
            {gatewayError ? <p className="formerror">{gatewayError}</p> : null}
            {unsaved ? (
              <p className="unsaved" role="status">
                {unsaved === 1 ? '1 group has' : `${unsaved} groups have`} unsaved changes.
              </p>
            ) : null}
            <div className="tblwrap">
              <table className="settbl">
                <colgroup>
                  <col style={{ width: '26%' }} />
                  <col style={{ width: 220 }} />
                  <col />
                  <col style={{ width: 150 }} />
                </colgroup>
                <thead>
                  <tr>
                    <th>Group</th>
                    <th>Customer</th>
                    <th>Bot features</th>
                    <th>
                      <span className="sr">Save</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {!loaded ? (
                    <tr>
                      <td colSpan={4} className="stamp">
                        Loading groups
                      </td>
                    </tr>
                  ) : null}
                  {loaded && groups.length === 0 && !gatewayError ? (
                    <tr>
                      <td colSpan={4} className="stamp">
                        Tierra AI is not in any WhatsApp group yet.
                      </td>
                    </tr>
                  ) : null}
                  {loaded && groups.length > 0 && shown.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="stamp">
                        No group matches.
                      </td>
                    </tr>
                  ) : null}
                  {shown.map((group) => {
                    const draft = drafts[group.id] ?? draftOf(group)
                    const dirty = Boolean(drafts[group.id])
                    const pending = pendingId === group.id
                    return (
                      <tr key={group.id} className={dirty ? 'dirty' : undefined}>
                        <td>
                          <b className="gname">{group.subject}</b>
                          <div className={group.inGroup === false ? 'sub warn' : 'sub'}>
                            {group.size !== null
                              ? `${group.size} members`
                              : group.inGroup === false
                                ? 'Tierra AI is no longer in this group'
                                : 'Known from earlier messages'}
                          </div>
                          {rowErrors[group.id] ? <p className="formerror">{rowErrors[group.id]}</p> : null}
                        </td>
                        <td>
                          <label className="sr" htmlFor={`party-${group.id}`}>
                            Customer for {group.subject}
                          </label>
                          <select
                            id={`party-${group.id}`}
                            value={draft.partyGroupId}
                            disabled={pending}
                            onChange={(event) => edit(group, { partyGroupId: event.target.value })}
                          >
                            <option value="">Internal group</option>
                            {parties.map((party) => (
                              <option key={party.id} value={party.id}>
                                {party.alias || party.name}
                              </option>
                            ))}
                          </select>
                          {draft.partyGroupId ? (
                            <label className="inlinechk">
                              <input
                                type="checkbox"
                                checked={draft.sendSo}
                                disabled={pending}
                                onChange={(event) => edit(group, { sendSo: event.target.checked })}
                              />
                              Send sales orders here
                            </label>
                          ) : null}
                        </td>
                        <td>
                          <div className="ftoggles" role="group" aria-label={`Bot features for ${group.subject}`}>
                            {catalogue.map((process) => {
                              const on = draft.processes.includes(process.id)
                              return (
                                <button
                                  key={process.id}
                                  type="button"
                                  className={on ? 'ftoggle on' : 'ftoggle'}
                                  aria-pressed={on}
                                  aria-label={process.label}
                                  title={process.description}
                                  disabled={pending}
                                  onClick={() =>
                                    edit(group, {
                                      processes: on ? draft.processes.filter((id) => id !== process.id) : [...draft.processes, process.id],
                                    })
                                  }
                                >
                                  <span className="tick" aria-hidden="true">
                                    {on ? '✓' : '+'}
                                  </span>
                                  {process.label}
                                </button>
                              )
                            })}
                          </div>
                        </td>
                        <td>
                          <div className="rowacts">
                            {dirty ? (
                              <>
                                <button className="btn-pri sm" type="button" disabled={pending} onClick={() => void saveGroup(group)}>
                                  {pending ? 'Saving' : 'Save'}
                                </button>
                                <button className="btn-sec sm" type="button" disabled={pending} onClick={() => cancel(group)}>
                                  Cancel
                                </button>
                              </>
                            ) : savedId === group.id ? (
                              <span className="saved" role="status">
                                Saved
                              </span>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </section>
    )
  }

  return (
    <section className="sec">
      <div className="sechead">
        <div>
          <h3>Customers</h3>
          <p>
            A customer (party group) is one company as Tierra sees it: its PANs, which cover every branch card, and single SAP
            card codes. Delivery sites and article refs come from setup and are read-only here.
          </p>
        </div>
        {canManage && !editing ? (
          <div className="secside">
            <button className="btn-pri" type="button" onClick={() => setEditing({ ...EMPTY })}>
              New customer
            </button>
          </div>
        ) : null}
      </div>
      {editing ? (
        <PartyEditor
          draft={editing}
          onCancel={() => setEditing(null)}
          onSaved={() => {
            setEditing(null)
            void loadParties()
          }}
        />
      ) : null}
      {partyError ? (
        <p className="formerror" role="alert">
          {partyError}
        </p>
      ) : null}
      <div className="tblwrap">
        <table className="settbl">
          <colgroup>
            <col />
            <col style={{ width: 190 }} />
          </colgroup>
          <thead>
            <tr>
              <th>Customer</th>
              <th>
                <span className="sr">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {parties.length === 0 ? (
              <tr>
                <td colSpan={2} className="stamp">
                  No customers yet.
                </td>
              </tr>
            ) : null}
            {parties.map((party) => (
              <tr key={party.id}>
                <td>
                  <div className="relname">
                    <b>{party.name}</b>
                    {party.alias && party.alias !== party.name ? <span className="pill grey">{party.alias}</span> : null}
                  </div>
                  <div className="pills" style={{ marginTop: 8 }}>
                    {party.members.map((member) => (
                      <span key={`${member.kind}:${member.value}`} className="pill ink">
                        {memberLabel(member)}
                      </span>
                    ))}
                  </div>
                  {party.sites?.length ? (
                    <div className="sub" style={{ marginTop: 8 }}>
                      Sites: {party.sites.map((site) => `${site.siteCode} → ${site.cardCode}${site.cardName ? ` ${site.cardName}` : ''}`).join('; ')}
                    </div>
                  ) : null}
                  {party.itemRefs?.length ? (
                    <div className="sub">
                      Article refs:{' '}
                      {party.itemRefs
                        .map((ref) => `${ref.articleNo ?? ref.ean} → ${ref.itemCode}${ref.buyerUom ? ` (${ref.buyerUom} = ${ref.pcsPerUom ?? '?'} pcs)` : ''}`)
                        .join('; ')}
                    </div>
                  ) : null}
                </td>
                <td>
                  {canManage ? (
                    <div className="rowacts">
                      <button
                        className="btn-sec sm"
                        type="button"
                        onClick={() => setEditing({ id: party.id, name: party.name, alias: party.alias ?? '', members: party.members })}
                      >
                        Edit
                      </button>
                      <button className="btn-danger sm" type="button" onClick={() => void removeParty(party)}>
                        Delete
                      </button>
                    </div>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}
