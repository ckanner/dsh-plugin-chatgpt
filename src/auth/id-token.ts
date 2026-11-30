import { createRemoteJWKSet, customFetch, errors, jwtVerify, type JWTPayload, type RemoteJWKSet } from 'jose'
import { ChatGptAuthError } from './errors.ts'

const ISSUER = 'https://auth.openai.com'
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`
const CLOCK_TOLERANCE_SECONDS = 5

// A plugin instance's transport owns its resolver. This preserves proxy routing,
// caches public keys across sign-ins, and never shares a custom test endpoint
// with the production issuer's resolver.
const resolvers = new WeakMap<typeof fetch, Map<string, RemoteJWKSet>>()

export interface IdTokenOptions {
  fetch?: typeof fetch
  jwksUrl?: string
  subject?: string
}

function resolverFor(options: IdTokenOptions): RemoteJWKSet {
  const transport = options.fetch ?? globalThis.fetch
  const endpoint = options.jwksUrl ?? JWKS_URL
  let byEndpoint = resolvers.get(transport)
  if (byEndpoint === undefined) {
    byEndpoint = new Map()
    resolvers.set(transport, byEndpoint)
  }
  let resolver = byEndpoint.get(endpoint)
  if (resolver === undefined) {
    resolver = createRemoteJWKSet(new URL(endpoint), {
      [customFetch]: transport,
      timeoutDuration: 5000,
      cooldownDuration: 30_000,
      cacheMaxAge: 10 * 60_000,
    })
    byEndpoint.set(endpoint, resolver)
  }
  return resolver
}

function invalid(message: string): ChatGptAuthError {
  return new ChatGptAuthError('id_token', 'chatgpt_id_token_invalid', message)
}

/** Verify the signature and transaction claims before using any identity fact. */
export async function validateIdToken(
  token: string,
  expectedAudience: string,
  expectedNonce: string,
  options: IdTokenOptions = {},
): Promise<{ subject: string, email?: string, planType?: string }> {
  let claims: JWTPayload
  try {
    const verified = await jwtVerify(token, resolverFor(options), {
      issuer: ISSUER,
      audience: expectedAudience,
      // The production discovery document advertises RS256 for ID tokens.
      algorithms: ['RS256'],
      requiredClaims: ['sub', 'exp', 'iat', 'nonce'],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    })
    claims = verified.payload
  } catch (error) {
    if (error instanceof errors.JWTExpired) throw invalid('the ID token is already expired')
    if (error instanceof errors.JWTClaimValidationFailed) {
      const claim = ['iss', 'aud', 'sub', 'exp', 'iat', 'nbf', 'nonce'].includes(error.claim)
        ? error.claim : 'required'
      throw invalid(`the ID token failed its ${claim} claim check`)
    }
    throw invalid('the ID token signature could not be verified with OpenAI signing keys')
  }
  if (claims.nonce !== expectedNonce) throw invalid('the ID token carries a different nonce than this sign-in attempt')
  if (typeof claims.iat !== 'number' || claims.iat > Date.now() / 1000 + CLOCK_TOLERANCE_SECONDS) {
    throw invalid('the ID token has an invalid iat claim')
  }
  if (((Array.isArray(claims.aud) && claims.aud.length > 1) || claims.azp !== undefined)
    && claims.azp !== expectedAudience) {
    throw invalid('the ID token is authorized to a different client')
  }
  if (typeof claims.sub !== 'string' || claims.sub.trim().length === 0) {
    throw invalid('the ID token is missing a usable sub claim')
  }
  if (options.subject !== undefined && claims.sub !== options.subject) {
    throw invalid('the ID token belongs to a different account than the selected connection')
  }
  const profile = claims['https://api.openai.com/profile']
  const auth = claims['https://api.openai.com/auth']
  const email = typeof profile === 'object' && profile !== null
    ? (profile as Record<string, unknown>)['email'] : claims.email
  const planType = typeof auth === 'object' && auth !== null
    ? (auth as Record<string, unknown>)['chatgpt_plan_type'] : undefined
  return {
    subject: claims.sub,
    ...typeof email === 'string' && email.length > 0 ? { email } : {},
    ...typeof planType === 'string' && planType.length > 0 ? { planType } : {},
  }
}
