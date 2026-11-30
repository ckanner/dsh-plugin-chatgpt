import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSync } from 'esbuild'
import { ChatGptSession, type ChatGptStatusView } from '../src/session.ts'
import { ChatGptAuth } from '../src/auth/manager.ts'
import type { ChatGptAdapter } from '../src/adapter.ts'
import type { ChatGptCredential } from '../src/auth/credential.ts'

// Exercise the shipped component and its event handlers without a browser or
// live OAuth. The small host facade supplies the same primitive and hook imports
// the client loader supplies; authorization still runs through the real session.
const client = buildSync({
  entryPoints: [new URL('../src/client/index.tsx', import.meta.url).pathname],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives'],
  write: false,
}).outputFiles[0]?.text ?? ''

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function grant(clientId: string, scopes = ['openid', 'chatgpt.tokens.use.direct']): ChatGptCredential {
  return {
    clientId, scopes, subject: 'one-user', email: 'same@example.com',
    planType: clientId === 'oaiapp_personal' ? 'plus' : 'business',
    accessToken: 'fixture-access', refreshToken: 'fixture-refresh',
    expiresAt: Date.now() + 3600_000, savedAt: Date.now(),
  }
}

async function host() {
  const directory = await mkdtemp(join(tmpdir(), 'chatgpt-card-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const auth = new ChatGptAuth({
    stateDir: directory, agentNameHint: 'DeepSeek Harness', endpoints: { preferredPort: 0 },
  })
  const adapter = {
    forgetListing: () => {}, listModels: async () => [],
  } as unknown as ChatGptAdapter
  const session = new ChatGptSession(auth, adapter)
  cleanups.push(() => session.cancel())
  return { auth, session }
}

interface Element {
  type: unknown
  props: Record<string, unknown>
}

function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (typeof node !== 'object' || node === null || !('type' in node) || !('props' in node)) return []
  const element = node as Element
  if (typeof element.type === 'function') return elements(element.type(element.props))
  return [element, ...elements(element.props['children'])]
}

function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node !== 'object' || node === null || !('props' in node)) return ''
  const element = node as Element
  if (typeof element.type === 'function') return textOf(element.type(element.props))
  return textOf(element.props['children'])
}

async function card(session: ChatGptSession) {
  const cells: unknown[] = []
  let cursor = 0
  const initial = await session.status()
  const react = {
    useState(value: unknown) {
      const slot = cursor++
      if (!(slot in cells)) cells[slot] = slot === 0 ? initial : value
      return [cells[slot], (next: unknown) => {
        cells[slot] = typeof next === 'function' ? next(cells[slot]) : next
      }]
    },
    useRef(value: unknown) {
      const slot = cursor++
      if (!(slot in cells)) cells[slot] = { current: value }
      return cells[slot]
    },
    useCallback: (callback: unknown) => callback,
    useEffect: () => {},
  }
  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
  const modules: Record<string, unknown> = {
    react,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
    '@deepseek-ai/dsh-client-ui-primitives': { Button: 'button', Input: 'input', Pill: 'pill', Tag: 'tag' },
  }
  const target = { exports: {} as { ChatGptCard: (props: unknown) => unknown } }
  new Function('require', 'module', 'exports', client)(
    (name: string) => { assert.ok(name in modules, `unexpected client import: ${name}`); return modules[name] },
    target, target.exports,
  )
  const calls: { method: string, args: unknown[] }[] = []
  const remote = Object.fromEntries(['status', 'begin', 'addWorkspace', 'enablePlan', 'reconnect', 'activate', 'submit', 'cancel', 'signOut'].map(method => [
    method,
    async (...args: unknown[]) => {
      calls.push({ method, args })
      const invoke = (session as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[method]
      assert.ok(invoke)
      return { ok: true, value: await invoke.apply(session, args) }
    },
  ]))
  const props = { ctx: { get: () => remote }, mounting: Promise.resolve(undefined) }
  const render = () => { cursor = 0; return target.exports.ChatGptCard(props) }
  return {
    render,
    calls,
    status: () => cells[0] as ChatGptStatusView,
    async click(label: string, accessibleLabel?: string) {
      const button = elements(render()).find(element => element.type === 'button'
        && textOf(element) === label
        && (accessibleLabel === undefined || element.props['aria-label'] === accessibleLabel))
      assert.ok(button, `the card must offer ${label}`)
      assert.notEqual(button.props['disabled'], true, `${label} must be enabled`)
      const click = button.props['onClick']
      assert.equal(typeof click, 'function')
      ;(click as () => void)()
      // Host actions bind a loopback listener asynchronously. Wait for the event
      // handler's visible busy flag to settle instead of sleeping a fixed delay.
      const deadline = Date.now() + 2000
      while (cells[2] === true) {
        assert.ok(Date.now() < deadline, `${label} did not finish`)
        await new Promise<void>(resolve => setImmediate(resolve))
      }
    },
  }
}

describe('ChatGPT card authorization actions', () => {
  it('offers identity-only recovery and shows its pending consent while the account remains connected', async () => {
    const { auth, session } = await host()
    const key = auth.adopt(grant('oaiapp_business', ['openid']))
    const view = await card(session)

    await view.click('Enable ChatGPT plan')

    assert.equal(view.calls[0]?.method, 'enablePlan')
    const url = new URL(view.status().pending?.url ?? '')
    assert.equal(url.searchParams.get('client_id'), 'oaiapp_business')
    assert.equal(url.searchParams.get('prompt'), 'consent')
    const rendered = textOf(view.render())
    assert.match(rendered, /Open the authorization page/)
    assert.match(rendered, /Plan usage not authorized/)
    assert.ok(!rendered.includes(key))
    await view.click('Cancel')
    assert.equal(view.status().pending, undefined)
    assert.equal(auth.active()?.clientId, 'oaiapp_business')
  })

  it('starts new workspace selection from an existing personal connection without losing it', async () => {
    const { auth, session } = await host()
    auth.adopt(grant('oaiapp_personal'))
    const view = await card(session)

    await view.click('Add account or workspace')

    assert.equal(view.calls[0]?.method, 'addWorkspace')
    const params = new URL(view.status().pending?.url ?? '').searchParams
    assert.equal(params.get('client_id'), 'dynamic_agent_client')
    assert.equal(params.get('prompt'), null)
    assert.match(textOf(view.render()), /Open the authorization page/)
    await view.click('Cancel')
    assert.equal(auth.active()?.clientId, 'oaiapp_personal')
  })

  it('selects a saved credential and reconnects a signed-out registration by its local key', async () => {
    const { auth, session } = await host()
    const personal = auth.adopt(grant('oaiapp_personal'))
    const business = auth.adopt(grant('oaiapp_business'))
    auth.signOut(personal)
    const view = await card(session)

    assert.ok(!elements(view.render()).some(element => element.type === 'button' && textOf(element) === 'Use connection'))
    await view.click('Reconnect', 'Reconnect Connection 1 · same@example.com · plus')
    assert.deepEqual(view.calls[0], { method: 'reconnect', args: [personal] })
    assert.equal(new URL(view.status().pending?.url ?? '').searchParams.get('client_id'), 'oaiapp_personal')
    assert.equal(auth.active()?.clientId, 'oaiapp_business')
    await view.click('Cancel')

    auth.adopt(grant('oaiapp_personal'))
    const signedIn = await card(session)
    await signedIn.click('Use connection', 'Use Connection 2 · same@example.com · business')
    assert.deepEqual(signedIn.calls[0], { method: 'activate', args: [business] })
    assert.equal(auth.active()?.clientId, 'oaiapp_business')
    assert.equal(signedIn.status().pending, undefined)
  })

  it('offers a new workspace even when every saved registration is signed out', async () => {
    const { auth, session } = await host()
    auth.adopt(grant('oaiapp_personal'))
    auth.signOut()
    const view = await card(session)

    assert.match(textOf(view.render()), /Sign in with ChatGPT/)
    await view.click('Add account or workspace')
    assert.equal(new URL(view.status().pending?.url ?? '').searchParams.get('client_id'), 'dynamic_agent_client')
  })
})
