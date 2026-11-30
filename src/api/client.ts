/**
 * Calling the OpenAI API with a ChatGPT plan grant.
 *
 * Two calls matter here: what this account may use, and running one turn
 * against it. Both send the same bearer token — the plan-usage grant is the
 * credential for listing *and* inference, which is why a listing failure and an
 * inference failure usually mean the same thing.
 *
 * A non-2xx response is turned into an error carrying the endpoint's own code,
 * because the code is what tells the caller whether to retry, re-authorize, or
 * report that the plan cannot be spent: `subscription_sharing_usage_limit_exceeded`
 * and `invalid_api_key` call for three different answers.
 *
 * @module dsh-plugin-chatgpt/client
 */

import { RESOURCE } from '../auth/protocol.ts'
import { createSseDecoder, decodeEvent, isPlanUsageCode, type ResponsesEvent } from './events.ts'
import { toResponsesBody, type NeutralRequest, type ResponsesBody } from '../convert/request.ts'
import type { ListedModel } from '../models/describe.ts'
import { abortable, assertNotAborted } from '../abort.ts'

/** Endpoints this client talks to. */
export interface ClientEndpoints {
  /** HTTP transport for this plugin's API calls. */
  fetch?: typeof fetch
  /** Base URL of the API; defaults to the documented resource. */
  baseUrl?: string
}

/** The reason a call failed, in the endpoint's own terms. */
export class ApiError extends Error {
  /** Stable code, when the endpoint supplied one. */
  readonly code: string

  /** HTTP status, when the failure was a response rather than a transport fault. */
  status?: number

  /** Whether the account's plan is the thing refusing, so the human is told to check usage. */
  readonly planUsage: boolean
  readonly requestId?: string
  readonly stage?: 'model_list' | 'inference'
  readonly bodyShape?: 'error' | 'detail' | 'object' | 'text' | 'empty'
  readonly param?: string

  /**
   * @param message - what the endpoint reported.
   * @param code - the endpoint's own error code.
   * @param status - HTTP status, when there was one.
   */
  constructor(message: string, code: string, status?: number, details: {
    requestId?: string
    stage?: 'model_list' | 'inference'
    bodyShape?: 'error' | 'detail' | 'object' | 'text' | 'empty'
    param?: string
  } = {}) {
    const context = [
      details.stage,
      status === undefined ? undefined : `HTTP ${status}`,
      details.stage === undefined ? undefined : code,
      details.requestId === undefined ? undefined : `request ID ${details.requestId}`,
    ].filter(part => part !== undefined).join('; ')
    super(context.length === 0 ? message : `${message} [${context}]`)
    this.name = 'ApiError'
    this.code = code
    this.planUsage = isPlanUsageCode(code)
    if (status !== undefined) this.status = status
    if (details.requestId !== undefined) this.requestId = details.requestId
    if (details.stage !== undefined) this.stage = details.stage
    if (details.bodyShape !== undefined) this.bodyShape = details.bodyShape
    if (details.param !== undefined) this.param = details.param
  }
}

/** Preserve useful diagnostic text without reflecting tokens or whole JSON bodies. */
function diagnosticText(value: string, accessToken: string): string {
  return (accessToken.length === 0 ? value : value.replaceAll(accessToken, '[redacted]'))
    .replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted JWT]')
    .replace(/https?:\/\/[^\s"'<>]+[?][^\s"'<>]+/gi, '[redacted URL]')
    .slice(0, 1000)
}

/** Pull a code and message out of an error body without assuming its shape. */
function errorOf(body: string, response: Response, stage: 'model_list' | 'inference', accessToken: string): ApiError {
  const status = response.status
  const rawRequestId = response.headers.get('openai-request-id') ?? response.headers.get('x-request-id')
  const requestId = rawRequestId !== null && /^[A-Za-z0-9_-]{1,128}$/.test(rawRequestId)
    && rawRequestId !== accessToken ? rawRequestId : undefined
  const details = { stage, ...requestId === undefined ? {} : { requestId } }
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed === 'object' && parsed !== null) {
      const record = parsed as Record<string, unknown>
      const nested = typeof record['error'] === 'object' && record['error'] !== null
        ? record['error'] as Record<string, unknown>
        : record
      const candidateCode = typeof nested['code'] === 'string'
        ? nested['code']
        : typeof record['error'] === 'string' ? record['error']
          : typeof nested['type'] === 'string' ? nested['type'] : ''
      const code = /^[a-z][a-z0-9_]{0,127}$/.test(candidateCode) && candidateCode !== accessToken
        ? candidateCode : `http_${status}`
      const message = typeof nested['message'] === 'string' ? nested['message']
        : typeof record['detail'] === 'string' ? record['detail']
          : typeof record['error_description'] === 'string' ? record['error_description']
            : `the ChatGPT request was refused`
      const bodyShape = Object.hasOwn(record, 'error') ? 'error'
        : Object.hasOwn(record, 'detail') ? 'detail' : 'object'
      return new ApiError(diagnosticText(message, accessToken), code, status, {
        ...details, bodyShape,
        ...typeof nested['param'] === 'string' ? { param: diagnosticText(nested['param'], accessToken) } : {},
      })
    }
  } catch {
    // A non-JSON body says nothing about the code; the status is the fact.
  }
  return new ApiError(body.length > 0 ? diagnosticText(body, accessToken) : 'the ChatGPT request was refused',
    `http_${status}`, status, { ...details, bodyShape: body.length > 0 ? 'text' : 'empty' })
}

/** Build the headers every call carries. */
function headersFor(accessToken: string, cacheKey?: string): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken}`,
    'content-type': 'application/json',
    accept: 'application/json',
    ...cacheKey === undefined ? {} : { session_id: cacheKey },
  }
}

/** The base URL to call, without a trailing slash. */
function baseOf(endpoints: ClientEndpoints | undefined): string {
  return (endpoints?.baseUrl ?? RESOURCE).replace(/\/+$/, '')
}

/**
 * List the models this account may use.
 *
 * The listing is the authority on entitlement, so nothing here filters by a
 * local list of known models: a model the account can call is offered even when
 * this plugin has no metadata for it.
 *
 * @param accessToken - the plan-usage grant's access token.
 * @param endpoints - endpoint override (tests, gateways).
 * @param signal - cancellation.
 * @returns every listed model, in the server's order.
 */
export async function listModels(
  accessToken: string,
  endpoints?: ClientEndpoints,
  signal?: AbortSignal,
): Promise<ListedModel[]> {
  const response = await (endpoints?.fetch ?? fetch)(`${baseOf(endpoints)}/models`, {
    headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    ...signal === undefined ? {} : { signal },
  })
  if (!response.ok) {
    throw errorOf(await response.text().catch(() => ''), response, 'model_list', accessToken)
  }
  const parsed = (await response.json()) as unknown
  const entries = typeof parsed === 'object' && parsed !== null
    ? (parsed as Record<string, unknown>)['models']
    : undefined
  if (!Array.isArray(entries)) return []
  const models: ListedModel[] = []
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    const slug = record['slug'] ?? record['id']
    if (typeof slug !== 'string' || slug.length === 0) continue
    const displayName = record['display_name']
    const visibility = record['visibility']
    const description = record['description']
    models.push({
      slug,
      ...typeof displayName === 'string' ? { displayName } : {},
      ...typeof visibility === 'string' ? { visibility } : {},
      ...typeof description === 'string' ? { description } : {},
      // The endpoint describes its own models far past the slug and display name
      // the published documentation mentions: capacities, reasoning levels, and
      // modalities all arrive here. Carrying them through is what keeps a model
      // this account can actually call from being described by a guess.
      ...typeof record['context_window'] === 'number' ? { contextWindow: record['context_window'] } : {},
      ...typeof record['max_context_window'] === 'number' ? { maxContextWindow: record['max_context_window'] } : {},
      ...Array.isArray(record['input_modalities'])
        ? { inputModalities: record['input_modalities'].filter((value): value is string => typeof value === 'string') }
        : {},
      ...typeof record['default_reasoning_level'] === 'string'
        ? { defaultReasoningLevel: record['default_reasoning_level'] }
        : {},
      ...Array.isArray(record['supported_reasoning_levels'])
        ? {
            reasoningLevels: record['supported_reasoning_levels'].flatMap((level) => {
              if (typeof level !== 'object' || level === null) return []
              const effort = (level as Record<string, unknown>)['effort']
              if (typeof effort !== 'string') return []
              const detail = (level as Record<string, unknown>)['description']
              return [{ effort, ...typeof detail === 'string' ? { description: detail } : {} }]
            }),
          }
        : {},
    })
  }
  return models
}

/** Options for one streaming turn. */
export interface StreamTurnOptions {
  accessToken: string
  request: NeutralRequest
  endpoints?: ClientEndpoints
  signal?: AbortSignal
}

/**
 * Run one turn and yield its events as they arrive.
 *
 * The stream is consumed to its terminal event. A stream that ends without one
 * is reported as a failure rather than as a finished turn: the server can close
 * a connection mid-answer, and treating that close as completion is how a
 * truncated answer becomes a plausible-looking wrong one.
 *
 * @param options - the grant, the request, and cancellation.
 * @returns the decoded events, in order, ending with a terminal one.
 */
export async function* streamTurn(options: StreamTurnOptions): AsyncGenerator<ResponsesEvent, void, undefined> {
  assertNotAborted(options.signal)
  const body: ResponsesBody = toResponsesBody(options.request)
  const response = await (options.endpoints?.fetch ?? fetch)(`${baseOf(options.endpoints)}/responses`, {
    method: 'POST',
    headers: headersFor(options.accessToken, body.prompt_cache_key),
    body: JSON.stringify(body),
    ...options.signal === undefined ? {} : { signal: options.signal },
  })
  if (options.signal?.aborted) {
    await response.body?.cancel().catch(() => undefined)
    assertNotAborted(options.signal)
  }
  if (!response.ok) {
    throw errorOf(await response.text().catch(() => ''), response, 'inference', options.accessToken)
  }
  if (response.body === null) {
    throw new ApiError('the endpoint returned no response body', 'empty_stream', response.status)
  }

  const decoder = createSseDecoder()
  const reader = response.body.getReader()
  const text = new TextDecoder()
  let terminal = false
  try {
    while (!terminal) {
      const { done, value } = await abortable(reader.read(), options.signal)
      const payloads = done === true
        ? decoder.flush()
        : decoder.push(text.decode(value, { stream: true }))
      for (const payload of payloads) {
        assertNotAborted(options.signal)
        const event = decodeEvent(payload)
        if (event === undefined) continue
        yield event
        if (event.kind === 'completed' || event.kind === 'failed' || event.kind === 'incomplete') {
          terminal = true
          break
        }
      }
      if (done === true) break
    }
  } finally {
    // Releasing the reader lets the connection close promptly when a caller
    // stops early rather than draining a stream nobody will read.
    await reader.cancel().catch(() => undefined)
  }

  if (!terminal) {
    throw new ApiError(
      'the response stream ended without a terminal event, so the turn did not finish',
      'stream_ended_early',
    )
  }
}
