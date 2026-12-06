/**
 * The ChatGPT card on the Models page.
 *
 * It rides the provider row's extension area rather than drawing a card of its
 * own, so the roster, capacities, and reasoning levels below it are the harness's
 * own editor and stay in step with whatever the account reports. This adds the
 * one thing the harness cannot know: whether an account is signed in, and how to
 * sign one in.
 *
 * The Host owns every part of the flow that touches a credential. A sign-in needs
 * a listener on this machine and ends with tokens that must never reach a page, so
 * the card only asks the Host to start an attempt and reports what comes back.
 * Nothing here holds a token, and nothing here could leak one.
 *
 * @module dsh-plugin-chatgpt/client
 */

import { Button, Input, Pill, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ClientContextServices, Context as CordisContext } from '@deepseek-ai/cordis'
import type * as React from 'react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { REMOTE_NAMESPACE } from '../remote-methods.ts'
import { remoteContribution } from './remote.ts'
import { unwrap, type RemoteResult } from './result.ts'
import type { ModelDirectory } from './speed.ts'
import type { SpeedLocale } from './speed-copy.ts'
import { useSpeedCopy } from './speed-copy.ts'
import { SpeedMenu, type SpeedSlotProps } from './speed-menu.tsx'

/** The browser context this plugin runs against. */
type ClientContext = CordisContext & ClientContextServices

/** The namespace this plugin's provider row is registered under. */
const SETTINGS_NS = 'chatgpt'

// Match the host Models page account status (13/20) and help text (12/18).
const accountType: React.CSSProperties = {
  fontFamily: 'var(--dsw-font-family, inherit)', fontSize: 13, lineHeight: '20px',
}
const helpType: React.CSSProperties = { ...accountType, fontSize: 12, lineHeight: '18px' }
const secondaryLabel = 'var(--dsw-alias-label-secondary, inherit)'
const tertiaryLabel = 'var(--dsw-alias-label-tertiary, inherit)'
const codeFamily = 'var(--ds-font-family-code, monospace)'
const SPEED_SLOT = 'conversation.input.model.options'

function speedLocale(ctx: ClientContext): SpeedLocale | undefined {
  const locale = ctx.get('locale') as Partial<SpeedLocale> | undefined
  return typeof locale?.subscribe === 'function' && typeof locale.getSnapshot === 'function' ? locale as SpeedLocale : undefined
}

function speedDirectory(ctx: ClientContext, sessionId: string): ModelDirectory | undefined {
  const sessions = ctx.get('sessions') as { subagentAddress?(id: string): unknown } | undefined
  if (sessions?.subagentAddress?.(sessionId) != null) return undefined
  const directories = ctx.get('modelDirectories') as { directoryFor?(id: string): ModelDirectory | undefined } | undefined
  const directory = directories?.directoryFor?.(sessionId)
  return typeof directory?.select === 'function' && typeof directory.store?.getSnapshot === 'function'
    && typeof directory.store.subscribe === 'function' ? directory : undefined
}

/**
 * How long the card waits for the Remote namespace before calling it unreachable.
 *
 * The namespace map arrives with the connection rather than with the bundle, so a
 * card can mount before its own namespace exists. Failing at that moment would
 * report a broken plugin for a race that resolves by itself.
 */
const REMOTE_WAIT_MS = 15_000

/** How often the card looks for the namespace while waiting. */
const REMOTE_POLL_MS = 250

/** Everything the card may show, mirrored from the Host's view type. */
interface StatusView {
  signedIn: boolean
  planUsageDenied: boolean
  email?: string
  plan?: string
  expiresAt?: number
  accounts: { subject: string, email?: string, active: boolean }[]
  pending?: { url: string, redirectUri: string }
  roster?: { count: number, error?: string }
  /** Set when the stored grant can no longer be refreshed and must be replaced. */
  needsSignIn?: boolean
  error?: string
  allowUltraFast?: boolean
  allowUltraFastEditable?: boolean
}

/** What a sign-out reports beyond the resulting state. */
interface SignOutOutcome {
  status: StatusView
  revocationConfirmed: boolean
  revocationError?: string
}

/** The Remote surface this card calls, as the Gateway actually resolves it. */
interface ChatGptRemote {
  status(): Promise<RemoteResult<StatusView>>
  setAllowUltraFast?(value: boolean): Promise<RemoteResult<StatusView>>
  fastEnabled?(sessionId: string, model: string): Promise<RemoteResult<boolean>>
  setFastEnabled?(sessionId: string, model: string, value: boolean): Promise<RemoteResult<boolean>>
  begin(): Promise<RemoteResult<StatusView>>
  submit(value: string): Promise<RemoteResult<StatusView>>
  cancel(): Promise<RemoteResult<StatusView>>
  /**
   * End one account's session, or the active one when given `undefined`.
   *
   * The argument is required so it cannot be omitted at a call site: the Gateway
   * compares the argument count exactly, and `signOut()` fails before it leaves the
   * page with "expected 1 argument(s), got 0".
   */
  signOut(subject: string | undefined): Promise<RemoteResult<SignOutOutcome>>
}



/** The Cordis service key the Gateway installs this plugin's namespace under. */
const REMOTE_SERVICE_KEY = `remote.${REMOTE_NAMESPACE}`

/**
 * The Remote namespace for this plugin, or `undefined` before it is installed.
 *
 * Read two ways that both matter:
 *
 * - Through `ctx.get`, not `ctx.remote.<namespace>`. The accessor form demands a
 *   declared dependency on the namespace, and this plugin is the thing that
 *   installs it: injecting it would mean waiting for a service this plugin creates
 *   itself, which never settles.
 * - On every call, not once when the bundle loads. The namespace arrives with the
 *   mount and the connection, so a card that resolved it once would keep the empty
 *   answer it got at load for as long as the window lives.
 *
 * @param ctx - the browser plugin context.
 * @returns the namespace, once it is usable.
 */
function remoteNow(ctx: ClientContext): ChatGptRemote | undefined {
  const namespace = ctx.get(REMOTE_SERVICE_KEY) as ChatGptRemote | undefined
  // A service that is present but half-installed would answer with no methods, so
  // the shape is checked rather than the lookup's success.
  return typeof namespace?.status === 'function' ? namespace : undefined
}

/**
 * Wait for the Remote namespace to arrive.
 * @param ctx - the browser plugin context.
 * @returns the namespace.
 * @throws When it never arrives, naming the action that fixes it.
 */
async function waitForRemote(ctx: ClientContext): Promise<ChatGptRemote> {
  const deadline = Date.now() + REMOTE_WAIT_MS
  for (;;) {
    const namespace = remoteNow(ctx)
    if (namespace !== undefined) return namespace
    if (Date.now() >= deadline) {
      throw new Error('the ChatGPT service is not reachable from this window; reload the window and try again')
    }
    await new Promise(resolve => { setTimeout(resolve, REMOTE_POLL_MS) })
  }
}

/** Services this plugin consumes from the page. */
export const inject = ['slots', 'remote']

/**
 * Register the card.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  // Nothing in the generated aggregate carries this plugin's namespace, so it is
  // mounted here. The card waits for it to appear, which also covers the mount
  // settling after the card's first render.
  //
  // A refused mount is the one failure the card cannot describe by itself, so it
  // is handed to the card instead of only logged: the reason is a validator's
  // complaint about these descriptors, and a console nobody opens would hide it.
  const mounting: Promise<string | undefined> = ctx.remote.$mount(remoteContribution()).then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  )

  ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register(
    { name: 'settings.models.provider-card', key: SETTINGS_NS },
    () => <ChatGptCard ctx={ctx} mounting={mounting} />,
  ))

  // Optional and session-scoped. An old ModelSelect never declares this slot;
  // that must not affect the login card.
  const readAllowUltraFast = async () => {
    const remote = remoteNow(ctx)
    return remote === undefined ? false : unwrap(await remote.status()).allowUltraFast === true
  }
  const fastControl = {
    async read(sessionId: string, model: string) {
      const remote = await waitForRemote(ctx)
      if (!remote.fastEnabled) throw new Error('Fast controls are not available on this host.')
      return unwrap(await remote.fastEnabled(sessionId, model))
    },
    async write(sessionId: string, model: string, value: boolean) {
      const remote = await waitForRemote(ctx)
      if (!remote.setFastEnabled) throw new Error('Fast controls are not available on this host.')
      return unwrap(await remote.setFastEnabled(sessionId, model, value))
    },
  }
  ctx.slots.inject(SPEED_SLOT, () => ctx.slots.register<SpeedSlotProps, { sessionId: string, directory: ModelDirectory | undefined }>(
    {
      name: SPEED_SLOT,
      id: 'dsh-plugin-chatgpt.speed',
      inject: sessionId => ({ sessionId, directory: speedDirectory(ctx, sessionId) }),
    },
    props => props.directory === undefined || typeof props.dismiss !== 'function' || typeof props.reportFailure !== 'function'
      ? null : <SpeedMenu {...props} directory={props.directory} locale={speedLocale(ctx)} readAllowUltraFast={readAllowUltraFast}
        fastControl={fastControl} />,
  ))
}

/**
 * What to say about the models this account can serve.
 *
 * The card cannot list them: a selector shows the Host's own catalog. So it reports
 * how many the account offers, and says when the listing failed instead of showing
 * nothing and letting a broken call look like an empty account.
 *
 * @param roster - the count the Host reported, when it could read one.
 * @returns the line to display.
 */
function rosterLine(roster: { count: number, error?: string } | undefined): string {
  if (roster === undefined) return 'Checking what this account can serve…'
  if (roster.error !== undefined) return `Could not read the model list: ${roster.error}`
  if (roster.count === 0) return 'This account reports no models yet'
  return `${String(roster.count)} models available in the model selector`
}

/** One line of account facts. */
function Fact({ label, children }: { label: string, children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'baseline', ...accountType }}>
      <span style={{ color: secondaryLabel, minWidth: '5rem' }}>{label}</span>
      <span>{children}</span>
    </div>
  )
}

/**
 * The card itself.
 * @param props.ctx - the browser plugin context carrying the Remote namespace.
 * @param props.mounting - why mounting the Remote namespace failed, when it did.
 */
export function ChatGptCard({ ctx, mounting }: { ctx: ClientContext, mounting: Promise<string | undefined> }) {
  const [status, setStatus] = useState<StatusView | undefined>(undefined)
  const [pasted, setPasted] = useState('')
  const [busy, setBusy] = useState(false)
  /** Set when signing out worked locally but the server did not confirm it. */
  const [revocationNote, setRevocationNote] = useState<string | undefined>(undefined)
  const urlRef = useRef<HTMLInputElement>(null)
  const acting = useRef(false)
  const revision = useRef(0)
  const speedCopy = useSpeedCopy(speedLocale(ctx))
  const ultraFastNoteId = useId()

  const refresh = useCallback(async () => {
    if (acting.current) return
    const started = ++revision.current
    try {
      // The mount's own refusal explains far more than a wait that timed out
      // behind it, so it is preferred whenever there is one.
      const refused = await mounting
      if (refused !== undefined) throw new Error(`the sign-in service could not be mounted: ${refused}`)
      const remote = await waitForRemote(ctx)
      const next = unwrap(await remote.status())
      if (started === revision.current) setStatus(next)
    } catch (error) {
      if (started !== revision.current) return
      setStatus({
        signedIn: false,
        planUsageDenied: false,
        accounts: [],
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }, [ctx, mounting])

  useEffect(() => { void refresh() }, [refresh])

  // A browser callback lands on the Host with no way to tell this page. While an
  // attempt is open the card asks again on a slow interval, which is cheap and
  // stops the moment the attempt settles either way.
  useEffect(() => {
    if (status?.pending === undefined) return
    const timer = setInterval(() => { void refresh() }, 2000)
    return () => { clearInterval(timer) }
  }, [status?.pending, refresh])

  const act = useCallback(async (operation: (remote: ChatGptRemote) => Promise<RemoteResult<StatusView>>) => {
    if (acting.current) return
    acting.current = true
    revision.current += 1
    setBusy(true)
    try {
      const remote = await waitForRemote(ctx)
      setStatus(unwrap(await operation(remote)))
    } catch (error) {
      setStatus(previous => ({
        signedIn: false,
        planUsageDenied: false,
        accounts: [],
        ...previous,
        error: error instanceof Error ? error.message : String(error),
      }))
    } finally {
      acting.current = false
      setBusy(false)
    }
  }, [ctx])

  if (status === undefined) {
    return (
      <div style={{ ...accountType, color: secondaryLabel }}>
        Contacting the ChatGPT service…
      </div>
    )
  }

  const pending = status.pending
  // The Gateway counts arguments exactly, and `signOut` takes one. Passing it
  // explicitly — `undefined` meaning whichever account is active — is what the
  // declared descriptor expects; omitting it fails before the call leaves the page.
  const activeSubject = status.accounts.find(entry => entry.active)?.subject
  const needsSignIn = status.needsSignIn === true
  // A dead grant is not usable plan access even though a credential is stored:
  // show the sign-in action rather than account facts over an unusable token.
  const showsAccount = !needsSignIn && (status.signedIn || status.planUsageDenied)
  const state = needsSignIn
    ? { tone: 'warning' as const, text: 'Sign-in required' }
    : status.signedIn
      ? { tone: 'success' as const, text: 'Signed in' }
      : status.planUsageDenied
        ? { tone: 'warning' as const, text: 'Plan usage not authorized' }
        : { tone: 'neutral' as const, text: 'Signed out' }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.625rem', padding: '0.75rem 0' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
        <Tag tone={state.tone}>{state.text}</Tag>
        {status.plan === undefined ? null : <Pill>{status.plan}</Pill>}
      </div>

      {status.error === undefined ? null : (
        <div style={{ ...accountType, color: 'var(--dsw-alias-text-danger, #c33)' }}>{status.error}</div>
      )}

      {revocationNote === undefined ? null : (
        <div style={{ ...accountType, color: secondaryLabel }}>{revocationNote}</div>
      )}

      {status.allowUltraFastEditable !== true || typeof remoteNow(ctx)?.setAllowUltraFast !== 'function' ? null : (
        <div style={{ display: 'grid', gap: '0.25rem' }}>
          <label style={{ ...accountType, display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <input
              type="checkbox" role="switch" data-testid="chatgpt-allow-ultrafast"
              checked={status.allowUltraFast === true} disabled={busy} aria-describedby={ultraFastNoteId}
              onChange={event => {
                const enabled = event.currentTarget.checked
                void act(async remote => {
                  try {
                    if (remote.setAllowUltraFast === undefined) throw new Error(speedCopy.stale)
                    const confirmed = unwrap(await remote.setAllowUltraFast(enabled))
                    if (confirmed.allowUltraFast !== enabled) throw new Error(speedCopy.stale)
                    return { ok: true, value: confirmed }
                  } catch (error) {
                    throw new Error(`${speedCopy.saveFailed}: ${error instanceof Error ? error.message : String(error)}`)
                  }
                })
              }}
            />
            {speedCopy.allowUltra}
          </label>
          <small id={ultraFastNoteId} style={{ ...helpType, color: tertiaryLabel }}>
            {speedCopy.allowUltraNote}
          </small>
        </div>
      )}

      {showsAccount ? (
        <>
          <Fact label="Account">{status.email ?? activeSubject ?? 'unknown'}</Fact>
          <Fact label="Models">
            {status.planUsageDenied
              ? 'Authorize plan usage to use this account'
              : rosterLine(status.roster)}
          </Fact>
          {status.expiresAt === undefined ? null : (
            <Fact label="Token">
              {`refreshes automatically (valid to ${new Date(status.expiresAt).toLocaleTimeString()})`}
            </Fact>
          )}
          <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.25rem' }}>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => {
                void act(async (remote) => {
                  const result = await remote.signOut(activeSubject)
                  if (!result.ok) return result
                  const outcome = result.value
                  // Signing out here is not the same as ending the grant at the
                  // server, and only one of those happened if this is set.
                  setRevocationNote(outcome.revocationConfirmed
                    ? undefined
                    : 'Signed out on this machine, but the server did not confirm the revocation'
                      + `${outcome.revocationError === undefined ? '' : ` (${outcome.revocationError})`}.`
                      + ' Disconnect the app in ChatGPT settings to be sure.')
                  return { ok: true as const, value: outcome.status }
                })
              }}
            >
              Sign out
            </Button>
          </div>
        </>
      ) : pending === undefined ? (
        <>
          {needsSignIn ? (
            <div style={{ ...accountType, color: 'var(--dsw-alias-text-danger, #c33)' }}>
              The stored ChatGPT grant was refused and cannot be refreshed. Sign in again to
              restore plan usage; the model selector will reload the account's models.
            </div>
          ) : null}
          <div style={{ ...accountType }}>
            Use your ChatGPT subscription instead of an API key. Signing in authorizes this
            installation to spend your plan on model calls; the token stays on this machine.
          </div>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <Button variant="primary" disabled={busy} onClick={() => { void act(remote => remote.begin()) }}>
              Sign in with ChatGPT
            </Button>
          </div>
        </>
      ) : (
        <>
          <div style={{ ...accountType }}>
            Open the authorization page. When the browser returns to{' '}
            <code style={{ fontFamily: codeFamily }}>{pending.redirectUri}</code>, this card finishes on its own.
          </div>
          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
            <input
              ref={urlRef}
              readOnly
              value={pending.url}
              onFocus={event => { event.currentTarget.select() }}
              style={{
                flex: 1,
                ...helpType,
                fontFamily: codeFamily,
                padding: '0.375rem 0.5rem',
                border: '1px solid var(--dsw-alias-border, #ddd)',
                borderRadius: '6px',
                background: 'var(--dsw-alias-bg-secondary, transparent)',
              }}
            />
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                window.open(pending.url, '_blank', 'noopener')
                urlRef.current?.select()
              }}
            >
              Open
            </Button>
          </div>
          <div style={{ ...accountType, color: secondaryLabel }}>
            If the browser cannot reach that address, paste the final URL it landed on instead.
          </div>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <Input
              value={pasted}
              placeholder={pending.redirectUri}
              onChange={event => { setPasted(event.target.value) }}
              style={{ flex: 1 }}
            />
            <Button
              variant="outline"
              disabled={busy || pasted.trim().length === 0}
              onClick={() => {
                void act(async (remote) => {
                  const next = await remote.submit(pasted.trim())
                  setPasted('')
                  return next
                })
              }}
            >
              Finish
            </Button>
            <Button variant="ghost" disabled={busy} onClick={() => { void act(remote => remote.cancel()) }}>
              Cancel
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
