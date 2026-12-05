import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HttpEvolution, groupsFrom } from './evolution'

const env = {
  evolutionUrl: 'http://evolution.internal:8080/',
  evolutionApiKey: 'key-123',
  webhookUrl: 'http://api.internal:3001/',
  webhookSecret: 'secret-xyz',
}

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown }

function mockFetch(responses: unknown[]): Call[] {
  const calls: Call[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({
        url,
        method: init.method ?? 'GET',
        headers: (init.headers ?? {}) as Record<string, string>,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      })
      const next = responses.shift() ?? {}
      return new Response(JSON.stringify(next), { status: 200 })
    }),
  )
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
})

const webhook = {
  enabled: true,
  url: 'http://api.internal:3001/webhooks/evolution',
  byEvents: false,
  base64: false,
  events: ['QRCODE_UPDATED', 'CONNECTION_UPDATE', 'MESSAGES_UPSERT', 'MESSAGES_EDITED', 'MESSAGES_DELETE'],
  headers: { 'x-webhook-secret': 'secret-xyz' },
}

describe('HttpEvolution', () => {
  it('sends a document with sendMedia', async () => {
    const calls = mockFetch([
      { key: { remoteJid: '919812345678@s.whatsapp.net', fromMe: true, id: '3EB0MEDIA01' }, status: 'PENDING' },
    ])
    const sent = await new HttpEvolution(env).sendMedia({
      number: '919812345678',
      mediatype: 'document',
      mimetype: 'application/pdf',
      fileName: 'test.pdf',
      caption: 'Test document',
      media: 'data:application/pdf;base64,JVBERi0xLjQ=',
    })
    expect(sent).toEqual({ messageId: '3EB0MEDIA01' })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('http://evolution.internal:8080/message/sendMedia/tierra')
    expect(calls[0]?.method).toBe('POST')
    expect(calls[0]?.headers.apikey).toBe('key-123')
    expect(calls[0]?.body).toEqual({
      number: '919812345678',
      mediatype: 'document',
      mimetype: 'application/pdf',
      fileName: 'test.pdf',
      caption: 'Test document',
      media: 'JVBERi0xLjQ=',
    })
  })

  it('passes an https media URL through untouched', async () => {
    const calls = mockFetch([{}])
    const sent = await new HttpEvolution(env).sendMedia({
      number: '120363025246125486@g.us',
      mediatype: 'image',
      mimetype: 'image/png',
      fileName: 'chart.png',
      media: 'https://files.example.com/chart.png',
    })
    expect(sent).toEqual({ messageId: null })
    expect(calls[0]?.body).toEqual({
      number: '120363025246125486@g.us',
      mediatype: 'image',
      mimetype: 'image/png',
      fileName: 'chart.png',
      media: 'https://files.example.com/chart.png',
    })
  })

  it('lists groups without participants', async () => {
    const calls = mockFetch([
      [
        {
          id: '120363025246125486@g.us',
          subject: 'Tierra x Lulu Procurement',
          subjectOwner: '919800000009@s.whatsapp.net',
          size: 7,
          creation: 1714000000,
          restrict: false,
          announce: false,
        },
        { id: '120363000000000001@g.us', subject: '', size: 3 },
      ],
    ])
    const groups = await new HttpEvolution(env).fetchAllGroups()
    expect(calls[0]?.url).toBe('http://evolution.internal:8080/group/fetchAllGroups/tierra?getParticipants=false')
    expect(calls[0]?.method).toBe('GET')
    expect(groups).toEqual([
      { id: '120363025246125486@g.us', subject: 'Tierra x Lulu Procurement', size: 7 },
      { id: '120363000000000001@g.us', subject: '120363000000000001@g.us', size: 3 },
    ])
  })

  it('reads group members as LID and phone pairs, whichever one is the id', async () => {
    const calls = mockFetch([
      {
        participants: [
          { id: '140000000000001@lid', phoneNumber: '919800000001@s.whatsapp.net', admin: null },
          { id: '919812345678@s.whatsapp.net', lid: '187654321098765@lid', admin: 'admin' },
          { id: '140000000000003@lid' },
        ],
      },
    ])
    const members = await new HttpEvolution(env).fetchGroupParticipants('120363025246125486@g.us')
    expect(calls[0]?.url).toBe(
      'http://evolution.internal:8080/group/participants/tierra?groupJid=120363025246125486%40g.us',
    )
    expect(members).toEqual([
      { lid: '140000000000001@lid', phoneJid: '919800000001@s.whatsapp.net' },
      { lid: '187654321098765@lid', phoneJid: '919812345678@s.whatsapp.net' },
      { lid: '140000000000003@lid', phoneJid: null },
    ])
  })

  it('points the webhook at the backend without deleting the instance', async () => {
    const calls = mockFetch([{ webhook: { enabled: true } }])
    await new HttpEvolution(env).ensureWebhook()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('http://evolution.internal:8080/webhook/set/tierra')
    expect(calls[0]?.method).toBe('POST')
    expect(calls[0]?.body).toEqual({ webhook })
  })

  it('finds a saved message by its id, or none', async () => {
    const saved = { key: { id: 'AC1D7', remoteJid: '120363000000003@g.us' }, message: { conversation: 'report' } }
    const calls = mockFetch([{ messages: { total: 1, pages: 1, currentPage: 1, records: [saved] } }, { messages: { total: 0, records: [] } }])
    const evolution = new HttpEvolution(env)
    expect(await evolution.findMessage('AC1D7')).toEqual(saved)
    expect(calls[0]).toMatchObject({ url: 'http://evolution.internal:8080/chat/findMessages/tierra', method: 'POST', body: { where: { key: { id: 'AC1D7' } } } })
    expect(await evolution.findMessage('GONE')).toBeNull()
  })

  it('creates the instance with base64 off in the webhook', async () => {
    const calls = mockFetch([{}, { qrcode: { base64: 'data:image/png;base64,QQ==' } }, {}])
    const created = await new HttpEvolution(env).createInstance()
    expect(created.qrBase64).toBe('data:image/png;base64,QQ==')
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'DELETE http://evolution.internal:8080/instance/delete/tierra',
      'POST http://evolution.internal:8080/instance/create',
      'POST http://evolution.internal:8080/webhook/set/tierra',
    ])
    expect((calls[1]?.body as { webhook: unknown }).webhook).toEqual(webhook)
  })

  it('surfaces gateway errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 502 })))
    await expect(new HttpEvolution(env).fetchAllGroups()).rejects.toThrow('502')
  })

  it("says what the gateway answered when it refuses a call, on one line and cut short", async () => {
    const answer = JSON.stringify({ status: 500, error: 'Internal Server Error', response: { message: ['rate-overlimit'] } }, null, 2)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(answer, { status: 500 })))
    await expect(new HttpEvolution(env).fetchAllGroups()).rejects.toThrow(
      'Evolution /group/fetchAllGroups/tierra?getParticipants=false failed (500): { "status": 500, "error": "Internal Server Error", "response": { "message": [ "rate-overlimit" ] } }',
    )
    vi.stubGlobal('fetch', vi.fn(async () => new Response('x'.repeat(1000), { status: 500 })))
    const error = await new HttpEvolution(env).fetchAllGroups().catch((cause: Error) => cause)
    expect(error.message).toBe(`Evolution /group/fetchAllGroups/tierra?getParticipants=false failed (500): ${'x'.repeat(300)}…`)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })))
    await expect(new HttpEvolution(env).deleteInstance()).rejects.toThrow(/^Evolution delete failed \(503\)$/)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('instance busy', { status: 500 })))
    await expect(new HttpEvolution(env).deleteInstance()).rejects.toThrow('Evolution delete failed (500): instance busy')
  })

  it('gives up on a slow gateway: 20 s for a call, 60 s for media', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const signals: Array<AbortSignal | null | undefined> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit = {}) => {
        signals.push(init.signal)
        return new Response(JSON.stringify({ key: { id: 'X1' } }), { status: 200 })
      }),
    )
    const evolution = new HttpEvolution(env)
    await evolution.sendText('919812345678', 'hello')
    await evolution.sendMedia({ number: '919812345678', mediatype: 'document', mimetype: 'application/pdf', fileName: 'a.pdf', media: 'JVBER' })
    await evolution.deleteInstance()
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([20_000, 60_000, 20_000])
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true)
    timeout.mockRestore()
  })
})

describe('HttpEvolution group list', () => {
  const RATE_LIMITED = { status: 500, body: { status: 500, error: 'Internal Server Error', response: { message: 'rate-overlimit' } } }
  const listed = (subject: string) => ({ status: 200, body: [{ id: '120363000000000001@g.us', subject, size: 3 }] })
  const MINUTE = 60_000

  /** Answers the group-list calls in turn and counts them; any other call gets 200 {}. */
  function gateway(answers: Array<{ status: number; body: unknown }>) {
    const seen = { groupCalls: 0 }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (!url.includes('/group/fetchAllGroups/')) return new Response('{}', { status: 200 })
        seen.groupCalls += 1
        const answer = answers.shift() ?? { status: 599, body: 'no answer left' }
        return new Response(JSON.stringify(answer.body), { status: answer.status })
      }),
    )
    return seen
  }

  const subjects = (groups: Array<{ subject: string }>) => groups.map((group) => group.subject)

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-04T09:00:00Z'))
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('uses a list again for 10 minutes, then asks again', async () => {
    const seen = gateway([listed('A'), listed('B')])
    const evolution = new HttpEvolution(env)
    expect(subjects(await evolution.fetchAllGroups())).toEqual(['A'])
    vi.advanceTimersByTime(9 * MINUTE)
    expect(subjects(await evolution.fetchAllGroups())).toEqual(['A'])
    expect(seen.groupCalls).toBe(1)
    vi.advanceTimersByTime(1 * MINUTE)
    expect(subjects(await evolution.fetchAllGroups())).toEqual(['B'])
    expect(seen.groupCalls).toBe(2)
  })

  it('makes one request for callers asking at the same time', async () => {
    const seen = gateway([listed('A')])
    const evolution = new HttpEvolution(env)
    const lists = await Promise.all([evolution.fetchAllGroups(), evolution.fetchAllGroups(), evolution.fetchAllGroups()])
    expect(lists.map(subjects)).toEqual([['A'], ['A'], ['A']])
    expect(seen.groupCalls).toBe(1)
  })

  it('after rate-overlimit waits 15 minutes, using the last list meanwhile', async () => {
    const seen = gateway([listed('A'), RATE_LIMITED, listed('B')])
    const evolution = new HttpEvolution(env)
    await evolution.fetchAllGroups()
    vi.advanceTimersByTime(11 * MINUTE)
    expect(subjects(await evolution.fetchAllGroups())).toEqual(['A'])
    expect(console.warn).toHaveBeenCalledWith(
      'WhatsApp rate-limited the group list; not asking again for 15 minutes, using the list from 2026-12-04T09:00:00.000Z',
    )
    vi.advanceTimersByTime(14 * MINUTE)
    expect(subjects(await evolution.fetchAllGroups())).toEqual(['A'])
    expect(seen.groupCalls).toBe(2)
    vi.advanceTimersByTime(1 * MINUTE)
    expect(subjects(await evolution.fetchAllGroups())).toEqual(['B'])
    expect(seen.groupCalls).toBe(3)
  })

  it('fails while paused when there is no list, or only one over an hour old', async () => {
    const seen = gateway([RATE_LIMITED, listed('A'), RATE_LIMITED])
    const evolution = new HttpEvolution(env)
    await expect(evolution.fetchAllGroups()).rejects.toThrow('rate-overlimit')
    vi.advanceTimersByTime(5 * MINUTE)
    await expect(evolution.fetchAllGroups()).rejects.toThrow(
      'WhatsApp is rate-limiting group lookups; not asking again until 2026-12-04T09:15:00.000Z',
    )
    expect(seen.groupCalls).toBe(1)
    vi.advanceTimersByTime(10 * MINUTE)
    expect(subjects(await evolution.fetchAllGroups())).toEqual(['A'])
    vi.advanceTimersByTime(60 * MINUTE)
    await expect(evolution.fetchAllGroups()).rejects.toThrow('rate-overlimit')
    expect(seen.groupCalls).toBe(3)
  })

  it('asks again straight away after any other failure', async () => {
    const seen = gateway([{ status: 502, body: 'down' }, listed('A')])
    const evolution = new HttpEvolution(env)
    await expect(evolution.fetchAllGroups()).rejects.toThrow('502')
    expect(subjects(await evolution.fetchAllGroups())).toEqual(['A'])
    expect(seen.groupCalls).toBe(2)
  })

  it('forgets the list and the pause when the instance is deleted', async () => {
    const seen = gateway([listed('A'), RATE_LIMITED, listed('B')])
    const evolution = new HttpEvolution(env)
    await evolution.fetchAllGroups()
    vi.advanceTimersByTime(11 * MINUTE)
    await evolution.fetchAllGroups()
    await evolution.deleteInstance()
    expect(subjects(await evolution.fetchAllGroups())).toEqual(['B'])
    expect(seen.groupCalls).toBe(3)
  })
})

describe('groupsFrom', () => {
  it('tolerates wrapped lists and other field names', () => {
    expect(
      groupsFrom({
        groups: [
          { jid: '1203630@g.us', name: 'Dispatch', participants: [{ id: 'a' }, { id: 'b' }] },
          { id: '919812345678@s.whatsapp.net', subject: 'not a group' },
          null,
        ],
      }),
    ).toEqual([{ id: '1203630@g.us', subject: 'Dispatch', size: 2 }])
    expect(groupsFrom({ data: [{ id: '9@g.us', subject: 'X', participantsCount: 4 }] })).toEqual([
      { id: '9@g.us', subject: 'X', size: 4 },
    ])
    expect(groupsFrom('nope')).toEqual([])
  })

})
