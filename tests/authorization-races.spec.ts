import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatGptAuth } from '../src/auth/manager.ts'
import type { ChatGptCredential } from '../src/auth/credential.ts'
import { refreshCredential, RefreshRefusedError } from '../src/auth/refresh.ts'
import { ChatGptAdapter } from '../src/adapter.ts'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

function deferred<T>(): { promise: Promise<T>, resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

function grant(client: string, overrides: Partial<ChatGptCredential> = {}): ChatGptCredential {
  return {
    accessToken: `fixture-access-${client}`,
    refreshToken: `fixture-refresh-${client}`,
    expiresAt: Date.now() + 3600_000,
    clientId: `oaiapp_${client}`,
    subject: 'one-user-with-two-workspaces',
    scopes: ['openid', 'chatgpt.tokens.use.direct'],
    savedAt: Date.now(),
    ...overrides,
  }
}

async function authWith(transport?: typeof fetch): Promise<ChatGptAuth> {
  const stateDir = await mkdtemp(join(tmpdir(), 'chatgpt-auth-races-'))
  directories.push(stateDir)
  return new ChatGptAuth({
    stateDir,
    agentNameHint: 'Authorization fixture',
    fetch: transport ?? (async () => { throw new Error('unexpected fixture request') }),
    endpoints: {
      tokenUrl: 'https://fixture.invalid/token',
      revocationEndpoint: 'https://fixture.invalid/revoke',
    },
  })
}

describe('authorization boundaries during concurrent actions', () => {
  it('does not send a started turn through a connection selected during request preparation', async () => {
    const auth = await authWith()
    const personal = auth.adopt(grant('personal'))
    const business = auth.adopt(grant('business'))
    auth.activate(personal)
    let requests = 0
    const adapter = new ChatGptAdapter({
      auth,
      fetch: async () => {
        requests += 1
        return new Response(JSON.stringify({ detail: 'unexpected fixture request' }), { status: 403 })
      },
    })
    const stream = adapter.stream('chatgpt', {
      provider: 'chatgpt',
      model: 'fixture-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'private fixture prompt' }] }],
    })

    // prepareImages is asynchronous even for a text-only request. Switching in
    // that gap must not silently bill/send this turn through the new workspace.
    const first = stream.next()
    auth.activate(business)
    await assert.rejects(first, { code: 'chatgpt_connection_changed' })
    assert.equal(requests, 0)
    assert.equal(auth.active()?.clientId, 'oaiapp_business')
  })

  it('does not clear a new authorization when an older revocation for the same key completes', { timeout: 5000 }, async () => {
    const received = deferred<void>()
    const response = deferred<Response>()
    const auth = await authWith(async (_input, init) => {
      assert.equal(new URLSearchParams(String(init?.body)).get('token'), 'fixture-refresh-personal')
      received.resolve()
      return response.promise
    })
    const key = auth.adopt(grant('personal'))
    const previousNamespace = auth.active()?.replayNamespace
    const ending = auth.revoke(key)
    try {
      await received.promise
      const replacementKey = auth.adopt(grant('personal', {
        accessToken: 'new-authorized-access',
        refreshToken: 'new-authorized-refresh',
      }))
      assert.equal(replacementKey, key)
      assert.notEqual(auth.active()?.replayNamespace, previousNamespace)
      response.resolve(new Response('', { status: 200 }))
      assert.equal((await ending).confirmed, true)
      assert.equal(auth.active()?.accessToken, 'new-authorized-access')
      assert.equal(auth.active()?.refreshToken, 'new-authorized-refresh')
      assert.equal(auth.status().accounts.filter(account => account.signedIn).length, 1)
    } finally {
      response.resolve(new Response('', { status: 200 }))
      await ending.catch(() => undefined)
    }
  })

  it('does not reflect a malformed successful refresh response into diagnostics', async () => {
    // Node's JSON SyntaxError includes a prefix of its input unless caught.
    const reflectedSecret = 's3cr3t'
    await assert.rejects(refreshCredential(grant('personal'), {
      fetch: async () => new Response(reflectedSecret, { status: 200 }),
    }), (error: unknown) => {
      assert.ok(error instanceof RefreshRefusedError)
      assert.equal(error.terminal, false)
      assert.doesNotMatch(error.message, new RegExp(reflectedSecret))
      assert.match(error.message, /JSON/i)
      return true
    })
  })

  it('waits for an in-flight refresh and revokes its replacement refresh token', { timeout: 5000 }, async () => {
    const refreshing = deferred<void>()
    const refreshResponse = deferred<Response>()
    const revokedTokens: (string | null)[] = []
    let refreshRequests = 0
    const auth = await authWith(async (input, init) => {
      const params = new URLSearchParams(String(init?.body))
      if (String(input).endsWith('/token')) {
        refreshRequests += 1
        assert.equal(params.get('refresh_token'), 'fixture-refresh-personal')
        refreshing.resolve()
        return refreshResponse.promise
      }
      assert.ok(String(input).endsWith('/revoke'))
      revokedTokens.push(params.get('token'))
      return new Response('', { status: 200 })
    })
    const key = auth.adopt(grant('personal', { expiresAt: Date.now() - 1000 }))
    // Observe a rejection too: ending a session may stop the original caller
    // from using the token, but the rotation still has to be revoked correctly.
    const rotation = auth.usable().catch((error: unknown) => error)
    await refreshing.promise
    const ending = auth.revoke(key)
    try {
      await Promise.resolve()
      await Promise.resolve()
      assert.deepEqual(revokedTokens, [], 'revocation must wait for the replacement')
      refreshResponse.resolve(new Response(JSON.stringify({
        access_token: 'rotated-access',
        refresh_token: 'rotated-refresh',
        expires_in: 3600,
      }), { status: 200 }))
      await rotation
      assert.equal((await ending).confirmed, true)
      assert.equal(refreshRequests, 1)
      assert.deepEqual(revokedTokens, ['rotated-refresh'])
      assert.equal(auth.active(), undefined)
      assert.equal(auth.status().accounts.length, 1, 'keep the registration for reconnecting')
    } finally {
      refreshResponse.resolve(new Response(JSON.stringify({
        access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600,
      }), { status: 200 }))
      await rotation
      await ending.catch(() => undefined)
    }
  })

  it('blocks usable and renew while that authorization is ending, without blocking another connection', { timeout: 5000 }, async () => {
    const received = deferred<void>()
    const response = deferred<Response>()
    let requests = 0
    const auth = await authWith(async (input) => {
      requests += 1
      assert.ok(String(input).endsWith('/revoke'), 'no new refresh while revocation is pending')
      received.resolve()
      return response.promise
    })
    const personal = auth.adopt(grant('personal'))
    const business = auth.adopt(grant('business'))
    auth.activate(personal)
    const ending = auth.revoke(personal)
    try {
      await received.promise
      await assert.rejects(auth.usable(), { code: 'chatgpt_connection_closing' })
      await assert.rejects(auth.renew(), { code: 'chatgpt_connection_closing' })
      assert.equal(requests, 1)
      auth.activate(business)
      assert.equal((await auth.usable()).clientId, 'oaiapp_business')
      assert.equal(requests, 1)
      response.resolve(new Response('', { status: 200 }))
      assert.equal((await ending).confirmed, true)
      assert.equal(auth.active()?.clientId, 'oaiapp_business')
    } finally {
      response.resolve(new Response('', { status: 200 }))
      await ending.catch(() => undefined)
    }
  })
})
