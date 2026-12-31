// The OpenCode free lane as a DSH provider.
//
// One provider, one HTTP path: DSH's pi-ai speaks standard OpenAI chat completions
// to the upstream inference endpoint directly (lib/opencode/chat.js adds the
// client fingerprint and the tool-name shaping the free tier requires). There is
// no local opencode server, no subprocess and no JSON envelope: tools go out as
// standard OpenAI tools and come back as standard tool_calls.
//
// The catalog, the enable/disable switch and the per-model visibility list are
// the same surface the settings page has always used (lib/control.js + state.js).

import { join } from 'node:path'
import { homedir } from 'node:os'
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { createProvider } from '@earendil-works/pi-ai'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import z from '@deepseek-ai/schemastery'

import { opencodeChatApi } from './chat.js'
import { readFreeModels, toSettingsEntry } from './roster.js'
import { safeLimits, toPiModel } from './models.js'
import { CredentialStore } from './credentials.js'
import { CHAT_API_BASE, cliHeaders, LISTING_PATH, conversationSession, OPENCODE_ORIGIN } from './gateway.js'
import { providerSettings } from '../settings.js'
import { addRefresher, controllers, setRuntime } from '../state.js'
import { assertImageBudget } from '../image-budget.js'

const name = 'subs-opencode'
const inject = ['llm', 'settings']

// DSH itself ships built-in opencode / opencode-go providers (opencode.ai zen,
// paid). This plugin serves the free lane, so it registers under its own id: an
// existing profile that already selected these models keeps working.
const PROVIDER = 'opencode-local'
const PROVIDER_DISPLAY = 'OpenCode Free'
const SETTINGS_NS = 'dsh-connect-opencode'
const STREAM_IDLE_TIMEOUT_MS = 3e5
const MODEL_FETCH_TIMEOUT_MS = 20000

const REQUEST_IMAGE_BUDGETS = {
  maxRequestImageBytes: 20971520,
  requestImageBudgetCount: 20,
  requestImagePixelBudget: 4194304,
  requestImageMaxBytes: 1048576,
}
const INERT_AUTH = {
  credentials: {
    async read() {},
    async list() { return [] },
    async modify() { throw new Error(name + ': the opencode route has no pi-ai credential lifecycle') },
    async delete() {},
  },
  authContext: {
    async env() {},
    async fileExists() { return false },
  },
}

// Mark a Config field volatile so DSH's settings service (dsh-settings describe())
// actually SERVES this plugin's namespace. Without at least one volatile field,
// volatileForm() returns undefined and describe() skips the namespace entirely,
// which is what hides the provider card from the 设置>模型 page while the chat
// model dropdown (a separate listProviders path) still shows it.
function asVolatile(schema) {
  return typeof schema?.volatile === 'function' ? schema.volatile() : schema
}
// A volatile field resolves to a live reference {get():T} at runtime, NOT the raw
// value; reading it directly is always truthy and misbehaves. Unwrap every read.
function unwrapVolatile(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
  return value
}

const Config = z.object({
  enabled: asVolatile(z.boolean().default(true).description('Whether the OpenCode free lane is offered to DSH.')),
  autoRefreshMin: asVolatile(z.number().step(1).default(15).description('Minutes between free-model catalog re-scans. 0 = never auto-refresh.')),
})

function settingsNamespaceOf(ctx) {
  const id = ctx?.fiber?.entry?.options?.id
  return typeof id === 'string' && id !== '' ? id : SETTINGS_NS
}

/** Mutable catalog shared by the adapter snapshot and the settings page. */
class OpencodeCatalog {
  constructor() { this._models = [] }
  current() { return this._models }
  set(models) { this._models = models }
}

function createOpencodeAdapter({ credentials, catalog, visible = () => catalog.current(), log, getAttachments }) {
  const providerId = PROVIDER
  const buildModels = () => visible().map((entry) => toPiModel(entry, providerId))
  const provider = {
    ...createProvider({
      id: providerId,
      name: PROVIDER_DISPLAY,
      baseUrl: OPENCODE_ORIGIN + CHAT_API_BASE,
      auth: {
        apiKey: {
          name: 'OpenCode CLI login',
          async resolve() {
            const credential = await credentials.current()
            return { auth: { apiKey: credential.access }, source: credential.anonymous ? 'OpenCode anonymous pool' : 'OpenCode' }
          },
        },
      },
      models: buildModels(),
      api: opencodeChatApi({ log }),
    }),
    getModels: () => buildModels(),
  }
  const profile = {
    provider: providerId,
    displayName: PROVIDER_DISPLAY,
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    retryPolicy: resolveRetryPolicy(void 0, name + ' retryPolicy'),
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    ...REQUEST_IMAGE_BUDGETS,
    piProvider: provider,
  }
  assertImageBudget(profile, 'opencode')
  let profiles = new Map([[providerId, profile]])
  return {
    adapter: new PiAiAdapter({
      profiles: () => profiles,
      auth: INERT_AUTH,
      resolveApiKey: async () => credentials.apiKey(),
      ...(getAttachments ? { resolveAttachments: getAttachments } : {}),
    }),
    invalidate: () => { profiles = new Map([[providerId, profile]]) },
  }
}

function apply(ctx, config) {
  const settingsNs = settingsNamespaceOf(ctx)
  const catalog = new OpencodeCatalog()
  const visibleCatalog = () => {
    const { enabled, hidden } = providerSettings('opencode')
    if (!enabled) return []
    const hide = new Set(hidden)
    return catalog.current().filter((model) => !hide.has(model.id))
  }
  let adapter = null
  let stopped = false

  // One plugin owns one directory: settings, the trace log and the copy of a
  // refreshed token live here. The isolated XDG home the old serve-backed design
  // created (dataDir/opencode) is neither used nor created any more.
  const dataDir = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'subscriptions-lite')
  try { mkdirSync(dataDir, { recursive: true, mode: 0o700 }); } catch {}
  const traceFile = join(dataDir, 'opencode.log')
  const trace = (message, err) => {
    const line = new Date().toISOString() + ' ' + message + (err ? ' :: ' + (err.stack || err.message || err) : '') + '\n'
    try { appendFileSync(traceFile, line, { mode: 0o600 }) } catch {}
    if (err) ctx.logger?.error?.(name + ': ' + message, err)
    else ctx.logger?.warn?.(name + ': ' + message)
  }
  const credentials = new CredentialStore({ dataDir, log: trace })

  const enabled = () => config.enabled !== false
  const refreshMin = () => unwrapVolatile(config.autoRefreshMin)

  // A named function, not an immediately-invoked one: a statement that starts with
  // '(' after a line that ends with ')' is parsed as a call on the previous value
  // (automatic semicolon insertion), and the startup then silently never runs.
  async function start() {
    ctx.effect(() => () => { stopped = true })

    // Each boot gets its own trace: a startup log that only grows stops being readable.
    try { writeFileSync(traceFile, '', { mode: 0o600 }); chmodSync(traceFile, 0o600) } catch {}
    trace('apply start; enabled=' + enabled() + ' dataDir=' + dataDir)
    if (!enabled()) {
      trace('provider disabled in settings; nothing registered.')
      return
    }

    // A failed first scan must not cost the user the provider: registering with an
    // empty catalog keeps the card, the refresh button and the auto-refresh timer
    // alive, so a network hiccup recovers without a restart.
    try {
      await refreshModels()
    } catch (error) {
      trace('initial model scan failed; registering with an empty catalog', error)
    }
    trace('catalog: ' + catalog.current().length + ' free model(s).')
    const credential = await credentials.current()
    setRuntime('opencode', { account: !credential.anonymous, accounts: await credentials.listAccounts(), activeAccountId: credential.accountId ?? null })
    trace('credential: ' + (credential.anonymous ? 'anonymous pool' : 'CLI login'))

    adapter = createOpencodeAdapter({ credentials, catalog, visible: visibleCatalog, log: trace, getAttachments: () => ctx.get('attachments') })
    let releaseAdapter = ctx.llm.registerAdapter([PROVIDER], adapter.adapter)
    let publishedIds = catalog.current().map((model) => model.id).join(',')
    const republish = () => {
      const snapshot = catalog.current().map((model) => model.id).join(',')
      if (snapshot === publishedIds) return
      publishedIds = snapshot
      try { releaseAdapter?.() } catch {}
      releaseAdapter = ctx.llm.registerAdapter([PROVIDER], adapter.adapter)
    }
    const controller = {
      republish,
      selectAccount: async (id) => {
        await credentials.selectAccount(id)
        await refreshModels().catch((error) => trace('refresh failed', error))
        republish()
        const credential = await credentials.current()
        setRuntime('opencode', { account: !credential.anonymous, accounts: await credentials.listAccounts(), activeAccountId: credential.accountId ?? null })
      },
    }
    controllers.opencode = controller
    const releaseDirectory = ctx.llm.registerConfigurableProviders([{
      provider: PROVIDER,
      displayName: PROVIDER_DISPLAY,
      settingsNs,
      settingsPath: [],
      declared: false,
    }])

    ctx.llm.registerModelDiscovery(settingsNs, async () => {
      if (!enabled()) return []
      await refreshModels().catch((error) => trace('refresh failed', error))
      return visibleCatalog().map((model) => ({
        id: model.id,
        name: model.name,
        ...safeLimits(model),
        inputModalities: model.inputModalities,
      }))
    })

    ctx.effect(() => () => {
      releaseAdapter?.()
      releaseDirectory?.()
      if (controllers.opencode === controller) delete controllers.opencode
    })
    trace('registered: ' + catalog.current().length + ' model(s) at ' + OPENCODE_ORIGIN + CHAT_API_BASE)

    const removeRefresher = addRefresher('opencode', async () => {
      await refreshModels()
      republish()
      return visibleCatalog().map((model) => model.id)
    })
    ctx.effect(() => () => removeRefresher())

    // Auto-refresh timer: re-pull the listing and re-publish when the roster
    // changed. It is a plain HTTP GET, so nothing can be interrupted mid-chat.
    let refreshTimer = null
    const restartTimer = () => {
      if (refreshTimer !== null) { clearInterval(refreshTimer); refreshTimer = null }
      const mins = refreshMin()
      if (mins > 0) {
        refreshTimer = setInterval(() => {
          if (stopped || !enabled()) return
          void refreshModels().then(republish).catch((error) => trace('auto refresh failed', error))
        }, mins * 60000)
        refreshTimer.unref?.()
      }
    }
    restartTimer()
    const offVolatile = ctx.on?.('loader/volatile-update', () => { restartTimer() })
    ctx.effect(() => {
      if (refreshTimer !== null) clearInterval(refreshTimer)
      if (typeof offVolatile === 'function') offVolatile()
    })
  }
  start().catch((error) => trace('STARTUP FAILED', error))

  /** Pull the free-lane listing and replace the catalog. */
  async function refreshModels() {
    try {
      const credential = await credentials.current()
      setRuntime('opencode', { account: !credential.anonymous, accounts: await credentials.listAccounts(), activeAccountId: credential.accountId ?? null })
      const headers = {
        ...cliHeaders({ session: conversationSession('catalog'), accept: 'application/json' }),
        authorization: 'Bearer ' + credential.access,
      }
      const response = await fetch(OPENCODE_ORIGIN + LISTING_PATH, {
        headers,
        signal: AbortSignal.timeout(MODEL_FETCH_TIMEOUT_MS),
      })
      if (!response.ok) throw new Error('model listing answered HTTP ' + response.status)
      const listing = await response.json()
      catalog.set(readFreeModels(listing).map(toSettingsEntry))
      adapter?.invalidate()
      setRuntime('opencode', { ready: catalog.current().length > 0, models: catalog.current().map((model) => model.id), error: null })
      return catalog.current()
    } catch (error) {
      setRuntime('opencode', { ready: false, error: error?.message ?? String(error) })
      throw error
    }
  }
}

export { name, inject, Config, apply, createOpencodeAdapter, OpencodeCatalog }
