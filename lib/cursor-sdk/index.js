/**
 * Cursor / Grok Build provider entrypoint.
 *
 * Uses the official `@cursor/sdk` local Agent runtime. The SDK is an npm
 * dependency installed with this plugin; users do not install the Cursor or
 * Grok Build CLI separately. Its license is separate from this MIT project —
 * see THIRD_PARTY_NOTICES.
 */
import * as officialSdk from '@cursor/sdk'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { randomUUID } from 'node:crypto'
import { providerSettings } from '../settings.js'
import { addRefresher, controllers, setRuntime } from '../state.js'
import { SdkCursorAdapter } from './adapter.js'
import { CursorSdkQuotaReader } from './quota.js'
import { SuperGrokQuotaReader } from './supergrok.js'
import { SuperGrokLoginCoordinator } from './supergrok-auth.js'
import { AccountRouteResolver } from './route.js'
import { XaiSubscriptionAdapter } from './xai-adapter.js'
import { RoutedGrokAdapter } from './routed-adapter.js'

export const name = 'cursor-subscription'
export const inject = ['llm', 'credentials', 'connection', 'attachments']
export const PROVIDER = 'cursor-subscription'
export const CHANNEL = '/cursor-subscription'
/** Kept at the old reference so an SDK login replaces the old OAuth secret. */
export const CREDENTIAL_REF = credentialRef('CURSOR_SUBSCRIPTION_OAUTH')

const LOOPBACK_RPC = Object.freeze({ authority: 'loopback' })
const TERMINAL_PHASES = new Set(['authenticated', 'failed', 'cancelled'])
const SDK_KEY_NAME = 'DeepSeek Harness subscriptions'

/** A lock-selected model is forced by the account, so old hidden-model ids cannot hide it. */
export function visibleSdkModels(models, hidden) {
  const hide = new Set(hidden)
  return models.filter((model) => model.locked === true || !hide.has(model.id))
}

function clone(value) { return value === undefined ? undefined : structuredClone(value) }
function errorMessage(error) { return error instanceof Error ? error.message : String(error ?? 'unknown error') }
function deferred() {
  let resolve
  const promise = new Promise((value) => { resolve = value })
  return { promise, resolve }
}

function normalizeAccount(raw) {
  if (raw === null || typeof raw !== 'object' || typeof raw.apiKey !== 'string' || raw.apiKey.length === 0) return undefined
  return {
    id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : randomUUID(),
    apiKey: raw.apiKey,
    ...(typeof raw.email === 'string' && raw.email.length > 0 ? { email: raw.email } : {}),
    ...(Number.isFinite(raw.userId) ? { userId: raw.userId } : {}),
    ...(Number.isFinite(raw.expiresAt) ? { expiresAt: raw.expiresAt } : {}),
    ...(Number.isFinite(raw.createdAt) ? { createdAt: raw.createdAt } : {}),
  }
}

// Accepts both the 0.6.0 single-account object and the accounts[] shape. The
// old Cursor OAuth object is deliberately ignored: the SDK cannot use it.
function parseSdkCredential(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined
  let value
  try { value = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { return undefined }
  if (value?.type !== 'sdk') return undefined
  if (Array.isArray(value.accounts)) {
    const accounts = []
    const seen = new Set()
    for (const candidate of value.accounts) {
      const account = normalizeAccount(candidate)
      if (account === undefined || seen.has(account.id)) continue
      seen.add(account.id)
      accounts.push(account)
    }
    if (accounts.length === 0) return undefined
    const activeId = typeof value.activeId === 'string' && accounts.some((account) => account.id === value.activeId)
      ? value.activeId : accounts[0].id
    return { type: 'sdk', accounts, activeId }
  }
  const single = normalizeAccount({ id: 'primary', ...value })
  if (single === undefined) return undefined
  return { type: 'sdk', accounts: [single], activeId: single.id }
}

/** DSH's managed credential service, adapted to the official SDK login result. */
export class CursorSdkCredentialStore {
  constructor(credentials, ref) {
    if (credentials === undefined || credentials === null) {
      throw new Error('Cursor SDK requires the DSH credentials service')
    }
    this.credentials = credentials
    this.ref = ref
  }

  async read() {
    const hit = await this.credentials.resolve(this.ref)
    if (hit?.value === undefined) return undefined
    return parseSdkCredential(hit.value)
  }

  async write(credential) {
    const validated = parseSdkCredential({ ...credential, type: 'sdk' })
    if (validated === undefined) throw new Error('Cursor SDK refused to store a malformed credential')
    await this.credentials.set(this.ref, JSON.stringify(validated))
    return clone(validated)
  }

  async clear() {
    await this.credentials.unset(this.ref)
  }
}

/** Owns the official SDK login and its per-account user API keys. */
export class CursorSdkAuthService {
  constructor(store, options = {}) {
    this.store = store
    this.sdk = options.sdk ?? officialSdk
    this.now = options.now ?? Date.now
    this.logger = options.logger
    this.onChanged = options.onChanged
  }

  #active(credential) {
    if (credential === undefined || credential.accounts.length === 0) return undefined
    return credential.accounts.find((account) => account.id === credential.activeId) ?? credential.accounts[0]
  }

  #publicAccount(account, activeId) {
    const expired = account.expiresAt !== undefined && account.expiresAt <= this.now()
    return {
      id: account.id,
      active: account.id === activeId,
      expired,
      ...(account.email ? { email: account.email } : {}),
      ...(account.expiresAt !== undefined ? { expiresAt: account.expiresAt } : {}),
    }
  }

  #statusFrom(credential) {
    if (credential === undefined || credential.accounts.length === 0) {
      return { authenticated: false, provider: PROVIDER, type: 'sdk', activeAccountId: null, accounts: [] }
    }
    const active = this.#active(credential)
    const activeView = this.#publicAccount(active, active.id)
    return {
      authenticated: activeView.expired !== true,
      provider: PROVIDER,
      type: 'sdk',
      activeAccountId: active.id,
      accounts: credential.accounts.map((account) => this.#publicAccount(account, active.id)),
      ...(active.email ? { email: active.email } : {}),
      ...(active.expiresAt !== undefined ? { expiresAt: active.expiresAt } : {}),
      ...(activeView.expired ? { expired: true } : {}),
    }
  }

  async status() {
    return this.#statusFrom(await this.store.read())
  }

  /** Internal: the full active account, including its SDK key for route checks. */
  async activeAccount() {
    return this.#active(await this.store.read())
  }

  async apiKey({ signal } = {}) {
    signal?.throwIfAborted?.()
    const credential = await this.store.read()
    const active = this.#active(credential)
    if (active === undefined) throw new LlmError('Grok Build is not signed in with the official SDK', 'MISSING_CREDENTIAL')
    if (active.expiresAt !== undefined && active.expiresAt <= this.now()) {
      throw new LlmError('Grok Build sign-in has expired; sign in again', 'INVALID_CREDENTIAL')
    }
    return active.apiKey
  }

  async login({ signal, openBrowser = false, onLoginUrl } = {}) {
    const result = await this.sdk.Cursor.auth.login({
      openBrowser: openBrowser === true,
      onLoginUrl,
      signal,
      store: null,
      apiKeyName: SDK_KEY_NAME,
    })
    if (typeof result?.apiKey !== 'string' || result.apiKey.length === 0) {
      throw new LlmError('Grok Build did not return an API key', 'AUTH')
    }
    let email = typeof result.email === 'string' && result.email.length > 0 ? result.email : undefined
    let userId
    try {
      const me = await this.sdk.Cursor.me({ apiKey: result.apiKey })
      if (typeof me?.userEmail === 'string' && me.userEmail.length > 0) email = me.userEmail
      if (Number.isFinite(me?.userId)) userId = me.userId
    } catch {}
    const credential = (await this.store.read()) ?? { type: 'sdk', accounts: [], activeId: undefined }
    const normalizedEmail = email?.toLowerCase()
    const sameEmail = (account) => normalizedEmail !== undefined && account.email?.toLowerCase() === normalizedEmail
    // A former Cursor account and a former Grok account can share an email but
    // have different user ids. Once the new login has a user id, only match by
    // email for legacy rows that never stored one.
    const existing = userId !== undefined
      ? credential.accounts.find((account) => account.userId === userId)
        ?? credential.accounts.find((account) => account.userId === undefined && sameEmail(account))
      : credential.accounts.find(sameEmail)
    const account = {
      ...(existing ?? {}),
      id: existing?.id ?? randomUUID(),
      apiKey: result.apiKey,
      ...(email ? { email } : existing?.email ? { email: existing.email } : {}),
      ...(userId !== undefined ? { userId } : existing?.userId !== undefined ? { userId: existing.userId } : {}),
      createdAt: this.now(),
      ...(Number.isFinite(result.apiKeyExpiresAtMs) ? { expiresAt: result.apiKeyExpiresAtMs } : {}),
    }
    const accounts = existing === undefined
      ? [...credential.accounts, account]
      : credential.accounts.map((entry) => entry.id === existing.id ? account : entry)
    const saved = await this.store.write({ type: 'sdk', accounts, activeId: account.id })
    try { this.onChanged?.() } catch {}
    return this.#statusFrom(saved)
  }

  async selectAccount(id) {
    const credential = await this.store.read()
    if (credential === undefined || !credential.accounts.some((account) => account.id === id)) {
      throw new Error('Unknown Grok Build account')
    }
    if (credential.activeId !== id) {
      await this.store.write({ ...credential, activeId: id })
      try { this.onChanged?.() } catch {}
    }
    return this.status()
  }

  async removeAccount(id) {
    const credential = await this.store.read()
    if (credential === undefined || !credential.accounts.some((account) => account.id === id)) {
      throw new Error('Unknown Grok Build account')
    }
    const accounts = credential.accounts.filter((account) => account.id !== id)
    if (accounts.length === 0) await this.store.clear()
    else await this.store.write({ ...credential, accounts, activeId: credential.activeId === id ? accounts[0].id : credential.activeId })
    try { this.onChanged?.() } catch {}
    return this.status()
  }

  async logout() {
    await this.store.clear()
    try { this.onChanged?.() } catch {}
  }
}

/** Login state machine the settings page polls without ever seeing the API key. */
export class CursorSdkLoginCoordinator {
  #sessions = new Map()
  #activeId

  constructor(auth, options = {}) {
    this.auth = auth
    this.createId = options.createId ?? (() => randomUUID())
    this.logger = options.logger
  }

  async accountStatus(options) {
    return clone(await this.auth.status(options))
  }

  async start({ openBrowser = true } = {}) {
    const active = this.#activeId === undefined ? undefined : this.#sessions.get(this.#activeId)
    if (active !== undefined && !TERMINAL_PHASES.has(active.view.phase)) {
      throw new Error('a Grok Build sign-in is already active')
    }
    if (active !== undefined) this.#sessions.delete(active.view.id)
    const id = this.createId()
    const ready = deferred()
    const controller = new AbortController()
    const session = { controller, ready, view: {
      id, provider: PROVIDER, method: 'browser', phase: 'starting', authenticated: false,
    } }
    this.#sessions.set(id, session)
    this.#activeId = id
    let announced = false
    const settleReady = () => {
      if (announced) return
      announced = true
      ready.resolve(clone(session.view))
    }
    const onLoginUrl = (url) => {
      if (controller.signal.aborted || typeof url !== 'string') return
      try { if (new URL(url).protocol !== 'https:') return } catch { return }
      session.view = {
        ...session.view,
        phase: 'waiting_browser',
        authUrl: url,
        instructions: 'Sign in to Grok Build in the browser. This page updates when the sign-in finishes.',
      }
      settleReady()
    }
    session.run = Promise.resolve()
      .then(() => this.auth.login({ openBrowser, onLoginUrl, signal: controller.signal }))
      .then(async () => {
        if (controller.signal.aborted) return
        const status = await this.auth.status()
        session.view = {
          id, provider: PROVIDER, method: 'browser', phase: 'authenticated',
          authenticated: status.authenticated === true,
          ...(status.email ? { email: status.email } : {}),
          ...(Number.isFinite(status.expiresAt) ? { expiresAt: status.expiresAt } : {}),
        }
      })
      .catch((error) => {
        if (controller.signal.aborted) {
          session.view = { id, provider: PROVIDER, method: 'browser', phase: 'cancelled', authenticated: false }
          return
        }
        session.view = {
          id, provider: PROVIDER, method: 'browser', phase: 'failed', authenticated: false,
          error: `Grok Build sign-in failed: ${errorMessage(error).slice(0, 400)}`,
        }
      })
      .finally(settleReady)
    return ready.promise
  }

  read(id) {
    const session = this.#sessions.get(id)
    if (session === undefined) throw new Error('unknown Grok Build sign-in')
    return clone(session.view)
  }

  async cancel(id) {
    const session = this.#sessions.get(id)
    if (session === undefined) throw new Error('unknown Grok Build sign-in')
    if (!TERMINAL_PHASES.has(session.view.phase)) {
      session.view = { id, provider: PROVIDER, method: 'browser', phase: 'cancelled', authenticated: false }
      session.controller.abort(new Error('Grok Build sign-in cancelled'))
    }
    await Promise.resolve(session.run).catch(() => undefined)
    return this.read(id)
  }

  async logout(options) {
    if (this.#activeId !== undefined) {
      const active = this.#sessions.get(this.#activeId)
      if (active !== undefined && !TERMINAL_PHASES.has(active.view.phase)) await this.cancel(active.view.id)
    }
    await this.auth.logout(options)
    return this.accountStatus(options)
  }
}

function ok(value) { return { ok: true, value } }
function badRequest(message) {
  return { ok: false, error: { code: 'bad_request', message, details: { issues: [] } } }
}

/** Loopback-only RPC for the Cursor / Grok Build card in the settings page. */
export function createCursorSdkRpcHandler({ coordinator, modelsProvider, accountsProvider, usageReader, superGrokAuth }) {
  return async (endpoint, payload, signal) => {
    try {
      signal?.throwIfAborted?.()
      const input = payload && typeof payload === 'object' ? payload : {}
      if (endpoint === 'status') return ok(await coordinator.accountStatus({ signal }))
      if (endpoint === 'models') {
        return ok({
          models: await modelsProvider.listModelsForRpc({ force: input.force === true, signal }),
          fetchedAt: Date.now(),
        })
      }
      if (endpoint === 'login/start') {
        return ok(await coordinator.start({ openBrowser: input.openExternal !== false }))
      }
      if (endpoint === 'login/status') return ok(coordinator.read(input.id))
      if (endpoint === 'login/cancel') return ok(await coordinator.cancel(input.id))
      if (endpoint === 'account/select') return ok(await accountsProvider.selectAccount(input.id))
      if (endpoint === 'account/remove') return ok(await accountsProvider.removeAccount(input.id))
      if (endpoint === 'logout') return ok(await coordinator.logout({ signal }))
      if (endpoint === 'usage') {
        if (usageReader === undefined) return badRequest('quota reader is not configured')
        return ok(await usageReader.read({ force: input.force === true, signal }))
      }
      if (endpoint === 'supergrok/status') {
        if (superGrokAuth === undefined) return badRequest('SuperGrok sign-in is not configured')
        return ok(await superGrokAuth.status())
      }
      if (endpoint === 'supergrok/login/start') {
        if (superGrokAuth === undefined) return badRequest('SuperGrok sign-in is not configured')
        return ok(await superGrokAuth.beginLogin())
      }
      if (endpoint === 'supergrok/login/status') {
        if (superGrokAuth === undefined) return badRequest('SuperGrok sign-in is not configured')
        return ok(await superGrokAuth.status())
      }
      if (endpoint === 'supergrok/login/cancel') {
        if (superGrokAuth === undefined) return badRequest('SuperGrok sign-in is not configured')
        return ok(await superGrokAuth.cancelLogin())
      }
      if (endpoint === 'supergrok/logout') {
        if (superGrokAuth === undefined) return badRequest('SuperGrok sign-in is not configured')
        return ok(await superGrokAuth.logout())
      }
      return badRequest(`unknown Cursor SDK endpoint: ${endpoint}`)
    } catch (error) {
      if (signal?.aborted) throw error
      return badRequest(errorMessage(error).slice(0, 500))
    }
  }
}

export function apply(ctx) {
  const store = new CursorSdkCredentialStore(ctx.credentials, CREDENTIAL_REF)
  const auth = new CursorSdkAuthService(store, { logger: ctx.logger })
  const superGrok = new SuperGrokQuotaReader({ logger: ctx.logger })
  const routeResolver = new AccountRouteResolver({ superGrok, logger: ctx.logger })
  const resolveSessions = () => ctx.get('sessions')
  const resolveAttachments = () => ctx.get('attachments')
  const sdkAdapter = new SdkCursorAdapter({
    auth,
    resolveAttachments,
    resolveWorkspace: (sessionKey) => {
      try { return resolveSessions()?.get?.(sessionKey)?.header?.cwd } catch { return undefined }
    },
    logger: ctx.logger,
  })
  const xaiAdapter = new XaiSubscriptionAdapter({
    getAccessToken: () => superGrok.accessToken(),
    resolveAttachments,
    logger: ctx.logger,
  })
  const adapter = new RoutedGrokAdapter({
    auth,
    sdk: sdkAdapter,
    xai: xaiAdapter,
    resolver: routeResolver,
    logger: ctx.logger,
  })
  // Unified settings controls: hide models and disable this provider.
  const baseListModels = adapter.listModels.bind(adapter)
  adapter.listModels = async (provider) => {
    const { enabled, hidden } = providerSettings('cursor')
    if (!enabled) return []
    const models = await baseListModels(provider)
    return visibleSdkModels(models, hidden)
  }
  const baseStream = adapter.stream.bind(adapter)
  adapter.stream = async function* (options) {
    if (!providerSettings('cursor').enabled) throw new LlmError('Grok Build is disabled in Subscriptions settings', 'AUTH')
    yield* baseStream(options)
  }

  let release = ctx.llm.registerAdapter([PROVIDER], adapter)
  const republish = () => {
    try { release?.() } catch {}
    release = ctx.llm.registerAdapter([PROVIDER], adapter)
  }
  const controller = { republish }
  controllers.cursor = controller
  ctx.effect(() => () => {
    if (controllers.cursor === controller) delete controllers.cursor
    try { release?.() } catch {}
    void adapter.dispose()
  })

  const syncRuntime = async (refresh = false) => {
    try {
      const status = await auth.status()
      const models = status.authenticated
        ? await adapter.listModelsForRpc({ force: refresh }).catch(() => [])
        : []
      setRuntime('cursor', { signedIn: status.authenticated, models: models.map((model) => model.id) })
    } catch {}
  }
  auth.onChanged = () => {
    adapter.invalidateModels()
    routeResolver.invalidate()
    void syncRuntime(true).finally(() => republish())
  }
  void auth.status().then((status) => setRuntime('cursor', { signedIn: status.authenticated })).catch(() => {})
  const removeRefresher = addRefresher('cursor', async () => {
    routeResolver.invalidate()
    const status = await auth.status()
    const models = await adapter.listModelsForRpc({ force: true }).catch(() => [])
    const next = { signedIn: Boolean(status.authenticated), models: models.map((model) => model.id) }
    setRuntime('cursor', next)
    republish()
    return next
  })
  ctx.effect(() => () => { removeRefresher() })

  const coordinator = new CursorSdkLoginCoordinator(auth, { logger: ctx.logger })
  const usageReader = new CursorSdkQuotaReader({ store, logger: ctx.logger, superGrok, routeResolver })
  const superGrokAuth = new SuperGrokLoginCoordinator({
    logger: ctx.logger,
    onChanged: () => {
      superGrok.clearCache()
      routeResolver.invalidate()
      usageReader.clearCache?.()
      void syncRuntime(true).finally(() => republish())
    },
  })
  const handler = createCursorSdkRpcHandler({ coordinator, modelsProvider: adapter, accountsProvider: auth, usageReader, superGrokAuth })
  ctx.inject(['connection', 'webServer'], (webCtx) => {
    const connection = webCtx.connection
    webCtx.effect(() => {
      if (typeof connection.register === 'function') {
        const routeOptions = connection.register.length >= 4 ? [LOOPBACK_RPC] : []
        return connection.register(webCtx, CHANNEL, handler, ...routeOptions)
      }
      const routeOptions = connection.rpc.handle.length >= 3 ? [LOOPBACK_RPC] : []
      return connection.rpc.handle(CHANNEL, handler, ...routeOptions)
    }, 'cursor-sdk: loopback account RPC')
  })
}

export { SdkCursorAdapter } from './adapter.js'
export { flattenSdkModels, parseSdkModelId, sdkModelId } from './models.js'
export { buildSdkPrompt, collectToolOutcomes } from './transcript.js'
