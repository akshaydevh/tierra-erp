import { describe, expect, it } from 'vitest'
import { peelingRoutes, type PeelingRow, type PeelingStatus } from './ingest'

const row = {
  sNo: 477401,
  ticketNo: 'T-1',
  weighedAt: '2026-11-19T10:15:00+05:30',
  cardNo: '0042',
  product: 'Infeed',
  netKg: 23.4,
  grossKg: 25,
  tareKg: 1.6,
  raw: { S_No: 477401, Entry_Product_Name: 'Infeed', Remarks: null },
}

function setup() {
  const saved: Array<{ source: string; rows: PeelingRow[] }> = []
  const statuses: Array<{ source: string; status: PeelingStatus }> = []
  const app = peelingRoutes({
    key: 'k-secret',
    save: async (source, rows) => void saved.push({ source, rows }),
    saveStatus: async (source, status) => void statuses.push({ source, status }),
  })
  const post = (body: unknown, key?: string) =>
    app.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { 'x-ingest-key': key } : {}) },
      body: JSON.stringify(body),
    })
  return { saved, statuses, post }
}

describe('peeling ingest', () => {
  it('saves a batch sent with the key and reports the last number', async () => {
    const { saved, post } = setup()
    const res = await post({ source: 'peeling-area', rows: [row, { ...row, sNo: 477402 }] }, 'k-secret')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ accepted: 2, lastSNo: 477402 })
    expect(saved).toHaveLength(1)
    expect(saved[0]?.source).toBe('peeling-area')
  })

  it('refuses a missing or wrong key and saves nothing', async () => {
    const { saved, post } = setup()
    expect((await post({ source: 'peeling-area', rows: [row] })).status).toBe(401)
    expect((await post({ source: 'peeling-area', rows: [row] }, 'wrong')).status).toBe(401)
    expect(saved).toHaveLength(0)
  })

  it('rejects a time without an offset', async () => {
    const { saved, post } = setup()
    const res = await post({ source: 'peeling-area', rows: [{ ...row, weighedAt: '2026-11-19T10:15:00' }] }, 'k-secret')
    expect(res.status).toBe(400)
    expect(saved).toHaveLength(0)
  })

  it('accepts an empty batch without saving', async () => {
    const { saved, post } = setup()
    const res = await post({ source: 'peeling-area', rows: [] }, 'k-secret')
    expect(await res.json()).toEqual({ accepted: 0, lastSNo: 0 })
    expect(saved).toHaveLength(0)
  })

  it('records the reader status sent without rows while the weighing PC is off', async () => {
    const { saved, statuses, post } = setup()
    const status = { pc: 'off', since: '2026-11-23T18:05:00+05:30', liveSNo: 480000, historySNo: 12000, historyDone: false, error: null }
    const res = await post({ source: 'peeling-area', rows: [], status }, 'k-secret')
    expect(res.status).toBe(200)
    expect(saved).toHaveLength(0)
    expect(statuses).toEqual([{ source: 'peeling-area', status }])
  })

  it('rejects a status with an unknown PC state and records nothing', async () => {
    const { statuses, post } = setup()
    const status = { pc: 'asleep', since: '2026-11-23T18:05:00+05:30', liveSNo: 1, historySNo: 0, historyDone: false }
    expect((await post({ source: 'peeling-area', rows: [], status }, 'k-secret')).status).toBe(400)
    expect(statuses).toHaveLength(0)
  })

  it('answers 503 when no key is configured', async () => {
    const res = await peelingRoutes(null).request('/', { method: 'POST', body: '{}' })
    expect(res.status).toBe(503)
  })
})
