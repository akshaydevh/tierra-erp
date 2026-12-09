import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { extractWithModel } from './extract'
import {
  claudeParams,
  claudeRead,
  claudeUsage,
  ClaudeReadError,
  createClaudeChatModel,
  fromClaudeMessage,
  toClaudeMessages,
  type ClaudeEnv,
} from './claude'
import type { LlmMessage, LlmTool } from './llm'
import { readPhoto } from './packet-reader'
import { createCaliperReader } from '../thickness/reader'
import { checkHairnet } from '../vision/hairnet'

const ENV: ClaudeEnv = {
  anthropicApiKey: 'sk-ant-test',
  claudeModel: 'claude-haiku-5-5',
  claudeAgentModel: 'claude-sonnet-5-5',
  claudeVisionModel: 'claude-haiku-5-5',
  claudeEffort: 'low',
  claudeAgentEffort: 'medium',
}

/** A Messages API reply as Claude sends it. */
function reply(content: unknown[], stopReason = 'end_turn'): Response {
  return new Response(
    JSON.stringify({
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: 'claude-test',
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

type Sent = { url: string; body: Record<string, any> }

function fakeFetch(...responses: Response[]) {
  const sent: Sent[] = []
  const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, any> })
    const next = responses.shift()
    if (!next) throw new Error('no scripted response')
    return next
  })
  return { fetchImpl: fetchImpl as unknown as typeof fetch, sent }
}

const TOOL: LlmTool = {
  type: 'function',
  function: { name: 'free_stock', description: 'Free stock of an item', parameters: { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] } },
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Claude request settings by model', () => {
  it('turns thinking off where the model allows it and keeps effort at most high there', () => {
    expect(claudeParams('claude-haiku-5-5', 'low')).toEqual({ thinking: { type: 'disabled' }, output_config: { effort: 'low' } })
    expect(claudeParams('claude-sonnet-5-5', 'max')).toEqual({ thinking: { type: 'between_tools' }, output_config: { effort: 'high' } })
    expect(claudeParams('claude-opus-5-5', 'medium')).toEqual({ output_config: { effort: 'medium' } })
    expect(claudeParams('claude-fable-5-2', 'high')).toEqual({ output_config: { effort: 'high' } })
    expect(claudeParams('claude-sonnet-5', 'xhigh')).toEqual({ thinking: { type: 'disabled' }, output_config: { effort: 'high' } })
    expect(claudeParams('claude-haiku-4-5', 'low')).toEqual({})
  })
})

describe('the conversation in Claude\'s shape', () => {
  it('moves system text up, groups tool results into one user turn and turns tool calls into tool_use blocks', () => {
    const messages: LlmMessage[] = [
      { role: 'system', content: 'You are Tierra AI.' },
      { role: 'assistant', content: 'Earlier answer.' },
      { role: 'user', content: 'Free stock of MOM OS 24g?' },
      {
        role: 'assistant',
        content: 'Checking.',
        tool_calls: [
          { id: 'toolu_1', type: 'function', function: { name: 'free_stock', arguments: '{"item":"MOM OS 24g"}' } },
          { id: 'toolu_2', type: 'function', function: { name: 'free_stock', arguments: 'not json' } },
        ],
      },
      { role: 'tool', tool_call_id: 'toolu_1', content: '120 cartons' },
      { role: 'tool', tool_call_id: 'toolu_2', content: '' },
    ]
    expect(toClaudeMessages(messages)).toEqual({
      system: 'You are Tierra AI.',
      hasToolUse: true,
      messages: [
        { role: 'user', content: '(earlier conversation)' },
        { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer.' }] },
        { role: 'user', content: 'Free stock of MOM OS 24g?' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking.' },
            { type: 'tool_use', id: 'toolu_1', name: 'free_stock', input: { item: 'MOM OS 24g' } },
            { type: 'tool_use', id: 'toolu_2', name: 'free_stock', input: {} },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: '120 cartons' },
            { type: 'tool_result', tool_use_id: 'toolu_2', content: '(no result)' },
          ],
        },
      ],
    })
  })

  it('replays a reply exactly as Claude sent it, thinking included', () => {
    const blocks = [
      { type: 'thinking', thinking: '', signature: 'sig' },
      { type: 'tool_use', id: 'toolu_9', name: 'free_stock', input: { item: 'x' } },
    ]
    const converted = toClaudeMessages([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: null, tool_calls: [], providerContent: blocks },
    ])
    expect(converted.messages[1]).toEqual({ role: 'assistant', content: blocks })
    expect(converted.hasToolUse).toBe(true)
  })

  it('reads text and tool calls back, and refuses a refusal', () => {
    const content = [
      { type: 'text', text: 'Let me check.' },
      { type: 'tool_use', id: 'toolu_3', name: 'free_stock', input: { item: 'MOM' } },
    ]
    expect(fromClaudeMessage({ content: content as never, stop_reason: 'tool_use' })).toEqual({
      content: 'Let me check.',
      toolCalls: [{ id: 'toolu_3', type: 'function', function: { name: 'free_stock', arguments: '{"item":"MOM"}' } }],
      providerContent: content,
    })
    expect(() => fromClaudeMessage({ content: [], stop_reason: 'refusal' })).toThrow()
  })
})

describe('the tool loop on Claude', () => {
  it('offers the tools, then answers the last round with their definitions and tool_choice none', async () => {
    const { fetchImpl, sent } = fakeFetch(
      reply([{ type: 'tool_use', id: 'toolu_1', name: 'free_stock', input: { item: 'MOM' } }], 'tool_use'),
      reply([{ type: 'text', text: '120 cartons free.' }]),
    )
    const model = createClaudeChatModel(ENV, fetchImpl)
    const signal = new AbortController().signal
    const first = await model({ messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Stock?' }], tools: [TOOL], toolDefinitions: [TOOL], signal })
    expect(sent[0].url).toContain('/v1/messages')
    expect(sent[0].body).toMatchObject({
      model: 'claude-sonnet-5-5',
      system: 'Be brief.',
      tools: [{ name: 'free_stock', description: 'Free stock of an item', input_schema: TOOL.function.parameters }],
      tool_choice: { type: 'auto' },
      thinking: { type: 'between_tools' },
      output_config: { effort: 'medium' },
    })
    expect(first.toolCalls).toHaveLength(1)

    const second = await model({
      messages: [
        { role: 'user', content: 'Stock?' },
        { role: 'assistant', content: null, tool_calls: first.toolCalls, providerContent: first.providerContent },
        { role: 'tool', tool_call_id: 'toolu_1', content: '120 cartons' },
      ],
      tools: [],
      toolDefinitions: [TOOL],
      signal,
    })
    expect(sent[1].body.tool_choice).toEqual({ type: 'none' })
    expect(sent[1].body.tools).toHaveLength(1)
    expect(second).toMatchObject({ content: '120 cartons free.', toolCalls: [] })
    // each reply carries its token counts and the model that sent it, for the turn's record
    expect(first).toMatchObject({ usage: { input: 10, output: 5, cached: 0 }, model: 'claude-test' })
  })

  it('counts the cached prompt as input, since Claude leaves it out of input_tokens', () => {
    expect(claudeUsage({ input_tokens: 200, output_tokens: 30, cache_read_input_tokens: 5000, cache_creation_input_tokens: 800 } as never)).toEqual({
      input: 6000,
      output: 30,
      cached: 5000,
    })
    expect(claudeUsage({ input_tokens: 200, output_tokens: 30, cache_read_input_tokens: null, cache_creation_input_tokens: null } as never)).toEqual({
      input: 200,
      output: 30,
      cached: 0,
    })
    expect(claudeUsage(undefined)).toBeUndefined()
  })
})

describe('readers on Claude', () => {
  it('sends a photo as a base64 image with thinking off and returns the text', async () => {
    const { fetchImpl, sent } = fakeFetch(reply([{ type: 'text', text: '{"ok":true}' }]))
    const text = await claudeRead(
      { apiKey: 'k' },
      { model: 'claude-haiku-5-5', effort: 'low', system: 'Read it.', parts: [{ type: 'image', data: Buffer.from('jpeg'), mimeType: 'image/jpeg' }, { type: 'text', text: 'Go.' }], timeoutMs: 5000 },
      fetchImpl,
    )
    expect(text).toBe('{"ok":true}')
    expect(sent[0].body).toMatchObject({
      model: 'claude-haiku-5-5',
      system: 'Read it.',
      thinking: { type: 'disabled' },
      output_config: { effort: 'low' },
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: Buffer.from('jpeg').toString('base64') } }, { type: 'text', text: 'Go.' }] }],
    })
  })

  it('reports Claude\'s status on a failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { fetchImpl } = fakeFetch(new Response(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }), { status: 429, headers: { 'content-type': 'application/json' } }))
    const failing = claudeRead({ apiKey: 'k' }, { model: 'claude-haiku-5-5', effort: 'low', system: 's', parts: [{ type: 'text', text: 't' }], timeoutMs: 5000 }, fetchImpl)
    await expect(failing).rejects.toBeInstanceOf(ClaudeReadError)
    await expect(failing).rejects.toMatchObject({ status: 429 })
  })

  it('reads packets, hairnet frames, PO text and caliper albums on Claude when ANTHROPIC_API_KEY is set', async () => {
    const answers = [
      reply([{ type: 'text', text: '{"kind":"packet","quality":"clear","brand":"Kappo","batchNo":"KCDY05IR26","batchNoDoubts":[]}' }]),
      reply([{ type: 'text', text: '```json\n{"verdict":"no_person","headwear":"not_visible","confidence":0.9,"reason":"Empty.","people_count":0,"head_box":null}\n```' }]),
      // one request per caliper photo (its four turns); the second is not a caliper, so it gets no second look
      reply([{ type: 'text', text: '{"caliper":true,"upright":"B","value":"1.71","unit":"mm","clear":true}' }]),
      reply([{ type: 'text', text: '{"caliper":false,"upright":null,"value":null,"unit":null,"clear":false}' }]),
      reply([{ type: 'text', text: '{"poNumber":null,"lines":[]}' }]),
    ]
    const sent: Sent[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, any> })
      return answers.shift()!
    }))
    // a fresh key per run: the SDK client picks up the stubbed fetch when it is made
    const env = {
      ...ENV,
      anthropicApiKey: `sk-ant-${Math.random()}`,
      openaiBaseUrl: 'https://openai.invalid/v1',
      openaiApiKey: '',
      openaiModel: 'gpt-x',
      openaiVisionModel: 'gpt-x',
      openaiReasoningEffort: 'low' as const,
    }
    expect(await readPhoto(Buffer.from('jpeg'), 'image/jpeg', env)).toMatchObject({ kind: 'packet', brand: 'Kappo', batchNo: 'KCDY05IR26' })
    expect(await checkHairnet(Buffer.from('jpeg'), env)).toMatchObject({ verdict: 'no_person' })
    const jpeg = await sharp({ create: { width: 300, height: 400, channels: 3, background: '#808080' } }).jpeg().toBuffer()
    const reads = await createCaliperReader(env)!([jpeg, jpeg])
    // the two photos are read side by side, so either may get the first answer
    expect(reads.map((read) => read.valueMm).sort()).toEqual([1.71, null])
    // PO text: an answer with no lines is not a purchase order
    await expect(extractWithModel('PURCHASE ORDER No. 4400000935 ...', { ...env, claudeModel: 'claude-sonnet-5-5' })).rejects.toThrow()
    expect(sent.every((row) => row.url.includes('/v1/messages'))).toBe(true)
    // calipers on Sonnet (CLAUDE_CALIPER_MODEL's default): Haiku misread tilted displays
    expect(sent.map((row) => row.body.model)).toEqual(['claude-haiku-5-5', 'claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-sonnet-5-5', 'claude-sonnet-5-5'])
    // each caliper photo goes as "A:", image, … "D:", image: four quarter turns
    expect(sent[2].body.messages[0].content.map((part: { type: string; text?: string }) => part.text ?? part.type)).toEqual([
      'A:', 'image', 'B:', 'image', 'C:', 'image', 'D:', 'image', 'Return only the JSON.',
    ])
    expect(sent[4].body).toMatchObject({ max_tokens: 16000, messages: [{ role: 'user', content: [{ type: 'text', text: 'PURCHASE ORDER No. 4400000935 ...' }] }] })
    expect(sent[4].body.system).toContain('You read a customer purchase order')
  })
})
