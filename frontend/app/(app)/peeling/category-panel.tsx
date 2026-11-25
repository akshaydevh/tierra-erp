'use client'

import { useRouter } from 'next/navigation'
import { useMemo, useState } from 'react'
import type { PeelingCategoriesResponse, PeelingCategory } from '@/lib/types'

const NEW = '__new__'

/**
 * Make, rename and delete peeler categories, and choose who is in each. A person is in one category at a time:
 * ticking someone who is in another category moves them here when saved.
 */
export function CategoryPanel({ initial }: { initial: PeelingCategoriesResponse }) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [data, setData] = useState(initial)
  const [selected, setSelected] = useState<string>(initial.categories[0]?.id ?? NEW)
  const [name, setName] = useState(initial.categories[0]?.name ?? '')
  const [picked, setPicked] = useState<Set<string>>(new Set(initial.categories[0]?.people ?? []))
  const [filter, setFilter] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)

  const current = data.categories.find((category) => category.id === selected) ?? null
  const nameOf = useMemo(() => new Map(data.categories.map((category) => [category.id, category.name])), [data])
  const shown = useMemo(() => {
    const wanted = filter.trim().toLowerCase()
    return data.people.filter((person) => !wanted || person.name.toLowerCase().includes(wanted) || (person.cardNo ?? '').includes(wanted))
  }, [data, filter])
  const dirty = current
    ? name.trim() !== current.name || picked.size !== current.people.length || current.people.some((person) => !picked.has(person))
    : false

  function choose(id: string, from: PeelingCategoriesResponse = data) {
    const category = from.categories.find((entry) => entry.id === id)
    setSelected(category ? id : NEW)
    setName(category?.name ?? '')
    setPicked(new Set(category?.people ?? []))
    setFilter('')
    setError('')
  }

  async function send(path: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown) {
    setPending(true)
    setError('')
    try {
      const response = await fetch(path, {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      })
      const reply = (await response.json().catch(() => null)) as (PeelingCategoriesResponse & { error?: string; category?: PeelingCategory }) | null
      if (!response.ok || !reply) {
        setError(reply?.error ?? 'That did not save. Try again.')
        return null
      }
      setData({ categories: reply.categories, people: reply.people })
      router.refresh()
      return reply
    } finally {
      setPending(false)
    }
  }

  async function add() {
    const reply = await send('/api/peeling/categories', 'POST', { name: name.trim() })
    if (reply?.category) choose(reply.category.id, reply)
  }

  async function save() {
    if (!current) return
    const reply = await send(`/api/peeling/categories/${current.id}`, 'PUT', { name: name.trim(), people: [...picked] })
    if (reply) choose(current.id, reply)
  }

  async function remove() {
    if (!current) return
    if (!window.confirm(`Delete the category ${current.name}? Its ${current.people.length} people stay on the page, without a category.`)) return
    const reply = await send(`/api/peeling/categories/${current.id}`, 'DELETE')
    if (reply) choose(reply.categories[0]?.id ?? NEW, reply)
  }

  function toggle(person: string, on: boolean) {
    const next = new Set(picked)
    if (on) next.add(person)
    else next.delete(person)
    setPicked(next)
  }

  if (!open) {
    return (
      <button type="button" className="btn-sec" onClick={() => setOpen(true)}>
        Manage categories
      </button>
    )
  }

  return (
    <article className="card p6 catpanel">
      <div className="actions" style={{ justifyContent: 'space-between' }}>
        <b>Categories</b>
        <button type="button" className="btn-sec" onClick={() => setOpen(false)}>
          Close
        </button>
      </div>
      <p className="stamp">
        Group peelers to compare them, for example Male and Female. A person is in one category at a time.
      </p>
      <div className="formgrid">
        <div className="field">
          <label htmlFor="cat-pick">Category</label>
          <select id="cat-pick" value={selected} disabled={pending} onChange={(event) => choose(event.target.value)}>
            {data.categories.map((category) => (
              <option key={category.id} value={category.id}>
                {category.name} ({category.people.length})
              </option>
            ))}
            <option value={NEW}>New category…</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="cat-name">{current ? 'Name' : 'Name of the new category'}</label>
          <input id="cat-name" value={name} maxLength={40} onChange={(event) => setName(event.target.value)} placeholder="Female" autoComplete="off" />
        </div>
        {!current ? (
          <div className="field">
            <button type="button" className="btn-pri" disabled={pending || !name.trim()} onClick={() => void add()}>
              Add category
            </button>
          </div>
        ) : null}
      </div>
      {current ? (
        <>
          <div className="formgrid">
            <div className="field">
              <label htmlFor="cat-filter">People in {current.name}: {picked.size} chosen</label>
              <input id="cat-filter" type="search" value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Find by name or card number" autoComplete="off" />
            </div>
          </div>
          {data.people.length === 0 ? (
            <p className="stamp">Nobody has been weighed yet, so there is no one to choose.</p>
          ) : (
            <div className="picklist" role="group" aria-label={`People in ${current.name}`}>
              {shown.map((person) => {
                const elsewhere = person.categoryId && person.categoryId !== current.id ? nameOf.get(person.categoryId) : null
                return (
                  <label key={person.name}>
                    <input type="checkbox" checked={picked.has(person.name)} onChange={(event) => toggle(person.name, event.target.checked)} />
                    <span>
                      {person.name}
                      {elsewhere ? <span className="muted"> · now in {elsewhere}</span> : null}
                    </span>
                  </label>
                )
              })}
              {shown.length === 0 ? <span className="muted">No one matches “{filter}”.</span> : null}
            </div>
          )}
          <p className="stamp">The list shows everyone weighed in the last 120 days, plus anyone already in a category.</p>
        </>
      ) : null}
      {error ? (
        <p className="formerror" role="alert">
          {error}
        </p>
      ) : null}
      {current ? (
        <div className="actions">
          <button type="button" className="btn-pri" disabled={pending || !dirty || !name.trim()} onClick={() => void save()}>
            Save changes
          </button>
          <button type="button" className="btn-sec" disabled={pending} onClick={() => void remove()}>
            Delete category
          </button>
        </div>
      ) : null}
    </article>
  )
}
