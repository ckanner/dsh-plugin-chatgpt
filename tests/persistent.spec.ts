import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError, streamTurn } from '../src/api/client.ts'
import { decodeEvent } from '../src/api/events.ts'
import { toNeutralRequest } from '../src/adapter.ts'
import { BlockTranslator, type AdapterChunk } from '../src/convert/blocks.ts'
import { toResponsesBody } from '../src/convert/request.ts'
import { describeModel } from '../src/models/describe.ts'

const context = { provider: 'chatgpt', model: 'gpt-6.3-astra', scope: 'test' }
const settings = { ...context, reasoningEffort: 'persistent' }
const reasoning = { experimental: { persistent: { deadline: '24h' } }, summary: 'concise' }
const deadline = { type: 'reasoning_deadline', id: 'd', deadline: '2026-12-13T09:00:00Z', reason: 'activated' }
const current = { type: 'current_time_reminder', id: 't', current_time: '2026-12-12T09:00:00Z' }
const clock = { type: 'clock_call', id: 'c', call_id: 'time' }
const result = { type: 'clock_call_output', id: 'o', call_id: 'time', output: current.current_time }
const message = { type: 'message', id: 'm', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Checking' }] }
const hidden = { type: 'reasoning', id: 'r', encrypted_content: 'opaque', summary: [] }
const call = { type: 'function_call', id: 'f', call_id: 'local', name: 'read', arguments: '{}' }
const output = [deadline, current, message, clock, result, hidden, call]

function translate(events: object[]) {
  const translator = new BlockTranslator(context)
  const chunks: AdapterChunk[] = []
  for (const event of events) {
    const decoded = decodeEvent(JSON.stringify(event))
    if (decoded) chunks.push(...translator.push(decoded))
  }
  return chunks
}

describe('Persistent reasoning', () => {
  it('is never selected by default even when suggested by the endpoint', () => {
    const model = describeModel({
      slug: 'future', defaultReasoningLevel: 'persistent',
      reasoningLevels: [{ effort: 'persistent' }, { effort: 'medium' }],
    })
    assert.equal(model.defaultReasoningEffort, 'medium')
  })

  it('uses the hosted clock alongside ordinary functions and omits fixed effort', () => {
    const tool = { name: 'read', description: 'Read', parameters: {} }
    const body = toResponsesBody({ ...settings, messages: [], tools: [tool] })
    assert.deepEqual(body.tools, [{ type: 'function', ...tool, strict: false }, { type: 'clock' }])
    assert.deepEqual(body.reasoning, reasoning)
    assert.deepEqual(body.include, ['reasoning.encrypted_content'])
    assert.equal(body.store, false)
    assert.equal(body.stream, true)
  })

  it('reports an unsupported clock without a retry or a silent downgrade', async () => {
    let calls = 0
    const stream = streamTurn({
      accessToken: 'mock', request: { ...settings, messages: [] },
      endpoints: { fetch: async (_url, options) => {
        calls++
        const body = JSON.parse(String(options?.body))
        assert.deepEqual(body.tools, [{ type: 'clock' }])
        assert.deepEqual(body.reasoning, reasoning)
        return Response.json({ detail: 'Unsupported tool type: clock' }, { status: 400 })
      } },
    })
    await assert.rejects(stream.next(), (error: unknown) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.code, 'chatgpt_persistent_unavailable')
      assert.equal(error.status, 400)
      assert.match(error.message, /Max.+Unsupported tool type: clock/)
      return true
    })
    assert.equal(calls, 1)
  })

  for (const mode of ['items', 'snapshot', 'both']) {
    it('restores timing in native order without exposing clock calls to DSH from ' + mode, () => {
      const chunks = translate([
        ...mode === 'snapshot' ? [] : output.map((item, output_index) => ({ type: 'response.output_item.done', item, output_index })),
        { type: 'response.completed', response: { output: mode === 'items' ? [] : output } },
      ])
      const finish = chunks.at(-1)
      assert.ok(finish?.type === 'finish' && finish.replayState)
      assert.equal(finish.reason.kind, 'tool-calls')
      const content = chunks.filter(c => c.type === 'block-end').map(c => c.block)
      assert.deepEqual(content.map(c => c.type), ['text', 'reasoning', 'tool-call'])
      const source = { kind: 'model', ...context, replayState: finish.replayState }
      const messages = JSON.parse(JSON.stringify([
        { role: 'assistant', content, source }, { role: 'tool', toolCallId: 'local', content: [{ type: 'text', text: 'done' }] },
      ]))
      const body = toResponsesBody(toNeutralRequest({ ...settings, messages }, context.scope))
      assert.deepEqual(body.input, [...output, { type: 'function_call_output', call_id: 'local', output: 'done' }])
      assert.deepEqual(body.reasoning, reasoning)
      assert.deepEqual(body.tools, [{ type: 'clock' }])
      const fixed = toResponsesBody(toNeutralRequest({ ...settings, messages, reasoningEffort: 'max' }, context.scope))
      assert.deepEqual(fixed.input.slice(0, -1), [message, hidden, call])
      assert.equal(fixed.tools, undefined)
      const foreign = toResponsesBody(toNeutralRequest({ ...settings, messages }, 'other'))
      assert.deepEqual(foreign.input.map(i => i.type), ['message', 'function_call', 'function_call_output'])
    })
  }

  it('streams past timing items without waiting for completion or allocating empty blocks', () => {
    const chunks = translate([
      { type: 'response.output_item.done', output_index: 0, item: deadline },
      { type: 'response.output_text.delta', output_index: 1, item_id: 'm', delta: 'Now' },
    ])
    assert.deepEqual(chunks, [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'Now' },
    ])
  })

  it('rejects an unmatched clock result and reports expiration without renewing', () => {
    const finish = translate([{ type: 'response.completed', response: { output: [result, message] } }]).at(-1)
    assert.ok(finish?.type === 'finish' && !finish.replayState)
    const expired = translate([{ type: 'response.incomplete', response: {
      incomplete_details: { reason: 'reasoning_deadline_exceeded' },
    } }]).at(-1)
    assert.ok(expired?.type === 'finish' && expired.reason.kind === 'error')
    assert.match(expired.reason.failure.message, /reasoning_deadline_exceeded/)
  })
})
