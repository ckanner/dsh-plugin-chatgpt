/**
 * An ordered conversation for the public SIWC Responses route. Moving tool
 * results behind later messages breaks conversation semantics and cache reuse.
 */
import { DIRECT_TOKEN_SCOPE } from '../auth/protocol.ts'
import { isTiming, type ReplayItem } from './replay.ts'

export const STORE = false
export const STREAM = true

/** Cache options remain disabled pending route-specific validation. */
export const REFUSED_FIELDS = [
  'background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata',
  'moderation', 'multi_agent', 'prompt', 'previous_response_id', 'prompt_cache_breakpoint',
  'prompt_cache_options', 'prompt_cache_retention', 'safety_identifier', 'temperature',
  'top_logprobs', 'top_p', 'truncation', 'user',
] as const

export interface TextPart { type: 'text', text: string }
export interface ImagePart { type: 'image', url: string }
export interface ToolCallPart { type: 'tool-call', id: string, name: string, arguments: string }
export type InputPart = TextPart | ImagePart | ToolCallPart

export interface NeutralMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  content: string | readonly InputPart[]
  toolCallId?: string
  isError?: boolean
  /** Validated native items from this assistant message's durable state. */
  replay?: readonly ReplayItem[]
}

export interface NeutralTool {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface NeutralRequest {
  model: string
  messages: readonly NeutralMessage[]
  /** Used when history has no leading system/developer instruction. */
  system?: string
  tools?: readonly NeutralTool[]
  reasoningEffort?: string
  /** Responses service tier; Ultrafast is a tier, not a model id. */
  serviceTier?: 'ultrafast'
  maxTokens?: number
  cacheKey?: string
}

export type InputItem = Record<string, unknown> & { type: string }
type ResponseTool =
  | { type: 'function', name: string, description: string, parameters: Record<string, unknown>, strict: false }
  | { type: 'clock' }

export interface ResponsesBody {
  model: string
  input: InputItem[]
  stream: typeof STREAM
  store: typeof STORE
  prompt_cache_key?: string
  include?: ['reasoning.encrypted_content']
  tools?: readonly ResponseTool[]
  reasoning?: { effort: string, summary: 'concise' }
    | { experimental: { persistent: { deadline: '24h' } }, summary: 'concise' }
  service_tier?: 'ultrafast'
}

function textOf(content: NeutralMessage['content']): string {
  return typeof content === 'string' ? content : content.filter(part => part.type === 'text').map(part => part.text).join('')
}

function unsupported(message: string): never {
  throw Object.assign(new Error(message), { code: 'UNSUPPORTED_CONTENT' })
}

/** Text-only results keep their wire shape; images retain position and call id. */
function toolOutput(message: NeutralMessage): string | Record<string, unknown>[] {
  if (Array.isArray(message.content) && message.content.some(part => part.type === 'tool-call')) {
    unsupported('A tool result cannot contain another tool call')
  }
  if (typeof message.content === 'string' || !message.content.some(part => part.type === 'image')) {
    const output = textOf(message.content)
    return message.isError ? `Error: ${output}` : output
  }
  const output: Record<string, unknown>[] = message.isError ? [{ type: 'input_text', text: 'Error: ' }] : []
  for (const part of message.content) {
    if (part.type === 'text') output.push({ type: 'input_text', text: part.text })
    else if (part.type === 'image') output.push({ type: 'input_image', image_url: part.url })
    else unsupported('A tool result cannot contain another tool call')
  }
  return output
}

/** Preserve message and assistant-block order; instruction roles stay in place. */
export function toResponsesBody(request: NeutralRequest): ResponsesBody {
  const persistent = request.reasoningEffort === 'persistent'
  const tools: ResponseTool[] = (request.tools ?? []).map(tool => ({
    type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters, strict: false,
  }))
  if (persistent) tools.push({ type: 'clock' })
  const input: InputItem[] = []
  const leadingRole = request.messages[0]?.role
  if (request.system && leadingRole !== 'system' && leadingRole !== 'developer') {
    input.push({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: request.system }] })
  }
  for (const message of request.messages) {
    if (Array.isArray(message.content) && message.content.some(part => part.type === 'image')
      && message.role !== 'user' && message.role !== 'tool') {
      unsupported('ChatGPT supports images only in user messages and tool results')
    }
    if (message.role === 'assistant' && message.replay !== undefined) {
      // Stream fragments may omit summary; the Responses input shape requires
      // the array even when reasoning is carried solely by encrypted_content.
      const replay = persistent ? message.replay : message.replay.filter(item => !isTiming(item))
      input.push(...structuredClone(replay).map(item => item.type === 'reasoning' && item['summary'] === undefined
        ? { ...item, summary: [] } : item))
      continue
    }
    if (message.role === 'tool') {
      if (!message.toolCallId) unsupported('A tool result requires the originating tool call id')
      input.push({ type: 'function_call_output', call_id: message.toolCallId, output: toolOutput(message) })
      continue
    }
    const role = message.role === 'system' ? 'developer' : message.role
    const parts = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content
    let content: Record<string, unknown>[] = []
    const flush = () => {
      if (content.length > 0) input.push({ type: 'message', role, content })
      content = []
    }
    for (const part of parts) {
      if (part.type === 'tool-call') {
        if (role !== 'assistant') continue
        flush()
        input.push({ type: 'function_call', call_id: part.id, name: part.name, arguments: part.arguments })
      } else if (part.type === 'text') {
        if (part.text.length > 0) content.push({ type: role === 'assistant' ? 'output_text' : 'input_text', text: part.text })
      } else if (role === 'user') {
        content.push({ type: 'input_image', image_url: part.url })
      }
    }
    flush()
  }
  return {
    model: request.model, input, stream: STREAM, store: STORE,
    ...request.cacheKey === undefined ? {} : { prompt_cache_key: request.cacheKey },
    ...tools.length === 0 ? {} : { tools },
    ...request.reasoningEffort === undefined ? {} : {
      reasoning: persistent
        ? { experimental: { persistent: { deadline: '24h' } }, summary: 'concise' }
        : { effort: request.reasoningEffort, summary: 'concise' },
      include: ['reasoning.encrypted_content'],
    },
    ...request.serviceTier === undefined ? {} : { service_tier: request.serviceTier },
  }
}

export { DIRECT_TOKEN_SCOPE }
