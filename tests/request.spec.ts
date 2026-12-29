import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { REFUSED_FIELDS, toResponsesBody } from '../src/convert/request.ts'
import { requestOf } from '../src/convert/harness.ts'

/** The body's own keys, for asserting on refusals. */
function keysOf(body: object): string[] {
  return Object.keys(body)
}

describe('toResponsesBody', () => {
  it('accepts one-shot user input without a durable message source', () => {
    const options: GenerateOptions = {
      provider: 'chatgpt',
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }

    const request = requestOf(options)

    assert.equal(request.messages[0]?.source, undefined)
    assert.deepEqual(request.messages[0]?.content, [{ type: 'text', text: 'hi' }])
  })

  it('normalizes an omitted reasoning summary to the required input array', () => {
    const body = toResponsesBody({ model: 'm', messages: [{
      role: 'assistant', content: '',
      replay: [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque' }],
    }] })
    assert.deepEqual(body.input, [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque', summary: [] }])
  })

  it('always carries the two flags the plan-usage route requires', () => {
    const body = toResponsesBody({ model: 'gpt-6.1-sol', messages: [{ role: 'user', content: 'hi' }] })

    assert.equal(body.stream, true)
    assert.equal(body.store, false)
  })

  it('uses an optional session cache key and requests opaque reasoning', () => {
    const request = { model: 'gpt-6-astra', messages: [{ role: 'user' as const, content: 'hi' }], reasoningEffort: 'high' }
    assert.equal(toResponsesBody(request).prompt_cache_key, undefined)
    assert.equal(toResponsesBody({ ...request, cacheKey: 'session-key' }).prompt_cache_key, 'session-key')
    assert.deepEqual(toResponsesBody(request).include, ['reasoning.encrypted_content'])
  })

  it('preserves a leading system message as a developer instruction', () => {
    const body = toResponsesBody({
      model: 'm',
      messages: [
        { role: 'system', content: 'You are terse.' },
        { role: 'user', content: 'hi' },
      ],
    })

    // A system-role item inside `input` is refused, so none may appear.
    assert.deepEqual(body.input, [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are terse.' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
    ])
  })

  it('keeps instruction messages separate and in order', () => {
    const body = toResponsesBody({
      model: 'm',
      messages: [
        { role: 'system', content: 'first' },
        { role: 'system', content: 'second' },
        { role: 'user', content: 'hi' },
      ],
    })

    assert.deepEqual(body.input.map(item => item.role), ['developer', 'developer', 'user'])
    assert.deepEqual(body.input.slice(0, 2).map(item => item.content), [
      [{ type: 'input_text', text: 'first' }], [{ type: 'input_text', text: 'second' }],
    ])
  })

  it('uses the out-of-band system prompt when the messages carry none', () => {
    const body = toResponsesBody({
      model: 'm',
      system: 'One-shot prompt',
      messages: [{ role: 'user', content: 'hi' }],
    })

    assert.equal(body.input[0]?.role, 'developer')
    assert.deepEqual(body.input[0]?.content, [{ type: 'input_text', text: 'One-shot prompt' }])
  })

  it('prefers the messages\' system text over the out-of-band prompt', () => {
    const body = toResponsesBody({
      model: 'm',
      system: 'ignored',
      messages: [{ role: 'system', content: 'from history' }, { role: 'user', content: 'hi' }],
    })

    assert.deepEqual(body.input[0]?.content, [{ type: 'input_text', text: 'from history' }])
    assert.equal(body.input.length, 2)
  })

  it('omits instructions entirely when there is no system text', () => {
    const body = toResponsesBody({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })

    assert.equal('instructions' in body, false)
  })

  it('maps a text part and an image part to their wire content items', () => {
    const body = toResponsesBody({
      model: 'm',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'look at this' },
          { type: 'image', url: 'https://example.com/a.png' },
        ],
      }],
    })

    assert.deepEqual(body.input[0]?.content, [
      { type: 'input_text', text: 'look at this' },
      { type: 'input_image', image_url: 'https://example.com/a.png' },
    ])
  })

  it('delivers tool results as top-level items correlated by call id', () => {
    const body = toResponsesBody({
      model: 'm',
      messages: [{ role: 'user', content: 'go' }, { role: 'tool', toolCallId: 'call_1', content: 'file contents' }],
    })

    // Not a message role: the wire format correlates by call_id, not position.
    assert.deepEqual(body.input[1], {
      type: 'function_call_output',
      call_id: 'call_1',
      output: 'file contents',
    })
  })

  it('replays a call as a function_call item, before the result answering it', () => {
    const body = toResponsesBody({
      model: 'm',
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' }] },
        { role: 'tool', toolCallId: 'call_1', content: 'hello' },
      ],
    })

    assert.deepEqual(body.input.slice(1), [
      { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'hello' },
    ])
  })

  it('marks a failed tool result rather than throwing', () => {
    const body = toResponsesBody({
      model: 'm',
      messages: [{ role: 'user', content: 'go' }, { role: 'tool', toolCallId: 'call_1', content: 'not found', isError: true }],
    })

    assert.equal(body.input[1]?.output, 'Error: not found')
  })

  it('maps tools to function declarations', () => {
    const body = toResponsesBody({
      model: 'm',
      messages: [{ role: 'user', content: 'go' }],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }],
    })

    assert.deepEqual(body.tools, [
      { type: 'function', name: 'read_file', description: 'Read a file', parameters: { type: 'object' }, strict: false },
    ])
  })

  it('omits an empty tool list rather than sending one', () => {
    const body = toResponsesBody({ model: 'm', messages: [], tools: [] })

    assert.equal('tools' in body, false)
  })

  it('maps the reasoning effort to the wire field', () => {
    const body = toResponsesBody({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      reasoningEffort: 'high',
    })

    // The summary is always asked for, and at a fixed length: without it this route
    // streams nothing until the answer begins, and `auto` lets the model skip
    // summarizing entirely, which is how a thinking model comes to look like a hang.
    assert.deepEqual(body.reasoning, { effort: 'high', summary: 'concise' })
  })

  it('labels an assistant turn as output, which is the only thing the endpoint accepts', () => {
    // A replayed assistant turn sent as `input_text` is refused with invalid_value,
    // which fails every request after the first — only the first has no history.
    const body = toResponsesBody({
      model: 'm',
      messages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'second' },
        { role: 'user', content: 'third' },
      ],
    })

    const roles = body.input.map(item => {
      const content = item['content']
      return Array.isArray(content) && content.length > 0
        ? (content[0] as { type: string }).type
        : undefined
    })
    assert.deepEqual(roles, ['input_text', 'output_text', 'input_text'])
  })

  it('rejects an image in an unsupported role instead of dropping it', () => {
    assert.throws(() => toResponsesBody({
      model: 'm',
      messages: [{
        role: 'assistant',
        content: [{ type: 'text', text: 'seen' }, { type: 'image', url: 'https://example.test/a.png' }],
      }],
    }), { code: 'UNSUPPORTED_CONTENT' })
  })

  it('omits reasoning when no effort was chosen', () => {
    const body = toResponsesBody({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })

    assert.equal('reasoning' in body, false)
    assert.equal('include' in body, false)
  })

  it('drops an empty message rather than sending an empty content array', () => {
    const body = toResponsesBody({
      model: 'm',
      messages: [{ role: 'user', content: '' }, { role: 'user', content: 'real' }],
    })

    assert.equal(body.input.length, 1)
    assert.deepEqual(body.input[0]?.content, [{ type: 'input_text', text: 'real' }])
  })

  it('never carries a field the plan-usage route refuses', () => {
    const body = toResponsesBody({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      // Asked for, and refused by the route: passing it through would fail the
      // request before the model saw it.
      maxTokens: 4096,
    })

    for (const refused of REFUSED_FIELDS) {
      assert.equal(keysOf(body).includes(refused), false, `${refused} must not be sent`)
    }
  })
})
