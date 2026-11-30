/**
 * The one place that owns this installation's ChatGPT credential state.
 *
 * Two concerns meet here and nowhere else: which account is active, and whether
 * its access token is still usable. The active account is persisted locally;
 * refreshes share one in-flight promise per authorization, because callers must
 * never refresh the same grant twice —
 * a refresh rotates the refresh token, so a second refresh using the old one is
 * refused and would look like a dead credential rather than a race.
 *
 * The remote surface reads account *facts* from here (email, plan, expiry) and
 * never a token.
 *
 * @module dsh-plugin-chatgpt-subscription/auth/manager
 */

import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensureHostId } from './host-id.ts'
import { beginSignIn, type SignInAttempt, type SignInOptions } from './sign-in.ts'
import { refreshCredential, RefreshRefusedError } from './refresh.ts'
import {
  emptyDocument, readDocument, writeDocument, type ChatGptStoreDocument,
} from './store.ts'
import { canSpendPlan, isFresh, isReplayNamespace, type ChatGptCredential, type UsableChatGptCredential } from './credential.ts'
import type { ChatGptRegistration } from './store.ts'
import { revokeGrant, type RevocationResult, type RevokeOptions } from './revoke.ts'

/** What the UI may know about this installation's ChatGPT access. */
export interface ChatGptStatus {
  /** Whether at least one account is authorized and can spend its plan. */
  signedIn: boolean
  /** Whether a grant exists but the plan-usage scope was not granted. */
  planUsageDenied: boolean
  /** The active account's email, when known. */
  email?: string
  /** The active account's ChatGPT plan name, when known. */
  plan?: string
  /** When the active access token stops being usable, epoch milliseconds. */
  expiresAt?: number
  /** Local connection keys, including signed-out registrations; never replay identities. */
  accounts: { subject: string, email?: string, plan?: string, signedIn: boolean, active: boolean }[]
}

/** Distinguish reusing a registration from explicitly requesting a new workspace. */
export interface ChatGptBeginOptions {
  mode?: 'reconnect' | 'add-workspace' | 'enable-plan'
  accountKey?: string
}

/** Options for {@link ChatGptAuth}. */
export interface ChatGptAuthOptions {
  /** HTTP transport for all authorization-server requests. */
  fetch?: typeof fetch
  /** The directory this installation's state lives in. */
  stateDir: string
  /** The app name the human sees on the consent screen. */
  agentNameHint: string
  /** Endpoint overrides (tests). */
  endpoints?: {
    authorizeUrl?: string
    tokenUrl?: string
    jwksUrl?: string
    preferredPort?: number
    /** Override the revocation endpoint. */
    revocationEndpoint?: string
    /** Override the discovery document that names the revocation endpoint. */
    discoveryUrl?: string
  }
}

/**
 * Owns the stored grants, one active account, and the sign-in attempts in
 * flight.
 */
export class ChatGptAuth {
  private readonly file: string
  private readonly options: ChatGptAuthOptions
  private document: ChatGptStoreDocument | undefined
  private loaded = false
  private readonly refreshing = new Map<string, Promise<ChatGptCredential>>()
  private readonly ending = new Set<string>()
  private readonly revoking = new Map<string, Promise<RevocationResult>>()

  /**
   * @param options - where state lives and what to call this app.
   */
  constructor(options: ChatGptAuthOptions) {
    this.options = options
    this.file = join(options.stateDir, 'chatgpt-auth.json')
  }

  /** The absolute path of the credential file, for diagnostics. */
  get storePath(): string {
    return this.file
  }

  /** Load lazily so a plugin that is never used never touches the disk. */
  private load(): ChatGptStoreDocument {
    if (!this.loaded) {
      this.document = readDocument(this.file)
      this.loaded = true
      if (this.document !== undefined) {
        const accounts = { ...this.document.accounts }
        const registrations = { ...this.document.registrations }
        let changed = false
        for (const [key, credential] of Object.entries(accounts)) {
          if (credential === null || typeof credential !== 'object') continue
          if (!isReplayNamespace(credential.replayNamespace)) {
            accounts[key] = { ...credential, replayNamespace: randomUUID() }
            changed = true
          }
          // Preserve legacy keys, but never interpret a key or email as an OIDC
          // subject. Only copy identity facts already held by the credential.
          const registration: ChatGptRegistration = {
            clientId: credential.clientId,
            at: registrations[key]?.at ?? credential.savedAt,
            ...credential.subject === undefined ? {} : { subject: credential.subject },
            ...credential.email === undefined ? {} : { email: credential.email },
            ...credential.planType === undefined ? {} : { planType: credential.planType },
          }
          if (JSON.stringify(registrations[key]) !== JSON.stringify(registration)) {
            registrations[key] = registration
            changed = true
          }
        }
        // Old subject values may have been fabricated by adopt(). Do not use
        // them to recover an identity: assign a fresh local authorization scope.
        if (changed) this.save({ ...this.document, accounts, registrations })
      }
    }
    return this.document ?? emptyDocument(this.hostId())
  }

  /** The persisted host id, minted on first use. */
  hostId(): string {
    return ensureHostId({ file: join(dirname(this.file), 'chatgpt-host-id') })
  }

  /** Persist a complete document. */
  private save(document: ChatGptStoreDocument): void {
    writeDocument(this.file, document)
    this.document = document
    this.loaded = true
  }

  /** The active grant, or `undefined` when nothing usable is stored. */
  active(): ChatGptCredential | undefined {
    const document = this.load()
    const subject = document.active
    if (subject === undefined) return undefined
    return document.accounts[subject]
  }

  /**
   * The active grant with a usable access token, refreshing first when needed.
   *
   * @param signal - cancellation for the refresh.
   * @returns the usable credential.
   * @throws {RefreshRefusedError} when the grant can no longer be refreshed.
   */
  async usable(signal?: AbortSignal): Promise<UsableChatGptCredential> {
    const current = this.active()
    if (current === undefined) {
      throw new Error('no ChatGPT account is signed in; run a sign-in first')
    }
    this.requirePlan(current)
    if (isFresh(current)) return this.requireAccess(current)
    return this.requireAccess(await this.rotate(current, signal))
  }

  /** Identity is not permission to call either models or inference. */
  private requirePlan(credential: ChatGptCredential): void {
    if (credential.replayNamespace !== undefined && this.ending.has(credential.replayNamespace)) {
      throw Object.assign(new Error('this ChatGPT connection is signing out'), { code: 'chatgpt_connection_closing' })
    }
    if (!canSpendPlan(credential)) {
      throw Object.assign(new Error('ChatGPT plan usage is not authorized for this connection; choose Enable ChatGPT plan in settings'), {
        code: 'chatgpt_plan_usage_denied',
      })
    }
  }

  /** Check again after refresh: a rotated grant can have fewer permissions. */
  private requireAccess(credential: ChatGptCredential): UsableChatGptCredential {
    this.requirePlan(credential)
    if (typeof credential.accessToken !== 'string' || credential.accessToken.length === 0
      || typeof credential.expiresAt !== 'number' || !Number.isFinite(credential.expiresAt)) {
      throw Object.assign(new Error('this ChatGPT connection has no usable access token; sign in again'), {
        code: 'chatgpt_not_signed_in',
      })
    }
    return credential as UsableChatGptCredential
  }

  /**
   * Mint a new access token from the stored grant, once, for concurrent callers.
   *
   * Rotation is single-use — the refresh token is replaced by the exchange — so
   * two callers refreshing at once would have the second present a token the
   * first already spent, and the endpoint reports that as a dead grant rather
   * than as a race.
   */
  private rotate(current: ChatGptCredential, signal?: AbortSignal): Promise<ChatGptCredential> {
    const namespace = current.replayNamespace
    if (!isReplayNamespace(namespace)) throw new Error('the stored credential has no replay namespace')
    const pending = this.refreshing.get(namespace)
    if (pending !== undefined) return pending
    const rotation = this.runRefresh(current, signal).finally(() => {
      this.refreshing.delete(namespace)
    })
    this.refreshing.set(namespace, rotation)
    return rotation
  }

  /**
   * Exchange the stored grant for a new one, whatever the local expiry says.
   *
   * A token can be refused while it still looks valid: the endpoint answers
   * `token_expired` for a grant it has invalidated server-side, and a local clock
   * comparison cannot see that. Authorization can also change under a live
   * session — an account upgrade, a workspace switch — which retires tokens the
   * local expiry still considers good. This is the method a caller uses when the
   * endpoint has just told it the token is no good.
   *
   * @param signal - cancellation for the exchange.
   * @returns the rotated credential.
   */
  async renew(signal?: AbortSignal, expectedNamespace?: string): Promise<UsableChatGptCredential> {
    const current = this.active()
    if (current === undefined) {
      throw new Error('no ChatGPT account is signed in; run a sign-in first')
    }
    if (expectedNamespace !== undefined && current.replayNamespace !== expectedNamespace) {
      throw Object.assign(new Error('the active ChatGPT connection changed; retry the request'), {
        code: 'chatgpt_connection_changed',
      })
    }
    this.requirePlan(current)
    return this.requireAccess(await this.rotate(current, signal))
  }

  /** Refresh under the single-flight promise and persist the rotation. */
  private async runRefresh(current: ChatGptCredential, signal?: AbortSignal): Promise<ChatGptCredential> {
    const key = Object.entries(this.load().accounts)
      .find(([, stored]) => stored.replayNamespace === current.replayNamespace)?.[0]
    if (key === undefined) throw new Error('the authorization was removed before refresh')
    let rotated: ChatGptCredential
    try {
      rotated = await refreshCredential(current, {
        ...this.options.fetch === undefined ? {} : { fetch: this.options.fetch },
        ...this.options.endpoints?.tokenUrl === undefined ? {} : { tokenUrl: this.options.endpoints.tokenUrl },
        ...signal === undefined ? {} : { signal },
      })
    } catch (error) {
      const document = this.load()
      if (error instanceof RefreshRefusedError && error.terminal
        && document.accounts[key]?.replayNamespace === current.replayNamespace) {
        const accounts = { ...document.accounts }
        delete accounts[key]
        // Keep the selected registration and verified identity for reconnecting,
        // without retaining a refresh token the server has invalidated.
        this.save({ ...document, accounts })
      }
      throw error
    }
    const document = this.load()
    if (document.accounts[key]?.replayNamespace !== current.replayNamespace) {
      throw new Error('the authorization changed or was removed during refresh')
    }
    // A different account may have become active while this exchange was in
    // flight. Update only the captured grant, without switching accounts back.
    this.save({ ...document, accounts: { ...document.accounts, [key]: rotated } })
    return rotated
  }

  /**
   * The registration to reuse when no credential is active.
   *
   * With one account this is that account's client, so signing out and back in
   * returns to the same registration instead of registering a second client. With
   * several, prefer the selected registration, then the most recently confirmed
   * one. Reauthorization cannot change the workspace bound to that client.
   */
  private retainedRegistration(): ChatGptRegistration | undefined {
    const registrations = this.load().registrations ?? {}
    const selected = this.load().active
    if (selected !== undefined && registrations[selected] !== undefined) return registrations[selected]
    let best: ChatGptRegistration | undefined
    for (const registration of Object.values(registrations)) {
      if (best === undefined || registration.at > best.at) best = registration
    }
    return best
  }

  /** A successful callback already created a client, even if exchange later fails. */
  private retainIssuedClient(clientId: string): void {
    const document = this.load()
    if (Object.values(document.registrations ?? {}).some(entry => entry.clientId === clientId)) return
    const key = `account-${randomUUID()}`
    this.save({
      ...document,
      registrations: { ...document.registrations, [key]: { clientId, at: Date.now() } },
    })
  }

  /** Open an isolated attempt; only adoption after validation changes the active connection. */
  async begin(options: ChatGptBeginOptions = {}): Promise<SignInAttempt> {
    const mode = options.mode ?? 'reconnect'
    if (!['reconnect', 'add-workspace', 'enable-plan'].includes(mode)) throw new Error('unknown ChatGPT sign-in action')
    if (mode === 'add-workspace' && options.accountKey !== undefined) {
      throw new Error('adding a workspace cannot reuse an existing connection')
    }
    const document = this.load()
    const existing = mode === 'add-workspace' ? undefined
      : options.accountKey === undefined ? this.active() ?? this.retainedRegistration()
        : document.accounts[options.accountKey] ?? document.registrations?.[options.accountKey]
    if (options.accountKey !== undefined && existing === undefined) throw new Error('the selected ChatGPT connection no longer exists')
    if (mode === 'enable-plan' && existing === undefined) throw new Error('sign in before enabling ChatGPT plan usage')
    const attemptOptions: SignInOptions = {
      ...this.options.fetch === undefined ? {} : { fetch: this.options.fetch },
      agentHostId: this.hostId(),
      agentNameHint: this.options.agentNameHint,
      onRegistration: clientId => { this.retainIssuedClient(clientId) },
      ...this.options.endpoints?.authorizeUrl === undefined ? {} : { authorizeUrl: this.options.endpoints.authorizeUrl },
      ...this.options.endpoints?.tokenUrl === undefined ? {} : { tokenUrl: this.options.endpoints.tokenUrl },
      ...this.options.endpoints?.jwksUrl === undefined ? {} : { jwksUrl: this.options.endpoints.jwksUrl },
      ...this.options.endpoints?.preferredPort === undefined ? {} : { preferredPort: this.options.endpoints.preferredPort },
      // A previously issued client id skips registration entirely, which is the
      // documented path for a returning account on the same installation.
      ...existing === undefined ? {} : {
        registration: {
          clientId: existing.clientId,
          ...existing.subject === undefined ? {} : { subject: existing.subject },
          ...existing.email === undefined ? {} : { loginHint: existing.email },
        },
      },
      ...mode === 'enable-plan' ? { promptConsent: true } : {},
    }
    return beginSignIn(attemptOptions)
  }

  /**
   * Store a completed grant and make it the active account.
   *
   * @param credential - what the sign-in produced.
   * @returns the local account key the grant was filed under.
   */
  adopt(credential: ChatGptCredential): string {
    const document = this.load()
    const { subject, replayNamespace: _suppliedNamespace, ...rest } = credential
    const identity = typeof subject === 'string' && subject.trim().length > 0 ? subject : undefined
    // A subject can belong to several workspaces. Match the verified identity
    // AND issued client, preserving legacy local keys without overwriting peers.
    const existing = identity === undefined ? undefined : Object.entries(document.accounts)
      .find(([, entry]) => entry.subject === identity && entry.clientId === credential.clientId)?.[0]
    const retained = identity === undefined ? undefined : Object.entries(document.registrations ?? {})
      .find(([key, entry]) => entry.clientId === credential.clientId
        && (entry.subject === identity || (entry.subject === undefined && document.accounts[key]?.subject === undefined)))?.[0]
    const key = existing ?? retained ?? `account-${randomUUID()}`
    const stored: ChatGptCredential = {
      ...rest,
      ...identity === undefined ? {} : { subject: identity },
      // Never adopt a caller-supplied namespace or reuse one after reauthorization.
      replayNamespace: randomUUID(),
    }
    this.save({
      ...document,
      accounts: { ...document.accounts, [key]: stored },
      registrations: {
        ...document.registrations ?? {},
        [key]: {
          clientId: credential.clientId,
          at: Date.now(),
          ...identity === undefined ? {} : { subject: identity },
          ...credential.email === undefined ? {} : { email: credential.email },
          ...credential.planType === undefined ? {} : { planType: credential.planType },
        },
      },
      active: key,
    })
    return key
  }

  /** Make an already-authorized account active. */
  activate(subject: string): void {
    const document = this.load()
    if (document.accounts[subject] === undefined) {
      throw new Error(`no stored ChatGPT account is filed under ${subject}`)
    }
    this.save({ ...document, active: subject })
  }

  /**
   * End one account's session at the server, then forget it locally.
   *
   * Local removal alone would leave the grant redeemable at OpenAI, and nothing
   * would tell the account that this installation let go. The revocation is
   * attempted first; local state is cleared either way, because a user who asked
   * to sign out must end up signed out here even when the server cannot be
   * reached — but the outcome says which of the two happened.
   *
   * @param subject - the account to end; defaults to the active one.
   * @param options - endpoint overrides and cancellation.
   * @returns whether the server confirmed the revocation.
   */
  async revoke(subject?: string, options: RevokeOptions = {}): Promise<RevocationResult> {
    const document = this.load()
    const target = subject ?? document.active
    const credential = target === undefined ? undefined : document.accounts[target]
    if (target === undefined) return { confirmed: true }
    if (credential === undefined) {
      this.signOut(target)
      return { confirmed: false, reason: `no stored ChatGPT account is filed under ${target}` }
    }
    const namespace = credential.replayNamespace
    if (namespace === undefined) throw new Error('the stored credential has no replay namespace')
    const pending = this.revoking.get(namespace)
    if (pending !== undefined) return pending
    this.ending.add(namespace)
    const revocation = this.runRevoke(target, credential, options).finally(() => {
      this.ending.delete(namespace)
      this.revoking.delete(namespace)
    })
    this.revoking.set(namespace, revocation)
    return revocation
  }

  private async runRevoke(target: string, credential: ChatGptCredential, options: RevokeOptions): Promise<RevocationResult> {
    const namespace = credential.replayNamespace as string
    let latest = credential
    try {
      // A rotating refresh may already have consumed the old token. Wait for it
      // and revoke its replacement while all new calls on this grant are stopped.
      latest = await (this.refreshing.get(namespace) ?? Promise.resolve(credential))
    } catch {
      // A refused refresh leaves the previous token available for revocation.
    }
    const result = await revokeGrant(latest, {
      ...this.options.fetch === undefined ? {} : { fetch: this.options.fetch },
      ...this.options.endpoints?.revocationEndpoint === undefined
        ? {}
        : { revocationEndpoint: this.options.endpoints.revocationEndpoint },
      ...this.options.endpoints?.discoveryUrl === undefined
        ? {}
        : { discoveryUrl: this.options.endpoints.discoveryUrl },
      ...options,
    })
    // A new sign-in can legitimately replace this local key during revocation.
    // The old session's completion must not remove the newly validated grant.
    if (this.load().accounts[target]?.replayNamespace === namespace) this.signOut(target)
    return result
  }

  /** Forget one account, or every account when no subject is named. */
  signOut(subject?: string): void {
    const document = this.load()
    if (subject === undefined) {
      // Every credential goes; the registrations stay, because they describe the
      // account rather than the session and the next sign-in is expected to reuse
      // them. Deleting the directory is what forgets an installation entirely.
      const { active: _cleared, ...rest } = document
      this.save({ ...rest, accounts: {} })
      return
    }
    const accounts = { ...document.accounts }
    delete accounts[subject]
    const nextActive = document.active === subject
      ? Object.keys(accounts)[0]
      : document.active
    this.save({
      ...document,
      accounts,
      ...nextActive === undefined ? { active: undefined as unknown as string } : { active: nextActive },
    })
  }

  /** Account facts for the settings surface. */
  status(): ChatGptStatus {
    const document = this.load()
    const active = this.active()
    const entries = Object.entries({ ...document.registrations, ...document.accounts })
    return {
      signedIn: active !== undefined && canSpendPlan(active),
      planUsageDenied: active !== undefined && !canSpendPlan(active),
      ...active?.email === undefined ? {} : { email: active.email },
      ...active?.planType === undefined ? {} : { plan: active.planType },
      ...active?.expiresAt === undefined ? {} : { expiresAt: active.expiresAt },
      accounts: entries.map(([subject, credential]) => ({
        subject,
        ...credential.email === undefined ? {} : { email: credential.email },
        ...credential.planType === undefined ? {} : { plan: credential.planType },
        signedIn: document.accounts[subject] !== undefined,
        active: subject === document.active,
      })),
    }
  }
}

export { RefreshRefusedError }
