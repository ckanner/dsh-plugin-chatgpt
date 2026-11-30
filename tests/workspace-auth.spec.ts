import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ChatGptAuth } from '../src/auth/manager.ts'
import { ChatGptAdapter } from '../src/adapter.ts'
import { ApiError } from '../src/api/client.ts'
import type { ChatGptCredential } from '../src/auth/credential.ts'
import { readDocument, writeDocument, emptyDocument } from '../src/auth/store.ts'
import { startTokenServer } from './helpers.ts'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})
async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'chatgpt-workspace-'))
  directories.push(path)
  return path
}
function grant(overrides: Partial<ChatGptCredential> = {}): ChatGptCredential {
  return {
    subject: 'same-person', clientId: 'oaiapp_personal', email: 'person@example.test',
    accessToken: 'personal-token', refreshToken: 'personal-refresh', expiresAt: Date.now() + 3600_000,
    scopes: ['openid', 'chatgpt.tokens.use.direct'], planType: 'plus', savedAt: Date.now(), ...overrides,
  }
}
function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}
async function turn(adapter: ChatGptAdapter): Promise<void> {
  for await (const chunk of adapter.stream('chatgpt', {
    provider: 'chatgpt', model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })) void chunk
}

describe('workspace authorization regressions', () => {
  it('retains a newly issued client after a failed exchange without inventing identity or activating it', async () => {
    const token = await startTokenServer({ status: 400, body: { error: 'invalid_grant' } })
    try {
      const auth = new ChatGptAuth({ stateDir: await directory(), agentNameHint: 'Test', endpoints: { tokenUrl: token.url, preferredPort: 0 } })
      const attempt = await auth.begin()
      const rejected = assert.rejects(attempt.result, /invalid_grant/)
      const callback = new URL(attempt.redirectUri)
      callback.search = new URLSearchParams({ code: 'expired-code', state: new URL(attempt.authorizationUrl).searchParams.get('state') ?? '', client_id: 'oaiapp_business_new' }).toString()
      await attempt.submit(callback.toString())
      await rejected
      assert.equal(auth.active(), undefined)
      const entries = Object.values(readDocument(auth.storePath)?.registrations ?? {})
      assert.equal(entries.length, 1)
      assert.equal(entries[0]?.clientId, 'oaiapp_business_new')
      assert.equal(entries[0]?.subject, undefined)
      const retry = await auth.begin()
      try {
        assert.equal(new URL(retry.authorizationUrl).searchParams.get('client_id'), 'oaiapp_business_new')
      } finally { retry.cancel(); await assert.rejects(retry.result) }
    } finally { await token.close() }
  })

  for (const planType of ['plus', 'business', 'team', 'future-plan']) {
    it(`uses actual direct permission for ${planType}, including both listing and inference`, async () => {
      const paths: string[] = []
      const transport: typeof fetch = async input => {
        const path = new URL(String(input)).pathname
        paths.push(path)
        return path.endsWith('/models') ? json({ models: [{ slug: 'm' }] })
          : new Response('data: {"type":"response.completed"}\n\n', { headers: { 'content-type': 'text/event-stream' } })
      }
      const auth = new ChatGptAuth({ stateDir: await directory(), agentNameHint: 'Test', fetch: transport })
      auth.adopt(grant({ planType }))
      const adapter = new ChatGptAdapter({ auth, fetch: transport, includeUnlisted: false })
      assert.equal((await adapter.listModels())[0]?.id, 'm')
      await turn(adapter)
      assert.deepEqual(paths, ['/v1/models', '/v1/responses'])
    })
  }

  it('retains an identity-only Business connection without any API or refresh requests', async () => {
    let calls = 0
    const transport: typeof fetch = async () => { calls += 1; throw new Error('unexpected request') }
    const auth = new ChatGptAuth({ stateDir: await directory(), agentNameHint: 'Test', fetch: transport })
    auth.adopt({ clientId: 'oaiapp_business', subject: 'same-person', scopes: ['openid', 'email'], planType: 'business', savedAt: Date.now() })
    const adapter = new ChatGptAdapter({ auth, fetch: transport })
    assert.equal(auth.status().planUsageDenied, true)
    assert.deepEqual(await adapter.listModels(), [])
    await assert.rejects(turn(adapter), { code: 'chatgpt_plan_usage_denied' })
    await assert.rejects(auth.usable(), { code: 'chatgpt_plan_usage_denied' })
    await assert.rejects(auth.renew(), { code: 'chatgpt_plan_usage_denied' })
    assert.equal(auth.active()?.subject, 'same-person')
    assert.equal(calls, 0)
  })

  it('keeps one person’s personal and Business registrations separate across restart and sign-out', async () => {
    const stateDir = await directory()
    const auth = new ChatGptAuth({ stateDir, agentNameHint: 'Test' })
    const personal = auth.adopt(grant())
    const business = auth.adopt(grant({ clientId: 'oaiapp_business', planType: 'business', accessToken: 'business-token' }))
    assert.notEqual(personal, business)
    assert.equal(auth.status().accounts.length, 2)
    assert.equal(auth.adopt(grant({ clientId: 'oaiapp_business', planType: 'business' })), business)
    auth.signOut(business)
    const reopened = new ChatGptAuth({ stateDir, agentNameHint: 'Test' })
    assert.equal(reopened.status().accounts.find(entry => entry.subject === business)?.signedIn, false)
    const reconnect = await reopened.begin({ accountKey: business })
    try {
      assert.equal(new URL(reconnect.authorizationUrl).searchParams.get('client_id'), 'oaiapp_business')
      assert.equal(reopened.active()?.clientId, 'oaiapp_personal')
    } finally { reconnect.cancel(); await assert.rejects(reconnect.result) }
    assert.equal(reopened.adopt(grant({ clientId: 'oaiapp_business' })), business)
    reopened.activate(personal)
    assert.equal(reopened.active()?.accessToken, 'personal-token')
  })

  it('offers distinct add-workspace and explicit plan-consent flows without changing the active grant', async () => {
    const auth = new ChatGptAuth({ stateDir: await directory(), agentNameHint: 'Test' })
    auth.adopt(grant({ clientId: 'oaiapp_business', scopes: ['openid'] }))
    const before = auth.active()
    const hostId = auth.hostId()
    for (const mode of ['reconnect', 'add-workspace', 'enable-plan'] as const) {
      const attempt = await auth.begin({ mode })
      try {
        const params = new URL(attempt.authorizationUrl).searchParams
        assert.equal(params.get('client_id'), mode === 'add-workspace' ? 'dynamic_agent_client' : 'oaiapp_business')
        assert.equal(params.get('prompt'), mode === 'enable-plan' ? 'consent' : null)
        assert.equal(params.get('force_reconsent'), null)
        assert.equal(params.get('id_token_hint'), null)
        assert.equal(params.get('ext_agent_host_id'), hostId)
        assert.ok(params.get('scope')?.split(' ').includes('chatgpt.tokens.use.direct'))
      } finally { attempt.cancel(); await assert.rejects(attempt.result) }
      assert.equal(auth.active(), before)
    }
  })

  it('preserves legacy local keys without treating those keys as an identity', async () => {
    const stateDir = await directory()
    const { subject: _subject, ...legacy } = grant()
    writeDocument(join(stateDir, 'chatgpt-auth.json'), {
      ...emptyDocument('urn:uuid:legacy'), accounts: { 'old-local-key': legacy }, active: 'old-local-key',
    })
    const auth = new ChatGptAuth({ stateDir, agentNameHint: 'Test' })
    assert.equal(auth.active()?.subject, undefined)
    assert.equal(readDocument(auth.storePath)?.registrations?.['old-local-key']?.subject, undefined)
    // A newly verified identity upgrades that exact legacy client in place,
    // even when its old tokens are still stored. The local key is not identity.
    assert.equal(auth.adopt(grant()), 'old-local-key')
    assert.equal(auth.status().accounts.length, 1)
    auth.signOut()
    assert.equal(auth.adopt(grant()), 'old-local-key')
  })

  for (const scope of ['', 'openid', null, 42]) {
    it(`persists refresh rotation but stops plan requests after scope=${JSON.stringify(scope)}`, async () => {
      let calls = 0
      const auth = new ChatGptAuth({ stateDir: await directory(), agentNameHint: 'Test', fetch: async () => {
        calls += 1
        return json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, scope })
      } })
      auth.adopt(grant({ expiresAt: Date.now() - 1 }))
      await assert.rejects(auth.usable(), { code: 'chatgpt_plan_usage_denied' })
      assert.equal(auth.active()?.refreshToken, 'new-refresh')
      assert.equal(auth.status().planUsageDenied, true)
      const adapter = new ChatGptAdapter({ auth, fetch: async () => { throw new Error('inference must stay blocked') } })
      assert.deepEqual(await adapter.listModels(), [])
      await assert.rejects(turn(adapter), { code: 'chatgpt_plan_usage_denied' })
      assert.equal(calls, 1)
    })
  }

  for (const operation of ['models', 'responses'] as const) {
    it(`preserves Business 403 on ${operation} without refreshing, retrying or erasing the connection`, async () => {
      let refreshes = 0
      let calls = 0
      const auth = new ChatGptAuth({ stateDir: await directory(), agentNameHint: 'Test', fetch: async () => {
        refreshes += 1
        throw new Error('must not replace the policy diagnostic with a refresh error')
      } })
      auth.adopt(grant({ clientId: 'oaiapp_business', planType: 'business' }))
      const adapter = new ChatGptAdapter({ auth, fetch: async () => {
        calls += 1
        return json({ error: { code: 'subscription_sharing_user_not_eligible', message: 'workspace policy refused this app' } }, 403, { 'openai-request-id': 'req_business' })
      } })
      await assert.rejects(operation === 'models' ? adapter.listModels() : turn(adapter), error => {
        assert.ok(error instanceof ApiError)
        assert.equal(error.code, 'subscription_sharing_user_not_eligible')
        assert.equal(error.status, 403)
        assert.equal(error.requestId, 'req_business')
        assert.match(error.message, /workspace policy/)
        return true
      })
      assert.equal(refreshes, 0)
      assert.equal(calls, 1)
      assert.equal(auth.status().signedIn, true)
    })
  }

  it('does not treat a subscriber-context 401 as an expired access token', async () => {
    let refreshes = 0
    const auth = new ChatGptAuth({ stateDir: await directory(), agentNameHint: 'Test', fetch: async () => {
      refreshes += 1; throw new Error('unexpected refresh')
    } })
    auth.adopt(grant())
    const adapter = new ChatGptAdapter({ auth, fetch: async () => json({ error: { code: 'subscription_sharing_invalid_user' } }, 401) })
    await assert.rejects(turn(adapter), { code: 'subscription_sharing_invalid_user', status: 401 })
    assert.equal(refreshes, 0)
    assert.equal(auth.status().signedIn, true)
  })

  it('never reuses another connection’s cached models or a signed-out catalog', async () => {
    const auth = new ChatGptAuth({ stateDir: await directory(), agentNameHint: 'Test' })
    const personal = auth.adopt(grant())
    let calls = 0
    const adapter = new ChatGptAdapter({ auth, includeUnlisted: false, fetch: async (_input, init) => {
      calls += 1
      const name = new Headers(init?.headers).get('authorization') === 'Bearer personal-token' ? 'personal' : 'business'
      return json({ models: [{ slug: name }] })
    } })
    assert.equal((await adapter.listModels())[0]?.id, 'personal')
    const business = auth.adopt(grant({ clientId: 'oaiapp_business', accessToken: 'business-token' }))
    assert.equal((await adapter.listModels())[0]?.id, 'business')
    auth.activate(personal)
    assert.equal((await adapter.listModels())[0]?.id, 'personal')
    auth.activate(business)
    auth.adopt(grant({ clientId: 'oaiapp_business', scopes: ['openid'] }))
    assert.deepEqual(await adapter.listModels(), [])
    auth.signOut()
    assert.deepEqual(await adapter.listModels(), [])
    assert.equal(calls, 3)
  })

  it('does not retry an old request with a newly selected workspace', async () => {
    let started!: () => void
    const opened = new Promise<void>(resolve => { started = resolve })
    let finish!: () => void
    const release = new Promise<void>(resolve => { finish = resolve })
    let refreshes = 0
    let calls = 0
    const auth = new ChatGptAuth({ stateDir: await directory(), agentNameHint: 'Test', fetch: async () => {
      refreshes += 1; throw new Error('unexpected refresh')
    } })
    auth.adopt(grant())
    const adapter = new ChatGptAdapter({ auth, fetch: async () => {
      calls += 1; started(); await release
      return json({ error: { code: 'token_expired' } }, 401)
    } })
    const request = turn(adapter)
    const rejected = assert.rejects(request, { code: 'chatgpt_connection_changed' })
    await opened
    auth.adopt(grant({ clientId: 'oaiapp_business', accessToken: 'business-token' }))
    finish()
    await rejected
    assert.equal(refreshes, 0)
    assert.equal(calls, 1)
    assert.equal(auth.active()?.accessToken, 'business-token')
  })

  it('uses access without offline access until expiry, then keeps its registration for reconnecting', async () => {
    let calls = 0
    const auth = new ChatGptAuth({ stateDir: await directory(), agentNameHint: 'Test', fetch: async () => {
      calls += 1; throw new Error('there is no refresh token to send')
    } })
    const { refreshToken: _refresh, ...accessOnly } = grant()
    const key = auth.adopt(accessOnly)
    assert.equal((await auth.usable()).accessToken, 'personal-token')
    auth.adopt({ ...accessOnly, expiresAt: Date.now() - 1 })
    await assert.rejects(auth.usable(), /sign in again/)
    assert.equal(auth.active(), undefined)
    assert.equal(auth.status().accounts.find(entry => entry.subject === key)?.signedIn, false)
    assert.equal(calls, 0)
  })
})
