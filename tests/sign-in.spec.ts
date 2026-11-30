import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { beginSignIn } from '../src/auth/sign-in.ts'
import { idTokenClaims, jwt, startTokenServer, type TokenServer } from './helpers.ts'

const AGENT_HOST_ID = 'urn:uuid:6f1c1a1e-2b3d-4c5e-8f90-1234567890ab'
const closers: (() => Promise<void>)[] = []

/**
 * The nonce the attempt under test generated. A real token endpoint echoes the
 * nonce from the ID token it mints; the mock reads it from here, and each test
 * publishes its attempt's value before answering.
 */
const nonce = { value: '' }

afterEach(async () => {
  await Promise.all(closers.splice(0).map(close => close()))
})

/** The query parameters of one authorization URL. */
function paramsOf(url: string): URLSearchParams {
  return new URL(url).searchParams
}

describe('beginSignIn', () => {
  for (const missing of ['id_token', 'sub', 'empty sub']) {
    it(`rejects ${missing} through the full callback and token exchange`, async () => {
      const token = await startTokenServer({
        reply: () => {
          const claims = idTokenClaims({ clientId: 'oaiapp_identity', nonce: nonce.value })
          if (missing === 'sub') delete claims['sub']
          if (missing === 'empty sub') claims['sub'] = '   '
          return { body: {
            access_token: 'test-access', refresh_token: 'test-refresh', expires_in: 3600,
            scope: 'openid chatgpt.tokens.use.direct',
            ...missing === 'id_token' ? {} : { id_token: jwt(claims) },
          } }
        },
      })
      closers.push(token.close)
      const attempt = await beginSignIn({
        agentHostId: AGENT_HOST_ID, agentNameHint: 'Test', jwksUrl: token.jwksUrl, tokenUrl: token.url, preferredPort: 0,
      })
      const params = paramsOf(attempt.authorizationUrl)
      nonce.value = params.get('nonce') ?? ''
      const rejected = assert.rejects(attempt.result, missing === 'id_token' ? /id_token/ : /sub/)
      await attempt.submit(`${attempt.redirectUri}?code=test&state=${params.get('state')}&client_id=oaiapp_identity`)
      await rejected
      assert.equal(token.requests.length, 1)
    })
  }

  it('sends the documented first-registration parameters', async () => {
    const token = await startTokenServer({ body: {} })
    closers.push(token.close)
    const attempt = await beginSignIn({
      agentHostId: AGENT_HOST_ID,
      agentNameHint: 'DeepSeek Harness',
      jwksUrl: token.jwksUrl, tokenUrl: token.url,
      preferredPort: 0,
    })
    const params = paramsOf(attempt.authorizationUrl)

    assert.equal(params.get('client_id'), 'dynamic_agent_client')
    assert.equal(params.get('agent_name_hint'), 'DeepSeek Harness')
    assert.equal(params.get('ext_agent_host_id'), AGENT_HOST_ID)
    assert.equal(params.get('response_type'), 'code')
    assert.equal(params.get('code_challenge_method'), 'S256')
    assert.equal(params.get('resource'), 'https://api.openai.com/v1')
    assert.equal(
      params.get('scope'),
      'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
    )
    // Only the port may vary, and the URI handed out must be the one listening.
    assert.equal(params.get('redirect_uri'), attempt.redirectUri)
    assert.match(attempt.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
    assert.ok((params.get('state') ?? '').length > 10)
    assert.ok((params.get('nonce') ?? '').length > 10)

    attempt.cancel()
    await assert.rejects(attempt.result)
    void token
  })

  it('refuses a callback whose state does not match the attempt', async () => {
    const token = await startTokenServer({ body: {} })
    closers.push(token.close)
    const attempt = await beginSignIn({
      agentHostId: AGENT_HOST_ID,
      agentNameHint: 'DeepSeek Harness',
      jwksUrl: token.jwksUrl, tokenUrl: token.url,
      preferredPort: 0,
    })
    const nonce = paramsOf(attempt.authorizationUrl).get('nonce') ?? ''
    assert.ok(nonce.length > 0)

    // A code delivered with somebody else's state must be refused outright.
    // Attach before the callback travels: the attempt settles as soon as the
    // request is handled, which can be while this test is still awaiting it.
    const refusedResult = assert.rejects(attempt.result, /state/)
    const forged = `${attempt.redirectUri}?code=stolen&state=not-this-attempt&client_id=oaiapp_test123`
    const refused = await fetch(forged)
    assert.equal(refused.status, 200)
    await refusedResult
  })

  it('treats a declined authorization as a refusal, not a crash', async () => {
    const token = await startTokenServer({ body: {} })
    closers.push(token.close)
    const attempt = await beginSignIn({
      agentHostId: AGENT_HOST_ID,
      agentNameHint: 'DeepSeek Harness',
      jwksUrl: token.jwksUrl, tokenUrl: token.url,
      preferredPort: 0,
    })
    const state = paramsOf(attempt.authorizationUrl).get('state') ?? ''
    const refusedResult = assert.rejects(attempt.result, /access_denied/)
    const declined = await fetch(`${attempt.redirectUri}?error=access_denied&state=${state}`)
    assert.equal(declined.status, 400)
    await refusedResult
  })

  it('exchanges the browser callback for a stored-ready credential', async () => {
    const clientId = 'oaiapp_browser123'
    const token = await startTokenServer({
      reply: () => ({
        body: {
          access_token: 'access-token',
          refresh_token: 'refresh-token',
          id_token: jwt(idTokenClaims({
            clientId, nonce: nonce.value, email: 'me@example.com', plan: 'pro',
          })),
          expires_in: 3600,
          scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
        },
      }),
    })
    closers.push(token.close)
    const attempt = await beginSignIn({
      agentHostId: AGENT_HOST_ID,
      agentNameHint: 'DeepSeek Harness',
      jwksUrl: token.jwksUrl, tokenUrl: token.url,
      preferredPort: 0,
    })
    const params = paramsOf(attempt.authorizationUrl)
    const state = params.get('state') ?? ''
    nonce.value = params.get('nonce') ?? ''

    const response = await fetch(`${attempt.redirectUri}?code=auth-code&state=${state}&client_id=${clientId}`)
    assert.equal(response.status, 200)

    const credential = await attempt.result
    assert.equal(credential.accessToken, 'access-token')
    assert.equal(credential.refreshToken, 'refresh-token')
    assert.equal(credential.clientId, clientId)
    assert.equal(credential.email, 'me@example.com')
    assert.equal(credential.planType, 'pro')
    assert.equal(credential.subject, 'subject-1')
    assert.deepEqual(credential.scopes, [
      'openid', 'profile', 'email', 'offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct',
    ])
    assert.ok(credential.expiresAt !== undefined && credential.expiresAt > Date.now())

    const exchange = token.requests.at(-1)
    assert.ok(exchange !== undefined)
    assert.equal(exchange.contentType, 'application/x-www-form-urlencoded')
    assert.equal(exchange.params.get('grant_type'), 'authorization_code')
    assert.equal(exchange.params.get('client_id'), clientId)
    assert.equal(exchange.params.get('code'), 'auth-code')
    assert.equal(exchange.params.get('redirect_uri'), attempt.redirectUri)
    assert.equal(exchange.params.get('resource'), 'https://api.openai.com/v1')
    assert.ok((exchange.params.get('code_verifier') ?? '').length > 10)
  })

  it('accepts a pasted redirect URL instead of the browser callback', async () => {
    const clientId = 'oaiapp_paste123'
    const token = await startTokenServer({
      reply: () => ({
        body: {
          access_token: 'pasted-access',
          refresh_token: 'pasted-refresh',
          id_token: jwt(idTokenClaims({ clientId, nonce: nonce.value, email: 'pasted@example.com' })),
          expires_in: 3600,
          scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
        },
      }),
    })
    closers.push(token.close)
    const attempt = await beginSignIn({
      agentHostId: AGENT_HOST_ID,
      agentNameHint: 'DeepSeek Harness',
      jwksUrl: token.jwksUrl, tokenUrl: token.url,
      preferredPort: 0,
    })
    const params = paramsOf(attempt.authorizationUrl)
    nonce.value = params.get('nonce') ?? ''

    await attempt.submit(`${attempt.redirectUri}?code=pasted-code&state=${params.get('state') ?? ''}&client_id=${clientId}`)

    const credential = await attempt.result
    assert.equal(credential.accessToken, 'pasted-access')
    assert.equal(credential.email, 'pasted@example.com')
  })

  it('keeps the attempt alive when a paste is malformed', async () => {
    const token = await startTokenServer({ body: {} })
    closers.push(token.close)
    const attempt = await beginSignIn({
      agentHostId: AGENT_HOST_ID,
      agentNameHint: 'DeepSeek Harness',
      jwksUrl: token.jwksUrl, tokenUrl: token.url,
      preferredPort: 0,
    })

    await assert.rejects(attempt.submit('http://elsewhere.example/callback?code=x'), /must start with/)
    // The attempt is still usable, so a corrected paste can finish it.
    attempt.cancel()
    await assert.rejects(attempt.result, /cancelled/)
  })

  it('retains identity when the plan-usage scope is not granted', async () => {
    const token = await startTokenServer({
      reply: () => ({
        body: {
          access_token: 'a',
          refresh_token: 'r',
          id_token: jwt(idTokenClaims({ clientId: 'oaiapp_x', nonce: nonce.value })),
          expires_in: 3600,
          scope: 'openid profile email offline_access',
        },
      }),
    })
    closers.push(token.close)
    const attempt = await beginSignIn({
      agentHostId: AGENT_HOST_ID,
      agentNameHint: 'DeepSeek Harness',
      jwksUrl: token.jwksUrl, tokenUrl: token.url,
      preferredPort: 0,
    })
    const params = paramsOf(attempt.authorizationUrl)
    nonce.value = params.get('nonce') ?? ''

    await attempt.submit(`${attempt.redirectUri}?code=c&state=${params.get('state') ?? ''}&client_id=oaiapp_x`)
    const credential = await attempt.result
    assert.equal(credential.subject, 'subject-1')
    assert.equal(credential.scopes.includes('chatgpt.tokens.use.direct'), false)
  })

  it('refuses a first-registration callback that issued no client id', async () => {
    const token = await startTokenServer({ body: {} })
    closers.push(token.close)
    const attempt = await beginSignIn({
      agentHostId: AGENT_HOST_ID,
      agentNameHint: 'DeepSeek Harness',
      jwksUrl: token.jwksUrl, tokenUrl: token.url,
      preferredPort: 0,
    })
    const state = paramsOf(attempt.authorizationUrl).get('state') ?? ''
    const refusedResult = assert.rejects(attempt.result, /no issued client id/)

    const response = await fetch(`${attempt.redirectUri}?code=auth-code&state=${state}`)
    assert.equal(response.status, 200)
    await refusedResult
  })

  it('reuses an existing registration instead of registering again', async () => {
    const token = await startTokenServer({ body: {} })
    closers.push(token.close)
    const attempt = await beginSignIn({
      agentHostId: AGENT_HOST_ID,
      agentNameHint: 'DeepSeek Harness',
      jwksUrl: token.jwksUrl, tokenUrl: token.url,
      preferredPort: 0,
      registration: { clientId: 'oaiapp_returning', loginHint: 'me@example.com' },
    })
    const params = paramsOf(attempt.authorizationUrl)

    assert.equal(params.get('client_id'), 'oaiapp_returning')
    assert.equal(params.get('login_hint'), 'me@example.com')
    // The entry point and its name hint are only for first-time registration.
    assert.equal(params.get('agent_name_hint'), null)
    attempt.cancel()
    await assert.rejects(attempt.result)
  })
})

/** Drive the real loopback/token/JWKS path with a synthetic grant. */
async function exchangeFixture(options: {
  claims?: (claims: Record<string, unknown>) => Record<string, unknown>
  token?: (claims: Record<string, unknown>) => string
  response?: Record<string, unknown>
  registration?: { clientId: string, subject?: string }
  onRegistration?: (clientId: string) => void
} = {}) {
  let attemptNonce = ''
  const clientId = options.registration?.clientId ?? 'oaiapp_fixture'
  const token = await startTokenServer({
    reply: () => {
      const claims = options.claims?.(idTokenClaims({ clientId, nonce: attemptNonce }))
        ?? idTokenClaims({ clientId, nonce: attemptNonce })
      return { body: {
        access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600,
        scope: 'openid offline_access chatgpt.tokens.use.direct',
        id_token: (options.token ?? jwt)(claims),
        ...options.response,
      } }
    },
  })
  closers.push(token.close)
  const attempt = await beginSignIn({
    agentHostId: AGENT_HOST_ID, agentNameHint: 'Test', preferredPort: 0,
    tokenUrl: token.url, jwksUrl: token.jwksUrl,
    ...options.registration === undefined ? {} : { registration: options.registration },
    ...options.onRegistration === undefined ? {} : { onRegistration: options.onRegistration },
  })
  const params = paramsOf(attempt.authorizationUrl)
  attemptNonce = params.get('nonce') ?? ''
  const outcome = attempt.result.then(credential => ({ credential }), (error: unknown) => ({ error }))
  await attempt.submit(`${attempt.redirectUri}?code=fixture&state=${params.get('state')}&client_id=${clientId}`)
  return { outcome: await outcome, server: token }
}

describe('verified identity and granted plan permission', () => {
  for (const plan of ['plus', 'business', 'team', 'future-plan']) {
    it(`accepts a verified ${plan} grant based on direct scope`, async () => {
      const { outcome } = await exchangeFixture({
        claims: claims => ({ ...claims, 'https://api.openai.com/auth': { chatgpt_plan_type: plan } }),
      })
      assert.ok('credential' in outcome)
      assert.equal(outcome.credential.planType, plan)
      assert.equal(outcome.credential.accessToken, 'fixture-access')
    })
  }

  for (const scope of ['openid profile email', undefined, '', null, ['chatgpt.tokens.use.direct']]) {
    it(`retains valid identity without inference tokens for scope ${JSON.stringify(scope)}`, async () => {
      const { outcome } = await exchangeFixture({ response: {
        scope, access_token: undefined, refresh_token: undefined, expires_in: undefined,
      } })
      assert.ok('credential' in outcome)
      assert.equal(outcome.credential.subject, 'subject-1')
      assert.equal(outcome.credential.accessToken, undefined)
      assert.equal(outcome.credential.refreshToken, undefined)
      assert.equal(outcome.credential.expiresAt, undefined)
      assert.equal(outcome.credential.scopes.includes('chatgpt.tokens.use.direct'), false)
    })
  }

  for (const [field, value] of [['access_token', undefined], ['expires_in', undefined], ['expires_in', 0], ['refresh_token', undefined]]) {
    it(`refuses an incomplete plan grant with ${field}=${String(value)}`, async () => {
      const { outcome } = await exchangeFixture({ response: { [String(field)]: value } })
      assert.ok('error' in outcome)
      assert.match(String(outcome.error), new RegExp(String(field)))
    })
  }

  it('does not invent offline refresh permission when only direct scope was granted', async () => {
    const { outcome } = await exchangeFixture({ response: {
      scope: 'openid chatgpt.tokens.use.direct', refresh_token: undefined,
    } })
    assert.ok('credential' in outcome)
    assert.equal(outcome.credential.accessToken, 'fixture-access')
    assert.equal(outcome.credential.refreshToken, undefined)
  })

  for (const [name, modify] of [
    ['issuer', (c: Record<string, unknown>) => ({ ...c, iss: 'https://attacker.example' })],
    ['audience', (c: Record<string, unknown>) => ({ ...c, aud: 'different-client' })],
    ['nonce', (c: Record<string, unknown>) => ({ ...c, nonce: 'different-nonce' })],
    ['expired', (c: Record<string, unknown>) => ({ ...c, exp: Math.floor(Date.now() / 1000) - 30 })],
    ['missing expiration', (c: Record<string, unknown>) => ({ ...c, exp: undefined })],
    ['wrong expiration type', (c: Record<string, unknown>) => ({ ...c, exp: 'tomorrow' })],
    ['missing issued-at', (c: Record<string, unknown>) => ({ ...c, iat: undefined })],
    ['future issued-at', (c: Record<string, unknown>) => ({ ...c, iat: Math.floor(Date.now() / 1000) + 600 })],
    ['wrong authorized party', (c: Record<string, unknown>) => ({ ...c, azp: 'different-client' })],
    ['multiple audiences without authorized party', (c: Record<string, unknown>) => ({ ...c, aud: [c['aud'], 'another-client'] })],
  ] as const) {
    it(`rejects a signed token with ${name}`, async () => {
      const { outcome } = await exchangeFixture({ claims: modify })
      assert.ok('error' in outcome)
      assert.equal((outcome.error as { code?: string }).code, 'chatgpt_id_token_invalid')
      assert.doesNotMatch(String(outcome.error), /attacker\.example|different-client|different-nonce/)
    })
  }

  it('rejects an unsigned ID token', async () => {
    const { outcome } = await exchangeFixture({ token: claims =>
      `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.`,
    })
    assert.ok('error' in outcome)
    assert.match(String(outcome.error), /signature/)
  })

  it('rejects a tampered signature and an unknown signing key', async () => {
    for (const makeToken of [
      (claims: Record<string, unknown>) => {
        const signed = jwt(claims)
        const parts = signed.split('.')
        const signature = Buffer.from(parts[2] ?? '', 'base64url')
        signature[0] = (signature[0] ?? 0) ^ 1
        return `${parts[0]}.${parts[1]}.${signature.toString('base64url')}`
      },
      (claims: Record<string, unknown>) => jwt(claims, 'unknown-key'),
    ]) {
      const { outcome } = await exchangeFixture({ token: makeToken })
      assert.ok('error' in outcome)
      assert.match(String(outcome.error), /signature/)
    }
  })

  it('rejects a different verified subject during a returning sign-in', async () => {
    const { outcome } = await exchangeFixture({
      registration: { clientId: 'oaiapp_returning', subject: 'original-account' },
    })
    assert.ok('error' in outcome)
    assert.match(String(outcome.error), /different account/)
    assert.doesNotMatch(String(outcome.error), /original-account|subject-1/)
  })
})

describe('registration and explicit consent', () => {
  it('refuses a different returning client before exchanging the code', async () => {
    const token = await startTokenServer({ body: {} })
    closers.push(token.close)
    const attempt = await beginSignIn({
      agentHostId: AGENT_HOST_ID, agentNameHint: 'Test', preferredPort: 0,
      tokenUrl: token.url, jwksUrl: token.jwksUrl,
      registration: { clientId: 'oaiapp_personal', subject: 'subject-1' },
    })
    const rejected = assert.rejects(attempt.result, /different client id/)
    await attempt.submit(`${attempt.redirectUri}?code=c&state=${paramsOf(attempt.authorizationUrl).get('state')}&client_id=oaiapp_business`)
    await rejected
    assert.equal(token.requests.length, 0)
  })

  it('refuses the dynamic entry point as an issued callback client', async () => {
    const token = await startTokenServer({ body: {} })
    closers.push(token.close)
    const attempt = await beginSignIn({
      agentHostId: AGENT_HOST_ID, agentNameHint: 'Test', preferredPort: 0,
      tokenUrl: token.url, jwksUrl: token.jwksUrl,
    })
    const rejected = assert.rejects(attempt.result, /issued client id/)
    await attempt.submit(`${attempt.redirectUri}?code=c&state=${paramsOf(attempt.authorizationUrl).get('state')}&client_id=dynamic_agent_client`)
    await rejected
    assert.equal(token.requests.length, 0)
  })

  it('requests explicit consent only when the user asks to enable plan usage', async () => {
    for (const promptConsent of [false, true]) {
      const attempt = await beginSignIn({
        agentHostId: AGENT_HOST_ID, agentNameHint: 'Test', preferredPort: 0,
        registration: { clientId: 'oaiapp_saved', subject: 'subject-1' }, promptConsent,
      })
      const params = paramsOf(attempt.authorizationUrl)
      assert.equal(params.get('client_id'), 'oaiapp_saved')
      assert.equal(params.get('prompt'), promptConsent ? 'consent' : null)
      assert.equal(params.get('force_reconsent'), null)
      assert.equal(params.get('id_token_hint'), null)
      assert.match(params.get('scope') ?? '', /chatgpt\.tokens\.use\.direct/)
      attempt.cancel()
      await assert.rejects(attempt.result)
    }
  })

  it('requires state on every pasted URL without consuming an invalid paste', async () => {
    const token = await startTokenServer({ body: {} })
    closers.push(token.close)
    const attempt = await beginSignIn({
      agentHostId: AGENT_HOST_ID, agentNameHint: 'Test', preferredPort: 0,
      tokenUrl: token.url, jwksUrl: token.jwksUrl,
    })
    await assert.rejects(attempt.submit(`${attempt.redirectUri}?code=c&client_id=oaiapp_x`), /state/)
    await assert.rejects(attempt.submit(`${attempt.redirectUri}?error=access_denied`), /state/)
    await assert.rejects(attempt.submit('bare-first-registration-code'), /full redirect URL/)
    assert.equal(token.requests.length, 0)
    attempt.cancel()
    await assert.rejects(attempt.result, /cancelled/)
  })

  it('allows a returning callback to omit client_id and caches signing keys across attempts', async () => {
    let attemptNonce = ''
    const registrations: string[] = []
    const token = await startTokenServer({ reply: () => ({ body: {
      id_token: jwt(idTokenClaims({ clientId: 'oaiapp_saved', nonce: attemptNonce })), scope: 'openid',
    } }) })
    closers.push(token.close)
    for (const bareCode of [false, true]) {
      const attempt = await beginSignIn({
        agentHostId: AGENT_HOST_ID, agentNameHint: 'Test', preferredPort: 0,
        tokenUrl: token.url, jwksUrl: token.jwksUrl,
        registration: { clientId: 'oaiapp_saved', subject: 'subject-1' },
        onRegistration: clientId => { registrations.push(clientId) },
      })
      const params = paramsOf(attempt.authorizationUrl)
      attemptNonce = params.get('nonce') ?? ''
      await attempt.submit(bareCode ? 'manually-pasted-code' : `${attempt.redirectUri}?code=c&state=${params.get('state')}`)
      assert.equal((await attempt.result).clientId, 'oaiapp_saved')
    }
    assert.equal(token.requests.length, 2)
    assert.equal(token.jwksRequests, 1)
    assert.deepEqual(registrations, [])
  })
})

describe('safe sign-in failures', () => {
  it('preserves endpoint status, known code and request ID without exposing its raw body', async () => {
    const attempt = await beginSignIn({
      agentHostId: AGENT_HOST_ID, agentNameHint: 'Test', preferredPort: 0,
      fetch: async () => new Response(JSON.stringify({ error: {
        code: 'subscription_sharing_user_not_eligible', message: 'private-token and private-email@example.com',
      } }), { status: 403, headers: { 'x-request-id': 'req_test_19' } }),
    })
    const rejection = assert.rejects(attempt.result, (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal((error as { status?: number }).status, 403)
      assert.equal((error as { code?: string }).code, 'subscription_sharing_user_not_eligible')
      assert.equal((error as { requestId?: string }).requestId, 'req_test_19')
      assert.match(error.message, /token_exchange.*HTTP 403.*req_test_19/)
      assert.doesNotMatch(error.message, /private-token|private-email/)
      return true
    })
    await attempt.submit(`${attempt.redirectUri}?code=c&state=${paramsOf(attempt.authorizationUrl).get('state')}&client_id=oaiapp_x`)
    await rejection
  })

  it('does not echo an arbitrary callback error into the browser or card', async () => {
    const attempt = await beginSignIn({ agentHostId: AGENT_HOST_ID, agentNameHint: 'Test', preferredPort: 0 })
    const rejection = assert.rejects(attempt.result, /authorization_declined/)
    const state = paramsOf(attempt.authorizationUrl).get('state') ?? ''
    const response = await fetch(`${attempt.redirectUri}?state=${state}&error=${encodeURIComponent('<script>private-token</script>')}`)
    assert.equal(response.status, 400)
    assert.doesNotMatch(await response.text(), /private-token|<script>/)
    await rejection
  })

  it('validates state before reporting a browser OAuth error', async () => {
    const attempt = await beginSignIn({ agentHostId: AGENT_HOST_ID, agentNameHint: 'Test', preferredPort: 0 })
    const rejection = assert.rejects(attempt.result, /state/)
    await fetch(`${attempt.redirectUri}?state=wrong-state&error=access_denied`)
    await rejection
  })

  it('cancels an in-flight token exchange without adopting its eventual result', async () => {
    let started!: () => void
    const exchanging = new Promise<void>(resolve => { started = resolve })
    const registrations: string[] = []
    const attempt = await beginSignIn({
      agentHostId: AGENT_HOST_ID, agentNameHint: 'Test', preferredPort: 0,
      onRegistration: clientId => { registrations.push(clientId) },
      fetch: async (_url, init) => {
        started()
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => { reject(new Error('private-token')) }, { once: true })
        })
      },
    })
    const rejection = assert.rejects(attempt.result, /cancelled/)
    const submission = attempt.submit(`${attempt.redirectUri}?code=c&state=${paramsOf(attempt.authorizationUrl).get('state')}&client_id=oaiapp_x`)
    await exchanging
    assert.deepEqual(registrations, ['oaiapp_x'])
    attempt.cancel()
    await rejection
    await submission
    assert.deepEqual(registrations, ['oaiapp_x'])
  })
})

describe('retaining an issued client before code exchange', () => {
  it('notifies once for a new registration without supplying identity or tokens', async () => {
    const registrations: string[] = []
    const { outcome } = await exchangeFixture({ onRegistration: clientId => { registrations.push(clientId) } })
    assert.ok('credential' in outcome)
    assert.deepEqual(registrations, ['oaiapp_fixture'])
  })

  for (const [status, code] of [[400, 'invalid_grant'], [503, 'temporarily_unavailable']] as const) {
    it(`retains the issued client when code exchange fails with ${code}`, async () => {
      const registrations: string[] = []
      const attempt = await beginSignIn({
        agentHostId: AGENT_HOST_ID, agentNameHint: 'Test', preferredPort: 0,
        onRegistration: clientId => { registrations.push(clientId) },
        fetch: async () => {
          assert.deepEqual(registrations, ['oaiapp_new'])
          return new Response(JSON.stringify({ error: code }), { status })
        },
      })
      const rejected = assert.rejects(attempt.result, { code })
      const callback = `${attempt.redirectUri}?code=c&state=${paramsOf(attempt.authorizationUrl).get('state')}&client_id=oaiapp_new`
      await attempt.submit(callback)
      await rejected
      await assert.rejects(attempt.submit(callback), /already finished/)
      assert.deepEqual(registrations, ['oaiapp_new'])
    })
  }

  it('does not retain a client from an invalid or declined callback', async () => {
    for (const query of [
      { state: 'wrong', code: 'c', client_id: 'oaiapp_new' },
      { code: 'c' },
      { code: 'c', client_id: 'dynamic_agent_client' },
      { client_id: 'oaiapp_new' },
      { error: 'access_denied', client_id: 'oaiapp_new' },
    ]) {
      const registrations: string[] = []
      let exchanges = 0
      const attempt = await beginSignIn({
        agentHostId: AGENT_HOST_ID, agentNameHint: 'Test', preferredPort: 0,
        onRegistration: clientId => { registrations.push(clientId) },
        fetch: async () => { exchanges += 1; throw new Error('unexpected exchange') },
      })
      const rejected = assert.rejects(attempt.result)
      const params = new URLSearchParams({ state: paramsOf(attempt.authorizationUrl).get('state') ?? '', ...query })
      await fetch(`${attempt.redirectUri}?${params.toString()}`)
      await rejected
      assert.deepEqual(registrations, [])
      assert.equal(exchanges, 0)
    }
  })

  it('does not retain a client when cancelled before the callback', async () => {
    const registrations: string[] = []
    const attempt = await beginSignIn({
      agentHostId: AGENT_HOST_ID, agentNameHint: 'Test', preferredPort: 0,
      onRegistration: clientId => { registrations.push(clientId) },
    })
    const rejected = assert.rejects(attempt.result, /cancelled/)
    attempt.cancel()
    await rejected
    await assert.rejects(attempt.submit(`${attempt.redirectUri}?code=c&state=${paramsOf(attempt.authorizationUrl).get('state')}&client_id=oaiapp_new`), /already finished/)
    assert.deepEqual(registrations, [])
  })
})
