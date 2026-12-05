/**
 * The harness-facing adapter for a ChatGPT plan.
 *
 * This is the only module that knows both vocabularies. Everything below it —
 * the sign-in protocol, the request translation, the block numbering — is
 * deliberately independent of the harness so it can be tested without mounting
 * one; everything above it is the harness, which knows nothing about OpenAI's
 * stream format.
 *
 * Three behaviours here are policy rather than plumbing:
 *
 * - **Not being signed in is not an error.** The catalog is empty and the
 *   provider reports itself unconfigured, because a route with no account is a
 *   route waiting for one, not a broken route. Failing here would make the
 *   model selector unusable before the first sign-in.
 * - **A listing failure is not fatal to a call.** The model list is a
 *   convenience for the selector; a request naming a model directly is served
 *   with metadata from the catalog. Losing the listing must not lose the turn.
 * - **Model metadata is cached briefly.** The listing is a network call, and the
 *   selector may ask for it more than once per interaction. The cache is short
 *   because an account's entitlement can change under it, and a stale list is
 *   how a user is offered a model they can no longer call.
 *
 * @module dsh-plugin-chatgpt/adapter
 */

import { ApiError, listModels, streamTurn } from './api/client.ts'
import { BlockTranslator, type AdapterChunk } from './convert/blocks.ts'
import type { InputPart, NeutralMessage, NeutralRequest } from './convert/request.ts'
import { accountScope, replayOutput, sessionCacheKey, type ReplayContext } from './convert/replay.ts'
import type { ChatGptCredential } from './auth/credential.ts'
import { RESOURCE } from './auth/protocol.ts'
import type { ResponsesEvent } from './api/events.ts'
import { describableModels, describeModel, effortLabel, type DescribedModel, type ListedModel } from './models/describe.ts'
import { ROUTE_MAX_CONTEXT_WINDOW, ROUTE_MAX_OUTPUT_TOKENS, SERVED_MODELS, servedRecord, SERVICE_TIER_VARIANTS, serviceTierVariant } from './models/served.ts'
import type { ChatGptAuth } from './auth/manager.ts'
import { RefreshRefusedError } from './auth/refresh.ts'
import { prepareImages } from './convert/images.ts'
import { assertNotAborted } from './abort.ts'

/**
 * A failure that already carries a machine-readable code.
 *
 * This shape is what the plugin's own layers raise: the client sets a `code` off
 * the endpoint's answer, and the adapter sets one for its own refusals. The host
 * boundary translates it into the harness's error class, because that class
 * belongs to the host — naming it here would make this module unusable outside a
 * mounted harness, including in its own tests.
 */
export interface CodedError extends Error {
  /** Stable machine code, from the endpoint or from this plugin. */
  code: string
  /** HTTP status, when the failure was a response rather than a transport fault. */
  status?: number
  /** Whether the account's plan is what refused. */
  planUsage?: boolean
}

/**
 * Whether a thrown value already carries a usable code.
 *
 * A property check rather than `instanceof`: the harness may resolve a second
 * copy of this package, and an error thrown by one copy is not an instance of
 * the other's class.
 */
export function isCodedError(error: unknown): error is CodedError {
  return error instanceof Error && typeof (error as { code?: unknown }).code === 'string'
}

/** Build one coded error for a refusal this adapter makes itself. */
function coded(message: string, code: string): CodedError {
  const error = new Error(message) as CodedError
  error.code = code
  return error
}

/**
 * Whether a failure reads as a dropped connection rather than a decision.
 *
 * The wording is the built-in pi-ai adapter's, including undici's bare
 * `terminated` — what a mid-stream socket drop looks like once the real
 * SocketError has been flattened away — because a transient failure has to be
 * told apart from a refusal here: one is worth retrying, the other is not.
 *
 * @param message - the failure's text.
 * @returns whether it reads as transport.
 */
function isTransportFailure(message: string): boolean {
  return /\b(?:network|connection|socket|fetch)\b|\bECONN[A-Z]+\b|\bterminated\b|premature close/i.test(message)
    || /\btime(?:d)?\s*out\b|timeout/i.test(message)
    || /\b5\d\d\b/.test(message)
    || /\b429\b|rate.?limit/i.test(message)
}

/** How long a model listing is reused before the account is asked again. */
const LISTING_TTL_MS = 60_000

/** What the adapter needs from the world around it. */
export interface ChatGptAdapterOptions {
  /** HTTP transport for model listing and inference. */
  fetch?: typeof fetch
  /** The credential owner this adapter asks for a usable grant. */
  auth: ChatGptAuth
  /** API base URL override (tests, gateways). */
  baseUrl?: string
  /** Display name for the provider row. */
  displayName?: string
  /**
   * Offer the models measured to work on this route that the account's listing
   * omits. Defaults to true: the listing demonstrably leaves out models this
   * route serves, and hiding them hides capability the account already has.
   */
  includeUnlisted?: boolean
  /** Live, explicit permission for the UltraFast service tier. Absent means off. */
  allowUltraFast?: () => boolean
  /** Explicit DSH context budget takes precedence over catalog metadata; absent follows the default. */
  contextWindowLimit?: number | (() => number | undefined)
  /** Exact model IDs mapped to context budgets, taking precedence over the global budget. */
  modelContextWindowLimits?: Readonly<Record<string, number>> | (() => Readonly<Record<string, number>> | undefined)
  /** Clock, so the listing cache can be tested. */
  now?: () => number
  /**
   * Called when a listing succeeds after one or more failures.
   *
   * The harness's model selector caches its own catalog; when a provider failure
   * is cached, its in-menu Retry can re-read that cache instead of asking the
   * provider again. The plugin turns this callback into
   * `llm/adapters-updated`, so a roster that recovers replaces the stale failure
   * without a window reload.
   */
  onListingRecovered?: () => void
  /** Optional host attachment service; required only when a request has images. */
  resolveAttachments?: () => unknown
  isFastSession?: (sessionId: string, model: string) => boolean
}

/** One model as the harness reads a listing. */
export interface HarnessModelInfo {
  provider: string
  id: string
  name: string
  inputModalities: readonly ('text' | 'image')[]
}

/** Everything the harness may know about one model. */
export interface HarnessResolvedModel extends HarnessModelInfo {
  context: { contextWindow: number }
  defaultMaxTokens?: number
  systemPromptUpdate?: 'in-history'
  reasoning?: {
    efforts: readonly { id: string, name: string, description?: string }[]
    defaultEffort?: string
  }
}

/** One request as the harness states it, reduced to what this adapter reads. */
export interface HarnessRequest {
  provider: string
  model: string
  messages: readonly HarnessMessage[]
  system?: string
  tools?: readonly { name: string, description: string, parameters: Record<string, unknown> }[]
  reasoningEffort?: string
  signal?: AbortSignal
  sessionId?: string
  purpose?: 'compaction' | 'session-title'
}

/** One message as the harness states it. */
export interface HarnessMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  content: readonly HarnessBlock[]
  /** Present on a tool-role message: the call it answers. */
  toolCallId?: string
  isError?: boolean
  source?: unknown
}

/** One content block as the harness states it. */
export type HarnessBlock =
  | { type: 'text', text: string }
  | { type: 'reasoning', text: string }
  | { type: 'tool-call', id: string, name: string, arguments: string }
  | { type: string, [key: string]: unknown }

/** Preserve roles, blocks and tool results in the host's conversational order. */
export function toNeutralRequest(request: HarnessRequest, scope?: string): NeutralRequest {
  const context: ReplayContext | undefined = scope === undefined
    ? undefined : { provider: request.provider, model: request.model, scope }
  const messages: NeutralMessage[] = request.messages.map(message => {
    const source = typeof message.source === 'object' && message.source !== null
      ? message.source as Record<string, unknown> : undefined
    const replay = message.role === 'assistant'
      && source?.['kind'] === 'model' && source['provider'] === request.provider && source['model'] === request.model
      ? replayOutput(source['replayState'], message.content, context) : undefined
    const content: InputPart[] = []
    for (const block of message.content) {
      if (block.type === 'text' && typeof block['text'] === 'string') {
        content.push({ type: 'text', text: block['text'] })
      } else if (block.type === 'tool-call') {
        const call = block as { id: string, name: string, arguments: string }
        content.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments })
      } else if (block.type === 'image') {
        if (typeof block['url'] !== 'string' || !block['url']) {
          throw coded('Image attachment bytes have not been prepared', 'UNSUPPORTED_CONTENT')
        }
        content.push({ type: 'image', url: block['url'] })
      } else if (block.type === 'file') {
        throw coded('ChatGPT file attachments are not supported by this adapter', 'UNSUPPORTED_CONTENT')
      }
      // Old/foreign reasoning summaries are for display, not a replacement for
      // opaque provider reasoning. Missing native state cannot be reconstructed.
    }
    return {
      role: message.role, content,
      ...message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId },
      ...message.isError === undefined ? {} : { isError: message.isError },
      ...replay === undefined ? {} : { replay },
    }
  })
  const cacheKey = scope === undefined ? undefined
    : sessionCacheKey(scope, request.provider, request.sessionId, request.purpose)
  return {
    model: request.model, messages,
    ...request.system === undefined ? {} : { system: request.system },
    ...request.tools?.length ? { tools: request.tools } : {},
    ...request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort },
    ...cacheKey === undefined ? {} : { cacheKey },
  }
}

/**
 * Run one authenticated call, renewing the grant once if the endpoint refuses it.
 *
 * A stored token can be refused while it still looks valid locally: the endpoint
 * answers `token_expired` for a grant it invalidated server-side, and authorization
 * can change under a live session — an account upgrade, a workspace switch. A
 * local clock comparison cannot see either, so the endpoint's refusal is what
 * triggers a renewal, and the call is attempted twice at most.
 *
 * @param usable - mints a token from the stored grant, refreshing if it looks stale.
 * @param renew - exchanges the grant for a new one regardless of local expiry.
 * @param call - the authenticated call, given a token.
 * @returns what the call produced.
 * @throws the second attempt's failure, or the first one when a renewal was not the answer.
 */
async function withFreshGrant<T>(
  usable: () => Promise<ChatGptCredential>,
  renew: () => Promise<ChatGptCredential>,
  call: (credential: ChatGptCredential) => Promise<T>,
): Promise<T> {
  const credential = await usable()
  try {
    return await call(credential)
  } catch (error) {
    // Only an authentication refusal is worth a renewal; anything else would
    // spend a refresh token to be told the same thing again.
    if (!isCodedError(error) || (error.status !== 401 && error.status !== 403)) throw error
    const renewed = await renew()
    return await call(renewed)
  }
}

/**
 * Classify a failure from getting a usable credential.
 *
 * "Not signed in" is one specific condition — this installation has no account, or
 * its grant was refused for good — and it must not be reported for a dropped
 * connection. Reporting a network blip as a missing credential sends the human to
 * sign in again over something a retry repairs, so a transport failure carries the
 * code the retry policy acts on instead.
 *
 * @param auth - the credential owner, asked whether any account is stored.
 * @param error - whatever the credential step or the first read threw.
 * @returns the coded failure to report.
 */
function credentialFailure(auth: ChatGptAuth, error: unknown): CodedError {
  const message = error instanceof Error ? error.message : String(error)
  if (auth.active() === undefined) {
    // `usable()` already says exactly this, so wrapping it would say it twice.
    return coded(message, 'chatgpt_not_signed_in')
  }
  if (error instanceof RefreshRefusedError) {
    return error.terminal
      ? coded(`the ChatGPT grant was refused and needs a new sign-in: ${message}`, 'chatgpt_not_signed_in')
      : coded(`the ChatGPT grant could not be renewed right now: ${message}`, 'TRANSPORT')
  }
  return isTransportFailure(message)
    ? coded(`the ChatGPT request could not reach the service: ${message}`, 'TRANSPORT')
    : coded(`the ChatGPT request could not be prepared: ${message}`, 'chatgpt_request_failed')
}

/**
 * Map a thrown credential/listing error to the failure the harness sees.
 *
 * `RefreshRefusedError` carries a `code` of its own (`CHATGPT_REFRESH_REFUSED`),
 * so a generic coded-error passthrough would let it escape before
 * {@link credentialFailure} can translate a dead grant into
 * `chatgpt_not_signed_in`. Genuine API refusals keep their own code.
 *
 * @param auth - the credential owner, asked whether any account is stored.
 * @param error - whatever the credential step or the first read threw.
 * @returns the coded failure to report.
 */
function codedCredentialFailure(auth: ChatGptAuth, error: unknown): CodedError {
  if (error instanceof RefreshRefusedError) return credentialFailure(auth, error)
  return isCodedError(error) ? error : credentialFailure(auth, error)
}

/** Describe a model and its selected compaction budget in the host's vocabulary. */
function toHarnessResolved(
  provider: string, model: DescribedModel, limit?: number, limitSetting = 'contextWindowLimit',
): HarnessResolvedModel {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1024)) {
    throw new Error(`${limitSetting} must be a safe integer of at least 1024 tokens`)
  }
  // Like Pi's model override, an explicit budget is used verbatim. Catalog
  // maxima describe the provider; they do not silently shrink the user's setting.
  const contextWindow = limit ?? model.contextWindow
  return {
    provider,
    id: model.id,
    name: model.name,
    inputModalities: model.input,
    // Let DSH compact against this budget; the adapter never truncates history.
    context: { contextWindow },
    systemPromptUpdate: 'in-history',
    ...model.maxTokens === undefined ? {} : { defaultMaxTokens: Math.min(model.maxTokens, Math.floor(contextWindow / 2)) },
    ...model.reasoningEfforts === undefined ? {} : {
      reasoning: {
        efforts: model.reasoningEfforts,
        ...model.defaultReasoningEffort === undefined ? {} : { defaultEffort: model.defaultReasoningEffort },
      },
    },
  }
}

/**
 * Serves one harness provider route from a ChatGPT plan.
 *
 * The route name is supplied by the composition rather than fixed here, so the
 * same adapter can serve a private route alongside the built-in provider or
 * replace its name, without this module deciding.
 */
export class ChatGptAdapter {
  private readonly auth: ChatGptAuth
  private readonly baseUrl: string | undefined
  private readonly fetch: typeof fetch | undefined
  private readonly displayName: string
  private readonly includeUnlisted: boolean
  private readonly allowUltraFast: () => boolean
  private readonly contextWindowLimit: ChatGptAdapterOptions['contextWindowLimit']
  private readonly modelContextWindowLimits: ChatGptAdapterOptions['modelContextWindowLimits']
  private readonly now: () => number
  private readonly onListingRecovered: (() => void) | undefined
  private readonly resolveAttachments: (() => unknown) | undefined
  private readonly isFastSession: NonNullable<ChatGptAdapterOptions['isFastSession']>
  private listing: { at: number, models: DescribedModel[] } | undefined
  /** Whether the most recent listing attempt failed, so the next success can announce it. */
  private listingFailed = false

  /**
   * @param options - the credential owner and endpoint policy.
   */
  constructor(options: ChatGptAdapterOptions) {
    this.auth = options.auth
    this.baseUrl = options.baseUrl
    this.fetch = options.fetch
    this.displayName = options.displayName ?? 'ChatGPT'
    this.includeUnlisted = options.includeUnlisted ?? true
    this.allowUltraFast = options.allowUltraFast ?? (() => false)
    this.contextWindowLimit = options.contextWindowLimit
    this.modelContextWindowLimits = options.modelContextWindowLimits
    this.now = options.now ?? (() => Date.now())
    this.onListingRecovered = options.onListingRecovered
    this.resolveAttachments = options.resolveAttachments
    this.isFastSession = options.isFastSession ?? (() => false)
  }

  /** The provider row this adapter describes. */
  providerInfo(provider: string): { id: string, name: string } {
    return { id: provider, name: this.displayName }
  }

  /**
   * The models this account advertises, in the server's order.
   *
   * This is a *roster for display*, not an allowlist. The endpoint lists what it
   * wants a picker to show, and it serves models that are absent from that list:
   * asked directly, it answers under the requested id and reports having done so.
   * Gating a call on membership here would refuse models the account can really
   * use — a mistake this plugin made once and should not make again.
   *
   * What the harness offers is therefore the roster; what a call may reach is
   * whatever the endpoint accepts, and its own error is the answer for a model
   * that does not exist.
   *
   * An account that is not signed in has no roster, which is an empty catalog
   * rather than a failure: the route exists and is waiting for a sign-in.
   *
   * @returns the describable models.
   */
  async listModels(): Promise<readonly DescribedModel[]> {
    const cached = this.listing
    if (cached !== undefined && this.now() - cached.at < LISTING_TTL_MS) return this.visibleModels(cached.models)
    // No account is an empty roster, not a failure: the route exists and is
    // waiting for a sign-in, and a throwing listing would make the selector
    // unusable before the first one.
    if (this.auth.active() === undefined) return []
    let listed: ListedModel[]
    try {
      listed = await withFreshGrant(
        () => this.auth.usable(),
        () => this.auth.renew(),
        credential => listModels(credential.accessToken, {
          ...this.baseUrl === undefined ? {} : { baseUrl: this.baseUrl },
          ...this.fetch === undefined ? {} : { fetch: this.fetch },
        }),
      )
    } catch (error) {
      this.listingFailed = true
      // Listing shares the credential rules with a turn: a refused refresh is a
      // dead grant, not a listing the human can retry. Mapping it through
      // `credentialFailure` keeps the code (`chatgpt_not_signed_in`) that lets the
      // card stop claiming a dead grant is still signed in.
      throw codedCredentialFailure(this.auth, error)
    }
    const models = this.rosterOf(listed)
    this.listing = { at: this.now(), models }
    if (this.listingFailed) {
      this.listingFailed = false
      // The model selector can cache a provider failure, and its Retry may read
      // that cache instead of asking again. A recovered listing therefore has to
      // announce itself; a listener failure cannot make a good roster unusable.
      try {
        this.onListingRecovered?.()
      } catch {
        // The models are already resolved and cached.
      }
    }
    return this.visibleModels(models)
  }

  /** Apply the live opt-in even to a cached or directly advertised alias. */
  private visibleModels(models: readonly DescribedModel[]): readonly DescribedModel[] {
    return models.filter(model => {
      const tier = serviceTierVariant(model.id)?.tier
      return tier === undefined || (tier === 'ultrafast' && this.allowUltraFast() === true)
    })
  }

  /** Refuse stale session selections rather than silently requesting another tier. */
  private permittedVariant(model: string): ReturnType<typeof serviceTierVariant> {
    const variant = serviceTierVariant(model)
    if (variant?.tier === 'ultrafast' && this.allowUltraFast() !== true) {
      throw coded('UltraFast is disabled in ChatGPT settings. Select Standard or Fast, or explicitly enable UltraFast.', 'chatgpt_ultrafast_disabled')
    }
    return variant
  }

  /**
   * The roster the selector offers: what the account advertises, plus the models
   * measured to work on this route that the listing leaves out.
   *
   * The listing is a curated selection, not an inventory. It omits models this
   * route serves — asked for by id, they answer — so a roster built from it alone
   * hides models the account paid for. The extra ids come from
   * {@link SERVED_MODELS}, which records when they were measured, because no
   * endpoint states them.
   *
   * A model the listing marks hidden is not offered: hidden is a deliberate
   * instruction about what a picker should show, and it is a different statement
   * from leaving a model unmentioned.
   *
   * @param listed - every entry the account's listing returned.
   * @returns the models to offer, listing order first.
   */
  private rosterOf(listed: readonly ListedModel[]): DescribedModel[] {
    const advertised = describableModels(listed).map(model => this.withMeasurement(model))
    const present = new Set(advertised.map(model => model.id))
    const extras = this.includeUnlisted
      ? SERVED_MODELS
          .filter(entry => !entry.advertised && !present.has(entry.id))
          .map(entry => {
            const described = describeModel({ slug: entry.id })
            // No account default is available. Keep the bundled default and
            // retain the observed route maximum as descriptive metadata only.
            return {
              ...described,
              maxContextWindow: ROUTE_MAX_CONTEXT_WINDOW,
              maxTokens: described.maxTokens ?? ROUTE_MAX_OUTPUT_TOKENS,
              metadataSource: 'measured' as const,
            }
          })
      : []
    const available = [...advertised, ...extras]
    const presentIds = new Set(available.map(model => model.id))
    const variants = SERVICE_TIER_VARIANTS
      .filter(entry => entry.tier === 'ultrafast' && presentIds.has(entry.base) && !presentIds.has(entry.id))
      .map(entry => {
        const base = available.find(model => model.id === entry.base)
        /* c8 ignore next -- the filter above guarantees the base is present */
        if (base === undefined) throw new Error('Service-tier variant base model disappeared from the roster')
        return { ...base, id: entry.id, name: entry.name }
      })
    return [...available, ...variants]
  }

  /**
   * Overlay the measured facts about one model.
   *
   * The listing describes capacity and the endpoint accepts requests, but its
   * reasoning-level list is not reliable — it advertised a level the API refuses.
   * Where a measurement exists it wins, because the cost of offering a rejected
   * level is a failed turn.
   */
  private withMeasurement(model: DescribedModel): DescribedModel {
    const record = servedRecord(model.id)
    if (record === undefined) return model
    const efforts = record.reasoningEfforts.map(effort => ({ id: effort, name: effortLabel(effort) }))
    // `medium` is the published default wherever the model accepts it, matching
    // what the endpoint reports for the models it describes.
    const preferred = record.reasoningEfforts.includes('medium') ? 'medium' : undefined
    return {
      ...model,
      reasoningEfforts: efforts,
      ...preferred === undefined
        ? model.defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort: model.defaultReasoningEffort }
        : { defaultReasoningEffort: preferred },
    }
  }

  /** Drop the cached listing, so the next question re-asks the account. */
  forgetListing(): void {
    this.listing = undefined
  }

  /**
   * Everything known about one model.
   *
   * The listing is consulted first so an account-specific display name wins,
   * and the bundled catalog answers for a model the listing has not been asked
   * about — a direct call must not depend on a listing having happened.
   *
   * @param provider - the route.
   * @param model - the exact model id.
   * @returns the model's metadata.
   */
  async resolveModel(provider: string, model: string): Promise<HarnessResolvedModel> {
    const variant = this.permittedVariant(model)
    const listed = (await this.listModels().catch(() => [])).find(entry => entry.id === model)
    this.permittedVariant(model)
    const base = listed ?? describableModels([{ slug: variant?.base ?? model }])[0]
    /* c8 ignore next -- describableModels always answers for a non-empty slug */
    if (base === undefined) throw new Error(`no model named "${model}"`)
    const described = variant === undefined ? base : { ...base, id: model, name: variant.name }
    const overrides = typeof this.modelContextWindowLimits === 'function'
      ? this.modelContextWindowLimits() : this.modelContextWindowLimits
    if (overrides !== undefined && (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides))) {
      throw new Error('modelContextWindowLimits must be an object keyed by exact model ID')
    }
    const modelLimit = overrides !== undefined && Object.hasOwn(overrides, model) ? overrides[model] : undefined
    const limit = modelLimit !== undefined ? modelLimit
      : typeof this.contextWindowLimit === 'function' ? this.contextWindowLimit() : this.contextWindowLimit
    return toHarnessResolved(provider, described, limit,
      modelLimit === undefined ? 'contextWindowLimit' : `modelContextWindowLimits[${JSON.stringify(model)}]`)
  }

  /**
   * Stream one turn.
   *
   * A credential that cannot be refreshed is reported as an authentication
   * failure rather than retried, because the recovery is a new sign-in and no
   * amount of retrying produces one.
   *
   * @param provider - the route (unused; one grant serves the account).
   * @param request - the harness request.
   * @returns the chunks for one assistant turn.
   */
  async *stream(provider: string, request: HarnessRequest): AsyncGenerator<AdapterChunk, void, undefined> {
    const variant = this.permittedVariant(request.model)
    const tier = variant?.tier ?? (request.purpose === undefined && request.sessionId !== undefined
      && this.isFastSession(request.sessionId, request.model) ? 'priority' : undefined)
    let translator: BlockTranslator
    let events: AsyncGenerator<ResponsesEvent, void, undefined>
    let primed: IteratorResult<ResponsesEvent>
    try {
      request = await prepareImages(request, {
        resolveModel: () => this.resolveModel(provider, request.model),
        ...this.resolveAttachments === undefined ? {} : { resolveAttachments: this.resolveAttachments },
      })
      assertNotAborted(request.signal)
      ;({ events, primed, translator } = await withFreshGrant(
        () => {
          this.permittedVariant(request.model)
          return this.auth.usable(request.signal)
        },
        () => {
          this.permittedVariant(request.model)
          return this.auth.renew(request.signal)
        },
        // A generator is lazy, so a refused token would not surface until the
        // first read. Reading one step inside the retry is what lets the refusal
        // be answered here, before the caller has seen anything — and the event
        // that read produced is carried out, not discarded.
        async (credential) => {
          assertNotAborted(request.signal)
          this.permittedVariant(request.model)
          const scope = accountScope(this.baseUrl ?? RESOURCE, credential)
          const translator = new BlockTranslator(scope === undefined ? undefined : { provider: request.provider, model: request.model, scope })
          const neutral = toNeutralRequest(request, scope)
          if (variant !== undefined) neutral.model = variant.base
          if (tier !== undefined) neutral.serviceTier = tier
          const started = streamTurn({
            accessToken: credential.accessToken,
            request: neutral,
            endpoints: {
              ...this.baseUrl === undefined ? {} : { baseUrl: this.baseUrl },
              ...this.fetch === undefined ? {} : { fetch: this.fetch },
            },
            ...request.signal === undefined ? {} : { signal: request.signal },
          })
          return { events: started, primed: await started.next(), translator }
        },
      ))
    } catch (error) {
      assertNotAborted(request.signal)
      if (isCodedError(error) && (error.status === 401 || error.status === 403)) this.forgetListing()
      throw codedCredentialFailure(this.auth, error)
    }
    const openBlocks = new Set<number>()
    let buffered: AdapterChunk[] = []
    try {
      for (let step: IteratorResult<ResponsesEvent> = primed; !step.done; step = await events.next()) {
        assertNotAborted(request.signal)
        buffered = translator.push(step.value)
        while (buffered.length > 0) {
          assertNotAborted(request.signal)
          const chunk = buffered.shift() as AdapterChunk
          if (chunk.type === 'block-start') openBlocks.add(chunk.index)
          if (chunk.type === 'block-end') openBlocks.delete(chunk.index)
          yield chunk
        }
      }
    } catch (error) {
      // A refused grant means this credential is finished; the next request
      // must not reuse it, so the listing is dropped with it.
      if (isCodedError(error) && (error.status === 401 || error.status === 403)) this.forgetListing()
      // Whatever went wrong, the blocks this turn opened still have to close, or
      // the harness holds a block that never ends.
      // A cancellation can land between chunks from one terminal event. Close
      // only blocks actually exposed, and keep any usage the provider already
      // reported; do not emit its buffered success finish after cancellation.
      for (const chunk of [...buffered, ...translator.endAll()]) {
        if (chunk.type === 'block-end' && openBlocks.delete(chunk.index)) yield chunk
        else if (chunk.type === 'usage') yield chunk
      }
      assertNotAborted(request.signal)
      // Already coded when it came from the client; otherwise name it here so the
      // host has something better than an unknown failure to report.
      if (isCodedError(error)) throw error
      const message = error instanceof Error ? error.message : String(error)
      // A stream cut short is retryable, and the harness retries exactly the codes
      // its policy names; anything else keeps the honest protocol-error code.
      throw isTransportFailure(message)
        ? coded(`the ChatGPT response was cut short: ${message}`, 'TRANSPORT')
        : coded(message, 'chatgpt_request_failed')
    } finally {
      // A consumer can stop between yielded chunks. Close the nested generator
      // so its reader/HTTP body does not keep running after the owning call ends.
      await events.return(undefined)
    }
  }
}
