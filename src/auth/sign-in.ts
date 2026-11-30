/**
 * "Sign in with ChatGPT" for one installation.
 *
 * The flow has two halves that race: the browser redirect lands on a loopback
 * listener, and the human can paste the final redirect URL instead. Whichever
 * arrives first wins, because both are legitimate — a headless host has no
 * browser to redirect into, and a normal host has a browser whose redirect may
 * be intercepted by an extension or a different profile. Both paths converge
 * on one callback shape, so the state check, the code exchange, and the grant
 * validation are written once.
 *
 * What is deliberately strict:
 *
 * - The `state` echoed back must equal the one sent, or the attempt is refused.
 *   Without this, any page could hand this host a code for somebody else's
 *   registration.
 * - A first-time registration callback must carry an issued client id. The
 *   dynamic entry point is not a registration, and saving it would produce a
 *   credential that cannot be refreshed.
 * - A verified ID token establishes identity even without plan permission.
 *   Preserve only the actual granted scopes; the request path separately
 *   refuses inference when the direct plan-usage scope is absent.
 *
 * @module dsh-plugin-chatgpt-subscription/auth/sign-in
 */

import { EXPIRY_MARGIN_MS, SCOPE, RESOURCE, AUTHORIZE_URL, TOKEN_URL, DIRECT_TOKEN_SCOPE, DYNAMIC_CLIENT_ID, AUTHORIZATION_TIMEOUT_MS, PREFERRED_CALLBACK_PORT, CALLBACK_PATH, CALLBACK_HOST } from './protocol.ts'
import { generatePkce, randomValue } from './pkce.ts'
import { startCallbackListener, type CallbackListener, type CallbackQuery } from './callback-server.ts'
import type { ChatGptCredential } from './credential.ts'
import { validateIdToken } from './id-token.ts'
import { authorizationError, ChatGptAuthError, endpointError } from './errors.ts'

export { validateIdToken } from './id-token.ts'

/** One attempt's worth of state, and the two ways it can be completed. */
export interface SignInAttempt {
  /** Where to send the browser. */
  readonly authorizationUrl: string
  /** The exact callback URI this attempt accepts; only the port may differ from other attempts. */
  readonly redirectUri: string
  /**
   * Complete the attempt from a pasted value: the full redirect URL, an
   * absolute URL string carrying `code`, or a bare authorization code.
   * Rejects on a malformed or mismatched value while leaving the attempt open.
   * @param value - what the human pasted.
   */
  submit(value: string): Promise<void>
  /** Abandon the attempt; the pending promise rejects. */
  cancel(reason?: string): void
  /** Settles when the browser redirect or a successful paste produced a credential. */
  readonly result: Promise<ChatGptCredential>
}

/** Hooks the host uses to narrate one attempt. */
export interface SignInOptions {
  /** HTTP transport for the token exchange. */
  fetch?: typeof fetch
  /** A stable, per-installation host identifier, sent as `ext_agent_host_id`. */
  agentHostId: string
  /** The app's name as the human will see it on the consent screen. Sent only on a first-time registration. */
  agentNameHint: string
  /**
   * Reuse an existing registration instead of registering again. When the
   * caller has a previously issued client id for this account, sending it
   * reuses its workspace binding. Only verified identity facts are retained.
   */
  registration?: {
    clientId: string
    subject?: string
    loginHint?: string
  }
  /** Explicit user request to enable plan usage on an existing connection. */
  promptConsent?: boolean
  /** Override OpenAI signing keys (tests). Never populated from a token header. */
  jwksUrl?: string
  /** The port to try first; the OS picks one when it is busy. */
  preferredPort?: number
  /** Override the authorize endpoint (tests). */
  authorizeUrl?: string
  /** Override the token endpoint (tests). */
  tokenUrl?: string
  /** How long to wait for a callback before giving up. */
  timeoutMs?: number
  /** Called once the listener is bound, with the URI the human's browser will return to. */
  onListening?: (redirectUri: string) => void
  /**
   * Retain a new issued client before code exchange, including when the code
   * later expires or the exchange is interrupted. This is an unverified
   * registration hint, not an authenticated identity or an active grant.
   */
  onRegistration?: (clientId: string) => void
}

/** Parse a manual callback, leaving a malformed paste available for correction. */
function parseSubmitted(
  value: string,
  expectedRedirectUri: string,
  expectedState: string,
  returning: boolean,
): CallbackQuery {
  const trimmed = value.trim()
  if (trimmed.length === 0) throw new Error('paste the full redirect URL from the browser, or the code itself')
  if (!trimmed.includes('://') && !trimmed.includes('code=') && !trimmed.includes('?')) {
    if (!returning) throw new Error('a new registration needs the full redirect URL including its issued client id')
    return { code: trimmed, state: expectedState }
  }
  let url: URL
  try { url = new URL(trimmed) } catch {
    throw new Error('that does not look like a URL; paste the full redirect URL from the browser')
  }
  const expected = new URL(expectedRedirectUri)
  if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
    throw new Error(`the pasted URL must start with ${expectedRedirectUri}`)
  }
  if (url.searchParams.get('state') !== expectedState) {
    throw new Error('the pasted callback state does not match this sign-in attempt')
  }
  const error = url.searchParams.get('error')
  if (error !== null && error !== '') return { state: expectedState, error }
  const code = url.searchParams.get('code')
  if (code === null || code === '') throw new Error('the pasted URL carries no authorization code')
  return { code, state: expectedState, clientId: url.searchParams.get('client_id')?.trim() ?? '' }
}

/** The token endpoint is untrusted until its response has been checked. */
interface TokenResponse {
  access_token?: unknown
  refresh_token?: unknown
  id_token?: unknown
  expires_in?: unknown
  scope?: unknown
}

function tokenField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function requireString(value: unknown, field: string): string {
  const result = tokenField(value)
  if (result === undefined) {
    throw new ChatGptAuthError('token_exchange', 'chatgpt_token_response_invalid', `the token response is missing ${field}`)
  }
  return result
}

/**
 * Begin one authorization attempt.
 *
 * The listener is bound before the URL is built, so the URI handed out is the
 * one that will really be listening — a port chosen optimistically would fail
 * at code exchange, after the human had already approved.
 *
 * @param options - the installation's host id, its name, and any reusable registration.
 * @returns the attempt, already listening.
 */
export async function beginSignIn(options: SignInOptions): Promise<SignInAttempt> {
  if (options.registration !== undefined
    && (options.registration.clientId.trim().length === 0 || options.registration.clientId === DYNAMIC_CLIENT_ID)) {
    throw new Error('select an issued client id for a returning sign-in')
  }
  if (options.promptConsent === true && options.registration === undefined) {
    throw new Error('select a saved connection before enabling ChatGPT plan usage')
  }
  const preferredPort = options.preferredPort ?? PREFERRED_CALLBACK_PORT
  const listener: CallbackListener = await startCallbackListener(preferredPort)
  options.onListening?.(listener.redirectUri)

  const pkce = generatePkce()
  const state = randomValue(32)
  const nonce = randomValue(32)

  const url = new URL(options.authorizeUrl ?? AUTHORIZE_URL)
  const registration = options.registration
  const params: Record<string, string> = registration === undefined
    ? {
        client_id: DYNAMIC_CLIENT_ID,
        agent_name_hint: options.agentNameHint,
        ext_agent_host_id: options.agentHostId,
      }
    : {
        client_id: registration.clientId,
        ext_agent_host_id: options.agentHostId,
      }
  url.search = new URLSearchParams({
    ...params,
    ...options.promptConsent === true ? { prompt: 'consent' } : {},
    ...registration?.loginHint === undefined ? {} : { login_hint: registration.loginHint },
    response_type: 'code',
    redirect_uri: listener.redirectUri,
    resource: RESOURCE,
    scope: SCOPE,
    state,
    code_challenge: pkce.challenge,
    code_challenge_method: 'S256',
    nonce,
  }).toString()

  let consumed = false
  let settled = false
  let timer: NodeJS.Timeout | undefined
  const exchangeController = new AbortController()
  let resolveResult: (credential: ChatGptCredential) => void
  let rejectResult: (error: Error) => void
  const stopListening = (): void => {
    consumed = true
    listener.close()
  }
  const result = new Promise<ChatGptCredential>((resolve, reject) => {
    resolveResult = (credential) => {
      if (settled) return
      settled = true
      stopListening()
      if (timer !== undefined) clearTimeout(timer)
      resolve(credential)
    }
    rejectResult = (error) => {
      if (settled) return
      settled = true
      stopListening()
      if (timer !== undefined) clearTimeout(timer)
      exchangeController.abort()
      reject(error)
    }
  })

  /** Validate one callback and exchange its code for a stored-ready credential. */
  const complete = async (callback: CallbackQuery): Promise<ChatGptCredential> => {
    if (callback.state !== state) throw new Error('the callback state does not match this sign-in attempt')
    if (callback.error !== undefined) throw authorizationError(callback.error)
    if (callback.code === undefined || callback.code.length === 0) throw new Error('the callback carried no authorization code')
    const returnedClient = callback.clientId ?? ''
    const selectedClient = registration?.clientId
    if (selectedClient !== undefined && returnedClient.length > 0 && returnedClient !== selectedClient) {
      throw new Error('the callback returned a different client id than the selected registration')
    }
    const clientId = returnedClient || selectedClient || ''
    if (clientId.length === 0 || clientId === DYNAMIC_CLIENT_ID) {
      throw new Error('the authorization callback returned no issued client id; a first-time registration must issue one')
    }
    // The server has already registered this client. Reuse it after a failed
    // exchange instead of creating another app; identity is validated below.
    if (registration === undefined) options.onRegistration?.(clientId)
    let response: Response
    try {
      response = await (options.fetch ?? fetch)(options.tokenUrl ?? TOKEN_URL, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientId,
          code: callback.code,
          code_verifier: pkce.verifier,
          redirect_uri: listener.redirectUri,
          resource: RESOURCE,
        }),
        signal: AbortSignal.any([exchangeController.signal, AbortSignal.timeout(30_000)]),
      })
    } catch {
      throw new ChatGptAuthError('token_exchange', 'chatgpt_token_exchange_unavailable',
        'the token exchange could not reach OpenAI or was interrupted')
    }
    if (!response.ok) throw await endpointError('token_exchange', response)
    let body: unknown
    try { body = await response.json() } catch {
      throw new ChatGptAuthError('token_exchange', 'chatgpt_token_response_invalid', 'the token response was not valid JSON')
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new ChatGptAuthError('token_exchange', 'chatgpt_token_response_invalid', 'the token response was not an object')
    }
    const token = body as TokenResponse
    const idToken = requireString(token.id_token, 'id_token')
    const identity = await validateIdToken(idToken, clientId, nonce, {
      ...options.fetch === undefined ? {} : { fetch: options.fetch },
      ...options.jwksUrl === undefined ? {} : { jwksUrl: options.jwksUrl },
      ...registration?.subject === undefined ? {} : { subject: registration.subject },
    })
    // Missing/empty/invalid scope never inherits the scopes we requested.
    const granted = typeof token.scope === 'string' ? token.scope.split(/\s+/).filter(Boolean) : []
    const direct = granted.includes(DIRECT_TOKEN_SCOPE)
    const access = direct ? requireString(token.access_token, 'access_token') : tokenField(token.access_token)
    const refresh = granted.includes('offline_access')
      ? requireString(token.refresh_token, 'refresh_token') : tokenField(token.refresh_token)
    const expiresIn = token.expires_in
    const hasExpiry = typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0
    if (direct && !hasExpiry) {
      throw new ChatGptAuthError('token_exchange', 'chatgpt_token_response_invalid', 'the token response carries no usable expires_in')
    }
    return {
      ...access === undefined ? {} : { accessToken: access },
      ...refresh === undefined ? {} : { refreshToken: refresh },
      ...access !== undefined && hasExpiry ? { expiresAt: Date.now() + expiresIn * 1000 - EXPIRY_MARGIN_MS } : {},
      clientId,
      scopes: granted,
      ...identity,
      savedAt: Date.now(),
    }
  }

  const consume = async (query: CallbackQuery): Promise<void> => {
    if (consumed) return
    stopListening()
    try {
      resolveResult(await complete(query))
    } catch (error) {
      rejectResult(error instanceof Error ? error : new Error('the sign-in attempt failed'))
    }
  }
  listener.received.then(consume).catch(() => {
    rejectResult(new Error('the ChatGPT callback listener failed'))
  })
  timer = setTimeout(() => {
    rejectResult(new Error('the sign-in attempt timed out before it completed'))
  }, options.timeoutMs ?? AUTHORIZATION_TIMEOUT_MS)
  timer.unref?.()

  return {
    authorizationUrl: url.toString(),
    redirectUri: listener.redirectUri,
    result,
    async submit(value: string): Promise<void> {
      if (consumed) throw new Error('this sign-in attempt has already finished')
      const callback = parseSubmitted(value, listener.redirectUri, state, registration !== undefined)
      await consume(callback)
    },
    cancel(reason = 'the sign-in attempt was cancelled'): void {
      rejectResult(new Error(reason))
    },
  }
}

/** The callback host and path this module expects. */
export const CALLBACK_SHAPE = { host: CALLBACK_HOST, path: CALLBACK_PATH }
