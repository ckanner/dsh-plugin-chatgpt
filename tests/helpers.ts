/**
 * Test doubles: a token endpoint, locally signed ID tokens, and public keys.
 * The signing key exists only in this test process; no real account is used.
 */

import { createServer, type Server } from 'node:http'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'

/** Narrow an expected fixture element with a real runtime assertion. */
export function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined, 'expected a fixture value')
  return value
}

/** One request the token endpoint received. */
export interface RecordedRequest {
  path: string
  contentType: string
  params: URLSearchParams
}

/** A live token endpoint and the requests it saw. */
export interface TokenServer {
  url: string
  jwksUrl: string
  readonly jwksRequests: number
  requests: RecordedRequest[]
  close(): Promise<void>
}

const signingKey = generateKeyPairSync('rsa', { modulusLength: 2048 })

/** Public keys used only by local fixture endpoints. */
export const TEST_JWKS = {
  keys: [{ ...signingKey.publicKey.export({ format: 'jwk' }), alg: 'RS256', use: 'sig', kid: 'test-rsa' }],
}

/** Build an RS256 JWT whose payload carries `claims`. */
export function jwt(claims: Record<string, unknown>, kid = 'test-rsa'): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
  const signed = `${encode({ alg: 'RS256', typ: 'JWT', kid })}.${encode(claims)}`
  return `${signed}.${sign('RSA-SHA256', Buffer.from(signed), signingKey.privateKey).toString('base64url')}`
}

/** ID-token claims addressing one issued client id and nonce. */
export function idTokenClaims(options: {
  clientId: string
  nonce: string
  subject?: string
  email?: string
  plan?: string
  expiresInSeconds?: number
  issuer?: string
}): Record<string, unknown> {
  return {
    iss: options.issuer ?? 'https://auth.openai.com',
    aud: options.clientId,
    sub: options.subject ?? 'subject-1',
    nonce: options.nonce,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + (options.expiresInSeconds ?? 3600),
    'https://api.openai.com/profile': { email: options.email ?? 'someone@example.com' },
    'https://api.openai.com/auth': { chatgpt_plan_type: options.plan ?? 'plus' },
  }
}

/** A token response the mock endpoint returns. */
export interface TokenReply {
  status?: number
  body?: unknown
  /** Read the request and answer dynamically (nonce must match the attempt). */
  reply?: (params: URLSearchParams) => { status?: number, body: unknown }
}

/**
 * Start a token endpoint answering every request with `reply`.
 *
 * @param reply - the response, or a function of the received form fields.
 * @returns the endpoint, its recorded requests, and a closer.
 */
export async function startTokenServer(reply: TokenReply): Promise<TokenServer> {
  const requests: RecordedRequest[] = []
  let jwksRequests = 0
  const server: Server = createServer((request, response) => {
    if (request.url === '/jwks') {
      jwksRequests += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(TEST_JWKS))
      return
    }
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { body += chunk })
    request.on('end', () => {
      const params = new URLSearchParams(body)
      requests.push({
        path: request.url ?? '/',
        contentType: String(request.headers['content-type'] ?? ''),
        params,
      })
      const answer = reply.reply?.(params) ?? { status: reply.status, body: reply.body }
      response.writeHead(answer.status ?? 200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(answer.body))
    })
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('token server bound no port')
  return {
    url: `http://127.0.0.1:${address.port}/token`,
    jwksUrl: `http://127.0.0.1:${address.port}/jwks`,
    get jwksRequests() { return jwksRequests },
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => { error === undefined ? resolve() : reject(error) })
      server.closeAllConnections()
    }),
  }
}

/** Resolve once `check` passes, or reject after `timeoutMs`. */
export async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
