/**
 * Native Responses history carried through DSH's adapter-private ReplayEnvelope.
 * Transcript edits, pruning, route/model switches and account changes invalidate
 * native replay; durable visible content remains authoritative.
 */
import { createHash } from 'node:crypto'
import { isReplayNamespace, type ChatGptCredential } from '../auth/credential.ts'

export type OutputItem = Record<string, unknown> & { type: 'message' | 'reasoning' | 'function_call' }
// Hosted timing items occupy output indexes but have no DSH content block.
export type TimingItem = Record<string, unknown> & {
  type: 'reasoning_deadline' | 'current_time_reminder' | 'clock_call' | 'clock_call_output'
}
export type ReplayItem = OutputItem | TimingItem

export function isTiming(item: ReplayItem): item is TimingItem {
  return item.type === 'reasoning_deadline' || item.type === 'current_time_reminder'
    || item.type === 'clock_call' || item.type === 'clock_call_output'
}

export type ReplayBlock =
  | { type: 'text' | 'reasoning', text: string }
  | { type: 'tool-call', id: string, name: string, arguments: string }

export interface ReplayContext {
  provider: string
  model: string
  /** Hash of endpoint, client registration and local authorization namespace. */
  scope: string
}

export interface ReplayEnvelope {
  response: {
    kind: 'chatgpt-responses'
    version: 1
    provider: string
    model: string
    scope: string
    blockCount: number
    output: ReplayItem[]
  }
  blocks: { fingerprint: string }[]
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function utc(value: unknown): boolean {
  return typeof value === 'string' && value.endsWith('Z') && Number.isFinite(Date.parse(value))
}

/** Validate complete supported items while retaining native IDs, phases and opaque state. */
export function outputItem(value: unknown): ReplayItem | undefined {
  const item = record(value)
  if (item === undefined) return undefined
  if (item['id'] !== undefined && typeof item['id'] !== 'string') return undefined
  switch (item['type']) {
    case 'message':
      if (item['role'] !== 'assistant' || !Array.isArray(item['content'])) return undefined
      if (!item['content'].every(part => {
        const p = record(part)
        return p?.['type'] === 'output_text' && typeof p['text'] === 'string'
          || p?.['type'] === 'refusal' && typeof p['refusal'] === 'string'
      })) return undefined
      break
    case 'reasoning':
      if (item['summary'] !== undefined && (!Array.isArray(item['summary']) || !item['summary'].every(part => {
        const p = record(part)
        return p?.['type'] === 'summary_text' && typeof p['text'] === 'string'
      }))) return undefined
      if (item['content'] !== undefined && (!Array.isArray(item['content']) || !item['content'].every(part => {
        const p = record(part)
        return p?.['type'] === 'reasoning_text' && typeof p['text'] === 'string'
      }))) return undefined
      if (item['encrypted_content'] != null && typeof item['encrypted_content'] !== 'string') return undefined
      break
    case 'function_call':
      if (['call_id', 'name', 'arguments'].some(key => typeof item[key] !== 'string')) return undefined
      break
    case 'reasoning_deadline':
      if (!utc(item['deadline']) || typeof item['reason'] !== 'string'
        || !['activated', 'turn_start', 'updated'].includes(item['reason'])) return undefined
      break
    case 'current_time_reminder':
      if (!utc(item['current_time'])) return undefined
      break
    case 'clock_call':
    case 'clock_call_output':
      if (typeof item['call_id'] !== 'string' || !item['call_id']) return undefined
      if (item['type'] === 'clock_call_output' && !utc(item['output'])) return undefined
      break
    default: return undefined
  }
  return structuredClone(item) as ReplayItem
}

export function outputItems(value: unknown): ReplayItem[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.map(outputItem)
  return items.every((item): item is ReplayItem => item !== undefined) ? items : undefined
}

/** One native item is one durable block, including reasoning without a visible summary. */
export function outputBlock(item: OutputItem): ReplayBlock {
  if (item.type === 'function_call') {
    return { type: 'tool-call', id: String(item['call_id']), name: String(item['name']), arguments: String(item['arguments']) }
  }
  const parts = (item[item.type === 'message' ? 'content' : 'summary'] ?? []) as Record<string, unknown>[]
  const summary = parts.map(part => String(part['text'] ?? part['refusal'] ?? '')).join(item.type === 'reasoning' ? '\n\n' : '')
  const reasoningContent = (item['content'] ?? []) as Record<string, unknown>[]
  const text = summary || (item.type === 'reasoning' ? reasoningContent.map(part => String(part['text'] ?? '')).join('\n\n') : '')
  return { type: item.type === 'message' ? 'text' : 'reasoning', text }
}

/** A reasoning summary can arrive only as deltas, separately from its opaque done item. */
export function outputMatchesBlock(item: OutputItem, block: { type: string, [key: string]: unknown }): boolean {
  const native = outputBlock(item)
  return item.type === 'reasoning' && native.type === 'reasoning' && native.text.length === 0
    && block.type === 'reasoning' && typeof block['text'] === 'string'
    || fingerprint(native) === fingerprint(block)
}

/** Ignore host-only annotations; bind replay to every visible block's content. */
function fingerprint(block: { type: string, [key: string]: unknown }): string {
  const content = block.type === 'tool-call'
    ? [block.type, block['id'], block['name'], block['arguments']]
    : [block.type, block['text']]
  return createHash('sha256').update(JSON.stringify(content)).digest('hex')
}

// With store:false, reasoning must be complete and the hosted clock must
// supply its own matching result. Only visible items consume block positions.
function matchesTranscript(
  output: readonly ReplayItem[], blocks: readonly { type: string, [key: string]: unknown }[],
): boolean {
  let index = 0
  const clocks = new Set<string>()
  for (const item of output) {
    if (isTiming(item)) {
      if (item.type === 'clock_call') {
        if (clocks.has(String(item['call_id']))) return false
        clocks.add(String(item['call_id']))
      }
      if (item.type === 'clock_call_output' && !clocks.delete(String(item['call_id']))) return false
      continue
    }
    if (item.type === 'reasoning' && !(typeof item['id'] === 'string' && item['id'].length > 0
      && typeof item['encrypted_content'] === 'string' && item['encrypted_content'].length > 0)) return false
    const block = blocks[index++]
    if (block === undefined || !outputMatchesBlock(item, block)) return false
  }
  return index === blocks.length && clocks.size === 0
}

export function createReplay(context: ReplayContext, output: ReplayItem[], blocks: ReplayBlock[]): ReplayEnvelope | undefined {
  if (!matchesTranscript(output, blocks)) return undefined
  return {
    response: { kind: 'chatgpt-responses', version: 1, ...context, blockCount: blocks.length, output: structuredClone(output) },
    blocks: blocks.map(block => ({ fingerprint: fingerprint(block) })),
  }
}

export function replayOutput(
  value: unknown,
  blocks: readonly { type: string, [key: string]: unknown }[],
  context: ReplayContext | undefined,
): ReplayItem[] | undefined {
  if (context === undefined) return undefined
  const envelope = record(value)
  const response = record(envelope?.['response'])
  const metadata = envelope?.['blocks']
  if (response?.['kind'] !== 'chatgpt-responses' || response['version'] !== 1
    || response['provider'] !== context.provider || response['model'] !== context.model
    || response['scope'] !== context.scope || response['blockCount'] !== blocks.length
    || !Array.isArray(metadata) || metadata.length !== blocks.length) return undefined
  if (blocks.some((block, index) => record(metadata[index])?.['fingerprint'] !== fingerprint(block))) return undefined
  const output = outputItems(response['output'])
  if (output === undefined || !matchesTranscript(output, blocks)) return undefined
  return output
}

/** Never derive native replay identity from optional or synthetic subject/email fields. */
export function accountScope(
  endpoint: string,
  credential: Pick<ChatGptCredential, 'clientId' | 'replayNamespace'>,
): string | undefined {
  if (!isReplayNamespace(credential.replayNamespace)
    || typeof credential.clientId !== 'string' || credential.clientId.trim().length === 0) return undefined
  return createHash('sha256').update(JSON.stringify([
    'authorization-v1', endpoint.replace(/\/+$/, ''), credential.clientId, credential.replayNamespace,
  ])).digest('hex')
}

/** Sessionless calls use implicit caching without a global shared key. */
export function sessionCacheKey(scope: string, provider: string, sessionId?: string, purpose?: string): string | undefined {
  if (!sessionId) return undefined
  return createHash('sha256').update(JSON.stringify([scope, provider, sessionId, purpose ?? 'agent'])).digest('hex')
}
