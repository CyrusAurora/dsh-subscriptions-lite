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

export const name = 'cursor-subscription'
export const inject = ['llm', 'credentials', 'connection', 'attachments']
export const PROVIDER = 'cursor-subscription'
export const CHANNEL = '/cursor-subscription'
/** Kept at the old reference so an SDK login replaces the old OAuth secret. */
export const CREDENTIAL_REF = credentialRef('CURSOR_SUBSCRIPTION_OAUTH')

const LOOPBACK_RPC = Object.freeze({ authority: 'loopback' })
const TERMINAL_PHASES = new Set(['authenticated', 'failed', 'cancelled'])
const SDK_KEY_NAME = 'DeepSeek Harness subscriptions'

function clone(value) { return value === undefined ? undefined : structuredClone(value) }
function errorMessage(error) { return error instanceof Error ? error.message : String(error ?? 'unknown error') }
function deferred() {
  let resolve
  const promise = new Promise((value) => { resolve = value })
  return { promise, resolve }
}

function parseSdkCredential(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined
  let value
  try { value = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { return undefined }
  if (value?.type !== 'sdk' || typeof value.apiKey !== 'string' || value.apiKey.length === 0) return undefined
  return {
    type: 'sdk',
    apiKey: value.apiKey,
    ...(typeof value.email === 'string' && value.email.length > 0 ? { email: value.email } : {}),
    ...(Number.isFinite(value.expiresAt) ? { expiresAt: value.expiresAt } : {}),
    ...(Number.isFinite(value.createdAt) ? { createdAt: value.createdAt } : {}),
  }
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

/** Owns the official SDK login and the API key it mints. */
export class CursorSdkAuthService {
  constructor(store, options = {}) {
    this.store = store
    this.sdk = options.sdk ?? officialSdk
    this.now = options.now ?? Date.now
    this.logger = options.logger
    this.onChanged = options.onChanged
  }

  async status() {
    const credential = await this.store.read()
    if (credential === undefined) return { authenticated: false, provider: PROVIDER, type: 'sdk' }
    if (credential.expiresAt !== undefined && credential.expiresAt <= this.now()) {
      return {
        authenticated: false,
        expired: true,
        provider: PROVIDER,
        type: 'sdk',
        expiresAt: credential.expiresAt,
        ...(credential.email ? { email: credential.email } : {}),
      }
    }
    return {
      authenticated: true,
      provider: PROVIDER,
      type: 'sdk',
      ...(credential.email ? { email: credential.email } : {}),
      ...(credential.expiresAt !== undefined ? { expiresAt: credential.expiresAt } : {}),
    }
  }

  async apiKey({ signal } = {}) {
    signal?.throwIfAborted?.()
    const credential = await this.store.read()
    if (credential === undefined) throw new LlmError('Grok Build is not signed in with the official SDK', 'MISSING_CREDENTIAL')
    if (credential.expiresAt !== undefined && credential.expiresAt <= this.now()) {
      throw new LlmError('Grok Build sign-in has expired; sign in again', 'INVALID_CREDENTIAL')
    }
    return credential.apiKey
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
    if (email === undefined) {
      try {
        const me = await this.sdk.Cursor.me({ apiKey: result.apiKey })
        if (typeof me?.userEmail === 'string' && me.userEmail.length > 0) email = me.userEmail
      } catch {}
    }
    const credential = await this.store.write({
      type: 'sdk',
      apiKey: result.apiKey,
      ...(email ? { email } : {}),
      createdAt: this.now(),
      ...(Number.isFinite(result.apiKeyExpiresAtMs) ? { expiresAt: result.apiKeyExpiresAtMs } : {}),
    })
    try { this.onChanged?.() } catch {}
    return credential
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
export function createCursorSdkRpcHandler({ coordinator, modelsProvider }) {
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
      if (endpoint === 'logout') return ok(await coordinator.logout({ signal }))
      if (endpoint === 'usage') {
        return ok({ available: false, error: 'Grok Build plan usage is not exposed by the official SDK; check grok.com/dashboard.' })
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
  const resolveSessions = () => ctx.get('sessions')
  const adapter = new SdkCursorAdapter({
    auth,
    resolveAttachments: () => ctx.get('attachments'),
    resolveWorkspace: (sessionKey) => {
      try { return resolveSessions()?.get?.(sessionKey)?.header?.cwd } catch { return undefined }
    },
    logger: ctx.logger,
  })
  // Unified settings controls: hide models and disable this provider.
  const baseListModels = adapter.listModels.bind(adapter)
  adapter.listModels = async (provider) => {
    const { enabled, hidden } = providerSettings('cursor')
    if (!enabled) return []
    const models = await baseListModels(provider)
    const hide = new Set(hidden)
    return models.filter((model) => !hide.has(model.id))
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
    void syncRuntime(true).finally(() => republish())
  }
  void auth.status().then((status) => setRuntime('cursor', { signedIn: status.authenticated })).catch(() => {})
  const removeRefresher = addRefresher('cursor', async () => {
    const status = await auth.status()
    const models = await adapter.listModelsForRpc({ force: true }).catch(() => [])
    const next = { signedIn: Boolean(status.authenticated), models: models.map((model) => model.id) }
    setRuntime('cursor', next)
    republish()
    return next
  })
  ctx.effect(() => () => { removeRefresher() })

  const coordinator = new CursorSdkLoginCoordinator(auth, { logger: ctx.logger })
  const handler = createCursorSdkRpcHandler({ coordinator, modelsProvider: adapter })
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
