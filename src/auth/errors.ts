/** Safe authorization diagnostics: never retain response bodies or credentials. */
export type AuthStage = 'authorization' | 'token_exchange' | 'id_token' | 'refresh' | 'revocation'

export interface AuthErrorDetails {
  status?: number
  requestId?: string
}

/** Facts safe to show in the settings card and copy into an issue. */
export class ChatGptAuthError extends Error {
  readonly stage: AuthStage
  readonly code: string
  readonly status?: number
  readonly requestId?: string

  constructor(stage: AuthStage, code: string, message: string, details: AuthErrorDetails = {}) {
    const facts = [
      details.status === undefined ? undefined : `HTTP ${String(details.status)}`,
      code,
      details.requestId === undefined ? undefined : `request ID ${details.requestId}`,
    ].filter((value): value is string => value !== undefined)
    super(`[${stage}] ${message} (${facts.join('; ')})`)
    this.name = 'ChatGptAuthError'
    this.stage = stage
    this.code = code
    if (details.status !== undefined) this.status = details.status
    if (details.requestId !== undefined) this.requestId = details.requestId
  }
}

// Only protocol diagnostics are copied. An arbitrary error string/body can
// contain a reflected authorization code, token, email, or redirect URL.
const KNOWN_CODES = new Set([
  'access_denied', 'invalid_request', 'invalid_client', 'unauthorized_client',
  'invalid_grant', 'invalid_scope', 'unsupported_grant_type', 'unsupported_response_type',
  'server_error', 'temporarily_unavailable', 'interaction_required', 'login_required', 'consent_required',
  'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
  'refresh_token_invalidated', 'refresh_token_reused',
  'subscription_sharing_user_not_eligible', 'subscription_sharing_route_not_supported',
  'subscription_sharing_request_not_supported', 'subscription_sharing_unavailable',
  'subscription_sharing_usage_unavailable', 'subscription_sharing_user_unavailable',
  'subscription_sharing_usage_limit_exceeded', 'subscription_sharing_unsupported_capability',
  'unsupported_country_region_territory',
  'chatpass_v2_scope_not_authorized', 'chatpass_v2_invalid_authorization_context',
])

function knownCode(value: unknown): string | undefined {
  return typeof value === 'string' && KNOWN_CODES.has(value) ? value : undefined
}

/** Report an OAuth callback refusal without echoing arbitrary query text. */
export function authorizationError(value: unknown): ChatGptAuthError {
  return new ChatGptAuthError('authorization', knownCode(value) ?? 'authorization_declined',
    'ChatGPT declined the authorization')
}

/** Read only a known code and bounded request identifier from a failed endpoint. */
export async function endpointError(
  stage: 'token_exchange' | 'refresh' | 'revocation',
  response: Response,
): Promise<ChatGptAuthError> {
  let code: string | undefined
  try {
    const body: unknown = await response.json()
    if (typeof body === 'object' && body !== null) {
      const record = body as Record<string, unknown>
      const error = record['error']
      const nested = typeof error === 'object' && error !== null ? error as Record<string, unknown> : {}
      code = knownCode(nested['code']) ?? knownCode(nested['type']) ?? knownCode(error) ?? knownCode(record['code'])
    }
  } catch {
    // A proxy may return HTML; the raw body is not a safe diagnostic.
  }
  const rawRequestId = response.headers.get('openai-request-id') ?? response.headers.get('x-request-id')
  const requestId = rawRequestId !== null && /^[A-Za-z0-9_-]{1,128}$/.test(rawRequestId)
    ? rawRequestId : undefined
  return new ChatGptAuthError(stage, code ?? `http_${String(response.status)}`,
    stage === 'refresh' ? 'ChatGPT could not renew this connection'
      : stage === 'revocation' ? 'ChatGPT could not revoke this connection' : 'the token exchange failed', {
      status: response.status,
      ...requestId === undefined ? {} : { requestId },
    })
}
