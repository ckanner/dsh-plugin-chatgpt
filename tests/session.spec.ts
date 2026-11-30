import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatGptSession } from '../src/session.ts'
import { ChatGptAuth } from '../src/auth/manager.ts'
import type { ChatGptCredential } from '../src/auth/credential.ts'
import type { SignInAttempt } from '../src/auth/sign-in.ts'
import { emptyDocument, writeDocument } from '../src/auth/store.ts'
import type { ChatGptAdapter } from '../src/adapter.ts'
import { idTokenClaims, jwt, startTokenServer, waitFor, type TokenServer } from './helpers.ts'

const dirs: string[] = []
const tokenServers: (() => Promise<void>)[] = []

afterEach(async () => {
  await Promise.all(tokenServers.splice(0).map(close => close()))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** A session over a fresh state directory, with a token endpoint and a spy adapter. */
async function sessionWith(token: TokenServer, revocationEndpoint?: string): Promise<{
  session: ChatGptSession
  auth: ChatGptAuth
  forgotten: () => number
  announced: () => number
}> {
  const dir = await mkdtemp(join(tmpdir(), 'chatgpt-session-'))
  dirs.push(dir)
  let forgotten = 0
  let announcements = 0
  const adapter = {
    forgetListing: () => { forgotten += 1 },
    listModels: () => Promise.resolve([{ id: 'gpt-6-sol', name: 'GPT-6 Sol' }]),
  } as unknown as ChatGptAdapter
  const auth = new ChatGptAuth({
    stateDir: dir,
    agentNameHint: 'DeepSeek Harness',
    endpoints: {
      tokenUrl: token.url,
      jwksUrl: token.jwksUrl,
      preferredPort: 0,
      ...revocationEndpoint === undefined ? {} : { revocationEndpoint },
    },
  })
  return {
    auth,
    session: new ChatGptSession(auth, adapter, { onRosterChanged: () => { announcements += 1 } }),
    forgotten: () => forgotten,
    announced: () => announcements,
  }
}

/** A token endpoint answering a valid plan-scoped grant for the attempt's nonce. */
async function grantedTokenServer(nonce: { value: string }): Promise<TokenServer> {
  const server = await startTokenServer({
    reply: () => ({
      body: {
        access_token: 'access',
        refresh_token: 'refresh',
        id_token: jwt(idTokenClaims({ clientId: 'oaiapp_x', nonce: nonce.value, email: 'me@example.com', plan: 'plus' })),
        expires_in: 3600,
        scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
      },
    }),
  })
  tokenServers.push(server.close)
  return server
}

describe('ChatGptSession', () => {
  it('reports nobody signed in before an attempt', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { session } = await sessionWith(token)

    const status = await session.status()

    assert.equal(status.signedIn, false)
    assert.equal(status.pending, undefined)
    assert.deepEqual(status.accounts, [])
  })

  it('opens an attempt and reports where to send the browser', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { session } = await sessionWith(token)

    const status = await session.begin()

    assert.ok(status.pending !== undefined)
    assert.match(status.pending.url, /^https:\/\/auth\.openai\.com\/api\/accounts\/authorize\?/)
    assert.match(status.pending.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
    await session.cancel()
  })

  it('cancels the previous attempt when a second one starts', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { session } = await sessionWith(token)

    await session.begin()
    const first = (await session.status()).pending
    const second = await session.begin()

    // Two live listeners would race for one callback, and the loser would report
    // a state mismatch the human could not act on.
    assert.notEqual(second.pending?.url, first?.url)
    await session.cancel()
  })

  it('keeps the attempt open when a pasted value does not parse', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { session } = await sessionWith(token)
    await session.begin()

    const status = await session.submit('http://elsewhere.example/callback?code=x')

    assert.match(status.error ?? '', /must start with/)
    // Still open, so a corrected paste can finish it.
    assert.ok(status.pending !== undefined)
    await session.cancel()
  })

  it('announces the new roster once a sign-in completes', async (t) => {
    // A model selector caches the Host catalog and reloads it only on this
    // announcement. Without it the models are served and never shown.
    const nonce = { value: '' }
    const token = await grantedTokenServer(nonce)
    const { session, announced } = await sessionWith(token)
    t.after(() => session.cancel())

    const opened = await session.begin()
    const url = new URL(opened.pending?.url ?? '')
    nonce.value = url.searchParams.get('nonce') ?? ''
    const state = url.searchParams.get('state') ?? ''
    await fetch(`${opened.pending?.redirectUri ?? ''}?code=auth-code&state=${state}&client_id=oaiapp_x`)
    // The browser response precedes token exchange and credential adoption.
    // Await the observable roster event within the shared fixture deadline.
    await waitFor(() => announced() > 0)

    assert.equal((await session.status()).signedIn, true)
    assert.equal(announced(), 1)
  })

  it('announces the emptied roster when an account signs out', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { session, announced } = await sessionWith(token, 'http://127.0.0.1:9/revoke')

    // No argument is what the card sends for "whichever account is active", so the
    // outcome is part of the contract and not just the announcement: the account
    // has to be gone afterwards.
    const outcome = await session.signOut()

    assert.equal(announced(), 1)
    assert.equal(outcome.status.signedIn, false)
    assert.deepEqual(outcome.status.accounts, [])
  })

  it('reports how many models the account can serve', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { session } = await sessionWith(token)

    assert.deepEqual((await session.status()).roster, { count: 1 })
  })

  it('reports a listing failure as a fact, not as an empty account', async () => {
    // A count the Host cannot read is still something the human needs to see; the
    // card is about the account, so this must not throw the whole state away.
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const dir = await mkdtemp(join(tmpdir(), 'chatgpt-session-'))
    dirs.push(dir)
    const adapter = {
      forgetListing: () => {},
      listModels: () => Promise.reject(new Error('the listing was refused')),
    } as unknown as ChatGptAdapter
    const auth = new ChatGptAuth({ stateDir: dir, agentNameHint: 'DeepSeek Harness' })
    const session = new ChatGptSession(auth, adapter)

    const status = await session.status()

    assert.equal(status.roster?.count, 0)
    assert.match(status.roster?.error ?? '', /the listing was refused/)
    assert.equal(status.error, undefined, 'the account state still renders')
  })

  it('treats a refused refresh as needing a new sign-in, not as still signed in', async () => {
    // A stored grant whose refresh token was refused is not usable plan access:
    // the card must offer the sign-in action, not a green tag over a dead grant.
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const dir = await mkdtemp(join(tmpdir(), 'chatgpt-session-'))
    dirs.push(dir)
    writeDocument(join(dir, 'chatgpt-auth.json'), {
      ...emptyDocument('urn:uuid:x'),
      accounts: {
        'subject-1': {
          accessToken: 'access',
          refreshToken: 'refresh',
          expiresAt: Date.now() - 1000,
          clientId: 'oaiapp_issued',
          scopes: ['chatgpt.tokens.use.direct'],
          subject: 'subject-1',
          savedAt: Date.now(),
        },
      },
      active: 'subject-1',
    })
    const adapter = {
      forgetListing: () => {},
      listModels: () => Promise.reject(Object.assign(
        new Error('the ChatGPT grant was refused and needs a new sign-in: invalid_grant'),
        { code: 'chatgpt_not_signed_in' },
      )),
    } as unknown as ChatGptAdapter
    const auth = new ChatGptAuth({ stateDir: dir, agentNameHint: 'DeepSeek Harness' })
    const status = await new ChatGptSession(auth, adapter).status()

    assert.equal(status.signedIn, false)
    assert.equal(status.needsSignIn, true)
    assert.match(status.roster?.error ?? '', /needs a new sign-in/)
  })

  it('refuses to submit when no attempt is open', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { session } = await sessionWith(token)

    const status = await session.submit('anything')

    assert.match(status.error ?? '', /no sign-in attempt is open/)
  })

  it('adopts the grant a completed sign-in produces and drops the old roster', async () => {
    const nonce = { value: '' }
    const token = await grantedTokenServer(nonce)
    const { session, forgotten } = await sessionWith(token)

    const opened = await session.begin()
    const url = new URL(opened.pending?.url ?? '')
    nonce.value = url.searchParams.get('nonce') ?? ''
    const state = url.searchParams.get('state') ?? ''
    const redirect = opened.pending?.redirectUri ?? ''

    // The browser's path: the callback lands on the host's listener.
    const response = await fetch(`${redirect}?code=auth-code&state=${state}&client_id=oaiapp_x`)
    assert.equal(response.status, 200)

    // Give the completing promise a turn to adopt.
    await new Promise(resolve => setTimeout(resolve, 50))
    const status = await session.status()

    assert.equal(status.signedIn, true)
    assert.equal(status.email, 'me@example.com')
    assert.equal(status.plan, 'plus')
    assert.equal(status.pending, undefined)
    assert.equal(forgotten(), 1)
  })

  it('finishes from a pasted redirect URL', async () => {
    const nonce = { value: '' }
    const token = await grantedTokenServer(nonce)
    const { session } = await sessionWith(token)

    const opened = await session.begin()
    const url = new URL(opened.pending?.url ?? '')
    nonce.value = url.searchParams.get('nonce') ?? ''
    const state = url.searchParams.get('state') ?? ''

    const status = await session.submit(
      `${opened.pending?.redirectUri ?? ''}?code=auth-code&state=${state}&client_id=oaiapp_x`,
    )

    assert.equal(status.signedIn, true)
    assert.equal(status.pending, undefined)
  })

  it('reports a declined authorization as the error for this attempt', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { session } = await sessionWith(token)

    const opened = await session.begin()
    const url = new URL(opened.pending?.url ?? '')
    const state = url.searchParams.get('state') ?? ''
    await fetch(`${opened.pending?.redirectUri ?? ''}?error=access_denied&state=${state}`)
    await new Promise(resolve => setTimeout(resolve, 50))

    const status = await session.status()

    assert.equal(status.signedIn, false)
    assert.match(status.error ?? '', /access_denied/)
    assert.equal(status.pending, undefined)
  })

  it('reports that signing out here is not the same as ending the grant', async () => {
    // A local sign-out while the server still holds a live grant is a different
    // outcome, and the card says which one happened rather than implying both.
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const dir = await mkdtemp(join(tmpdir(), 'chatgpt-session-'))
    dirs.push(dir)
    writeDocument(join(dir, 'chatgpt-auth.json'), {
      ...emptyDocument('urn:uuid:x'),
      accounts: {
        'subject-1': {
          accessToken: 'access',
          refreshToken: 'refresh',
          expiresAt: Date.now() + 3600_000,
          clientId: 'oaiapp_issued',
          scopes: ['chatgpt.tokens.use.direct'],
          subject: 'subject-1',
          email: 'me@example.com',
          savedAt: Date.now(),
        },
      },
      active: 'subject-1',
    })
    const adapter = {
      forgetListing: () => {},
      listModels: () => Promise.resolve([]),
    } as unknown as ChatGptAdapter
    const auth = new ChatGptAuth({
      stateDir: dir,
      agentNameHint: 'DeepSeek Harness',
      endpoints: { tokenUrl: token.url, preferredPort: 0, revocationEndpoint: 'http://127.0.0.1:9/revoke' },
    })
    const session = new ChatGptSession(auth, adapter)

    assert.equal((await session.status()).signedIn, true)
    const outcome = await session.signOut()

    assert.equal(outcome.revocationConfirmed, false)
    assert.equal(outcome.status.signedIn, false)
    assert.ok((outcome.revocationError ?? '').length > 0)
  })

  it('treats signing out with nothing stored as already revoked', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { session } = await sessionWith(token, 'http://127.0.0.1:9/revoke')

    const outcome = await session.signOut()

    // Nothing to revoke is not a failed revocation.
    assert.equal(outcome.revocationConfirmed, true)
    assert.equal(outcome.status.signedIn, false)
  })

  it('clears the pending attempt on cancel', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { session } = await sessionWith(token)
    await session.begin()

    const status = await session.cancel()

    assert.equal(status.pending, undefined)
  })
})

/** One stored connection; tokens are local test values, never live credentials. */
function credential(overrides: Partial<ChatGptCredential> = {}): ChatGptCredential {
  return {
    clientId: 'oaiapp_personal',
    subject: 'one-user',
    email: 'same@example.com',
    planType: 'plus',
    scopes: ['openid', 'chatgpt.tokens.use.direct'],
    accessToken: 'fixture-access',
    refreshToken: 'fixture-refresh',
    expiresAt: Date.now() + 3600_000,
    savedAt: Date.now(),
    ...overrides,
  }
}

/** A deliberately controllable exchange for testing late results after cancellation. */
function deferredAttempt(label: string) {
  let resolveResult!: (value: ChatGptCredential) => void
  let rejectResult!: (error: Error) => void
  let cancelled = false
  const attempt: SignInAttempt = {
    authorizationUrl: `https://auth.example.test/${label}`,
    redirectUri: 'http://127.0.0.1:1455/auth/callback',
    result: new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject }),
    submit: async () => {},
    // An exchange already running may still finish after its listener closes.
    cancel: () => { cancelled = true },
  }
  return { attempt, resolveResult, rejectResult, cancelled: () => cancelled }
}

describe('workspace and plan authorization actions', () => {
  it('opens another workspace without dropping the working connection on cancel or failure', async () => {
    const token = await startTokenServer({ status: 403, body: { error: 'access_denied' } })
    tokenServers.push(token.close)
    const { session, auth, forgotten } = await sessionWith(token)
    const key = auth.adopt(credential())

    const added = await session.addWorkspace()
    assert.equal(new URL(added.pending?.url ?? '').searchParams.get('client_id'), 'dynamic_agent_client')
    assert.equal(added.accounts.find(account => account.active)?.subject, key)
    const cancelled = await session.cancel()
    assert.equal(cancelled.pending, undefined)
    assert.equal(cancelled.error, undefined)
    assert.equal(auth.active()?.clientId, 'oaiapp_personal')

    const retry = await session.addWorkspace()
    const params = new URL(retry.pending?.url ?? '').searchParams
    const refused = await session.submit(`${retry.pending?.redirectUri ?? ''}?code=fixture-code&state=${params.get('state') ?? ''}&client_id=oaiapp_business`)
    assert.match(refused.error ?? '', /403/)
    assert.equal(refused.signedIn, true)
    assert.equal(auth.active()?.clientId, 'oaiapp_personal')
    assert.equal(forgotten(), 0)
  })

  it('explicitly requests consent for the active identity-only registration', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { session, auth } = await sessionWith(token)
    auth.adopt(credential({ clientId: 'oaiapp_business', planType: 'business', scopes: ['openid'] }))

    const opened = await session.enablePlan()
    const params = new URL(opened.pending?.url ?? '').searchParams
    assert.equal(params.get('client_id'), 'oaiapp_business')
    assert.equal(params.get('prompt'), 'consent')
    assert.ok(params.get('scope')?.split(' ').includes('chatgpt.tokens.use.direct'))
    assert.equal(opened.planUsageDenied, true)
    await session.cancel()

    const ordinary = await session.begin()
    assert.equal(new URL(ordinary.pending?.url ?? '').searchParams.get('prompt'), null)
    await session.cancel()
  })

  it('switches a stored connection and reconnects a retained one through its own registration', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { session, auth, forgotten, announced } = await sessionWith(token)
    const personal = auth.adopt(credential())
    const business = auth.adopt(credential({ clientId: 'oaiapp_business', planType: 'business' }))

    const switched = await session.activate(personal)
    assert.equal(switched.accounts.find(account => account.active)?.subject, personal)
    assert.equal(forgotten(), 1)
    assert.equal(announced(), 1)

    auth.signOut(business)
    const retained = await session.status()
    assert.equal(retained.accounts.find(account => account.subject === business)?.signedIn, false)
    const reconnecting = await session.reconnect(business)
    const params = new URL(reconnecting.pending?.url ?? '').searchParams
    assert.equal(params.get('client_id'), 'oaiapp_business')
    assert.equal(params.get('prompt'), null)
    assert.equal(auth.active()?.clientId, 'oaiapp_personal')
    await session.cancel()
  })

  it('reports permissions after model listing refreshes them', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { auth } = await sessionWith(token)
    auth.adopt(credential({ planType: 'business' }))
    let refreshed = false
    const adapter = {
      forgetListing: () => {},
      listModels: async () => {
        if (!refreshed) auth.adopt(credential({ planType: 'business', scopes: ['openid'] }))
        refreshed = true
        return []
      },
    } as unknown as ChatGptAdapter

    const status = await new ChatGptSession(auth, adapter).status()
    assert.equal(status.signedIn, false)
    assert.equal(status.planUsageDenied, true)
    assert.equal(status.needsSignIn, undefined)
  })

  it('keeps a Business policy refusal in the roster without turning it into a login failure', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { auth } = await sessionWith(token)
    auth.adopt(credential({ planType: 'business' }))
    const refusal = Object.assign(new Error('models: HTTP 403; subscription_sharing_user_not_eligible; request ID req_fixture'), {
      code: 'subscription_sharing_user_not_eligible', status: 403, requestId: 'req_fixture',
    })
    const adapter = {
      forgetListing: () => {},
      listModels: async () => { throw refusal },
    } as unknown as ChatGptAdapter

    const status = await new ChatGptSession(auth, adapter).status()
    assert.equal(status.signedIn, true)
    assert.equal(status.needsSignIn, undefined)
    assert.equal(status.error, undefined)
    assert.equal(status.roster?.error, refusal.message)
    assert.equal(auth.active()?.clientId, 'oaiapp_personal')
  })

  it('does not attach an old connection failure to the connection selected while listing', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { auth } = await sessionWith(token)
    const personal = auth.adopt(credential())
    const business = auth.adopt(credential({ clientId: 'oaiapp_business', planType: 'business' }))
    auth.activate(personal)
    let rejectOld!: (error: Error) => void
    let requests = 0
    const adapter = {
      forgetListing: () => {},
      listModels: async () => {
        requests += 1
        if (requests === 1) return new Promise<[]>( (_resolve, reject) => { rejectOld = reject })
        return [{ id: 'business-model' }]
      },
    } as unknown as ChatGptAdapter
    const session = new ChatGptSession(auth, adapter)

    const oldStatus = session.status()
    await session.activate(business)
    rejectOld(Object.assign(new Error('old connection was refused'), { code: 'chatgpt_not_signed_in' }))
    const status = await oldStatus
    assert.equal(status.accounts.find(account => account.active)?.subject, business)
    assert.equal(status.signedIn, true)
    assert.equal(status.needsSignIn, undefined)
    assert.deepEqual(status.roster, { count: 1 })
  })

  it('does not adopt an exchange that finishes after cancel or account switching', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { session, auth } = await sessionWith(token)
    const personal = auth.adopt(credential())
    const business = auth.adopt(credential({ clientId: 'oaiapp_business', planType: 'business' }))
    const cancelled = deferredAttempt('cancelled')
    const switched = deferredAttempt('switched')
    const queue = [cancelled, switched]
    auth.begin = async () => {
      const next = queue.shift()
      assert.ok(next)
      return next.attempt
    }

    await session.begin()
    await session.cancel()
    cancelled.resolveResult(credential({ clientId: 'oaiapp_cancelled' }))
    await Promise.resolve()
    assert.equal(auth.active()?.clientId, 'oaiapp_business')

    await session.begin()
    await session.activate(personal)
    switched.resolveResult(credential({ clientId: 'oaiapp_late' }))
    await Promise.resolve()
    assert.equal(auth.active()?.clientId, 'oaiapp_personal')
    assert.equal((await session.status()).accounts.length, 2)
    assert.notEqual(personal, business)
  })

  it('ignores an older failure after a newer attempt starts', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { session, auth } = await sessionWith(token)
    const old = deferredAttempt('old')
    const next = deferredAttempt('next')
    const queue = [old, next]
    auth.begin = async () => {
      const attempt = queue.shift()
      assert.ok(attempt)
      return attempt.attempt
    }

    await session.begin()
    await session.begin()
    old.rejectResult(new Error('an obsolete failure'))
    await Promise.resolve()
    const status = await session.status()
    assert.equal(status.pending?.url, next.attempt.authorizationUrl)
    assert.equal(status.error, undefined)
    await session.cancel()
    next.rejectResult(new Error('cancelled fixture'))
  })

  it('closes an attempt whose listener finishes opening after cancellation', async () => {
    const token = await startTokenServer({ body: {} })
    tokenServers.push(token.close)
    const { session, auth } = await sessionWith(token)
    const late = deferredAttempt('opening')
    let open!: (attempt: SignInAttempt) => void
    auth.begin = () => new Promise(resolve => { open = resolve })

    const starting = session.begin()
    await session.cancel()
    open(late.attempt)
    const status = await starting
    assert.equal(status.pending, undefined)
    assert.equal(late.cancelled(), true)
    late.rejectResult(new Error('cancelled fixture'))
  })
})
