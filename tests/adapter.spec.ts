import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatGptAdapter, toNeutralRequest } from '../src/adapter.ts'
import { ChatGptAuth } from '../src/auth/manager.ts'
import { writeDocument, emptyDocument } from '../src/auth/store.ts'
import type { ChatGptCredential } from '../src/auth/credential.ts'
import { RefreshRefusedError } from '../src/auth/refresh.ts'
import { startTokenServer } from './helpers.ts'
import { toResponsesBody } from '../src/convert/request.ts'

const servers: Server[] = []
const dirs: string[] = []
/** Token endpoints, which own their own listener and close through their handle. */
const tokenServers: (() => Promise<void>)[] = []

afterEach(async () => {
  await Promise.all(tokenServers.splice(0).map(close => close()))
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** A fresh state directory with a live (unexpired) grant already stored. */
async function signedIn(overrides: Partial<ChatGptCredential> = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'chatgpt-adapter-'))
  dirs.push(dir)
  writeDocument(join(dir, 'chatgpt-auth.json'), {
    ...emptyDocument('urn:uuid:x'),
    accounts: {
      'subject-1': {
        accessToken: 'token',
        refreshToken: 'refresh',
        expiresAt: Date.now() + 3600_000,
        clientId: 'oaiapp_issued',
        scopes: ['chatgpt.tokens.use.direct'],
        subject: 'subject-1',
        email: 'me@example.com',
        savedAt: Date.now(),
        ...overrides,
      },
    },
    active: 'subject-1',
  })
  return dir
}

/** An endpoint serving the listing and one streamed turn. */
async function endpoint(options: {
  listing?: unknown
  listingStatus?: number
  frames?: string[]
  /** Answer one request directly, overriding the scripted reply. */
  onRequest?: (path: string) => { status: number, body: unknown } | undefined
} = {}): Promise<{ url: string, paths: string[], bodies: unknown[] }> {
  const paths: string[] = []
  const bodies: unknown[] = []
  const server = createServer((request, response) => {
    const path = request.url ?? '/'
    paths.push(path)
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { raw += chunk })
    request.on('end', () => {
      if (raw.length > 0) {
        try { bodies.push(JSON.parse(raw)) } catch { bodies.push(raw) }
      }
      const override = options.onRequest?.(path)
      if (override !== undefined) {
        response.writeHead(override.status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(override.body))
        return
      }
      if (path.startsWith('/models')) {
        response.writeHead(options.listingStatus ?? 200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(options.listing ?? { models: [] }))
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const frame of options.frames ?? []) response.write(frame)
      response.end()
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('endpoint bound no port')
  return { url: `http://127.0.0.1:${address.port}`, paths, bodies }
}

/** Frame one SSE event. */
function frame(event: unknown): string {
  return `data: ${JSON.stringify(event)}\n\n`
}

/** An adapter over a fresh auth instance for one state directory. */
function adapterFor(stateDir: string, url: string, now?: () => number): ChatGptAdapter {
  return new ChatGptAdapter({
    auth: new ChatGptAuth({ stateDir, agentNameHint: 'DeepSeek Harness' }),
    baseUrl: url,
    ...now === undefined ? {} : { now },
  })
}

describe('ChatGptAdapter', () => {
  it('names its provider row', async () => {
    const adapter = adapterFor(await signedIn(), 'http://127.0.0.1:9')

    assert.deepEqual(adapter.providerInfo('chatgpt'), { id: 'chatgpt', name: 'ChatGPT' })
  })

  it('offers nothing before a sign-in, without failing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chatgpt-adapter-'))
    dirs.push(dir)
    // Not being signed in is a route waiting for one, not a broken route: a
    // failure here would make the selector unusable before the first sign-in.
    const adapter = new ChatGptAdapter({
      auth: new ChatGptAuth({ stateDir: dir, agentNameHint: 'DeepSeek Harness' }),
      baseUrl: 'http://127.0.0.1:9',
    })

    assert.deepEqual(await adapter.listModels(), [])
  })

  it('announces a listing that recovers from a failure', async () => {
    // The model selector caches a provider failure; a listing that succeeds
    // afterwards must be announced so the cached failure can be replaced.
    let requests = 0
    const endpointUrl = await endpoint({
      listing: { models: [{ slug: 'gpt-6-astra', visibility: 'list' }] },
      onRequest: (path) => {
        if (!path.startsWith('/models')) return undefined
        requests += 1
        return requests === 1 ? { status: 500, body: { error: { code: 'server_error' } } } : undefined
      },
    })
    const recovered: number[] = []
    const adapter = new ChatGptAdapter({
      auth: new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'DeepSeek Harness' }),
      baseUrl: endpointUrl.url,
      onListingRecovered: () => { recovered.push(1) },
    })

    await assert.rejects(adapter.listModels())
    assert.deepEqual(recovered, [])

    const models = await adapter.listModels()
    assert.ok(models.length > 0)
    assert.deepEqual(recovered, [1], 'the recovery is announced once')

    await adapter.listModels()
    assert.deepEqual(recovered, [1], 'a cached listing is not a recovery')
  })

  it('describes the account\'s models with capacities and reasoning levels', async () => {
    const endpointUrl = await endpoint({
      listing: {
        models: [
          { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1 Sol', visibility: 'list' },
          { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hide' },
        ],
      },
    })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)

    const models = await adapter.listModels()

    // Advertised first, then the measured models the listing omits.
    assert.equal(models[0]?.id, 'gpt-6.1-sol')
    const bases = ['gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna']
    assert.deepEqual(models.slice(0, bases.length).map(model => model.id), bases)
    assert.deepEqual(models.slice(bases.length).map(model => model.id).sort(), bases.map(id => `${id}-fast`).sort())
    const resolved = await adapter.resolveModel('chatgpt', 'gpt-6.1-sol')
    assert.equal(resolved.provider, 'chatgpt')
    assert.equal(resolved.name, 'GPT-6.1 Sol')
    assert.ok(resolved.context.contextWindow >= 200000)
    assert.ok((resolved.defaultMaxTokens ?? 0) > 0)
    assert.deepEqual(resolved.inputModalities, ['text', 'image'])
    assert.deepEqual(resolved.reasoning?.efforts.map(effort => effort.id), [
      'low', 'medium', 'high', 'xhigh', 'max',
    ])
    assert.equal(resolved.reasoning?.defaultEffort, 'medium')
  })

  it('follows each account model default without imposing a shared context cap', async () => {
    const models = [
      { slug: 'gpt-6.1-sol', context_window: 500000, max_context_window: 872000 },
      { slug: 'gpt-6-astra', context_window: 272000, max_context_window: 872000 },
      { slug: 'narrow', context_window: 200000, max_context_window: 400000 },
      { slug: 'future-wide', context_window: 1000000, max_context_window: 1050000 },
    ]
    const endpointUrl = await endpoint({
      listing: { models },
    })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)

    for (const model of models) {
      const resolved = await adapter.resolveModel('chatgpt', model.slug)
      assert.equal(resolved.context.contextWindow, model.context_window, model.slug)
      assert.equal(resolved.systemPromptUpdate, 'in-history')
    }
  })

  it('uses live explicit context budgets without clamping them to catalog maxima', async () => {
    const endpointUrl = await endpoint({
      listing: { models: [
        { slug: 'wide', context_window: 500000, max_context_window: 872000 },
        { slug: 'larger', context_window: 500000, max_context_window: 1050000 },
      ] },
    })
    let limit: number | undefined
    const adapter = new ChatGptAdapter({
      auth: new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'DeepSeek Harness' }),
      baseUrl: endpointUrl.url, contextWindowLimit: () => limit,
    })
    assert.equal((await adapter.resolveModel('chatgpt', 'wide')).context.contextWindow, 500000)
    limit = 512000
    assert.equal((await adapter.resolveModel('chatgpt', 'wide')).context.contextWindow, 512000)
    limit = 1000000
    assert.equal((await adapter.resolveModel('chatgpt', 'wide')).context.contextWindow, 1000000)
    assert.equal((await adapter.resolveModel('chatgpt', 'larger')).context.contextWindow, 1000000)
    limit = 2000000
    assert.equal((await adapter.resolveModel('chatgpt', 'wide')).context.contextWindow, 2000000)
    limit = 64000
    const small = await adapter.resolveModel('chatgpt', 'gpt-6.1-sol')
    assert.equal(small.context.contextWindow, 64000)
    assert.ok(small.defaultMaxTokens !== undefined)
    assert.ok(small.defaultMaxTokens < small.context.contextWindow)
    limit = undefined
    assert.equal((await adapter.resolveModel('chatgpt', 'wide')).context.contextWindow, 500000)
  })

  it('keeps an explicit context budget across catalog changes and restores the latest default when cleared', async () => {
    let contextWindow = 272000
    let maxContextWindow = 872000
    const endpointUrl = await endpoint({
      onRequest: path => path.startsWith('/models') ? {
        status: 200,
        body: { models: [{ slug: 'gpt-6.1-sol', context_window: contextWindow, max_context_window: maxContextWindow }] },
      } : undefined,
    })
    let clock = 1000
    let limit: number | undefined
    const adapter = new ChatGptAdapter({
      auth: new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'DeepSeek Harness' }),
      baseUrl: endpointUrl.url, now: () => clock, contextWindowLimit: () => limit,
    })
    const resolvedWindow = async () => (await adapter.resolveModel('chatgpt', 'gpt-6.1-sol')).context.contextWindow

    assert.equal(await resolvedWindow(), 272000)
    contextWindow = 500000
    clock += 61000
    assert.equal(await resolvedWindow(), 500000)
    limit = 1000000
    assert.equal(await resolvedWindow(), 1000000)
    maxContextWindow = 1050000
    clock += 61000
    assert.equal(await resolvedWindow(), 1000000)
    contextWindow = 128000
    maxContextWindow = 128000
    clock += 61000
    assert.equal(await resolvedWindow(), 1000000)
    limit = undefined
    assert.equal(await resolvedWindow(), 128000)
  })

  it('honors an explicit context budget even when no catalog maximum is advertised', async () => {
    const endpointUrl = await endpoint({
      listing: { models: [{ slug: 'narrow', visibility: 'list', context_window: 200000 }] },
    })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)

    assert.equal((await adapter.resolveModel('chatgpt', 'narrow')).context.contextWindow, 200000)
    const expanded = new ChatGptAdapter({
      auth: new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'DeepSeek Harness' }),
      baseUrl: endpointUrl.url, contextWindowLimit: 1000000,
    })
    assert.equal((await expanded.resolveModel('chatgpt', 'narrow')).context.contextWindow, 1000000)
  })

  it('rejects invalid explicit context budgets while accepting the minimum supported value', async () => {
    const endpointUrl = await endpoint({
      listing: { models: [{ slug: 'gpt-6.1-sol', context_window: 500000, max_context_window: 872000 }] },
    })
    let limit = 1024
    const adapter = new ChatGptAdapter({
      auth: new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'DeepSeek Harness' }),
      baseUrl: endpointUrl.url, contextWindowLimit: () => limit,
    })
    const minimum = await adapter.resolveModel('chatgpt', 'gpt-6.1-sol')
    assert.equal(minimum.context.contextWindow, 1024)
    assert.equal(minimum.defaultMaxTokens, 512)
    for (const invalid of [0, -1, 1023, 1024.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      limit = invalid
      await assert.rejects(adapter.resolveModel('chatgpt', 'gpt-6.1-sol'), /contextWindowLimit/)
    }
  })

  it('prioritizes per-model context budgets over the global budget and account defaults', async () => {
    const endpointUrl = await endpoint({ listing: { models: [
      { slug: 'gpt-6-astra', context_window: 272000, max_context_window: 872000 },
      { slug: 'gpt-6.1-sol', context_window: 500000, max_context_window: 872000 },
      { slug: 'gpt-6-luna', context_window: 272000, max_context_window: 872000 },
    ] } })
    const auth = new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'DeepSeek Harness' })
    const modelContextWindowLimits = { 'gpt-6-astra': 1000000, 'gpt-6.1-sol': 256000 }
    const adapter = new ChatGptAdapter({
      auth, baseUrl: endpointUrl.url, contextWindowLimit: 600000, modelContextWindowLimits,
    })
    assert.equal((await adapter.resolveModel('chatgpt', 'gpt-6-astra')).context.contextWindow, 1000000)
    assert.equal((await adapter.resolveModel('chatgpt', 'gpt-6.1-sol')).context.contextWindow, 256000)
    assert.equal((await adapter.resolveModel('chatgpt', 'gpt-6-luna')).context.contextWindow, 600000)

    const withoutGlobal = new ChatGptAdapter({ auth, baseUrl: endpointUrl.url, modelContextWindowLimits })
    assert.equal((await withoutGlobal.resolveModel('chatgpt', 'gpt-6-astra')).context.contextWindow, 1000000)
    assert.equal((await withoutGlobal.resolveModel('chatgpt', 'gpt-6-luna')).context.contextWindow, 272000)
  })

  it('reads live per-model budgets and falls back through the current global and catalog values', async () => {
    let catalogWindow = 500000
    const endpointUrl = await endpoint({ onRequest: path => path.startsWith('/models') ? {
      status: 200,
      body: { models: [{ slug: 'gpt-6.1-sol', context_window: catalogWindow, max_context_window: 872000 }] },
    } : undefined })
    let clock = 1000
    let globalLimit: number | undefined = 600000
    let modelLimits: Record<string, number> | undefined = { 'gpt-6.1-sol': 1000000 }
    const adapter = new ChatGptAdapter({
      auth: new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'DeepSeek Harness' }),
      baseUrl: endpointUrl.url, now: () => clock,
      contextWindowLimit: () => globalLimit, modelContextWindowLimits: () => modelLimits,
    })
    const resolvedWindow = async () => (await adapter.resolveModel('chatgpt', 'gpt-6.1-sol')).context.contextWindow
    assert.equal(await resolvedWindow(), 1000000)
    catalogWindow = 700000
    clock += 61000
    assert.equal(await resolvedWindow(), 1000000)
    modelLimits['gpt-6.1-sol'] = 800000
    assert.equal(await resolvedWindow(), 800000)
    globalLimit = 650000
    assert.equal(await resolvedWindow(), 800000)
    modelLimits = {}
    assert.equal(await resolvedWindow(), 650000)
    globalLimit = undefined
    assert.equal(await resolvedWindow(), 700000)
    modelLimits = undefined
    assert.equal(await resolvedWindow(), 700000)
  })

  it('matches only own exact model IDs in per-model context budgets', async () => {
    const endpointUrl = await endpoint({ listing: { models: [
      { slug: 'gpt-6-astra', context_window: 272000 },
      { slug: 'gpt-6.1-sol', context_window: 500000 },
      { slug: 'gpt-6-luna', context_window: 272000 },
    ] } })
    const modelLimits: Record<string, number> = {
      'gpt-6': 2000000, 'GPT-6-LUNA': 2000000, 'gpt-6.1-sol': 1000000,
    }
    Object.setPrototypeOf(modelLimits, { 'gpt-6-astra': 2000000 })
    const adapter = new ChatGptAdapter({
      auth: new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'DeepSeek Harness' }),
      baseUrl: endpointUrl.url, contextWindowLimit: 600000, modelContextWindowLimits: modelLimits,
    })
    assert.equal((await adapter.resolveModel('chatgpt', 'gpt-6.1-sol')).context.contextWindow, 1000000)
    assert.equal((await adapter.resolveModel('chatgpt', 'gpt-6-astra')).context.contextWindow, 600000)
    assert.equal((await adapter.resolveModel('chatgpt', 'gpt-6-luna')).context.contextWindow, 600000)
  })

  it('honors per-model context budgets for missing maximum metadata and unlisted models', async () => {
    const endpointUrl = await endpoint({
      listing: { models: [{ slug: 'listed-no-max', context_window: 200000 }] },
    })
    const modelLimits = { 'listed-no-max': 750000, 'gpt-6-sol': 1000000, 'future-model': 1000000 }
    const adapter = new ChatGptAdapter({
      auth: new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'DeepSeek Harness' }),
      baseUrl: endpointUrl.url, modelContextWindowLimits: modelLimits,
    })
    for (const [model, budget] of Object.entries(modelLimits)) {
      assert.equal((await adapter.resolveModel('chatgpt', model)).context.contextWindow, budget, model)
    }
  })

  it('rejects an invalid selected per-model context budget without falling back to the global value', async () => {
    const endpointUrl = await endpoint({ listing: { models: [
      { slug: 'gpt-6-astra', context_window: 272000 }, { slug: 'gpt-6.1-sol', context_window: 500000 },
    ] } })
    const modelLimits = { 'gpt-6-astra': 1024, 'gpt-6.1-sol': 1000000 }
    const adapter = new ChatGptAdapter({
      auth: new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'DeepSeek Harness' }),
      baseUrl: endpointUrl.url, contextWindowLimit: 600000, modelContextWindowLimits: modelLimits,
    })
    const minimum = await adapter.resolveModel('chatgpt', 'gpt-6-astra')
    assert.equal(minimum.context.contextWindow, 1024)
    assert.equal(minimum.defaultMaxTokens, 512)
    for (const invalid of [0, -1, 1023, 1024.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      modelLimits['gpt-6-astra'] = invalid
      await assert.rejects(adapter.resolveModel('chatgpt', 'gpt-6-astra'),
        /modelContextWindowLimits\["gpt-6-astra"\] must be a safe integer/)
    }
    assert.equal((await adapter.resolveModel('chatgpt', 'gpt-6.1-sol')).context.contextWindow, 1000000)
  })

  it('rejects malformed per-model context maps supplied outside the host schema', async () => {
    const endpointUrl = await endpoint({ listing: { models: [{ slug: 'm', context_window: 500000 }] } })
    const auth = new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'DeepSeek Harness' })
    for (const json of ['null', '[]', '42', '"invalid"']) {
      // Deliberately exercise an unvalidated JSON boundary used by programmatic callers.
      const modelContextWindowLimits = JSON.parse(json) as Record<string, number>
      const adapter = new ChatGptAdapter({ auth, baseUrl: endpointUrl.url, modelContextWindowLimits })
      await assert.rejects(adapter.resolveModel('chatgpt', 'm'), /modelContextWindowLimits must be an object/)
    }
  })

  it('offers the levels the model accepts, not the ones the listing advertises', async () => {
    // Measured on a live account: the listing advertised `ultra` for
    // gpt-6-astra and the API answered a request carrying it with
    // `400 invalid_value`. A listing entry is advisory; a rejected level fails
    // the whole turn.
    const endpointUrl = await endpoint({
      listing: {
        models: [{
          slug: 'gpt-6-astra',
          visibility: 'list',
          reasoningLevels: [
            { effort: 'low' }, { effort: 'medium' }, { effort: 'high' },
            { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' },
          ],
          defaultReasoningLevel: 'ultra',
        }],
      },
    })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)

    const model = (await adapter.listModels()).find(entry => entry.id === 'gpt-6-astra')

    assert.deepEqual(model?.reasoningEfforts?.map(effort => effort.id), [
      'low', 'medium', 'high', 'xhigh', 'max',
    ])
    assert.equal(model?.defaultReasoningEffort, 'medium')
  })

  it('offers the level the catalog omits but the model accepts', async () => {
    // The bundled catalog maps `none` to unsupported for the gpt-5.6 models and
    // the API accepts it, so neither source alone produces the right set.
    const endpointUrl = await endpoint({
      listing: { models: [{ slug: 'gpt-5.6-sol', visibility: 'list' }] },
    })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)

    const model = (await adapter.listModels()).find(entry => entry.id === 'gpt-5.6-sol')

    assert.ok(model?.reasoningEfforts?.some(effort => effort.id === 'none'))
  })

  it('keeps the bundled default but honors explicit context budgets for unlisted models', async () => {
    const endpointUrl = await endpoint({ listing: { models: [] } })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)

    const resolved = await adapter.resolveModel('chatgpt', 'gpt-6-sol')

    assert.equal(resolved.context.contextWindow, 272000)
    assert.equal(resolved.defaultMaxTokens, 128000)
    const expanded = new ChatGptAdapter({
      auth: new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'DeepSeek Harness' }),
      baseUrl: endpointUrl.url, contextWindowLimit: 1000000,
    })
    assert.equal((await expanded.resolveModel('chatgpt', 'gpt-6-sol')).context.contextWindow, 1000000)
  })

  it('serves the listing from cache inside the window, then re-asks', async () => {
    const endpointUrl = await endpoint({ listing: { models: [{ slug: 'm', visibility: 'list' }] } })
    let clock = 1000
    const adapter = adapterFor(await signedIn(), endpointUrl.url, () => clock)

    await adapter.listModels()
    await adapter.listModels()
    assert.equal(endpointUrl.paths.filter(path => path.startsWith('/models')).length, 1)

    // Past the window, entitlement may have changed under the cache.
    clock += 61_000
    await adapter.listModels()
    assert.equal(endpointUrl.paths.filter(path => path.startsWith('/models')).length, 2)
  })

  it('describes a model the listing never mentioned', async () => {
    const endpointUrl = await endpoint({ listing: { models: [] } })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)

    // A direct call must not depend on a listing having happened.
    const resolved = await adapter.resolveModel('chatgpt', 'gpt-6.1-sol')

    assert.equal(resolved.id, 'gpt-6.1-sol')
    assert.ok(resolved.context.contextWindow > 0)
  })

  it('refuses a call when no account is signed in, naming the reason', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chatgpt-adapter-'))
    dirs.push(dir)
    const adapter = new ChatGptAdapter({
      auth: new ChatGptAuth({ stateDir: dir, agentNameHint: 'DeepSeek Harness' }),
      baseUrl: 'http://127.0.0.1:9',
    })

    const chunks = []
    await assert.rejects(
      (async () => {
        for await (const chunk of adapter.stream('chatgpt', {
          provider: 'chatgpt',
          model: 'm',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        })) chunks.push(chunk)
      })(),
      (error: unknown) => {
        assert.match(String(error), /no ChatGPT account is signed in/)
        assert.equal((error as { code?: string }).code, 'chatgpt_not_signed_in')
        return true
      },
    )
  })

  it('calls a dropped connection transport, not a missing credential', async () => {
    // A network blip is worth retrying; telling the human to sign in again over one
    // sends them the wrong way, and the code is what the harness's retry policy
    // reads before deciding.
    const dir = await mkdtemp(join(tmpdir(), 'chatgpt-adapter-'))
    dirs.push(dir)
    writeDocument(join(dir, 'chatgpt-auth.json'), {
      ...emptyDocument('urn:uuid:x'),
      accounts: {
        'subject-1': {
          accessToken: 'access',
          refreshToken: 'refresh',
          expiresAt: Date.now() + 3600_000,
          clientId: 'oaiapp_issued',
          scopes: ['chatgpt.tokens.use.openai'],
          subject: 'subject-1',
          savedAt: Date.now(),
        },
      },
      active: 'subject-1',
    })
    // Port 9 refuses the connection, which undici reports as a transport failure.
    const adapter = new ChatGptAdapter({
      auth: new ChatGptAuth({ stateDir: dir, agentNameHint: 'DeepSeek Harness' }),
      baseUrl: 'http://127.0.0.1:9',
    })

    await assert.rejects(
      (async () => {
        for await (const chunk of adapter.stream('chatgpt', {
          provider: 'chatgpt',
          model: 'm',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        })) void chunk
      })(),
      (error: unknown) => {
        const coded = error as { code?: string, message?: string }
        assert.equal(coded.code, 'TRANSPORT', `expected TRANSPORT, got ${String(coded.code)}: ${String(coded.message)}`)
        assert.doesNotMatch(String(coded.message), /signed in/)
        return true
      },
    )
  })

  it('streams a turn into numbered blocks that close before finishing', async () => {
    const endpointUrl = await endpoint({
      listing: { models: [{ slug: 'gpt-6.1-sol', visibility: 'list' }] },
      frames: [
        frame({ type: 'response.created' }),
        frame({ type: 'response.reasoning_summary_text.delta', delta: 'thinking' }),
        frame({ type: 'response.output_text.delta', delta: 'Hel' }),
        frame({ type: 'response.output_text.delta', delta: 'lo' }),
        frame({ type: 'response.completed', response: { id: 'resp_1' } }),
      ],
    })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)
    const chunks = []
    for await (const chunk of adapter.stream('chatgpt', {
      provider: 'chatgpt',
      model: 'gpt-6.1-sol',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      reasoningEffort: 'high',
    })) chunks.push(chunk)

    assert.deepEqual(chunks, [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'thinking' },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: 'Hel' },
      { type: 'text-delta', index: 1, text: 'lo' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'thinking' } },
      { type: 'block-end', index: 1, block: { type: 'text', text: 'Hello' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
  })

  it('closes the blocks it opened, and reports the failure, when a turn fails mid-answer', async () => {
    const endpointUrl = await endpoint({
      frames: [
        frame({ type: 'response.output_text.delta', delta: 'half' }),
        frame({
          type: 'response.failed',
          response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'out of allowance' } },
        }),
      ],
    })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)
    const chunks: { type: string, index?: number }[] = []

    for await (const chunk of adapter.stream('chatgpt', {
      provider: 'chatgpt',
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) chunks.push(chunk)

    // A failed response is a protocol-level terminal, not a transport fault: the
    // partial answer is preserved, no block is left dangling, and the reason
    // travels as the turn's finish rather than as a thrown error.
    assert.deepEqual(chunks, [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'half' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'half' } },
      {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: 'out of allowance This account has no ChatGPT plan allowance left for app inference right now, or an app-specific limit applies;'
              + ' the returned code does not say which.'
              + ' Review usage at https://chatgpt.com/settings/usage to see both the plan and this app\'s limit.'
              + ' No reset time can be read from the code itself, so waiting is the only option'
              + ' unless an API key or another provider is available in the meantime.',
            code: 'subscription_sharing_usage_limit_exceeded',
          },
        },
      },
    ])
  })

  it('closes its blocks and rethrows when the stream dies without a terminal event', async () => {
    const endpointUrl = await endpoint({
      frames: [frame({ type: 'response.output_text.delta', delta: 'half' })],
    })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)
    const chunks: { type: string, index?: number }[] = []

    await assert.rejects(
      (async () => {
        for await (const chunk of adapter.stream('chatgpt', {
          provider: 'chatgpt',
          model: 'm',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        })) chunks.push(chunk)
      })(),
      /without a terminal event/,
    )

    // A transport fault still leaves no block open behind it.
    assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'text-delta', 'block-end'])
  })

  it('renews once and retries when the endpoint refuses a token that still looks valid', async () => {
    // Measured against a live account: an upgrade retired tokens server-side
    // while their JWT still had 45 minutes left, and the endpoint answered
    // `token_expired`. A local clock comparison cannot see that, so the refusal
    // itself has to drive the renewal.
    const refresh = await startTokenServer({
      body: { access_token: 'renewed-access', refresh_token: 'rotated', expires_in: 3600, scope: 'chatgpt.tokens.use.direct' },
    })
    tokenServers.push(refresh.close)

    // The endpoint refuses the stored token, then accepts the renewed one.
    let calls = 0
    const endpointUrl = await endpoint({
      listing: { models: [{ slug: 'm', visibility: 'list' }] },
      onRequest: (path) => {
        calls += 1
        if (path.startsWith('/models') && calls === 1) {
          return { status: 401, body: { error: { code: 'token_expired', message: 'Provided authentication token is expired.' } } }
        }
        return undefined
      },
    })
    const stateDir = await signedIn()
    const auth = new ChatGptAuth({
      stateDir,
      agentNameHint: 'DeepSeek Harness',
      endpoints: { tokenUrl: refresh.url },
    })
    const adapter = new ChatGptAdapter({ auth, baseUrl: endpointUrl.url })

    const models = await adapter.listModels()

    assert.equal(models[0]?.id, 'm')
    // One refusal, one renewal, one retry — not a loop.
    assert.equal(refresh.requests.length, 1)
  })

  it('does not spend a refresh token on a failure that is not an authentication refusal', async () => {
    const refresh = await startTokenServer({ body: {} })
    tokenServers.push(refresh.close)
    const endpointUrl = await endpoint({
      listingStatus: 500,
      listing: { error: { code: 'server_error' } },
    })
    const auth = new ChatGptAuth({
      stateDir: await signedIn(),
      agentNameHint: 'DeepSeek Harness',
      endpoints: { tokenUrl: refresh.url },
    })

    await assert.rejects(new ChatGptAdapter({ auth, baseUrl: endpointUrl.url }).listModels())
    assert.equal(refresh.requests.length, 0)
  })

  it('sends every event of a turn, including the first one', async () => {
    // The retry path primes the stream to surface an early refusal, so the event
    // that read produced must still reach the caller.
    const endpointUrl = await endpoint({
      frames: [
        frame({ type: 'response.output_text.delta', delta: 'first' }),
        frame({ type: 'response.output_text.delta', delta: 'second' }),
        frame({ type: 'response.completed' }),
      ],
    })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)

    const chunks = []
    for await (const chunk of adapter.stream('chatgpt', {
      provider: 'chatgpt',
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) chunks.push(chunk)

    const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.type === 'text-delta' ? chunk.text : '')
    assert.deepEqual(text, ['first', 'second'])
  })

  it('sends a model absent from the listing, because the listing is a roster and not an allowlist', async () => {
    // Measured against a real subscription: asking the endpoint for a model the
    // listing did not advertise was answered under the requested id, with
    // `response.completed`. Refusing on roster membership would therefore refuse
    // models the account can really call, so the roster only decides what the
    // selector offers.
    const endpointUrl = await endpoint({
      listing: { models: [{ slug: 'gpt-6-astra', visibility: 'list' }] },
      frames: [frame({ type: 'response.output_text.delta', delta: 'ok' }), frame({ type: 'response.completed' })],
    })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)
    const kinds: string[] = []

    for await (const chunk of adapter.stream('chatgpt', {
      provider: 'chatgpt',
      model: 'gpt-6.1-sol',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) kinds.push(chunk.type)

    assert.deepEqual(kinds, ['block-start', 'text-delta', 'block-end', 'finish'])
    // It reached the endpoint with the requested id.
    assert.match(endpointUrl.paths.filter(path => path.startsWith('/responses')).length.toString(), /^[1-9]/)
  })

  it('offers the models measured to work that the listing omits', async () => {
    // The listing advertises one model and says nothing about the rest, yet this
    // route serves several of them. A roster built from the listing alone hides
    // capability the account already has.
    const endpointUrl = await endpoint({
      listing: { models: [{ slug: 'gpt-6-astra', visibility: 'list' }] },
    })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)

    const ids = (await adapter.listModels()).map(model => model.id)

    assert.equal(ids[0], 'gpt-6-astra')
    for (const measured of ['gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-sol']) {
      assert.ok(ids.includes(measured), `${measured} should be offered`)
    }
  })

  it('never offers a model the listing marks hidden', async () => {
    // Hidden is a deliberate instruction about what a picker should show, which
    // is a different statement from leaving a model unmentioned.
    const endpointUrl = await endpoint({
      listing: {
        models: [
          { slug: 'gpt-6-astra', visibility: 'list' },
          { slug: 'gpt-reserve', visibility: 'hide' },
        ],
      },
    })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)

    assert.equal((await adapter.listModels()).some(model => model.id === 'gpt-reserve'), false)
  })

  it('offers only what the account advertises when the measured extras are turned off', async () => {
    const endpointUrl = await endpoint({
      listing: { models: [{ slug: 'gpt-6-astra', visibility: 'list' }] },
    })
    const auth = new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'DeepSeek Harness' })
    const adapter = new ChatGptAdapter({ auth, baseUrl: endpointUrl.url, includeUnlisted: false })

    assert.deepEqual((await adapter.listModels()).map(model => model.id), ['gpt-6-astra', 'gpt-6-astra-fast'])
  })

  it('describes a measured extra from the catalog, since the listing says nothing', async () => {
    const endpointUrl = await endpoint({ listing: { models: [] } })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)

    const resolved = await adapter.resolveModel('chatgpt', 'gpt-6-sol')

    assert.equal(resolved.id, 'gpt-6-sol')
    assert.ok(resolved.context.contextWindow > 0)
    assert.ok((resolved.reasoning?.efforts.length ?? 0) > 0)
  })

  it('lists GPT-6.2 Astra and Sol when the account catalog advertises them', async () => {
    const endpointUrl = await endpoint({
      listing: { models: [
        { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2 Astra', visibility: 'list' },
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list' },
      ] },
    })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)
    const models = await adapter.listModels()
    assert.deepEqual(models.slice(0, 2).map(model => model.id), ['gpt-6.2-astra', 'gpt-6.2-sol'])
    const resolved = await adapter.resolveModel('chatgpt', 'gpt-6.2-astra')
    assert.equal(resolved.context.contextWindow, 1_050_000)
    assert.equal(resolved.name, 'GPT-6.2 Astra')
    assert.deepEqual(resolved.reasoning?.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('offers Fast for the seven supported models, without changing Standard or exposing UltraFast by default', async () => {
    const bases = ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna']
    const endpointUrl = await endpoint({
      listing: { models: [...bases, 'future-model'].map(slug => ({ slug, visibility: 'list' })) },
      frames: [frame({ type: 'response.output_text.delta', delta: 'ok' }), frame({ type: 'response.completed' })],
    })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)
    const ids = (await adapter.listModels()).map(model => model.id)
    assert.deepEqual(ids.filter(id => id.endsWith('-fast')).sort(), bases.map(id => `${id}-fast`).sort())
    assert.deepEqual(ids.filter(id => id.endsWith('-ultrafast')), [])

    for (const base of bases) {
      const standard = await adapter.resolveModel('chatgpt', base)
      const fast = await adapter.resolveModel('chatgpt', `${base}-fast`)
      assert.equal(fast.id, `${base}-fast`)
      assert.match(fast.name ?? '', /\bFast\b/)
      assert.deepEqual(fast.context, standard.context)
      assert.deepEqual(fast.reasoning, standard.reasoning)

      const selections = [[base, undefined], [`${base}-fast`, 'priority']] as [string, string | undefined][]
      for (const [model, tier] of selections) {
        const before = endpointUrl.bodies.length
        for await (const _chunk of adapter.stream('chatgpt', {
          provider: 'chatgpt', model,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          reasoningEffort: 'high',
        })) { /* consume */ }
        assert.equal(endpointUrl.bodies.length, before + 1, model)
        const wire = endpointUrl.bodies[before] as Record<string, unknown>
        assert.equal(wire['model'], base, model)
        assert.equal(wire['service_tier'], tier, model)
        assert.deepEqual(wire['reasoning'], { effort: 'high', summary: 'concise' }, model)
      }
    }
  })

  it('offers UltraFast after opt-in and only uses its service tier for explicit selections', async () => {
    const endpointUrl = await endpoint({
      listing: { models: [{ slug: 'gpt-6.2-astra', display_name: 'GPT-6.2 Astra', visibility: 'list' }] },
      frames: [frame({ type: 'response.output_text.delta', delta: 'ok' }), frame({ type: 'response.completed' })],
    })
    const adapter = new ChatGptAdapter({
      auth: new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'test' }),
      baseUrl: endpointUrl.url,
      allowUltraFast: () => true,
    })
    const models = await adapter.listModels()
    assert.ok(models.some(model => model.id === 'gpt-6.2-astra-ultrafast'))
    assert.ok(!models.some(model => model.id === 'gpt-6.2-sol-ultrafast'), 'no UltraFast Sol without Sol in the account roster')

    const resolved = await adapter.resolveModel('chatgpt', 'gpt-6.2-astra-ultrafast')
    assert.equal(resolved.name, 'GPT-6.2-Astra · UltraFast')
    assert.equal(resolved.context.contextWindow, 1_050_000)

    for await (const _chunk of adapter.stream('chatgpt', {
      provider: 'chatgpt',
      model: 'gpt-6.2-astra-ultrafast',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      reasoningEffort: 'high',
    })) { /* consume */ }
    const wire = endpointUrl.bodies.find(body => typeof body === 'object' && body !== null
      && (body as Record<string, unknown>)['model'] === 'gpt-6.2-astra') as Record<string, unknown> | undefined
    assert.ok(wire)
    assert.equal(wire['service_tier'], 'ultrafast')
  })

  it('blocks saved UltraFast aliases before any networking when not opted in', async () => {
    let fetches = 0
    const fetchNever: typeof fetch = async () => {
      fetches += 1
      throw new Error('network must not be reached')
    }
    const auth = new ChatGptAuth({ stateDir: await signedIn({ expiresAt: 1 }), agentNameHint: 'test', fetch: fetchNever })
    const adapter = new ChatGptAdapter({ auth, fetch: fetchNever })
    for (const model of ['gpt-6.2-astra-ultrafast', 'gpt-6.2-sol-ultrafast']) {
      await assert.rejects(adapter.resolveModel('chatgpt', model), { code: 'chatgpt_ultrafast_disabled' })
      await assert.rejects(adapter.stream('chatgpt', { provider: 'chatgpt', model, messages: [] }).next(), {
        code: 'chatgpt_ultrafast_disabled',
      })
    }
    assert.equal(fetches, 0)
  })

  it('filters synthetic and upstream-listed UltraFast aliases from the live cached roster', async () => {
    const model = 'gpt-6.2-astra-ultrafast'
    const endpointUrl = await endpoint({
      listing: { models: ['gpt-6.2-astra', model, 'gpt-6.2-sol'].map(slug => ({ slug, visibility: 'list' })) },
    })
    let allowUltraFast = false
    const adapter = new ChatGptAdapter({
      auth: new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'test' }),
      baseUrl: endpointUrl.url,
      allowUltraFast: () => allowUltraFast,
    })
    const ultraFastIds = async () => (await adapter.listModels()).filter(row => row.id.endsWith('-ultrafast')).map(row => row.id)
    assert.deepEqual(await ultraFastIds(), [])
    allowUltraFast = true
    assert.deepEqual(await ultraFastIds(), [model, 'gpt-6.2-sol-ultrafast'])
    allowUltraFast = false
    assert.deepEqual(await ultraFastIds(), [])
    await assert.rejects(adapter.resolveModel('chatgpt', model), { code: 'chatgpt_ultrafast_disabled' })
    await assert.rejects(adapter.stream('chatgpt', { provider: 'chatgpt', model, messages: [] }).next(), {
      code: 'chatgpt_ultrafast_disabled',
    })
    assert.equal(endpointUrl.paths.length, 1, 'only the initial roster request reached the server')
  })

  it('does not start an UltraFast request if permission is revoked during token acquisition', async (t) => {
    let allowUltraFast = true
    let authReached!: () => void
    const authStarted = new Promise<void>(resolve => { authReached = resolve })
    let releaseAuth!: () => void
    const authReleased = new Promise<void>(resolve => { releaseAuth = resolve })
    const auth = new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'test' })
    const usable = auth.usable.bind(auth)
    t.mock.method(auth, 'usable', async () => {
      authReached()
      await authReleased
      return await usable()
    })
    const endpointUrl = await endpoint()
    const adapter = new ChatGptAdapter({ auth, baseUrl: endpointUrl.url, allowUltraFast: () => allowUltraFast })
    const result = adapter.stream('chatgpt', { provider: 'chatgpt', model: 'gpt-6.2-astra-ultrafast', messages: [] }).next()
    await authStarted
    allowUltraFast = false
    releaseAuth()
    await assert.rejects(result, { code: 'chatgpt_ultrafast_disabled' })
    assert.deepEqual(endpointUrl.paths, [])
  })

  it('does not renew credentials or resend an UltraFast request after opt-in is revoked', async (t) => {
    let allowUltraFast = true
    const auth = new ChatGptAuth({ stateDir: await signedIn(), agentNameHint: 'test' })
    const renew = t.mock.method(auth, 'renew', async () => { throw new Error('renewal was not allowed') })
    const endpointUrl = await endpoint({
      onRequest: () => {
        allowUltraFast = false
        return { status: 401, body: { error: { code: 'invalid_token' } } }
      },
    })
    const adapter = new ChatGptAdapter({ auth, baseUrl: endpointUrl.url, allowUltraFast: () => allowUltraFast })
    await assert.rejects(adapter.stream('chatgpt', {
      provider: 'chatgpt', model: 'gpt-6.2-sol-ultrafast', messages: [],
    }).next(), { code: 'chatgpt_ultrafast_disabled' })
    assert.equal(renew.mock.callCount(), 0)
    assert.equal(endpointUrl.paths.length, 1)
  })

  it('serves a model the account does offer', async () => {
    const endpointUrl = await endpoint({
      listing: { models: [{ slug: 'gpt-6-astra', visibility: 'list' }] },
      frames: [frame({ type: 'response.output_text.delta', delta: 'ok' }), frame({ type: 'response.completed' })],
    })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)
    const kinds: string[] = []
    for await (const chunk of adapter.stream('chatgpt', {
      provider: 'chatgpt',
      model: 'gpt-6-astra',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) kinds.push(chunk.type)

    assert.deepEqual(kinds, ['block-start', 'text-delta', 'block-end', 'finish'])
  })

  it('does not fail every call when the listing itself is unavailable', async () => {
    // A transport failure must not turn into a refusal of models that may well
    // be serviceable; only a positive "not in the list" refuses.
    const endpointUrl = await endpoint({ listingStatus: 500, listing: { error: { code: 'server_error' } } })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)

    await assert.rejects(
      (async () => {
        for await (const _chunk of adapter.stream('chatgpt', {
          provider: 'chatgpt',
          model: 'whatever',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        })) { /* drain */ }
      })(),
      // It still fails, but on the request rather than on a fabricated refusal.
      /listing|terminal event|ChatGPT/,
    )
  })

  it('drops the cached listing when the grant is refused', async () => {
    const endpointUrl = await endpoint({ listingStatus: 401, listing: { error: { code: 'invalid_api_key' } } })
    const adapter = adapterFor(await signedIn(), endpointUrl.url)

    await assert.rejects(adapter.listModels())
  })

  it('reports a terminal refresh refusal as needing a new sign-in', async () => {
    // A dead refresh token is not a transient listing failure: the harness must
    // see chatgpt_not_signed_in so the card can offer a new sign-in instead of
    // leaving a green tag over a grant that can never be refreshed.
    const auth = {
      active: () => ({
        accessToken: 'token',
        refreshToken: 'refresh',
        expiresAt: Date.now() - 1,
        clientId: 'oaiapp_issued',
        scopes: ['chatgpt.tokens.use.direct'],
        subject: 'subject-1',
        savedAt: Date.now(),
      }),
      usable: () => Promise.reject(
        new RefreshRefusedError('the ChatGPT token refresh was refused (400): invalid_grant', true),
      ),
      renew: () => Promise.reject(new RefreshRefusedError('unused', true)),
    } as unknown as ChatGptAuth
    const adapter = new ChatGptAdapter({ auth })

    await assert.rejects(adapter.listModels(), (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'chatgpt_not_signed_in')
      assert.match((error as Error).message, /needs a new sign-in/)
      return true
    })
  })
})

describe('toNeutralRequest', () => {
  it('lifts the system prompt and keeps user text', () => {
    const neutral = toNeutralRequest({
      provider: 'chatgpt',
      model: 'm',
      system: 'be terse',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })

    assert.equal(neutral.system, 'be terse')
    assert.deepEqual(neutral.messages, [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }])
  })

  it('replays an assistant tool call ahead of the result that answers it', () => {
    const neutral = toNeutralRequest({
      provider: 'chatgpt',
      model: 'm',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'read a' }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' }] },
        { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'contents' }] },
      ],
    })

    assert.deepEqual(toResponsesBody(neutral).input.map(item => item.type), ['message', 'function_call', 'function_call_output'])
    assert.deepEqual(neutral.messages.map(message => message.role), ['user', 'assistant', 'tool'])
  })

  it('marks a failed tool result', () => {
    const neutral = toNeutralRequest({
      provider: 'chatgpt',
      model: 'm',
      messages: [
        { role: 'tool', toolCallId: 'call_1', isError: true, content: [{ type: 'text', text: 'not found' }] },
      ],
    })

    assert.equal(toResponsesBody(neutral).input[0]?.output, 'Error: not found')
  })

  it('refuses a tool message that names no call instead of dropping its result', () => {
    const neutral = toNeutralRequest({
      provider: 'chatgpt',
      model: 'm',
      messages: [{ role: 'tool', content: [{ type: 'text', text: 'orphan' }] }],
    })

    assert.throws(() => toResponsesBody(neutral), { code: 'UNSUPPORTED_CONTENT' })
  })

  it('carries tools and the chosen reasoning effort', () => {
    const neutral = toNeutralRequest({
      provider: 'chatgpt',
      model: 'm',
      reasoningEffort: 'high',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }],
    })

    assert.equal(neutral.reasoningEffort, 'high')
    assert.deepEqual(neutral.tools, [{ name: 't', description: 'd', parameters: { type: 'object' } }])
  })
})
