/**
 * Minting a fresh access token from a stored grant.
 *
 * Refresh is the operation that makes a subscription usable over time, and it
 * has one hard rule: the client id sent here must be the *issued* one, because
 * it is what the registration is filed under, and a refresh token is only
 * redeemable by the registration that received it. `scope` is deliberately
 * omitted — the granted scopes are fixed at authorization and re-requesting
 * them is not how the endpoint is used.
 *
 * A refused refresh is terminal, not retryable. `invalid_grant` and its
 * relatives mean the grant is gone; retrying the same refresh token cannot
 * succeed, and the recovery is a new sign-in. Callers must therefore treat a
 * rejection here as "this credential is dead" rather than as a transient
 * network fault.
 *
 * @module dsh-plugin-chatgpt-subscription/auth/refresh
 */

import { EXPIRY_MARGIN_MS, RESOURCE, TOKEN_URL } from './protocol.ts'
import type { ChatGptCredential, UsableChatGptCredential } from './credential.ts'
import { endpointError } from './errors.ts'

/** Refresh errors the caller must not retry with the same token. */
const TERMINAL_CODES = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
])

/** A refresh that will not succeed until the human signs in again. */
export class RefreshRefusedError extends Error {
  /** Stable code for callers that branch on the reason. */
  readonly code = 'CHATGPT_REFRESH_REFUSED'

  /** Whether a new sign-in is required before this account can be used again. */
  readonly terminal: boolean
  readonly status?: number
  readonly requestId?: string
  readonly errorCode?: string

  /**
   * @param message - what the endpoint reported.
   * @param terminal - whether a new sign-in is required.
   */
  constructor(message: string, terminal: boolean, details: { status?: number, requestId?: string, code?: string } = {}) {
    super(message)
    this.name = 'RefreshRefusedError'
    this.terminal = terminal
    if (details.status !== undefined) this.status = details.status
    if (details.requestId !== undefined) this.requestId = details.requestId
    if (details.code !== undefined) this.errorCode = details.code
  }
}

/** Options for {@link refreshCredential}. */
export interface RefreshOptions {
  /** HTTP transport for the token exchange. */
  fetch?: typeof fetch
  /** Override the token endpoint (tests). */
  tokenUrl?: string
  /** Cancellation. */
  signal?: AbortSignal
}

/**
 * Exchange a stored refresh token for a fresh credential.
 *
 * @param credential - the stored grant; its `clientId` is the issued one.
 * @param options - endpoint override and cancellation.
 * @returns the rotated credential, ready to store.
 * @throws {RefreshRefusedError} when the endpoint refused the grant.
 */
export async function refreshCredential(
  credential: ChatGptCredential,
  options: RefreshOptions = {},
): Promise<UsableChatGptCredential> {
  if (typeof credential.refreshToken !== 'string' || credential.refreshToken.length === 0) {
    throw new RefreshRefusedError('this ChatGPT connection cannot refresh; sign in again', true)
  }
  const response = await (options.fetch ?? fetch)(options.tokenUrl ?? TOKEN_URL, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: credential.clientId,
      refresh_token: credential.refreshToken,
      resource: RESOURCE,
    }),
    ...options.signal === undefined ? {} : { signal: options.signal },
  })

  if (!response.ok) {
    const error = await endpointError('refresh', response)
    throw new RefreshRefusedError(error.message, TERMINAL_CODES.has(error.code), error)
  }

  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    throw new RefreshRefusedError('the refresh response is not valid JSON', false)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new RefreshRefusedError('the refresh response is not a token object', false)
  }
  const token = parsed as Record<string, unknown>
  const access = token['access_token']
  const refresh = token['refresh_token']
  const expiresIn = token['expires_in']
  const scope = token['scope']
  if (typeof access !== 'string' || access.length === 0) {
    throw new RefreshRefusedError('the refresh response carries no access token', false)
  }
  if (typeof refresh !== 'string' || refresh.length === 0) {
    throw new RefreshRefusedError('the refresh response carries no replacement refresh token', false)
  }
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new RefreshRefusedError('the refresh response carries no usable expires_in', false)
  }
  const scopes = typeof scope === 'string'
    ? scope.trim().split(/\s+/).filter(Boolean)
    : scope === undefined ? credential.scopes : []

  return {
    ...credential,
    accessToken: access,
    refreshToken: refresh,
    expiresAt: Date.now() + expiresIn * 1000 - EXPIRY_MARGIN_MS,
    scopes,
    savedAt: Date.now(),
  }
}
